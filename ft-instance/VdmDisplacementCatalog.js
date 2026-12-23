// VdmDisplacementCatalog.js — 单基础球 Mesh + VS 矢量置换图(VDM) 8 类造型 Texture2DArray 烘焙器 + 膨胀包围球零 GC 视锥批裁剪（FTCommonTools/ft-instance v0.2.9.0 · <=240L）。
// 零 Three.js / 零 DOM：1 次 DrawCall 即可用统一基础球渲染上万块轮廓与材质完全不同的峡谷岩、玄武岩柱、悬挑蘑菇岩、灌木丛与树冠！

/** 构造统一低面基础球（默认 segs=12, rings=8 -> 117顶/192三角，极度契合 WebGL2/移动端 VS 置换缓存）。 */
export function buildBaseDisplacementSphere(segs = 12, rings = 8) {
  const sx = Math.max(6, Math.trunc(segs)), sy = Math.max(4, Math.trunc(rings));
  const vCount = (sx + 1) * (sy + 1);
  const positions = new Float32Array(vCount * 3);
  const uvs = new Float32Array(vCount * 2);
  const indices = new Uint16Array(sx * sy * 6);
  let vp = 0, up = 0;
  for (let y = 0; y <= sy; y += 1) {
    const v = y / sy, phi = v * Math.PI;
    const sp = Math.sin(phi), cp = Math.cos(phi);
    for (let x = 0; x <= sx; x += 1) {
      const u = x / sx, th = u * Math.PI * 2;
      positions[vp++] = -Math.cos(th) * sp;
      positions[vp++] = cp;
      positions[vp++] = Math.sin(th) * sp;
      uvs[up++] = u; uvs[up++] = v;
    }
  }
  let ip = 0;
  const stride = sx + 1;
  for (let y = 0; y < sy; y += 1) {
    for (let x = 0; x < sx; x += 1) {
      const a = y * stride + x, b = a + 1, c = a + stride, d = c + 1;
      indices[ip++] = a; indices[ip++] = c; indices[ip++] = b;
      indices[ip++] = b; indices[ip++] = c; indices[ip++] = d;
    }
  }
  return { vertexCount: vCount, triCount: sx * sy * 2, positions, uvs, indices };
}

