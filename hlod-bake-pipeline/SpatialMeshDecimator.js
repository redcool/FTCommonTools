// SpatialMeshDecimator.js — 确定性空间体素顶点聚类减面、大面优先三角形裁剪、包围体与平滑法线重算纯计算单元。
// 遵循 SPEC-ENG-KISS-001 规范：零外部依赖、零 DOM 依赖、零反向导入调度器、无隐式全局可变状态。

/**
 * 计算合并顶点数组的紧密 AABB 与包围球。
 * @param {Float32Array} positions - 顶点位置数组。
 * @returns {{ aabb: { min: number[], max: number[] }, boundingSphere: { center: number[], radius: number } }} 包围体。
 */
export function computeBoundsFromPositions(positions) {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  const count = positions.length / 3;
  for (let i = 0; i < count; i += 1) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  if (!Number.isFinite(minX)) {
    return {
      aabb: { min: [0, 0, 0], max: [0, 0, 0] },
      boundingSphere: { center: [0, 0, 0], radius: 0 },
    };
  }

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  let maxRadiusSq = 0;
  for (let i = 0; i < count; i += 1) {
    const dx = positions[i * 3] - cx;
    const dy = positions[i * 3 + 1] - cy;
    const dz = positions[i * 3 + 2] - cz;
    const rSq = dx * dx + dy * dy + dz * dz;
    if (rSq > maxRadiusSq) maxRadiusSq = rSq;
  }

  const round4 = (v) => Number(v.toFixed(4));
  return {
    aabb: {
      min: [round4(minX), round4(minY), round4(minZ)],
      max: [round4(maxX), round4(maxY), round4(maxZ)],
    },
    boundingSphere: {
      center: [round4(cx), round4(cy), round4(cz)],
      radius: round4(Math.sqrt(maxRadiusSq)),
    },
  };
}

/**
 * 基于面法线面积加权重新计算每个顶点的平滑单位法线（零 NaN 兜底）。
 * @param {Float32Array} positions - 顶点位置。
 * @param {Uint32Array} indices - 三角形索引。
 * @returns {Float32Array} 重归一化后的法线数组。
 */
export function recomputeVertexNormals(positions, indices) {
  const normals = new Float32Array(positions.length);
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const i0 = indices[t] * 3;
    const i1 = indices[t + 1] * 3;
    const i2 = indices[t + 2] * 3;

    const e1x = positions[i1] - positions[i0];
    const e1y = positions[i1 + 1] - positions[i0 + 1];
    const e1z = positions[i1 + 2] - positions[i0 + 2];
    const e2x = positions[i2] - positions[i0];
    const e2y = positions[i2 + 1] - positions[i0 + 1];
    const e2z = positions[i2 + 2] - positions[i0 + 2];

    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;

    normals[i0] += nx;
    normals[i0 + 1] += ny;
    normals[i0 + 2] += nz;
    normals[i1] += nx;
    normals[i1 + 1] += ny;
    normals[i1 + 2] += nz;
    normals[i2] += nx;
    normals[i2 + 1] += ny;
    normals[i2 + 2] += nz;
  }

  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]);
    if (len > 1e-6) {
      normals[i] /= len;
      normals[i + 1] /= len;
      normals[i + 2] /= len;
    } else {
      normals[i] = 0;
      normals[i + 1] = 1;
      normals[i + 2] = 0;
    }
  }
  return normals;
}

/**
 * 以指定网格步长执行一次确定性顶点聚类减面。
 * @param {Float32Array} positions - 源位置数组。
 * @param {Float32Array} uvs - 源 UV 数组。
 * @param {Uint32Array} indices - 源三角形索引。
 * @param {{ min: number[], max: number[] }} bounds - 源包围盒。
 * @param {number} cellSize - 空间体素聚类边长（米）。
 * @returns {{ positions: Float32Array, uvs: Float32Array, indices: Uint32Array, triangleCount: number }} 聚类结果。
 */
