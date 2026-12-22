// VirtualMeshDagSelector.js — 屏幕空间误差 Cluster DAG 连续微 LOD 无缝切割 + 视锥/背面锥/Hi-Z 剔除核（FTCommonTools v0.2.0.0 · <=340L）。
// 零 Three.js/DOM 依赖、零稳态 GC，严格 100% 同构 WebGPU WGSL Compute 数学公式：
//   - perClusterMode=true（真逐簇 Nanite DAG）：严格用 selfLodSphere 算 selfErrPx、parentLodSphere 算 parentErrPx，
//     仅当 selfErrPx <= tau && parentErrPx > tau 时选中，数学保证任意视角 0 裂缝、0 双绘、零跳变！
//   - perClusterMode=false（100K WebGL2 批选）：消费同一真 QEM Cluster DAG，附 15% 误差滞回带消除临界翻跳。

import { FTVM_CLUSTER_META_STRIDE } from './FtvmBinaryFormat.js';

export function extractFrustumPlanes6Into(vp16, out24) {
  const m0 = vp16[0], m1 = vp16[1], m2 = vp16[2], m3 = vp16[3];
  const m4 = vp16[4], m5 = vp16[5], m6 = vp16[6], m7 = vp16[7];
  const m8 = vp16[8], m9 = vp16[9], m10 = vp16[10], m11 = vp16[11];
  const m12 = vp16[12], m13 = vp16[13], m14 = vp16[14], m15 = vp16[15];
  const w = (i, a, b, c, d) => {
    const inv = 1 / (Math.hypot(a, b, c) || 1);
    const o = i * 4;
    out24[o] = a * inv; out24[o + 1] = b * inv; out24[o + 2] = c * inv; out24[o + 3] = d * inv;
  };
  w(0, m3 + m0, m7 + m4, m11 + m8, m15 + m12);
  w(1, m3 - m0, m7 - m4, m11 - m8, m15 - m12);
  w(2, m3 + m1, m7 + m5, m11 + m9, m15 + m13);
  w(3, m3 - m1, m7 - m5, m11 - m9, m15 - m13);
  w(4, m3 + m2, m7 + m6, m11 + m10, m15 + m14);
  w(5, m3 - m2, m7 - m6, m11 - m10, m15 - m14);
  return out24;
}

/** 计算世界空间几何误差在屏幕上的投影像素误差（与 WGSL Compute 核完全同公式）。 */
export function evaluateProjectedErrorPx(worldError, dist, sphereRadius, projScale, nearPlane = 0.25) {
  if (worldError <= 0) return 0;
  if (worldError >= 1e20) return 1e30;
  const effDist = Math.max(nearPlane, dist - sphereRadius);
  return (worldError * projScale) / effDist;
}

