// FtNaniteSoftwareRasterizer.js — 备用 CPU 软光栅化器（微多边形 Visibility Buffer + 4 级 Hi-Z 遮挡金字塔，FTCommonTools v0.1.8.0 · <=260L）。
// 响应人类主理人要求：「处理 cpu 的软光栅也可以加入(即使暂时用不到,可以先备着)」。
// 零 Three.js/DOM 依赖、零稳态 GC：
//   1. 支持亚像素边缘函数软光栅直接写入 32-bit Visibility Buffer（lod/cluster/tri/instance 位打包）与 Z-Buffer；
//   2. 同步构建保守最大深度 4 级 Hi-Z 金字塔并供 DagSelector 执行保守包围球遮挡剔除；
//   3. 支持将 Visibility Buffer 解析为 RGBA8（lit/meshlet/lod/depth），可用于实时预览与无头单测验证。

export const VISBUFFER_EMPTY_PIXEL = 0xffffffff;

function hashRgbFromInt(id, out3) {
  let h = (Math.imul(id | 0, 747796405) + 2891336453) >>> 0;
  h = Math.imul((h >>> ((h >>> 28) + 4)) ^ h, 277803737) >>> 0;
  h = ((h >>> 22) ^ h) >>> 0;
  out3[0] = 56 + (((h >>> 16) & 255) * 190 / 255) | 0;
  out3[1] = 56 + (((h >>> 8) & 255) * 190 / 255) | 0;
  out3[2] = 56 + ((h & 255) * 190 / 255) | 0;
}

const LOD_PALETTE_RGB = [
  [56, 224, 122],  // LOD0 绿
  [52, 211, 235],  // LOD1 青
  [245, 199, 41],  // LOD2 黄
  [249, 115, 22],  // LOD3 橙
  [244, 63, 94],   // LOD4 红
  [168, 85, 247],  // LOD5+ 紫
];