export function runSpatialVertexClusteringPass(positions, uvs, indices, bounds, cellSize) {
  const safeCell = Math.max(1e-4, cellSize);
  const invCell = 1 / safeCell;
  const vertexCount = positions.length / 3;

  // 为每个顶点计算关联面积权重，保证大面轮廓顶点在聚类质心中占主导
  const vertexWeights = new Float32Array(vertexCount);
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const v0 = indices[t];
    const v1 = indices[t + 1];
    const v2 = indices[t + 2];
    const ax = positions[v1 * 3] - positions[v0 * 3];
    const ay = positions[v1 * 3 + 1] - positions[v0 * 3 + 1];
    const az = positions[v1 * 3 + 2] - positions[v0 * 3 + 2];
    const bx = positions[v2 * 3] - positions[v0 * 3];
    const by = positions[v2 * 3 + 1] - positions[v0 * 3 + 1];
    const bz = positions[v2 * 3 + 2] - positions[v0 * 3 + 2];
    const area = 0.5 * Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
    const weight = Math.max(1e-5, area);
    vertexWeights[v0] += weight;
    vertexWeights[v1] += weight;
    vertexWeights[v2] += weight;
  }

  const cellKeyToClusterIndex = new Map();
  const vertexToCluster = new Uint32Array(vertexCount);
  const clusterSumPos = [];
  const clusterSumUv = [];
  const clusterWeightSum = [];

  for (let i = 0; i < vertexCount; i += 1) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    const ix = Math.floor((x - bounds.min[0]) * invCell);
    const iy = Math.floor((y - bounds.min[1]) * invCell);
    const iz = Math.floor((z - bounds.min[2]) * invCell);
    const key = `${ix},${iy},${iz}`;

    let clusterIndex = cellKeyToClusterIndex.get(key);
    if (clusterIndex === undefined) {
      clusterIndex = clusterWeightSum.length;
      cellKeyToClusterIndex.set(key, clusterIndex);
      clusterSumPos.push(0, 0, 0);
      clusterSumUv.push(0, 0);
      clusterWeightSum.push(0);
    }

    vertexToCluster[i] = clusterIndex;
    const w = vertexWeights[i] > 0 ? vertexWeights[i] : 1e-4;
    clusterSumPos[clusterIndex * 3] += x * w;
    clusterSumPos[clusterIndex * 3 + 1] += y * w;
    clusterSumPos[clusterIndex * 3 + 2] += z * w;
    clusterSumUv[clusterIndex * 2] += uvs[i * 2] * w;
    clusterSumUv[clusterIndex * 2 + 1] += uvs[i * 2 + 1] * w;
    clusterWeightSum[clusterIndex] += w;
  }

  const clusterCount = clusterWeightSum.length;
  const clusterPositions = new Float32Array(clusterCount * 3);
  const clusterUvs = new Float32Array(clusterCount * 2);
  for (let c = 0; c < clusterCount; c += 1) {
    const invW = clusterWeightSum[c] > 0 ? 1 / clusterWeightSum[c] : 0;
    clusterPositions[c * 3] = clusterSumPos[c * 3] * invW;
    clusterPositions[c * 3 + 1] = clusterSumPos[c * 3 + 1] * invW;
    clusterPositions[c * 3 + 2] = clusterSumPos[c * 3 + 2] * invW;
    clusterUvs[c * 2] = clusterSumUv[c * 2] * invW;
    clusterUvs[c * 2 + 1] = clusterSumUv[c * 2 + 1] * invW;
  }

  const seenTriangles = new Set();
  const keptIndices = [];
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const c0 = vertexToCluster[indices[t]];
    const c1 = vertexToCluster[indices[t + 1]];
    const c2 = vertexToCluster[indices[t + 2]];
    if (c0 === c1 || c1 === c2 || c2 === c0) continue;

    // 过滤零面积或近退化三角形
    const ax = clusterPositions[c1 * 3] - clusterPositions[c0 * 3];
    const ay = clusterPositions[c1 * 3 + 1] - clusterPositions[c0 * 3 + 1];
    const az = clusterPositions[c1 * 3 + 2] - clusterPositions[c0 * 3 + 2];
    const bx = clusterPositions[c2 * 3] - clusterPositions[c0 * 3];
    const by = clusterPositions[c2 * 3 + 1] - clusterPositions[c0 * 3 + 1];
    const bz = clusterPositions[c2 * 3 + 2] - clusterPositions[c0 * 3 + 2];
    const twiceArea = Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
    if (twiceArea < 1e-6) continue;

    const triKey = `${c0},${c1},${c2}`;
    if (seenTriangles.has(triKey)) continue;
    seenTriangles.add(triKey);
    keptIndices.push(c0, c1, c2);
  }

  // 紧凑重排仅保留被引用顶点
  const oldToNew = new Int32Array(clusterCount).fill(-1);
  const finalPositions = [];
  const finalUvs = [];
  const finalIndices = new Uint32Array(keptIndices.length);
  let nextVertex = 0;

  for (let i = 0; i < keptIndices.length; i += 1) {
    const oldIdx = keptIndices[i];
    let mapped = oldToNew[oldIdx];
    if (mapped === -1) {
      mapped = nextVertex;
      nextVertex += 1;
      oldToNew[oldIdx] = mapped;
      finalPositions.push(
        clusterPositions[oldIdx * 3],
        clusterPositions[oldIdx * 3 + 1],
        clusterPositions[oldIdx * 3 + 2]
      );
      finalUvs.push(clusterUvs[oldIdx * 2], clusterUvs[oldIdx * 2 + 1]);
    }
    finalIndices[i] = mapped;
  }

  return {
    positions: Float32Array.from(finalPositions),
    uvs: Float32Array.from(finalUvs),
    indices: finalIndices,
    triangleCount: finalIndices.length / 3,
  };
}

