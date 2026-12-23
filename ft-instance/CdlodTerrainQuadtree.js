// CdlodTerrainQuadtree.js — 零依赖 CDLOD 块实例化大世界地形四叉树调度器 + RG8 16-bit 高度图/配对法线图编码器（FTCommonTools/ft-instance v0.2.9.0 · <=245L）。
// 零 Three.js / 零 DOM / 零每帧 GC：
//   - 单份 8×8(81顶/128三角) 或 16×16(289顶/512三角) 单位 Patch 网格 + 16B/块实例属性 [originX, originZ, patchSize, morph]；
//   - 四叉树节点预计算精确 [minH, maxH] AABB 包围盒，杜绝高耸山崖视锥误剔；
//   - 连续 CDLOD 顶点 Morph 数学级消除 T-Junction 裂缝与 LOD 跳变，1 次 DrawCall 铺满 2km~8km 地形！

function hash2d(ix, iz, seed) {
  let h = (ix * 374761393 + iz * 668265263 + seed * 1442695041) | 0;
  h = ((h ^ (h >> 13)) * 1274126177) | 0;
  return ((h ^ (h >> 16)) >>> 0) / 4294967295;
}
function valueNoise2d(x, z, seed) {
  const ix = Math.floor(x), iz = Math.floor(z);
  const fx = x - ix, fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx), uz = fz * fz * (3 - 2 * fz);
  const a = hash2d(ix, iz, seed), b = hash2d(ix + 1, iz, seed);
  const c = hash2d(ix, iz + 1, seed), d = hash2d(ix + 1, iz + 1, seed);
  return (a + (b - a) * ux) + ((c + (d - c) * ux) - (a + (b - a) * ux)) * uz;
}

/** 生成写实废土峡谷/高台/河谷多频高度场（归一化 [0, 1]，供渲染与物理/寻路共享唯一真源）。 */
export function generateWastelandHeightfield(size = 512, seed = 2026) {
  const s = Math.max(32, Math.trunc(size));
  const out = new Float32Array(s * s);
  for (let z = 0; z < s; z += 1) {
    const vz = z / (s - 1);
    for (let x = 0; x < s; x += 1) {
      const vx = x / (s - 1);
      // 宏观山脊 + 阶梯峭壁台地 + 蜿蜒深切河谷 + 高频风蚀沙丘
      const n0 = valueNoise2d(vx * 4.5, vz * 4.5, seed);
      const n1 = valueNoise2d(vx * 9.5 + 13.7, vz * 9.5 - 7.3, seed + 17);
      const n2 = valueNoise2d(vx * 22.0 - 4.1, vz * 22.0 + 9.2, seed + 41);
      const n3 = valueNoise2d(vx * 54.0 + 3.3, vz * 54.0 + 1.9, seed + 79);
      const ridge = 1.0 - Math.abs(n0 * 2.0 - 1.0);
      const ridge2 = 1.0 - Math.abs(n1 * 2.0 - 1.0);
      const rawMesa = Math.min(1.0, Math.pow(ridge, 1.35) * 0.62 + Math.pow(ridge2, 1.6) * 0.34 + n2 * 0.14);
      // 锐利沉积岩台地阶梯（制造真实大峡谷陡崖坡度）
      const stepVal = rawMesa * 5.0;
      const stepIdx = Math.floor(stepVal);
      const stepFrac = stepVal - stepIdx;
      const smoothStep = stepFrac * stepFrac * (3.0 - 2.0 * stepFrac);
      const terraced = (stepIdx + Math.pow(smoothStep, 2.2)) / 5.0;
      // 蜿蜒主峡谷河道深切
      const canyonAxis = Math.sin(vx * Math.PI * 2.1 + n0 * 1.1) * 0.16 + 0.5;
      const distRiver = Math.abs(vz - canyonAxis);
      const riverCarve = Math.min(1.0, Math.max(0.0, (distRiver - 0.045) / 0.13));
      const carveCurve = riverCarve * riverCarve * (3.0 - 2.0 * riverCarve);
      const h = (terraced * 0.80 + n2 * 0.14 + n3 * 0.06) * (0.08 + 0.92 * carveCurve) + 0.02;
      out[z * s + x] = Math.max(0.0, Math.min(1.0, h));
    }
  }
  return out;
}