/** 8 类有机自然物矢量置换场（输入单位球面方向 (nx,ny,nz)，输出 3D 矢量位移 [dx,dy,dz] + AO 凹度）。 */
function evalVdmArchetype(layer, nx, ny, nz) {
  const ang = Math.atan2(nz, nx);
  const rHoriz = Math.hypot(nx, nz);
  if (layer === 0) {
    // 0: 层状砂岩巨石（清晰沉积层阶 + 顶部削平）
    const strata = Math.sin(ny * 14.0 + Math.cos(ang * 3.0) * 0.6) * 0.14;
    const crag = Math.sin(nx * 5.2 + nz * 4.1) * 0.18 + Math.cos(nx * 9.0 - nz * 7.5) * 0.08;
    const flatTop = ny > 0.55 ? -(ny - 0.55) * 0.65 : 0;
    const d = strata + crag;
    return [nx * d, ny * d + flatTop, nz * d, Math.max(0.45, Math.min(1.0, 0.78 + d * 0.8))];
  }
  if (layer === 1) {
    // 1: 尖锐玄武岩棱柱（6 棱折面 + 纵裂纹）
    const facet = Math.cos(ang * 6.0) * 0.24 + Math.cos(ang * 12.0 + ny * 3.0) * 0.08;
    const spire = (ny > 0 ? ny * 0.55 : ny * 0.25);
    const d = facet * rHoriz;
    return [nx * d, spire + Math.sin(ang * 3.0) * 0.08, nz * d, Math.max(0.42, Math.min(1.0, 0.75 + facet * 0.6))];
  }
  if (layer === 2) {
    // 2: 真 3D 悬挑蘑菇风蚀岩（标量置换做不出的底部收腰 + 顶部反扣伞盖！）
    const waist = ny > -0.3 && ny < 0.25 ? -0.42 * (1.0 - Math.abs(ny + 0.02) / 0.28) : 0;
    const cap = ny >= 0.22 ? 0.52 * Math.sin(Math.min(1.0, (ny - 0.22) / 0.55) * Math.PI) : 0;
    const ripple = Math.sin(ang * 7.0 + ny * 6.0) * 0.08;
    const radial = waist + cap + ripple;
    const flatY = ny > 0.68 ? -(ny - 0.68) * 0.75 : 0;
    return [nx * radial, flatY + (ny > 0.2 ? 0.15 : 0), nz * radial, Math.max(0.38, Math.min(1.0, 0.72 + radial * 0.5))];
  }
  if (layer === 3) {
    // 3: 风蚀斜脊悬崖岩（侧向拉伸切风脊）
    const shearX = ny * 0.42 + Math.sin(ny * 8.0) * 0.10;
    const ridge = Math.abs(Math.sin(ang * 2.0 + 0.4)) * 0.26 - 0.10;
    return [nx * ridge + shearX, ny * 0.18, nz * ridge * 0.65, Math.max(0.45, Math.min(1.0, 0.78 + ridge * 0.6))];
  }
  if (layer === 4) {
    // 4: 荒漠灌木丛团（多瓣簇状膨出）
    const lobes = Math.sin(nx * 7.5) * Math.cos(nz * 7.5) * 0.28 + Math.sin(ny * 9.0 + ang * 5.0) * 0.16;
    const squashY = ny > 0 ? -ny * 0.18 : -ny * 0.35;
    return [nx * lobes, ny * lobes + squashY, nz * lobes, Math.max(0.38, Math.min(1.0, 0.70 + lobes * 0.9))];
  }
  if (layer === 5) {
    // 5: 蓬松阔叶树冠团（高耸顶冠 + 底部收拢）
    const puff = Math.cos(nx * 6.0 + ny * 4.0) * 0.22 + Math.sin(nz * 8.0 - ny * 5.0) * 0.18;
    const crown = ny > -0.1 ? 0.22 * rHoriz : -0.30 * rHoriz;
    return [nx * (puff + crown), ny * puff + 0.18, nz * (puff + crown), Math.max(0.40, Math.min(1.0, 0.74 + puff * 0.8))];
  }
  if (layer === 6) {
    // 6: 扭曲风干古木桩/残根（螺旋扭转柱）
    const twist = Math.sin(ang * 4.0 + ny * 7.5) * 0.24;
    const flare = ny < -0.25 ? (-0.25 - ny) * 0.65 : -0.18;
    const radial = (twist + flare) * rHoriz;
    return [nx * radial, ny * 0.48, nz * radial, Math.max(0.42, Math.min(1.0, 0.72 + twist * 0.7))];
  }
  // 7: 陨石/黑曜石碎岩（单位球面真实深凹坑 + 锐利晶面棱角）
  const crater1 = Math.max(0, 0.48 - Math.hypot(nx - 0.71, ny - 0.56, nz - 0.42)) * 0.85;
  const crater2 = Math.max(0, 0.44 - Math.hypot(nx + 0.77, ny - 0.14, nz + 0.62)) * 0.80;
  const crag = Math.sin(nx * 6.5) * Math.cos(nz * 6.5) * 0.18 + Math.cos(ny * 8.0 + ang * 3.0) * 0.10;
  const d = crag - crater1 - crater2;
  return [nx * d, ny * d, nz * d, Math.max(0.35, Math.min(1.0, 0.80 + d * 1.1))];
}

/**
 * 烘焙 8 层成对 Texture2DArray：
 *  1. `vdmRgba8`（RGB = 3D 矢量置换 [-1,1] 映射 [0,255]，A = 凹度 AO）；
 *  2. `normalRoughRgba8`（RGB = 精确置换后对象空间法线，A = 粗糙度）— 彻底杜绝 VS 置换后法线穿帮！
 */