/**
 * 当空间聚类遇到离散跳变仍有富余面片时，按三角形视觉面积降序确定性裁剪至目标上限，优先保留大轮廓建筑面。
 * @param {Float32Array} positions - 顶点位置。
 * @param {Float32Array} uvs - 顶点 UV。
 * @param {Uint32Array} indices - 三角形索引。
 * @param {number} maxTriangles - 最大保留三角形数。
 * @returns {{ positions: Float32Array, uvs: Float32Array, indices: Uint32Array, triangleCount: number }} 裁剪结果。
 */
export function pruneSmallestTrianglesDeterministically(positions, uvs, indices, maxTriangles) {
  const triCount = Math.floor(indices.length / 3);
  if (triCount <= maxTriangles) {
    return { positions, uvs, indices, triangleCount: triCount };
  }
  const scored = [];
  for (let t = 0; t < triCount; t += 1) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    const ax = positions[i1 * 3] - positions[i0 * 3];
    const ay = positions[i1 * 3 + 1] - positions[i0 * 3 + 1];
    const az = positions[i1 * 3 + 2] - positions[i0 * 3 + 2];
    const bx = positions[i2 * 3] - positions[i0 * 3];
    const by = positions[i2 * 3 + 1] - positions[i0 * 3 + 1];
    const bz = positions[i2 * 3 + 2] - positions[i0 * 3 + 2];
    const twiceArea = Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
    scored.push({ t, twiceArea });
  }
  scored.sort((left, right) => right.twiceArea - left.twiceArea || left.t - right.t);

  const selectedIndices = new Uint32Array(maxTriangles * 3);
  const oldToNew = new Int32Array(positions.length / 3).fill(-1);
  const compactPositions = [];
  const compactUvs = [];
  let nextVert = 0;

  for (let k = 0; k < maxTriangles; k += 1) {
    const srcTri = scored[k].t;
    for (let corner = 0; corner < 3; corner += 1) {
      const oldIdx = indices[srcTri * 3 + corner];
      let mapped = oldToNew[oldIdx];
      if (mapped === -1) {
        mapped = nextVert;
        nextVert += 1;
        oldToNew[oldIdx] = mapped;
        compactPositions.push(positions[oldIdx * 3], positions[oldIdx * 3 + 1], positions[oldIdx * 3 + 2]);
        compactUvs.push(uvs[oldIdx * 2], uvs[oldIdx * 2 + 1]);
      }
      selectedIndices[k * 3 + corner] = mapped;
    }
  }

  return {
    positions: Float32Array.from(compactPositions),
    uvs: Float32Array.from(compactUvs),
    indices: selectedIndices,
    triangleCount: maxTriangles,
  };
}