/** CPU/物理精确双线性采样高度场（与 GPU RG8 高度图严格同源）。 */
export function sampleHeightfieldBilinear(heightF32, size, worldSize, x, z, heightScale = 120) {
  const half = worldSize * 0.5;
  const u = Math.max(0, Math.min(1, (x + half) / worldSize));
  const v = Math.max(0, Math.min(1, (z + half) / worldSize));
  const fx = u * (size - 1), fz = v * (size - 1);
  const x0 = Math.min(size - 1, Math.floor(fx)), z0 = Math.min(size - 1, Math.floor(fz));
  const x1 = Math.min(size - 1, x0 + 1), z1 = Math.min(size - 1, z0 + 1);
  const tx = fx - x0, tz = fz - z0;
  const h00 = heightF32[z0 * size + x0], h10 = heightF32[z0 * size + x1];
  const h01 = heightF32[z1 * size + x0], h11 = heightF32[z1 * size + x1];
  const h = (h00 + (h10 - h00) * tx) * (1 - tz) + (h01 + (h11 - h01) * tx) * tz;
  return h * heightScale;
}

/**
 * 将 [0,1] 高度场编码为移动端 100% 兼容的 RG8 16-bit 高度图（精度 1/65535，零浮点纹理依赖）
 * 并同步烘焙配对世界空间法线 + 曲率 AO 图（RGBA8），让 VS 仅做 1-Tap 采样、PS 零差分支撑锐利地形光影！
 */
export function encodeHeightfieldToRg8AndNormalRgba(heightF32, size, heightScale = 120, worldSize = 2048) {
  const count = size * size;
  const heightRgba8 = new Uint8Array(count * 4);
  const normalAoRgba8 = new Uint8Array(count * 4);
  const cellW = worldSize / Math.max(1, size - 1);

  for (let z = 0; z < size; z += 1) {
    const zm = Math.max(0, z - 1), zp = Math.min(size - 1, z + 1);
    for (let x = 0; x < size; x += 1) {
      const xm = Math.max(0, x - 1), xp = Math.min(size - 1, x + 1);
      const idx = z * size + x;
      const h = Math.max(0, Math.min(1, heightF32[idx]));
      const q16 = Math.round(h * 65535);
      const o = idx * 4;
      heightRgba8[o] = (q16 >> 8) & 255;
      heightRgba8[o + 1] = q16 & 255;
      heightRgba8[o + 2] = 0;
      heightRgba8[o + 3] = 255;

      const hL = heightF32[z * size + xm] * heightScale;
      const hR = heightF32[z * size + xp] * heightScale;
      const hD = heightF32[zm * size + x] * heightScale;
      const hU = heightF32[zp * size + x] * heightScale;
      const dx = (hR - hL) / ((xp - xm) * cellW || 1);
      const dz = (hU - hD) / ((zp - zm) * cellW || 1);
      const nx = -dx, ny = 1.0, nz = -dz;
      const len = Math.hypot(nx, ny, nz) || 1;
      const avgNb = (hL + hR + hD + hU) * 0.25;
      const cavity = Math.max(0.42, Math.min(1.0, 0.86 + (h * heightScale - avgNb) * 0.08));
      normalAoRgba8[o] = Math.round(((nx / len) * 0.5 + 0.5) * 255);
      normalAoRgba8[o + 1] = Math.round(((ny / len) * 0.5 + 0.5) * 255);
      normalAoRgba8[o + 2] = Math.round(((nz / len) * 0.5 + 0.5) * 255);
      normalAoRgba8[o + 3] = Math.round(cavity * 255);
    }
  }
  return { heightRgba8, normalAoRgba8, size };
}

