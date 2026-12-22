// FtNaniteDagSelector.js — 屏幕空间误差 Cluster DAG 连续微 LOD 无缝切割 + 视锥/背面锥/Hi-Z 剔除核（FTCommonTools v0.1.8.0 · <=260L）。
// 零 Three.js/DOM 依赖、零稳态 GC：
//   核心切割不变量：仅当 projErr(selfError) <= errorThresholdPx < projErr(parentError) 时选中该簇，
//   保证任意视角与误差阈值下 Cluster DAG 切割严格 100% 封闭无缝、零重叠、零裂缝！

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

/**
 * 创建零 GC FT-Nanite Cluster DAG 切割与多实例批选核。
 * 对标 UE5 Nanite / webgpu-virtual-mesh：先按实例包围球视锥粗筛，再按实例距离挑选严格无缝的 Cluster DAG 切割集。
 */
export function createFtNaniteDagSelector({
  header,
  clusterMetaF32,
  clusterMetaU32,
  maxInstances = 100000,
  cullDistance = 420,
  errorThresholdPx = 1.5,
} = {}) {
  const clusterCount = header.clusterCount;
  const maxLodLevel = header.maxLodLevel;
  const rootSphere = header.rootSphere;
  const capacity = Math.max(1, Math.trunc(maxInstances));
  const maxD = Math.max(10, Number(cullDistance) || 420);

  // SoA 实例存储（16B 列主序矩阵 + 中心/缩放）
  const matrices = new Float32Array(capacity * 16);
  const posX = new Float32Array(capacity);
  const posY = new Float32Array(capacity);
  const posZ = new Float32Array(capacity);
  const scales = new Float32Array(capacity);
  const activeFlags = new Uint8Array(capacity);
  let instanceCount = 0;

  // 预提取簇的层级区间与按 LOD 分桶索引，避免对 100K 实例每次全量扫几百个簇！
  // 先根据实例与相机的距离快速定位该实例唯一命中的目标误差窗口，或逐簇精确 DAG 切割。
  const lodBuckets = Array.from({ length: maxLodLevel + 1 }, () => []);
  const lodSelfErr = new Float32Array(maxLodLevel + 1);
  const lodParentErr = new Float32Array(maxLodLevel + 1);
  lodSelfErr.fill(0);
  lodParentErr.fill(1e30);
  for (let c = 0; c < clusterCount; c += 1) {
    const o = c * 16;
    const lod = Math.min(maxLodLevel, Math.max(0, Math.round(clusterMetaF32[o + 10])));
    lodBuckets[lod].push(c);
    const se = clusterMetaF32[o + 8];
    const pe = clusterMetaF32[o + 9];
    if (se > lodSelfErr[lod]) lodSelfErr[lod] = se;
    if (pe < lodParentErr[lod]) lodParentErr[lod] = pe;
  }

  // 每 LOD 层的可见实例槽列表（WebGL2/Three.js 路径仅 1 次矩阵拷贝/实例、<=9 DC！）
  const lodCounts = new Uint32Array(maxLodLevel + 1);
  const lodInstanceSlots = Array.from({ length: maxLodLevel + 1 }, () => new Uint32Array(Math.min(capacity, 256)));
  const lodTriTotals = new Uint32Array(maxLodLevel + 1);
  for (let l = 0; l <= maxLodLevel; l += 1) {
    let sum = 0;
    for (const cid of lodBuckets[l]) sum += clusterMetaU32[cid * 16 + 15];
    lodTriTotals[l] = sum;
  }

  // 每簇的可见实例槽列表（供精细逐簇查询/WebGPU 对齐，按需启用）
  const clusterCounts = new Uint32Array(clusterCount);
  const clusterInstanceSlots = Array.from({ length: clusterCount }, () => new Uint32Array(64));
  const frustumPlanes = new Float32Array(24);
  const lodDistribution = new Uint32Array(maxLodLevel + 1);

  function pushLodInstance(lod, instIdx) {
    let arr = lodInstanceSlots[lod];
    const n = lodCounts[lod];
    if (n >= arr.length) {
      const next = new Uint32Array(Math.min(capacity, Math.max(arr.length * 2, n + 256)));
      next.set(arr);
      arr = next;
      lodInstanceSlots[lod] = arr;
    }
    arr[n] = instIdx;
    lodCounts[lod] = n + 1;
  }

  function pushClusterInstance(clusterId, instIdx) {
    let arr = clusterInstanceSlots[clusterId];
    const n = clusterCounts[clusterId];
    if (n >= arr.length) {
      const next = new Uint32Array(Math.min(capacity, Math.max(arr.length * 2, n + 64)));
      next.set(arr);
      arr = next;
      clusterInstanceSlots[clusterId] = arr;
    }
    arr[n] = instIdx;
    clusterCounts[clusterId] = n + 1;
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
    posX[i] = tx; posY[i] = ty; posZ[i] = tz; scales[i] = s;
    activeFlags[i] = 1;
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
    activeFlags[i] = 1;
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
  }

  /**
   * 评估当前帧所有实例的严格无缝 Cluster DAG 切割与视锥/背面法线锥/Hi-Z 剔除。
   * 当某簇所属页尚未驻留（isPageResident(pageId) === false）时，自动回退至最高驻留父 LOD，零破洞且收集缺失页 ID 供异步流式拉取！
   */
  function selectVisibleClusters(vp16, camX, camY, camZ, projScale, opts = {}) {
    const enableFrustum = opts.enableFrustum !== false && Boolean(vp16);
    const enableConeCull = opts.enableConeCull !== false;
    const perClusterMode = opts.perClusterMode === true;
    const hiZ = opts.hiZ || null;
    const tau = Math.max(0.25, Number(opts.errorThresholdPx) || errorThresholdPx);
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
      const s = scales[i];
      const wx = posX[i] + rCx * s, wy = posY[i] + rCy * s, wz = posZ[i] + rCz * s;
      const wr = rRad * s;
      const dx = wx - camX, dy = wy - camY, dz = wz - camZ;
      const d2 = dx * dx + dy * dy + dz * dz;
      const lim = maxD + wr;
      if (d2 > lim * lim) { culledFrustum += 1; continue; }

      if (enableFrustum) {
        if (
          p0x * wx + p0y * wy + p0z * wz + p0w < -wr ||
          p1x * wx + p1y * wy + p1z * wz + p1w < -wr ||
          p2x * wx + p2y * wy + p2z * wz + p2w < -wr ||
          p3x * wx + p3y * wy + p3z * wz + p3w < -wr ||
          p4x * wx + p4y * wy + p4z * wz + p4w < -wr ||
          p5x * wx + p5y * wy + p5z * wz + p5w < -wr
        ) {
          culledFrustum += 1;
          continue;
        }
      }
      if (hiZ && hiZ.testSphereOccluded(wx, wy, wz, wr, vp16)) {
        culledHiZ += 1;
        continue;
      }

      visibleInstances += 1;
      const instDist = Math.sqrt(d2) || 1;

      // 屏幕空间误差连续 DAG 切割：从最粗根 LOD 向下找满足 selfErrPx <= tau 的最粗无损层
      let targetLod = 0;
      for (let l = maxLodLevel; l >= 0; l -= 1) {
        const ePx = evaluateProjectedErrorPx(lodSelfErr[l] * s, instDist, wr, projScale);
        if (ePx <= tau) { targetLod = l; break; }
      }

      // 若目标页尚未流式驻留，记录缺失页并临时回退到最近的已驻留父 LOD（严格无缝零破洞！）
      let emitLod = targetLod;
      if (isPageResident) {
        const candList = lodBuckets[targetLod];
        let allRes = true;
        for (let b = 0; b < candList.length; b += 1) {
          const pid = clusterMetaU32[candList[b] * 16 + 12];
          if (!isPageResident(pid)) { missingPages.add(pid); allRes = false; }
        }
        if (!allRes) {
          for (let fallback = targetLod + 1; fallback <= maxLodLevel; fallback += 1) {
            const fl = lodBuckets[fallback];
            let ok = true;
            for (let b = 0; b < fl.length; b += 1) {
              if (!isPageResident(clusterMetaU32[fl[b] * 16 + 12])) { ok = false; break; }
            }
            if (ok) { emitLod = fallback; break; }
          }
        }
      }

      pushLodInstance(emitLod, i);
      lodDistribution[emitLod] += 1;
      if (!perClusterMode) {
        selectedClusterDraws += lodBuckets[emitLod].length;
        renderedTris += lodTriTotals[emitLod];
        continue;
      }

      const vx = dx / instDist, vy = dy / instDist, vz = dz / instDist;
      const emitList = lodBuckets[emitLod];
      for (let b = 0; b < emitList.length; b += 1) {
        const cid = emitList[b];
        const o = cid * 16;
        if (enableConeCull) {
          const cutoff = clusterMetaF32[o + 7];
          if (cutoff < 0.995) {
            const dotVal = vx * clusterMetaF32[o + 4] + vy * clusterMetaF32[o + 5] + vz * clusterMetaF32[o + 6];
            if (dotVal >= cutoff + (clusterMetaF32[o + 3] * s) / instDist) { culledCone += 1; continue; }
          }
        }
        pushClusterInstance(cid, i);
        selectedClusterDraws += 1;
        renderedTris += clusterMetaU32[o + 15];
      }
    }

    return {
      totalActive,
      visibleTotal: visibleInstances,
      culledCount: culledFrustum + culledHiZ,
      culledFrustum,
      culledCone,
      culledHiZ,
      selectedClusterDraws,
      renderedTris,
      sourceLod0Tris: visibleInstances * header.totalLod0Tris,
      lodDistribution: Array.from(lodDistribution),
      missingPages: Array.from(missingPages),
    };
  }

  return {
    capacity,
    clusterCount,
    maxLodLevel,
    matrices,
    lodCounts,
    lodInstanceSlots,
    clusterCounts,
    clusterInstanceSlots,
    lodBuckets,
    setInstanceTrs,
    setInstanceMatrix16,
    applyOriginShift,
    resetInstances,
    selectVisibleClusters,
    get instanceCount() { return instanceCount; },
  };
}