/**
 * 对单个合并后的材质桶网格执行自适应确定性减面，保证达到目标压降率并重算法线。
 * @param {{ positions: Float32Array, uvs: Float32Array, indices: Uint32Array }} bucketMesh - 源合并桶网格。
 * @param {object} [options] - 减面配置。
 * @param {number} [options.targetRatio=0.25] - 目标保留面数比例（如 0.25 表示压降 75%）。
 * @returns {{
 *   positions: Float32Array,
 *   normals: Float32Array,
 *   uvs: Float32Array,
 *   indices: Uint32Array,
 *   sourceTriangles: number,
 *   hlodTriangles: number,
 *   chosenCellSize: number
 * }} 减面后网格。
 */
export function decimateBucketMesh(bucketMesh, options = {}) {
  const sourceTriangles = Math.floor(bucketMesh.indices.length / 3);
  if (sourceTriangles === 0) {
    return {
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      uvs: new Float32Array(0),
      indices: new Uint32Array(0),
      sourceTriangles: 0,
      hlodTriangles: 0,
      chosenCellSize: 0,
    };
  }

  const targetRatio = Math.min(0.95, Math.max(0.05, options.targetRatio ?? 0.25));
  const maxAllowedRatio = Math.min(0.4, Math.max(targetRatio * 1.25, targetRatio));
  const targetTriangles = Math.max(4, Math.floor(sourceTriangles * targetRatio));
  const maxAllowedTriangles = Math.max(4, Math.floor(sourceTriangles * maxAllowedRatio));

  const { aabb } = computeBoundsFromPositions(bucketMesh.positions);
  const extentX = Math.max(0.01, aabb.max[0] - aabb.min[0]);
  const extentY = Math.max(0.01, aabb.max[1] - aabb.min[1]);
  const extentZ = Math.max(0.01, aabb.max[2] - aabb.min[2]);
  const maxExtent = Math.max(extentX, extentY, extentZ);

  let lowCell = maxExtent / 1024;
  let highCell = maxExtent / 3;
  let bestCandidate = null;
  let bestCell = lowCell;

  for (let iteration = 0; iteration < 12; iteration += 1) {
    const midCell = (lowCell + highCell) * 0.5;
    const result = runSpatialVertexClusteringPass(
      bucketMesh.positions,
      bucketMesh.uvs,
      bucketMesh.indices,
      aabb,
      midCell
    );

    if (result.triangleCount >= 4) {
      if (
        !bestCandidate ||
        Math.abs(result.triangleCount - targetTriangles) <
          Math.abs(bestCandidate.triangleCount - targetTriangles)
      ) {
        bestCandidate = result;
        bestCell = midCell;
      }
    }

    if (result.triangleCount > targetTriangles) {
      lowCell = midCell;
    } else {
      highCell = midCell;
    }
  }

  let selected = bestCandidate;
  if (!selected || selected.triangleCount === 0) {
    selected = {
      positions: bucketMesh.positions,
      uvs: bucketMesh.uvs,
      indices: bucketMesh.indices,
      triangleCount: sourceTriangles,
    };
  }

  // 若聚类步长离散导致面数略高于硬门禁上限（例如需保证 >=60% 降面），再以大面优先确定性精剪
  if (sourceTriangles >= 12 && selected.triangleCount > maxAllowedTriangles) {
    selected = pruneSmallestTrianglesDeterministically(
      selected.positions,
      selected.uvs,
      selected.indices,
      Math.max(targetTriangles, Math.min(maxAllowedTriangles, selected.triangleCount))
    );
  }

  const normals = recomputeVertexNormals(selected.positions, selected.indices);
  return {
    positions: selected.positions,
    normals,
    uvs: selected.uvs,
    indices: selected.indices,
    sourceTriangles,
    hlodTriangles: selected.triangleCount,
    chosenCellSize: Number(bestCell.toFixed(4)),
  };
}