/** 构造单位 [0,1]×[0,1] CDLOD 实例化小块网格（默认 gridN=8 -> 81顶/128三角；可选 16 -> 289顶/512三角）。 */
export function buildCdlodPatchGeometryData(gridN = 8) {
  const n = Math.max(2, (Math.trunc(gridN) >> 1) << 1); // 严格偶数格，支持奇偶顶点无缝 Morph
  const vPerSide = n + 1;
  const positions = new Float32Array(vPerSide * vPerSide * 3);
  const indices = new Uint16Array(n * n * 6);
  let vp = 0;
  for (let z = 0; z <= n; z += 1) {
    for (let x = 0; x <= n; x += 1) {
      positions[vp++] = x / n;
      positions[vp++] = 0;
      positions[vp++] = z / n;
    }
  }
  let ip = 0;
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      const a = z * vPerSide + x, b = a + 1, c = a + vPerSide, d = c + 1;
      // 棋盘交替对角线消除地形条纹各向异性
      if (((x + z) & 1) === 0) { indices[ip++] = a; indices[ip++] = c; indices[ip++] = b; indices[ip++] = b; indices[ip++] = c; indices[ip++] = d; }
      else { indices[ip++] = a; indices[ip++] = c; indices[ip++] = d; indices[ip++] = a; indices[ip++] = d; indices[ip++] = b; }
    }
  }
  return { gridN: n, vertexCount: vPerSide * vPerSide, triCount: n * n * 2, positions, indices };
}

function extractFrustumPlanes6(vp16, out24) {
  const m = vp16;
  const rows = [
    [m[3] + m[0], m[7] + m[4], m[11] + m[8], m[15] + m[12]],
    [m[3] - m[0], m[7] - m[4], m[11] - m[8], m[15] - m[12]],
    [m[3] + m[1], m[7] + m[5], m[11] + m[9], m[15] + m[13]],
    [m[3] - m[1], m[7] - m[5], m[11] - m[9], m[15] - m[13]],
    [m[3] + m[2], m[7] + m[6], m[11] + m[10], m[15] + m[14]],
    [m[3] - m[2], m[7] - m[6], m[11] - m[10], m[15] - m[14]],
  ];
  for (let i = 0; i < 6; i += 1) {
    const r = rows[i], l = Math.hypot(r[0], r[1], r[2]) || 1;
    out24[i * 4] = r[0] / l; out24[i * 4 + 1] = r[1] / l; out24[i * 4 + 2] = r[2] / l; out24[i * 4 + 3] = r[3] / l;
  }
}

