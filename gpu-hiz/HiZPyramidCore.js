// HiZPyramidCore.js — 跨平台纯数学保守 Hi-Z 深度金字塔与两阶段零闪帧遮挡追踪核（FTCommonTools/gpu-hiz v0.2.1.0 · <=240L）。
// 零 WebGL/WebGPU/DOM 依赖，与 WebGpuHiZPyramid.js WGSL Compute 2×2 max-depth 数学 100% 同源。

function clampScalar(v, lo, hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

/**
 * 将世界空间包围球保守投影到屏幕 UV 矩形 [minU, maxU] × [minV, maxV] 与最靠近相机的深度 minDepth01 ∈ [0,1]。
 * 使用球体包围盒 8 个世界顶点投影（保守、无透视畸变漏包，兼容正交与透视矩阵）。
 */
export function projectSphereToScreenBounds(worldCenter, worldRadius, viewProjMat16, isZeroToOneDepth = false) {
  const cx = worldCenter.x, cy = worldCenter.y, cz = worldCenter.z;
  const r = Math.max(0.001, worldRadius);
  const m = viewProjMat16;

  let minNdcX = Infinity, maxNdcX = -Infinity;
  let minNdcY = Infinity, maxNdcY = -Infinity;
  let minDepth01 = Infinity;
  let anyBehindNearPlane = false;

  for (let ix = -1; ix <= 1; ix += 2) {
    for (let iy = -1; iy <= 1; iy += 2) {
      for (let iz = -1; iz <= 1; iz += 2) {
        const px = cx + ix * r, py = cy + iy * r, pz = cz + iz * r;
        const clipX = m[0] * px + m[4] * py + m[8] * pz + m[12];
        const clipY = m[1] * px + m[5] * py + m[9] * pz + m[13];
        const clipZ = m[2] * px + m[6] * py + m[10] * pz + m[14];
        const clipW = m[3] * px + m[7] * py + m[11] * pz + m[15];
        if (clipW <= 1e-4) { anyBehindNearPlane = true; continue; }
        const invW = 1 / clipW;
        const ndcX = clipX * invW, ndcY = clipY * invW, ndcZ = clipZ * invW;
        const depth01 = isZeroToOneDepth ? ndcZ : ndcZ * 0.5 + 0.5;
        if (ndcX < minNdcX) minNdcX = ndcX;
        if (ndcX > maxNdcX) maxNdcX = ndcX;
        if (ndcY < minNdcY) minNdcY = ndcY;
        if (ndcY > maxNdcY) maxNdcY = ndcY;
        if (depth01 < minDepth01) minDepth01 = depth01;
      }
    }
  }

  if (anyBehindNearPlane || !Number.isFinite(minDepth01)) {
    return { valid: false, intersectsNearPlane: true, minU: 0, maxU: 1, minV: 0, maxV: 1, minDepth01: 0 };
  }
  return {
    valid: true,
    intersectsNearPlane: false,
    minU: clampScalar(minNdcX * 0.5 + 0.5, 0, 1),
    maxU: clampScalar(maxNdcX * 0.5 + 0.5, 0, 1),
    minV: clampScalar(minNdcY * 0.5 + 0.5, 0, 1),
    maxV: clampScalar(maxNdcY * 0.5 + 0.5, 0, 1),
    minDepth01: clampScalar(minDepth01, 0, 1),
  };
}

/** 创建 CPU/纯数学保守 Hi-Z 深度金字塔（供 Node 单测、WebGL2 软光栅遮挡器与 GPU 校验共用）。 */
export function createHiZOcclusionPyramid(width = 128, height = 64, options = {}) {
  const baseWidth = Math.max(2, Math.floor(width));
  const baseHeight = Math.max(2, Math.floor(height));
  const depthBias = Math.max(0, Number(options.depthBias ?? 0.0005));

  const mipLevels = [];
  let w = baseWidth, h = baseHeight;
  while (true) {
    const data = new Float32Array(w * h).fill(1.0);
    mipLevels.push({ width: w, height: h, data });
    if (w === 1 && h === 1) break;
    w = Math.max(1, Math.floor(w / 2));
    h = Math.max(1, Math.floor(h / 2));
  }

  let hasValidDepth = false;

  function clear(farDepth = 1.0) {
    for (const level of mipLevels) level.data.fill(farDepth);
    hasValidDepth = false;
  }

  function uploadBaseDepthAndBuild(depthFloat32) {
    const mip0 = mipLevels[0];
    if (!depthFloat32 || depthFloat32.length !== mip0.data.length) {
      throw new Error(`uploadBaseDepthAndBuild 长度不匹配：期望 ${mip0.data.length}，实测 ${depthFloat32?.length}`);
    }
    mip0.data.set(depthFloat32);
    buildMipChain();
  }

  function stampOccluderRectUv(minU, maxU, minV, maxV, occluderDepth01) {
    const mip0 = mipLevels[0];
    const x0 = Math.max(0, Math.floor(minU * mip0.width));
    const x1 = Math.min(mip0.width - 1, Math.ceil(maxU * mip0.width));
    const y0 = Math.max(0, Math.floor(minV * mip0.height));
    const y1 = Math.min(mip0.height - 1, Math.ceil(maxV * mip0.height));
    const d = clampScalar(occluderDepth01, 0, 1);
    for (let y = y0; y <= y1; y += 1) {
      const rowOffset = y * mip0.width;
      for (let x = x0; x <= x1; x += 1) {
        if (d < mip0.data[rowOffset + x]) mip0.data[rowOffset + x] = d;
      }
    }
    hasValidDepth = true;
  }

  function buildMipChain() {
    for (let levelIdx = 1; levelIdx < mipLevels.length; levelIdx += 1) {
      const src = mipLevels[levelIdx - 1];
      const dst = mipLevels[levelIdx];
      for (let y = 0; y < dst.height; y += 1) {
        const sy0 = Math.min(y * 2, src.height - 1);
        const sy1 = Math.min(y * 2 + 1, src.height - 1);
        for (let x = 0; x < dst.width; x += 1) {
          const sx0 = Math.min(x * 2, src.width - 1);
          const sx1 = Math.min(x * 2 + 1, src.width - 1);
          dst.data[y * dst.width + x] = Math.max(
            src.data[sy0 * src.width + sx0],
            src.data[sy0 * src.width + sx1],
            src.data[sy1 * src.width + sx0],
            src.data[sy1 * src.width + sx1]
          );
        }
      }
    }
    hasValidDepth = true;
  }

  function sampleMip(levelIdx, u, v) {
    const lvl = mipLevels[clampScalar(levelIdx, 0, mipLevels.length - 1)];
    const px = clampScalar(Math.floor(u * lvl.width), 0, lvl.width - 1);
    const py = clampScalar(Math.floor(v * lvl.height), 0, lvl.height - 1);
    return lvl.data[py * lvl.width + px];
  }

  function testSphereOccluded(worldCenter, worldRadius, viewProjMat16, isZeroToOneDepth = false) {
    if (!hasValidDepth) return { occluded: false, mipLevel: 0, sphereMinDepth: 0, hiZMaxDepth: 1 };
    const proj = projectSphereToScreenBounds(worldCenter, worldRadius, viewProjMat16, isZeroToOneDepth);
    if (!proj.valid || proj.intersectsNearPlane) return { occluded: false, mipLevel: 0, sphereMinDepth: 0, hiZMaxDepth: 1 };

    const maxSpan = Math.max(1, (proj.maxU - proj.minU) * baseWidth, (proj.maxV - proj.minV) * baseHeight);
    const mipLevel = clampScalar(Math.ceil(Math.log2(maxSpan)), 0, mipLevels.length - 1);
    const hiZMaxDepth = Math.max(
      sampleMip(mipLevel, proj.minU, proj.minV),
      sampleMip(mipLevel, proj.maxU, proj.minV),
      sampleMip(mipLevel, proj.minU, proj.maxV),
      sampleMip(mipLevel, proj.maxU, proj.maxV)
    );
    return {
      occluded: proj.minDepth01 > hiZMaxDepth + depthBias,
      mipLevel,
      sphereMinDepth: Number(proj.minDepth01.toFixed(6)),
      hiZMaxDepth: Number(hiZMaxDepth.toFixed(6)),
    };
  }

  return {
    baseWidth, baseHeight, mipLevelCount: mipLevels.length,
    getHasValidDepth: () => hasValidDepth,
    getMipLevel: (idx) => mipLevels[idx] || null,
    clear, uploadBaseDepthAndBuild, stampOccluderRectUv, buildMipChain, testSphereOccluded,
  };
}

/** 创建两阶段零闪帧遮挡剔除追踪器（Phase 1 记录被上帧遮挡候选，Phase 2 刷新 Hi-Z 后补画新露物体）。 */
export function createTwoPhaseOcclusionTracker() {
  let occludedCandidatesByBucket = {};
  let phase1OccludedCount = 0;
  let phase2RecoveredCount = 0;

  function beginPhase1() { occludedCandidatesByBucket = {}; phase1OccludedCount = 0; phase2RecoveredCount = 0; }
  function recordPhase1Occluded(bucketId, instanceIdx, meshletIdx) {
    if (!occludedCandidatesByBucket[bucketId]) occludedCandidatesByBucket[bucketId] = [];
    occludedCandidatesByBucket[bucketId].push(instanceIdx, meshletIdx);
    phase1OccludedCount += 1;
  }
  function getPhase1Candidates() { return occludedCandidatesByBucket; }
  function recordPhase2Recovered(count) { phase2RecoveredCount += count; }
  function getStats() {
    return { phase1OccludedCount, phase2RecoveredCount, netOccludedCount: Math.max(0, phase1OccludedCount - phase2RecoveredCount) };
  }

  return { beginPhase1, recordPhase1Occluded, getPhase1Candidates, recordPhase2Recovered, getStats };
}