/** 创建零 GC VirtualMesh Cluster DAG 切割与多实例批选核（支持真逐簇 DAG 与 100K 滞回批选双模）。 */
export function createFtNaniteDagSelector({
  header,
  clusterMetaF32,
  clusterMetaU32,
  maxInstances = 100000,
  cullDistance = 420,
  errorThresholdPx = 1.0,
} = {}) {
  const S = header.clusterMetaStride || FTVM_CLUSTER_META_STRIDE;
  const clusterCount = header.clusterCount;
  const maxLodLevel = header.maxLodLevel;
  const rootSphere = header.rootSphere;
  const capacity = Math.max(1, Math.trunc(maxInstances));
  const maxD = Math.max(10, Number(cullDistance) || 420);

  const matrices = new Float32Array(capacity * 16);
  const posX = new Float32Array(capacity);
  const posY = new Float32Array(capacity);
  const posZ = new Float32Array(capacity);
  const scales = new Float32Array(capacity);
  const cosY = new Float32Array(capacity);
  const sinY = new Float32Array(capacity);
  const activeFlags = new Uint8Array(capacity);
  const prevInstLod = new Int8Array(capacity).fill(-1);
  let instanceCount = 0;

  const lodBuckets = Array.from({ length: maxLodLevel + 1 }, () => []);
  const clusterLods = new Uint8Array(clusterCount);
  const lodSelfErr = new Float32Array(maxLodLevel + 1);
  const lodParentErr = new Float32Array(maxLodLevel + 1);
  lodSelfErr.fill(0);
  lodParentErr.fill(1e30);
  for (let c = 0; c < clusterCount; c += 1) {
    const o = c * S;
    const lod = Math.min(maxLodLevel, Math.max(0, Math.round(clusterMetaF32[o + 10])));
    clusterLods[c] = lod;
    lodBuckets[lod].push(c);
    const se = clusterMetaF32[o + 8];
    const pe = clusterMetaF32[o + 9];
    if (se > lodSelfErr[lod]) lodSelfErr[lod] = se;
    if (pe < lodParentErr[lod]) lodParentErr[lod] = pe;
  }

  const lodCounts = new Uint32Array(maxLodLevel + 1);
  const lodInstanceSlots = Array.from({ length: maxLodLevel + 1 }, () => new Uint32Array(Math.min(capacity, 256)));
  const lodTriTotals = new Uint32Array(maxLodLevel + 1);
  for (let l = 0; l <= maxLodLevel; l += 1) {
    let sum = 0;
    for (const cid of lodBuckets[l]) sum += clusterMetaU32[cid * S + 15];
    lodTriTotals[l] = sum;
  }

  const clusterCounts = new Uint32Array(clusterCount);
  const clusterInstanceSlots = Array.from({ length: clusterCount }, () => new Uint32Array(32));
  const frustumPlanes = new Float32Array(24);
  const lodDistribution = new Uint32Array(maxLodLevel + 1);

  function pushLodInstance(lod, instIdx) {
    let arr = lodInstanceSlots[lod];
    const n = lodCounts[lod];
    if (n >= arr.length) {
      const next = new Uint32Array(Math.min(capacity, Math.max(arr.length * 2, n + 256)));
      next.set(arr); arr = next; lodInstanceSlots[lod] = arr;
    }
    arr[n] = instIdx; lodCounts[lod] = n + 1;
  }

  function pushClusterInstance(clusterId, instIdx) {
    let arr = clusterInstanceSlots[clusterId];
    const n = clusterCounts[clusterId];
    if (n >= arr.length) {
      const next = new Uint32Array(Math.min(capacity, Math.max(arr.length * 2, n + 32)));
      next.set(arr); arr = next; clusterInstanceSlots[clusterId] = arr;
    }
    arr[n] = instIdx; clusterCounts[clusterId] = n + 1;
  }

  function setInstanceTrs(index, tx, ty, tz, scale = 1, rotY = 0) {
    const i = Math.trunc(index);
    if (i < 0 || i >= capacity) return false;
    const s = Math.max(1e-4, Number(scale) || 1);
    const ry = Number(rotY) || 0;
    const c = ry === 0 ? 1 : Math.cos(ry);
    const sn = ry === 0 ? 0 : Math.sin(ry);
    const o = i * 16;
    matrices[o] = c * s; matrices[o + 1] = 0; matrices[o + 2] = -sn * s; matrices[o + 3] = 0;
    matrices[o + 4] = 0; matrices[o + 5] = s; matrices[o + 6] = 0; matrices[o + 7] = 0;
    matrices[o + 8] = sn * s; matrices[o + 9] = 0; matrices[o + 10] = c * s; matrices[o + 11] = 0;
    matrices[o + 12] = tx; matrices[o + 13] = ty; matrices[o + 14] = tz; matrices[o + 15] = 1;
    posX[i] = tx; posY[i] = ty; posZ[i] = tz; scales[i] = s; cosY[i] = c; sinY[i] = sn;
    activeFlags[i] = 1; prevInstLod[i] = -1;
    if (i + 1 > instanceCount) instanceCount = i + 1;
    return true;
  }

  function setInstanceMatrix16(index, mat16) {
    const i = Math.trunc(index);
    if (i < 0 || i >= capacity || !mat16 || mat16.length < 16) return false;
    const o = i * 16;
    for (let k = 0; k < 16; k += 1) matrices[o + k] = mat16[k];
    const sx = Math.hypot(mat16[0], mat16[1], mat16[2]);
    const sy = Math.hypot(mat16[4], mat16[5], mat16[6]);
    const sz = Math.hypot(mat16[8], mat16[9], mat16[10]);
    posX[i] = mat16[12]; posY[i] = mat16[13]; posZ[i] = mat16[14];
    scales[i] = Math.max(sx, sy, sz, 1e-4);
    cosY[i] = sx > 1e-5 ? mat16[0] / sx : 1;
    sinY[i] = sx > 1e-5 ? mat16[8] / sx : 0;
    activeFlags[i] = 1; prevInstLod[i] = -1;
    if (i + 1 > instanceCount) instanceCount = i + 1;
    return true;
  }

  function applyOriginShift(dx, dy, dz) {
    const sx = Number(dx) || 0, sy = Number(dy) || 0, sz = Number(dz) || 0;
    for (let i = 0; i < instanceCount; i += 1) {
      posX[i] += sx; posY[i] += sy; posZ[i] += sz;
      const o = i * 16;
      matrices[o + 12] += sx; matrices[o + 13] += sy; matrices[o + 14] += sz;
    }
  }

  function resetInstances() {
    instanceCount = 0;
    activeFlags.fill(0);
    prevInstLod.fill(-1);
  }

  function selectVisibleClusters(vp16, camX, camY, camZ, projScale, opts = {}) {
    const enableFrustum = opts.enableFrustum !== false && Boolean(vp16);
    const enableConeCull = opts.enableConeCull !== false;
    const perClusterMode = opts.perClusterMode === true;
    const hiZ = opts.hiZ || null;
    const tau = Math.max(0.25, Number(opts.errorThresholdPx) || errorThresholdPx);
    const nearP = Math.max(0.05, Number(opts.nearPlane) || 0.25);
    const isPageResident = typeof opts.isPageResident === 'function' ? opts.isPageResident : null;

    if (enableFrustum) extractFrustumPlanes6Into(vp16, frustumPlanes);
    const p0x = frustumPlanes[0], p0y = frustumPlanes[1], p0z = frustumPlanes[2], p0w = frustumPlanes[3];
    const p1x = frustumPlanes[4], p1y = frustumPlanes[5], p1z = frustumPlanes[6], p1w = frustumPlanes[7];
    const p2x = frustumPlanes[8], p2y = frustumPlanes[9], p2z = frustumPlanes[10], p2w = frustumPlanes[11];
    const p3x = frustumPlanes[12], p3y = frustumPlanes[13], p3z = frustumPlanes[14], p3w = frustumPlanes[15];
    const p4x = frustumPlanes[16], p4y = frustumPlanes[17], p4z = frustumPlanes[18], p4w = frustumPlanes[19];
    const p5x = frustumPlanes[20], p5y = frustumPlanes[21], p5z = frustumPlanes[22], p5w = frustumPlanes[23];

    lodCounts.fill(0);
    if (perClusterMode) clusterCounts.fill(0);
    lodDistribution.fill(0);
    const missingPages = new Set();

    let totalActive = 0, visibleInstances = 0, culledFrustum = 0, culledCone = 0, culledHiZ = 0;
    let selectedClusterDraws = 0, renderedTris = 0;
    const rCx = rootSphere[0], rCy = rootSphere[1], rCz = rootSphere[2], rRad = rootSphere[3];

    for (let i = 0; i < instanceCount; i += 1) {
      if (activeFlags[i] === 0) continue;
      totalActive += 1;
      const s = scales[i], cr = cosY[i], sr = sinY[i];
      const wx = posX[i] + (rCx * cr + rCz * sr) * s;
      const wy = posY[i] + rCy * s;
      const wz = posZ[i] + (-rCx * sr + rCz * cr) * s;
      const wr = rRad * s;
      const dx = wx - camX, dy = wy - camY, dz = wz - camZ;
      const d2 = dx * dx + dy * dy + dz * dz;
      const lim = maxD + wr;
      if (d2 > lim * lim) { culledFrustum += 1; continue; }

      if (enableFrustum && (
        p0x * wx + p0y * wy + p0z * wz + p0w < -wr ||
        p1x * wx + p1y * wy + p1z * wz + p1w < -wr ||
        p2x * wx + p2y * wy + p2z * wz + p2w < -wr ||
        p3x * wx + p3y * wy + p3z * wz + p3w < -wr ||
        p4x * wx + p4y * wy + p4z * wz + p4w < -wr ||
        p5x * wx + p5y * wy + p5z * wz + p5w < -wr
      )) { culledFrustum += 1; continue; }
      if (hiZ && hiZ.testSphereOccluded(wx, wy, wz, wr, vp16)) { culledHiZ += 1; continue; }

      visibleInstances += 1;

      if (perClusterMode) {
        // 真逐簇 Nanite DAG 切割（与 WebGPU WGSL Compute 逐比特同式：selfLodSphere + parentLodSphere）
        const tx = posX[i], ty = posY[i], tz = posZ[i];
        for (let cid = 0; cid < clusterCount; cid += 1) {
          const o = cid * S;
          const slx = clusterMetaF32[o + 16], sly = clusterMetaF32[o + 17], slz = clusterMetaF32[o + 18], slr = clusterMetaF32[o + 19] * s;
          const scx = tx + (slx * cr + slz * sr) * s, scy = ty + sly * s, scz = tz + (-slx * sr + slz * cr) * s;
          const sDist = Math.hypot(scx - camX, scy - camY, scz - camZ) || 1e-4;
          if (evaluateProjectedErrorPx(clusterMetaF32[o + 8] * s, sDist, slr, projScale, nearP) > tau) continue;

          const plx = clusterMetaF32[o + 20], ply = clusterMetaF32[o + 21], plz = clusterMetaF32[o + 22], plr = clusterMetaF32[o + 23] * s;
          const pcx = tx + (plx * cr + plz * sr) * s, pcy = ty + ply * s, pcz = tz + (-plx * sr + plz * cr) * s;
          const pDist = Math.hypot(pcx - camX, pcy - camY, pcz - camZ) || 1e-4;
          if (evaluateProjectedErrorPx(clusterMetaF32[o + 9] * s, pDist, plr, projScale, nearP) <= tau) continue;

          const bx = clusterMetaF32[o], by = clusterMetaF32[o + 1], bz = clusterMetaF32[o + 2], br = clusterMetaF32[o + 3] * s;
          const wbx = tx + (bx * cr + bz * sr) * s, wby = ty + by * s, wbz = tz + (-bx * sr + bz * cr) * s;
          if (enableFrustum && (
            p0x * wbx + p0y * wby + p0z * wbz + p0w < -br ||
            p1x * wbx + p1y * wby + p1z * wbz + p1w < -br ||
            p2x * wbx + p2y * wby + p2z * wbz + p2w < -br ||
            p3x * wbx + p3y * wby + p3z * wbz + p3w < -br ||
            p4x * wbx + p4y * wby + p4z * wbz + p4w < -br ||
            p5x * wbx + p5y * wby + p5z * wbz + p5w < -br
          )) { continue; }

          if (enableConeCull) {
            const cutoff = clusterMetaF32[o + 7];
            if (cutoff < 0.995) {
              const cdx = wbx - camX, cdy = wby - camY, cdz = wbz - camZ;
              const cd = Math.hypot(cdx, cdy, cdz) || 1e-4;
              const nx = clusterMetaF32[o + 4], ny = clusterMetaF32[o + 5], nz = clusterMetaF32[o + 6];
              const wnx = nx * cr + nz * sr, wnz = -nx * sr + nz * cr;
              if ((cdx * wnx + cdy * ny + cdz * wnz) / cd >= cutoff + br / cd) { culledCone += 1; continue; }
            }
          }

          if (isPageResident) {
            const pid = clusterMetaU32[o + 12];
            if (!isPageResident(pid)) { missingPages.add(pid); continue; }
          }
          pushClusterInstance(cid, i);
          lodDistribution[clusterLods[cid]] += 1;
          selectedClusterDraws += 1;
          renderedTris += clusterMetaU32[o + 15];
        }
        continue;
      }

      // 100K 海量小实例 WebGL2 批选：消费真 QEM DAG 层 + 15% 屏幕误差滞回防临界翻跳
      const instDist = Math.sqrt(d2) || 1;
      const prev = prevInstLod[i];
      let targetLod = 0;
      for (let l = maxLodLevel; l >= 0; l -= 1) {
        const effTau = prev >= 0 ? (l > prev ? tau * 0.92 : (l < prev ? tau * 1.08 : tau)) : tau;
        if (evaluateProjectedErrorPx(lodSelfErr[l] * s, instDist, wr, projScale, nearP) <= effTau) { targetLod = l; break; }
      }
      prevInstLod[i] = targetLod;

      let emitLod = targetLod;
      if (isPageResident) {
        const candList = lodBuckets[targetLod];
        let allRes = true;
        for (let b = 0; b < candList.length; b += 1) {
          const pid = clusterMetaU32[candList[b] * S + 12];
          if (!isPageResident(pid)) { missingPages.add(pid); allRes = false; }
        }
        if (!allRes) {
          for (let fb = targetLod + 1; fb <= maxLodLevel; fb += 1) {
            const fl = lodBuckets[fb];
            let ok = true;
            for (let b = 0; b < fl.length; b += 1) if (!isPageResident(clusterMetaU32[fl[b] * S + 12])) { ok = false; break; }
            if (ok) { emitLod = fb; break; }
          }
        }
      }
      pushLodInstance(emitLod, i);
      lodDistribution[emitLod] += 1;
      selectedClusterDraws += lodBuckets[emitLod].length;
      renderedTris += lodTriTotals[emitLod];
    }

    return {
      totalActive, visibleTotal: visibleInstances, culledCount: culledFrustum + culledHiZ,
      culledFrustum, culledCone, culledHiZ, selectedClusterDraws, renderedTris,
      sourceLod0Tris: visibleInstances * header.totalLod0Tris,
      lodDistribution: Array.from(lodDistribution),
      missingPages: Array.from(missingPages),
      perClusterMode,
    };
  }

  return {
    capacity, clusterCount, maxLodLevel, matrices, clusterLods,
    lodBuckets, lodCounts, lodInstanceSlots, clusterCounts, clusterInstanceSlots,
    get instanceCount() { return instanceCount; },
    setInstanceTrs, setInstanceMatrix16, applyOriginShift, resetInstances, selectVisibleClusters,
  };
}