/** 创建零 GC CDLOD 四叉树块选择器（输出连续 Float32Array [originX, originZ, patchSize, morph] 供 1-DC 实例化渲染）。 */
export function createCdlodTerrainSelector({
  worldSize = 2048,
  minPatchSize = 16,
  maxLodLevels = 6,
  heightF32 = null,
  heightSize = 0,
  heightScale = 120,
  lodRangeMultiplier = 2.6,
  morphStartRatio = 0.68,
  maxPatches = 4096,
} = {}) {
  const levels = Math.max(2, Math.min(8, Math.trunc(maxLodLevels)));
  const topPatchSize = minPatchSize * (1 << (levels - 1));
  const rootCols = Math.max(1, Math.ceil(worldSize / topPatchSize));
  const halfWorld = worldSize * 0.5;

  // 预计算精细网格块 min/max 高度表，确保四叉树 AABB 视锥剔除严丝合缝不漏切高山
  const leafCols = Math.max(1, Math.ceil(worldSize / minPatchSize));
  const leafMinH = new Float32Array(leafCols * leafCols);
  const leafMaxH = new Float32Array(leafCols * leafCols).fill(heightScale);
  if (heightF32 && heightSize > 1) {
    for (let gz = 0; gz < leafCols; gz += 1) {
      const z0 = Math.floor((gz / leafCols) * (heightSize - 1));
      const z1 = Math.min(heightSize - 1, Math.ceil(((gz + 1) / leafCols) * (heightSize - 1)));
      for (let gx = 0; gx < leafCols; gx += 1) {
        const x0 = Math.floor((gx / leafCols) * (heightSize - 1));
        const x1 = Math.min(heightSize - 1, Math.ceil(((gx + 1) / leafCols) * (heightSize - 1)));
        let mn = Infinity, mx = -Infinity;
        for (let z = z0; z <= z1; z += 1) for (let x = x0; x <= x1; x += 1) {
          const hv = heightF32[z * heightSize + x] * heightScale;
          if (hv < mn) mn = hv; if (hv > mx) mx = hv;
        }
        const i = gz * leafCols + gx;
        leafMinH[i] = Number.isFinite(mn) ? mn : 0;
        leafMaxH[i] = Number.isFinite(mx) ? mx : heightScale;
      }
    }
  }

  const lodRanges = new Float32Array(levels);
  for (let l = 0; l < levels; l += 1) lodRanges[l] = minPatchSize * (1 << l) * lodRangeMultiplier;
  const patchData = new Float32Array(maxPatches * 4);
  const frustum = new Float32Array(24);
  const lodCounts = new Uint32Array(levels);
  let originShiftX = 0, originShiftZ = 0;

  function queryMinMaxH(x0, z0, size) {
    const gx0 = Math.max(0, Math.floor((x0 + halfWorld) / minPatchSize));
    const gz0 = Math.max(0, Math.floor((z0 + halfWorld) / minPatchSize));
    const gx1 = Math.min(leafCols - 1, Math.floor((x0 + size + halfWorld - 1e-3) / minPatchSize));
    const gz1 = Math.min(leafCols - 1, Math.floor((z0 + size + halfWorld - 1e-3) / minPatchSize));
    let mn = Infinity, mx = -Infinity;
    for (let gz = gz0; gz <= gz1; gz += 1) for (let gx = gx0; gx <= gx1; gx += 1) {
      const i = gz * leafCols + gx;
      if (leafMinH[i] < mn) mn = leafMinH[i];
      if (leafMaxH[i] > mx) mx = leafMaxH[i];
    }
    return [Number.isFinite(mn) ? mn : 0, Number.isFinite(mx) ? mx : heightScale];
  }

  function boxInFrustum(minX, minY, minZ, maxX, maxY, maxZ) {
    for (let p = 0; p < 6; p += 1) {
      const a = frustum[p * 4], b = frustum[p * 4 + 1], c = frustum[p * 4 + 2], d = frustum[p * 4 + 3];
      const px = a >= 0 ? maxX : minX, py = b >= 0 ? maxY : minY, pz = c >= 0 ? maxZ : minZ;
      if (a * px + b * py + c * pz + d < 0) return false;
    }
    return true;
  }

  function selectPatches(vp16, camX, camY, camZ) {
    extractFrustumPlanes6(vp16, frustum);
    lodCounts.fill(0);
    let patchCount = 0, culledNodes = 0;

    function visit(x0, z0, size, lod) {
      if (patchCount >= maxPatches) return;
      const wx0 = x0 + originShiftX, wz0 = z0 + originShiftZ;
      const [mnY, mxY] = queryMinMaxH(x0, z0, size);
      if (!boxInFrustum(wx0, mnY - 2, wz0, wx0 + size, mxY + 2, wz0 + size)) { culledNodes += 1; return; }
      const cx = Math.max(wx0, Math.min(camX, wx0 + size));
      const cy = Math.max(mnY, Math.min(camY, mxY));
      const cz = Math.max(wz0, Math.min(camZ, wz0 + size));
      const dist = Math.hypot(camX - cx, camY - cy, camZ - cz);
      const range = lodRanges[lod];
      if (lod > 0 && dist < lodRanges[lod - 1]) {
        const hs = size * 0.5;
        visit(x0, z0, hs, lod - 1);
        visit(x0 + hs, z0, hs, lod - 1);
        visit(x0, z0 + hs, hs, lod - 1);
        visit(x0 + hs, z0 + hs, hs, lod - 1);
        return;
      }
      const mStart = range * morphStartRatio;
      const morph = lod < levels - 1 ? Math.max(0, Math.min(1, (dist - mStart) / Math.max(1e-3, range - mStart))) : 0;
      const o = patchCount * 4;
      patchData[o] = wx0; patchData[o + 1] = wz0; patchData[o + 2] = size; patchData[o + 3] = morph;
      lodCounts[lod] += 1;
      patchCount += 1;
    }

    for (let rz = 0; rz < rootCols; rz += 1) {
      const z0 = -halfWorld + rz * topPatchSize;
      if (z0 >= halfWorld) break;
      for (let rx = 0; rx < rootCols; rx += 1) {
        const x0 = -halfWorld + rx * topPatchSize;
        if (x0 >= halfWorld) break;
        visit(x0, z0, topPatchSize, levels - 1);
      }
    }
    return { patchCount, culledNodes, patchData, lodCounts };
  }

  function applyOriginShift(dx, dz) { originShiftX += Number(dx) || 0; originShiftZ += Number(dz) || 0; }
  return { selectPatches, applyOriginShift, patchData, maxPatches, levels, worldSize, minPatchSize };
}