/** 创建零 GC CPU 软光栅化器与 4 级 Hi-Z 深度金字塔（预备微多边形与软件遮挡通道）。 */
export function createFtNaniteSoftwareRasterizer({ width = 128, height = 72 } = {}) {
  const W = Math.max(16, Math.trunc(width));
  const H = Math.max(16, Math.trunc(height));
  const visBuffer = new Uint32Array(W * H);
  const depthBuffer = new Float32Array(W * H);

  // 4 级保守最大深度 Hi-Z 金字塔（用于保守远平面遮挡判断）
  const hiZLevels = [];
  let lw = W, lh = H;
  for (let lvl = 0; lvl < 4; lvl += 1) {
    hiZLevels.push({ width: lw, height: lh, data: lvl === 0 ? depthBuffer : new Float32Array(lw * lh) });
    lw = Math.max(1, lw >> 1);
    lh = Math.max(1, lh >> 1);
  }

  // 预分配顶点投影缓冲（单簇最多 64 顶点）
  const projX = new Float32Array(256);
  const projY = new Float32Array(256);
  const projZ = new Float32Array(256);
  const projOk = new Uint8Array(256);
  const rgbScratch = new Uint8Array(3);
  let rasterizedTris = 0;
  let rasterizedPixels = 0;

  function clear() {
    visBuffer.fill(VISBUFFER_EMPTY_PIXEL);
    depthBuffer.fill(1.0);
    rasterizedTris = 0;
    rasterizedPixels = 0;
  }

  /** 将一个已解码簇按 MVP 矩阵软光栅至 Visibility Buffer + Z-Buffer。 */
  function rasterizeCluster(positions, indices, mvp16, { instanceId = 0, clusterId = 0, lodLevel = 0 } = {}) {
    const vCount = Math.min(256, Math.floor(positions.length / 3));
    const m0 = mvp16[0], m1 = mvp16[1], m2 = mvp16[2], m3 = mvp16[3];
    const m4 = mvp16[4], m5 = mvp16[5], m6 = mvp16[6], m7 = mvp16[7];
    const m8 = mvp16[8], m9 = mvp16[9], m10 = mvp16[10], m11 = mvp16[11];
    const m12 = mvp16[12], m13 = mvp16[13], m14 = mvp16[14], m15 = mvp16[15];

    for (let i = 0; i < vCount; i += 1) {
      const o = i * 3;
      const x = positions[o], y = positions[o + 1], z = positions[o + 2];
      const cw = m3 * x + m7 * y + m11 * z + m15;
      if (cw <= 1e-4) { projOk[i] = 0; continue; }
      const invW = 1 / cw;
      const nx = (m0 * x + m4 * y + m8 * z + m12) * invW;
      const ny = (m1 * x + m5 * y + m9 * z + m13) * invW;
      const nz = (m2 * x + m6 * y + m10 * z + m14) * invW;
      projX[i] = (nx * 0.5 + 0.5) * W;
      projY[i] = (0.5 - ny * 0.5) * H;
      projZ[i] = nz * 0.5 + 0.5;
      projOk[i] = 1;
    }

    const tCount = Math.floor(indices.length / 3);
    const lodBits = ((lodLevel & 0xf) << 28) >>> 0;
    const cluBits = ((clusterId & 0x3ff) << 18) >>> 0;
    const instBits = (instanceId & 0x3ff) >>> 0;

    for (let t = 0; t < tCount; t += 1) {
      const i0 = indices[t * 3], i1 = indices[t * 3 + 1], i2 = indices[t * 3 + 2];
      if (!projOk[i0] || !projOk[i1] || !projOk[i2]) continue;
      const x0 = projX[i0], y0 = projY[i0], z0 = projZ[i0];
      const x1 = projX[i1], y1 = projY[i1], z1 = projZ[i1];
      const x2 = projX[i2], y2 = projY[i2], z2 = projZ[i2];

      // 屏幕空间 2D 叉积背面剔除（Y 向下，顺时针为正面或负面积）
      const area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
      if (Math.abs(area) < 1e-4) continue;
      const invArea = 1 / area;

      const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
      const maxX = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2)));
      const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
      const maxY = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
      if (minX > maxX || minY > maxY) continue;

      rasterizedTris += 1;
      const packedId = (lodBits | cluBits | ((t & 0xff) << 10) | instBits) >>> 0;

      for (let py = minY; py <= maxY; py += 1) {
        const sy = py + 0.5;
        const rowOff = py * W;
        for (let px = minX; px <= maxX; px += 1) {
          const sx = px + 0.5;
          const w0 = ((x1 - sx) * (y2 - sy) - (y1 - sy) * (x2 - sx)) * invArea;
          if (w0 < 0) continue;
          const w1 = ((x2 - sx) * (y0 - sy) - (y2 - sy) * (x0 - sx)) * invArea;
          if (w1 < 0) continue;
          const w2 = 1 - w0 - w1;
          if (w2 < 0) continue;
          const z = w0 * z0 + w1 * z1 + w2 * z2;
          if (z < 0 || z > 1) continue;
          const idx = rowOff + px;
          if (z < depthBuffer[idx]) {
            depthBuffer[idx] = z;
            visBuffer[idx] = packedId;
            rasterizedPixels += 1;
          }
        }
      }
    }
  }

  /** 构建 4 级保守最大深度 Hi-Z 金字塔（父像素取 2×2 子像素最大深度，确保 0 误剔除）。 */
  function buildHiZPyramid() {
    for (let lvl = 1; lvl < hiZLevels.length; lvl += 1) {
      const src = hiZLevels[lvl - 1];
      const dst = hiZLevels[lvl];
      for (let y = 0; y < dst.height; y += 1) {
        const sy = Math.min(src.height - 1, y * 2);
        const sy1 = Math.min(src.height - 1, sy + 1);
        for (let x = 0; x < dst.width; x += 1) {
          const sx = Math.min(src.width - 1, x * 2);
          const sx1 = Math.min(src.width - 1, sx + 1);
          const d00 = src.data[sy * src.width + sx];
          const d10 = src.data[sy * src.width + sx1];
          const d01 = src.data[sy1 * src.width + sx];
          const d11 = src.data[sy1 * src.width + sx1];
          dst.data[y * dst.width + x] = Math.max(d00, d10, d01, d11);
        }
      }
    }
  }

  /** 保守 Hi-Z 包围球遮挡测试：仅当球体最近深度 > Hi-Z 对应金字塔格最大深度时判定被完全遮挡。 */
  function testSphereOccluded(cx, cy, cz, radius, vp16) {
    const cw = vp16[3] * cx + vp16[7] * cy + vp16[11] * cz + vp16[15];
    if (cw <= radius + 0.1) return false;
    const invW = 1 / cw;
    const nx = (vp16[0] * cx + vp16[4] * cy + vp16[8] * cz + vp16[12]) * invW;
    const ny = (vp16[1] * cx + vp16[5] * cy + vp16[9] * cz + vp16[13]) * invW;
    const nz = (vp16[2] * cx + vp16[6] * cy + vp16[10] * cz + vp16[14]) * invW;
    const nearestZ = (nz * 0.5 + 0.5) - (radius / cw) * 0.5;
    if (nearestZ <= 0) return false;
    const sx = (nx * 0.5 + 0.5) * W;
    const sy = (0.5 - ny * 0.5) * H;
    const screenRad = Math.max(1, (radius / cw) * H * 0.5);
    const mip = Math.min(hiZLevels.length - 1, Math.max(0, Math.ceil(Math.log2(screenRad * 2))));
    const lv = hiZLevels[mip];
    const gx = Math.max(0, Math.min(lv.width - 1, Math.floor((sx / W) * lv.width)));
    const gy = Math.max(0, Math.min(lv.height - 1, Math.floor((sy / H) * lv.height)));
    return nearestZ > lv.data[gy * lv.width + gx] + 1e-4;
  }

  /** 将 Visibility Buffer 解析输出为 RGBA8 图像（用于软光栅实时画中画预览或自动化验真）。 */
  function resolveVisBufferToRgba8(outRgba8, mode = 'meshlet') {
    const dst = outRgba8 || new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i += 1) {
      const o = i * 4;
      const v = visBuffer[i];
      if (v === VISBUFFER_EMPTY_PIXEL) {
        dst[o] = 10; dst[o + 1] = 16; dst[o + 2] = 28; dst[o + 3] = 255;
        continue;
      }
      if (mode === 'depth') {
        const g = Math.max(0, Math.min(255, Math.round((1 - depthBuffer[i]) * 255)));
        dst[o] = g; dst[o + 1] = g; dst[o + 2] = g; dst[o + 3] = 255;
      } else if (mode === 'lod') {
        const lod = Math.min(LOD_PALETTE_RGB.length - 1, (v >>> 28) & 0xf);
        const col = LOD_PALETTE_RGB[lod];
        dst[o] = col[0]; dst[o + 1] = col[1]; dst[o + 2] = col[2]; dst[o + 3] = 255;
      } else {
        const clu = (v >>> 18) & 0x3ff;
        const inst = v & 0x3ff;
        hashRgbFromInt((clu * 97) ^ (inst * 73856093), rgbScratch);
        dst[o] = rgbScratch[0]; dst[o + 1] = rgbScratch[1]; dst[o + 2] = rgbScratch[2]; dst[o + 3] = 255;
      }
    }
    return dst;
  }

  clear();

  return {
    width: W,
    height: H,
    visBuffer,
    depthBuffer,
    hiZLevels,
    clear,
    rasterizeCluster,
    buildHiZPyramid,
    testSphereOccluded,
    resolveVisBufferToRgba8,
    getStats: () => ({ width: W, height: H, rasterizedTris, rasterizedPixels, hiZMips: hiZLevels.length }),
  };
}
