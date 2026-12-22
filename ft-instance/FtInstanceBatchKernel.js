// FtInstanceBatchKernel.js — FTCommonTools 独立通用渲染组件：零 GC SoA 实例批裁剪核（FTCommonTools v0.1.7.0 · <=220L）。
// 零 Three.js/DOM 硬依赖、零跨模块 import、零稳态 GC：
//   1. 支持 100K+ 级实例的 16B 对齐 SoA 矩阵与世界包围球存储；
//   2. 确定性视锥 6 平面 + 距离 + 3 档 LOD 滞回裁剪；
//   3. 支持 ±100m 大世界浮点原点漂移与 O(1) 可见槽反查（供编辑器单实例拾取复用）。

function sanitizeNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 从列主序 4×4 ViewProjection 矩阵提取归一化视锥 6 平面（Gribb-Hartmann，24 floats，0 GC）。 */
export function extractFrustumPlanesInto(vp16, out24) {
  const m0 = vp16[0], m1 = vp16[1], m2 = vp16[2], m3 = vp16[3];
  const m4 = vp16[4], m5 = vp16[5], m6 = vp16[6], m7 = vp16[7];
  const m8 = vp16[8], m9 = vp16[9], m10 = vp16[10], m11 = vp16[11];
  const m12 = vp16[12], m13 = vp16[13], m14 = vp16[14], m15 = vp16[15];

  const writePlane = (idx, a, b, c, d) => {
    const inv = 1 / (Math.hypot(a, b, c) || 1);
    const o = idx * 4;
    out24[o] = a * inv; out24[o + 1] = b * inv; out24[o + 2] = c * inv; out24[o + 3] = d * inv;
  };
  writePlane(0, m3 + m0, m7 + m4, m11 + m8, m15 + m12); // Left
  writePlane(1, m3 - m0, m7 - m4, m11 - m8, m15 - m12); // Right
  writePlane(2, m3 + m1, m7 + m5, m11 + m9, m15 + m13); // Bottom
  writePlane(3, m3 - m1, m7 - m5, m11 - m9, m15 - m13); // Top
  writePlane(4, m3 + m2, m7 + m6, m11 + m10, m15 + m14); // Near
  writePlane(5, m3 - m2, m7 - m6, m11 - m10, m15 - m14); // Far
  return out24;
}

/**
 * 创建零 GC SoA 实例批裁剪核（FT-Instance 纯数据内核，可直接用于 100K+ 规模场景与 Worker）。
 */