export function bakeProceduralVdmArray({ layers = 8, size = 64 } = {}) {
  const L = Math.max(1, Math.min(16, Math.trunc(layers)));
  const S = Math.max(16, Math.trunc(size));
  const vdmRgba8 = new Uint8Array(L * S * S * 4);
  const normalRoughRgba8 = new Uint8Array(L * S * S * 4);
  const posGrid = new Float32Array(S * S * 3);
  const layerMaxDisp = new Float32Array(L);
  const layerRough = [0.84, 0.72, 0.86, 0.82, 0.90, 0.88, 0.85, 0.46];

  for (let l = 0; l < L; l += 1) {
    let maxD = 0;
    const baseOff = l * S * S * 4;
    for (let y = 0; y < S; y += 1) {
      const phi = ((y + 0.5) / S) * Math.PI;
      const sp = Math.sin(phi), cp = Math.cos(phi);
      for (let x = 0; x < S; x += 1) {
        const th = ((x + 0.5) / S) * Math.PI * 2;
        const nx = -Math.cos(th) * sp, ny = cp, nz = Math.sin(th) * sp;
        const [dx, dy, dz, ao] = evalVdmArchetype(l % 8, nx, ny, nz);
        const dl = Math.hypot(dx, dy, dz);
        if (dl > maxD) maxD = dl;
        const pIdx = (y * S + x) * 3;
        posGrid[pIdx] = nx + dx; posGrid[pIdx + 1] = ny + dy; posGrid[pIdx + 2] = nz + dz;
        const o = baseOff + (y * S + x) * 4;
        vdmRgba8[o] = Math.round(Math.max(0, Math.min(1, dx * 0.5 + 0.5)) * 255);
        vdmRgba8[o + 1] = Math.round(Math.max(0, Math.min(1, dy * 0.5 + 0.5)) * 255);
        vdmRgba8[o + 2] = Math.round(Math.max(0, Math.min(1, dz * 0.5 + 0.5)) * 255);
        vdmRgba8[o + 3] = Math.round(Math.max(0, Math.min(1, ao)) * 255);
      }
    }
    layerMaxDisp[l] = maxD;
    // 基于置换后真实 3D 曲面做中心差分求精确对象空间法线
    const rough = layerRough[l % layerRough.length];
    for (let y = 0; y < S; y += 1) {
      const ym = Math.max(0, y - 1), yp = Math.min(S - 1, y + 1);
      for (let x = 0; x < S; x += 1) {
        const xm = (x - 1 + S) % S, xp = (x + 1) % S;
        const iL = (y * S + xm) * 3, iR = (y * S + xp) * 3;
        const iU = (ym * S + x) * 3, iD = (yp * S + x) * 3;
        const tx = posGrid[iR] - posGrid[iL], ty = posGrid[iR + 1] - posGrid[iL + 1], tz = posGrid[iR + 2] - posGrid[iL + 2];
        const bx = posGrid[iD] - posGrid[iU], by = posGrid[iD + 1] - posGrid[iU + 1], bz = posGrid[iD + 2] - posGrid[iU + 2];
        let fnx = by * tz - bz * ty, fny = bz * tx - bx * tz, fnz = bx * ty - by * tx;
        let fl = Math.hypot(fnx, fny, fnz);
        const iC = (y * S + x) * 3;
        if (fl < 1e-6) { fnx = posGrid[iC]; fny = posGrid[iC + 1]; fnz = posGrid[iC + 2]; fl = Math.hypot(fnx, fny, fnz) || 1; }
        if (fnx * posGrid[iC] + fny * posGrid[iC + 1] + fnz * posGrid[iC + 2] < 0) { fnx = -fnx; fny = -fny; fnz = -fnz; }
        const o = baseOff + (y * S + x) * 4;
        normalRoughRgba8[o] = Math.round(((fnx / fl) * 0.5 + 0.5) * 255);
        normalRoughRgba8[o + 1] = Math.round(((fny / fl) * 0.5 + 0.5) * 255);
        normalRoughRgba8[o + 2] = Math.round(((fnz / fl) * 0.5 + 0.5) * 255);
        normalRoughRgba8[o + 3] = Math.round(rough * 255);
      }
    }
  }
  return { layers: L, size: S, vdmRgba8, normalRoughRgba8, layerMaxDisp };
}