export function createFtInstanceBatchKernel({
  maxInstances = 100000,
  lod0Distance = 45,
  lod1Distance = 120,
  cullDistance = 420,
  hysteresisRatio = 0.08,
} = {}) {
  const capacity = Math.max(1, Math.trunc(sanitizeNum(maxInstances, 100000)));
  const d0 = Math.max(1, sanitizeNum(lod0Distance, 45));
  const d1 = Math.max(d0 + 1, sanitizeNum(lod1Distance, 120));
  const dMax = Math.max(d1 + 1, sanitizeNum(cullDistance, 420));
  const hyst = Math.max(0, Math.min(0.25, sanitizeNum(hysteresisRatio, 0.08)));

  const matrices = new Float32Array(capacity * 16);
  const centersX = new Float32Array(capacity);
  const centersY = new Float32Array(capacity);
  const centersZ = new Float32Array(capacity);
  const radii = new Float32Array(capacity);
  const activeFlags = new Uint8Array(capacity);
  const lastLod = new Uint8Array(capacity); // 0,1,2,255(culled)
  lastLod.fill(255);

  const visibleIndicesLod0 = new Uint32Array(capacity);
  const visibleIndicesLod1 = new Uint32Array(capacity);
  const visibleIndicesLod2 = new Uint32Array(capacity);
  const frustumPlanes = new Float32Array(24);
  const resultScratch = {
    totalActive: 0,
    visibleTotal: 0,
    culledCount: 0,
    lodCounts: [0, 0, 0],
    cullRatio: 0,
    lodLists: [visibleIndicesLod0, visibleIndicesLod1, visibleIndicesLod2],
  };

  let count = 0;

  function setInstanceTrs(index, tx, ty, tz, scale = 1, boundRadius = 1) {
    const i = Math.trunc(index);
    if (i < 0 || i >= capacity) return false;
    const s = Math.max(1e-4, sanitizeNum(scale, 1));
    const o = i * 16;
    matrices[o] = s; matrices[o + 1] = 0; matrices[o + 2] = 0; matrices[o + 3] = 0;
    matrices[o + 4] = 0; matrices[o + 5] = s; matrices[o + 6] = 0; matrices[o + 7] = 0;
    matrices[o + 8] = 0; matrices[o + 9] = 0; matrices[o + 10] = s; matrices[o + 11] = 0;
    matrices[o + 12] = tx; matrices[o + 13] = ty; matrices[o + 14] = tz; matrices[o + 15] = 1;
    centersX[i] = tx; centersY[i] = ty; centersZ[i] = tz;
    radii[i] = Math.max(0.01, sanitizeNum(boundRadius, 1) * s);
    activeFlags[i] = 1;
    if (i + 1 > count) count = i + 1;
    return true;
  }

  function setInstanceMatrix16(index, mat16, boundRadius = 1) {
    const i = Math.trunc(index);
    if (i < 0 || i >= capacity || !mat16 || mat16.length < 16) return false;
    const o = i * 16;
    for (let k = 0; k < 16; k += 1) matrices[o + k] = mat16[k];
    const sx = Math.hypot(mat16[0], mat16[1], mat16[2]);
    const sy = Math.hypot(mat16[4], mat16[5], mat16[6]);
    const sz = Math.hypot(mat16[8], mat16[9], mat16[10]);
    const maxS = Math.max(sx, sy, sz, 1e-4);
    centersX[i] = mat16[12]; centersY[i] = mat16[13]; centersZ[i] = mat16[14];
    radii[i] = Math.max(0.01, sanitizeNum(boundRadius, 1) * maxS);
    activeFlags[i] = 1;
    if (i + 1 > count) count = i + 1;
    return true;
  }

  function setInstanceVisible(index, visible) {
    const i = Math.trunc(index);
    if (i < 0 || i >= capacity) return false;
    activeFlags[i] = visible ? 1 : 0;
    return true;
  }

  function applyOriginShift(dx, dy, dz) {
    const sx = sanitizeNum(dx, 0), sy = sanitizeNum(dy, 0), sz = sanitizeNum(dz, 0);
    for (let i = 0; i < count; i += 1) {
      centersX[i] += sx; centersY[i] += sy; centersZ[i] += sz;
      const o = i * 16;
      matrices[o + 12] += sx; matrices[o + 13] += sy; matrices[o + 14] += sz;
    }
  }

  function cull(vp16, camX, camY, camZ, { enableFrustum = true, singleBucket = false } = {}) {
    if (enableFrustum && vp16) extractFrustumPlanesInto(vp16, frustumPlanes);
    const p0x = frustumPlanes[0], p0y = frustumPlanes[1], p0z = frustumPlanes[2], p0w = frustumPlanes[3];
    const p1x = frustumPlanes[4], p1y = frustumPlanes[5], p1z = frustumPlanes[6], p1w = frustumPlanes[7];
    const p2x = frustumPlanes[8], p2y = frustumPlanes[9], p2z = frustumPlanes[10], p2w = frustumPlanes[11];
    const p3x = frustumPlanes[12], p3y = frustumPlanes[13], p3z = frustumPlanes[14], p3w = frustumPlanes[15];
    const p4x = frustumPlanes[16], p4y = frustumPlanes[17], p4z = frustumPlanes[18], p4w = frustumPlanes[19];
    const p5x = frustumPlanes[20], p5y = frustumPlanes[21], p5z = frustumPlanes[22], p5w = frustumPlanes[23];

    let totalActive = 0, c0 = 0, c1 = 0, c2 = 0;
    const d0Up = d0 * (1 + hyst), d0Dn = d0 * (1 - hyst);
    const d1Up = d1 * (1 + hyst), d1Dn = d1 * (1 - hyst);

    for (let i = 0; i < count; i += 1) {
      if (activeFlags[i] === 0) continue;
      totalActive += 1;
      const x = centersX[i], y = centersY[i], z = centersZ[i], r = radii[i];
      const dx = x - camX, dy = y - camY, dz = z - camZ;
      const distSq = dx * dx + dy * dy + dz * dz;
      const maxD = dMax + r;
      if (distSq > maxD * maxD) { lastLod[i] = 255; continue; }

      if (enableFrustum && vp16) {
        if (p0x * x + p0y * y + p0z * z + p0w < -r) { lastLod[i] = 255; continue; }
        if (p1x * x + p1y * y + p1z * z + p1w < -r) { lastLod[i] = 255; continue; }
        if (p2x * x + p2y * y + p2z * z + p2w < -r) { lastLod[i] = 255; continue; }
        if (p3x * x + p3y * y + p3z * z + p3w < -r) { lastLod[i] = 255; continue; }
        if (p4x * x + p4y * y + p4z * z + p4w < -r) { lastLod[i] = 255; continue; }
        if (p5x * x + p5y * y + p5z * z + p5w < -r) { lastLod[i] = 255; continue; }
      }

      if (singleBucket) {
        lastLod[i] = 0;
        visibleIndicesLod0[c0++] = i;
        continue;
      }

      const dist = Math.sqrt(distSq);
      const prev = lastLod[i];
      let lod = 2;
      if (prev === 0) lod = dist <= d0Up ? 0 : dist <= d1Up ? 1 : 2;
      else if (prev === 1) lod = dist <= d0Dn ? 0 : dist <= d1Up ? 1 : 2;
      else lod = dist <= d0Dn ? 0 : dist <= d1Dn ? 1 : 2;
      lastLod[i] = lod;
      if (lod === 0) visibleIndicesLod0[c0++] = i;
      else if (lod === 1) visibleIndicesLod1[c1++] = i;
      else visibleIndicesLod2[c2++] = i;
    }

    const vis = c0 + c1 + c2;
    resultScratch.totalActive = totalActive;
    resultScratch.visibleTotal = vis;
    resultScratch.culledCount = Math.max(0, totalActive - vis);
    resultScratch.lodCounts[0] = c0; resultScratch.lodCounts[1] = c1; resultScratch.lodCounts[2] = c2;
    resultScratch.cullRatio = totalActive > 0 ? Number(((totalActive - vis) / totalActive).toFixed(4)) : 0;
    return resultScratch;
  }

  return {
    capacity,
    matrices,
    centersX,
    centersY,
    centersZ,
    radii,
    setInstanceTrs,
    setInstanceMatrix16,
    setInstanceVisible,
    applyOriginShift,
    cull,
    get count() { return count; },
    setCount(n) { count = Math.max(0, Math.min(capacity, Math.trunc(sanitizeNum(n, 0)))); },
    reset() { count = 0; activeFlags.fill(0); lastLod.fill(255); },
  };
}