/** 创建零 GC VDM 自然物实例化批裁剪器（自动膨胀包围球 = maxScale * (1 + dispAmp)，防边缘闪灭，输出 3 组紧凑实例属性供 1-DC 渲染）。 */
export function createVdmInstanceCuller({ maxInstances = 65536, maxDrawDistance = 1400 } = {}) {
  const cap = Math.max(16, Math.trunc(maxInstances));
  const posRot = new Float32Array(cap * 4);    // [x, y, z, rotY]
  const scaleDisp = new Float32Array(cap * 4); // [sx, sy, sz, dispAmp]
  const metaTint = new Float32Array(cap * 4);  // [layerIdx, tintR, tintG, tintB]
  const cullRadius = new Float32Array(cap);

  const outPosRot = new Float32Array(cap * 4);
  const outScaleDisp = new Float32Array(cap * 4);
  const outMetaTint = new Float32Array(cap * 4);
  const frustum = new Float32Array(24);
  let count = 0;

  function setInstances(list) {
    count = Math.min(cap, list.length);
    for (let i = 0; i < count; i += 1) {
      const it = list[i], o = i * 4;
      const sx = Number(it.sx ?? it.scale ?? 1), sy = Number(it.sy ?? it.scale ?? 1), sz = Number(it.sz ?? it.scale ?? 1);
      const disp = Math.max(0, Math.min(1.5, Number(it.dispAmp ?? 0.95)));
      posRot[o] = Number(it.x) || 0; posRot[o + 1] = Number(it.y) || 0; posRot[o + 2] = Number(it.z) || 0; posRot[o + 3] = Number(it.rotY) || 0;
      scaleDisp[o] = sx; scaleDisp[o + 1] = sy; scaleDisp[o + 2] = sz; scaleDisp[o + 3] = disp;
      metaTint[o] = Math.trunc(Number(it.layerIdx) || 0);
      metaTint[o + 1] = Number(it.tintR ?? 0.85); metaTint[o + 2] = Number(it.tintG ?? 0.78); metaTint[o + 3] = Number(it.tintB ?? 0.66);
      // 严守坑位 #3：包围球半径显式叠加 VS 最大置换余量，杜绝屏幕边缘提前误剔！
      cullRadius[i] = Math.max(sx, sy, sz) * (1.05 + disp * 0.95);
    }
  }

  function applyOriginShift(dx, dy, dz) {
    const sx = Number(dx) || 0, sy = Number(dy) || 0, sz = Number(dz) || 0;
    for (let i = 0; i < count; i += 1) { const o = i * 4; posRot[o] += sx; posRot[o + 1] += sy; posRot[o + 2] += sz; }
  }

  function cull(vp16, camX, camY, camZ, maxDist = maxDrawDistance) {
    const m = vp16;
    const rows = [
      [m[3] + m[0], m[7] + m[4], m[11] + m[8], m[15] + m[12]], [m[3] - m[0], m[7] - m[4], m[11] - m[8], m[15] - m[12]],
      [m[3] + m[1], m[7] + m[5], m[11] + m[9], m[15] + m[13]], [m[3] - m[1], m[7] - m[5], m[11] - m[9], m[15] - m[13]],
      [m[3] + m[2], m[7] + m[6], m[11] + m[10], m[15] + m[14]], [m[3] - m[2], m[7] - m[6], m[11] - m[10], m[15] - m[14]],
    ];
    for (let i = 0; i < 6; i += 1) {
      const r = rows[i], l = Math.hypot(r[0], r[1], r[2]) || 1;
      frustum[i * 4] = r[0] / l; frustum[i * 4 + 1] = r[1] / l; frustum[i * 4 + 2] = r[2] / l; frustum[i * 4 + 3] = r[3] / l;
    }
    let vis = 0;
    const maxD2 = maxDist * maxDist;
    for (let i = 0; i < count; i += 1) {
      const o = i * 4, x = posRot[o], y = posRot[o + 1], z = posRot[o + 2], rad = cullRadius[i];
      const dx = x - camX, dy = y - camY, dz = z - camZ;
      if (dx * dx + dy * dy + dz * dz > maxD2) continue;
      let ok = true;
      for (let p = 0; p < 6; p += 1) {
        if (frustum[p * 4] * x + frustum[p * 4 + 1] * y + frustum[p * 4 + 2] * z + frustum[p * 4 + 3] < -rad) { ok = false; break; }
      }
      if (!ok) continue;
      const dst = vis * 4;
      outPosRot[dst] = x; outPosRot[dst + 1] = y; outPosRot[dst + 2] = z; outPosRot[dst + 3] = posRot[o + 3];
      outScaleDisp[dst] = scaleDisp[o]; outScaleDisp[dst + 1] = scaleDisp[o + 1]; outScaleDisp[dst + 2] = scaleDisp[o + 2]; outScaleDisp[dst + 3] = scaleDisp[o + 3];
      outMetaTint[dst] = metaTint[o]; outMetaTint[dst + 1] = metaTint[o + 1]; outMetaTint[dst + 2] = metaTint[o + 2]; outMetaTint[dst + 3] = metaTint[o + 3];
      vis += 1;
    }
    return { visibleCount: vis, totalCount: count, outPosRot, outScaleDisp, outMetaTint };
  }

  return { setInstances, applyOriginShift, cull, get count() { return count; }, outPosRot, outScaleDisp, outMetaTint };
}
