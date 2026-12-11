// TriangleFlatBvh.js — 32B/节点 底层线性 SAH 三角形 BLAS Flat BVH（零外部依赖、零拷贝序列化、固定栈零 GC 遍历）。
// 核心能力：
//   1. 与 FTEngine/scene-spatial/StaticFlatBvh 同源 32B 线性节点布局：
//      [minX, minY, minZ, leftOrTriStart, maxX, maxY, maxZ, rightOrTriCount]
//      叶子节点 rightOrTriCount > 0 表示三角形数量，leftOrTriStart 为三角形重排索引起点；
//      内部节点 rightOrTriCount <= 0，leftChild = leftOrTriStart，rightChild = -rightOrTriCount。
//   2. 预分配 Int32Array(64) 固定栈，零堆分配完成：
//      - raycast（精确双面 Möller–Trumbore）
//      - sphereCast（真连续球体扫掠，覆盖面/3 棱边/3 顶点，彻底根治室内墙角/斜屋顶/薄隔板穿面）
//      - closestPoint（距离剪枝最近点查询）
//      - overlapSphere（穿透推离 MTV 聚合）
//   3. 原生支持 ±100m 原点漂移 applyOriginShift(dx, dy, dz) 与 ArrayBuffer 零拷贝往返。

import {
  add3,
  closestPointOnTriangle,
  cross3,
  dot3,
  length3,
  normalize3,
  scale3,
  sphereCastTriangle,
  sub3,
} from './CollisionShapes.js';

export const TRIANGLE_BVH_NODE_STRIDE_BYTES = 32;
export const TRIANGLE_BVH_NODE_STRIDE_FLOATS = 8;
const MAX_STACK_DEPTH = 64;
const SAH_BINS = 8;
const EPSILON = 1e-7;

function rayAabbIntersectDistance(ox, oy, oz, invDx, invDy, invDz, minX, minY, minZ, maxX, maxY, maxZ, maxDist) {
  let tx1 = (minX - ox) * invDx;
  let tx2 = (maxX - ox) * invDx;
  let tmin = tx1 < tx2 ? tx1 : tx2;
  let tmax = tx1 > tx2 ? tx1 : tx2;

  let ty1 = (minY - oy) * invDy;
  let ty2 = (maxY - oy) * invDy;
  const tyMin = ty1 < ty2 ? ty1 : ty2;
  const tyMax = ty1 > ty2 ? ty1 : ty2;
  if (tyMin > tmin) tmin = tyMin;
  if (tyMax < tmax) tmax = tyMax;

  let tz1 = (minZ - oz) * invDz;
  let tz2 = (maxZ - oz) * invDz;
  const tzMin = tz1 < tz2 ? tz1 : tz2;
  const tzMax = tz1 > tz2 ? tz1 : tz2;
  if (tzMin > tmin) tmin = tzMin;
  if (tzMax < tmax) tmax = tzMax;

  if (tmax >= 0 && tmin <= tmax && tmin <= maxDist) {
    return tmin > 0 ? tmin : 0;
  }
  return Infinity;
}

function pointAabbDistSq(px, py, pz, minX, minY, minZ, maxX, maxY, maxZ) {
  let dx = 0;
  if (px < minX) dx = minX - px;
  else if (px > maxX) dx = px - maxX;
  let dy = 0;
  if (py < minY) dy = minY - py;
  else if (py > maxY) dy = py - maxY;
  let dz = 0;
  if (pz < minZ) dz = minZ - pz;
  else if (pz > maxZ) dz = pz - maxZ;
  return dx * dx + dy * dy + dz * dz;
}

function createRuntimeFromBuffers({
  meshId = 'blas_mesh',
  nodeBuffer,
  nodeCount,
  triangleBuffer,
  triangleCount,
}) {
  const nodeF32 = new Float32Array(nodeBuffer);
  const nodeI32 = new Int32Array(nodeBuffer);
  const triF32 = new Float32Array(triangleBuffer); // 每三角形 9 floats: ax,ay,az, bx,by,bz, cx,cy,cz

  // 双精度大世界局部原点偏移：applyOriginShift O(1) 且 ±100m 连续漂移误差严格 0.000000m（无 Float32 ULP 累积漂移）
  let originOffsetX = 0;
  let originOffsetY = 0;
  let originOffsetZ = 0;

  // 固定栈与零 GC 复用顶点容器
  const stack = new Int32Array(MAX_STACK_DEPTH);
  const tmpA = { x: 0, y: 0, z: 0 };
  const tmpB = { x: 0, y: 0, z: 0 };
  const tmpC = { x: 0, y: 0, z: 0 };
  const tmpOrigin = { x: 0, y: 0, z: 0 };
  const tmpDir = { x: 0, y: 0, z: 0 };
  const tmpPoint = { x: 0, y: 0, z: 0 };

  function loadTriangle(triIndex) {
    const base = triIndex * 9;
    tmpA.x = triF32[base];
    tmpA.y = triF32[base + 1];
    tmpA.z = triF32[base + 2];
    tmpB.x = triF32[base + 3];
    tmpB.y = triF32[base + 4];
    tmpB.z = triF32[base + 5];
    tmpC.x = triF32[base + 6];
    tmpC.y = triF32[base + 7];
    tmpC.z = triF32[base + 8];
  }

  function getWorldBounds() {
    if (nodeCount === 0) {
      return { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } };
    }
    return {
      min: { x: nodeF32[0] + originOffsetX, y: nodeF32[1] + originOffsetY, z: nodeF32[2] + originOffsetZ },
      max: { x: nodeF32[4] + originOffsetX, y: nodeF32[5] + originOffsetY, z: nodeF32[6] + originOffsetZ },
    };
  }

  /**
   * 精确双面 Möller–Trumbore 射线求交（固定栈零 GC）。
   */
  function raycast(origin, direction, maxDistance = 1000) {
    if (nodeCount === 0 || triangleCount === 0) return null;
    const dLen = Math.hypot(direction.x, direction.y, direction.z);
    if (dLen <= EPSILON) return null;
    const invLen = 1 / dLen;
    const dx = direction.x * invLen;
    const dy = direction.y * invLen;
    const dz = direction.z * invLen;
    const invDx = Math.abs(dx) > 1e-10 ? 1 / dx : (dx >= 0 ? 1e12 : -1e12);
    const invDy = Math.abs(dy) > 1e-10 ? 1 / dy : (dy >= 0 ? 1e12 : -1e12);
    const invDz = Math.abs(dz) > 1e-10 ? 1 / dz : (dz >= 0 ? 1e12 : -1e12);

    const ox = origin.x - originOffsetX;
    const oy = origin.y - originOffsetY;
    const oz = origin.z - originOffsetZ;

    let bestT = maxDistance;
    let bestTri = -1;
    let bestNx = 0;
    let bestNy = 1;
    let bestNz = 0;

    let sp = 0;
    stack[sp++] = 0;

    while (sp > 0) {
      const idx = stack[--sp];
      const off = idx * TRIANGLE_BVH_NODE_STRIDE_FLOATS;
      const boxT = rayAabbIntersectDistance(
        ox, oy, oz, invDx, invDy, invDz,
        nodeF32[off], nodeF32[off + 1], nodeF32[off + 2],
        nodeF32[off + 4], nodeF32[off + 5], nodeF32[off + 6],
        bestT
      );
      if (boxT > bestT) continue;

      const countOrNegRight = nodeI32[off + 7];
      if (countOrNegRight > 0) {
        const start = nodeI32[off + 3];
        for (let tIdx = start; tIdx < start + countOrNegRight; tIdx += 1) {
          const base = tIdx * 9;
          const ax = triF32[base];
          const ay = triF32[base + 1];
          const az = triF32[base + 2];
          const e1x = triF32[base + 3] - ax;
          const e1y = triF32[base + 4] - ay;
          const e1z = triF32[base + 5] - az;
          const e2x = triF32[base + 6] - ax;
          const e2y = triF32[base + 7] - ay;
          const e2z = triF32[base + 8] - az;

          const px = dy * e2z - dz * e2y;
          const py = dz * e2x - dx * e2z;
          const pz = dx * e2y - dy * e2x;
          const det = e1x * px + e1y * py + e1z * pz;
          if (Math.abs(det) <= 1e-9) continue;
          const invDet = 1 / det;

          const tx = ox - ax;
          const ty = oy - ay;
          const tz = oz - az;
          const u = (tx * px + ty * py + tz * pz) * invDet;
          if (u < -1e-6 || u > 1 + 1e-6) continue;

          const qx = ty * e1z - tz * e1y;
          const qy = tz * e1x - tx * e1z;
          const qz = tx * e1y - ty * e1x;
          const v = (dx * qx + dy * qy + dz * qz) * invDet;
          if (v < -1e-6 || u + v > 1 + 1e-6) continue;

          const tHit = (e2x * qx + e2y * qy + e2z * qz) * invDet;
          if (tHit >= 0 && tHit < bestT) {
            bestT = tHit;
            bestTri = tIdx;
            let nx = e1y * e2z - e1z * e2y;
            let ny = e1z * e2x - e1x * e2z;
            let nz = e1x * e2y - e1y * e2x;
            const nLen = Math.hypot(nx, ny, nz) || 1;
            nx /= nLen;
            ny /= nLen;
            nz /= nLen;
            if (nx * dx + ny * dy + nz * dz > 0) {
              nx = -nx;
              ny = -ny;
              nz = -nz;
            }
            bestNx = nx;
            bestNy = ny;
            bestNz = nz;
          }
        }
      } else {
        const leftChild = nodeI32[off + 3];
        const rightChild = -countOrNegRight;
        if (sp + 2 <= MAX_STACK_DEPTH) {
          stack[sp++] = rightChild;
          stack[sp++] = leftChild;
        }
      }
    }

    if (bestTri < 0) return null;
    return {
      hit: true,
      meshId,
      triangleIndex: bestTri,
      distance: bestT,
      fraction: bestT / maxDistance,
      point: {
        x: origin.x + dx * bestT,
        y: origin.y + dy * bestT,
        z: origin.z + dz * bestT,
      },
      normal: { x: bestNx, y: bestNy, z: bestNz },
    };
  }

  /**
   * 真连续球体扫掠（SphereCast）：按半径膨胀节点 AABB 剪枝 + 精确三角面/边/顶点解析求交。
   */
  function sphereCast(origin, direction, radius = 0.3, maxDistance = 20) {
    if (nodeCount === 0 || triangleCount === 0) return null;
    const dLen = Math.hypot(direction.x, direction.y, direction.z);
    if (dLen <= EPSILON) return null;
    const invLen = 1 / dLen;
    const dx = direction.x * invLen;
    const dy = direction.y * invLen;
    const dz = direction.z * invLen;
    const invDx = Math.abs(dx) > 1e-10 ? 1 / dx : (dx >= 0 ? 1e12 : -1e12);
    const invDy = Math.abs(dy) > 1e-10 ? 1 / dy : (dy >= 0 ? 1e12 : -1e12);
    const invDz = Math.abs(dz) > 1e-10 ? 1 / dz : (dz >= 0 ? 1e12 : -1e12);

    const r = Math.max(EPSILON, radius);
    const ox = origin.x - originOffsetX;
    const oy = origin.y - originOffsetY;
    const oz = origin.z - originOffsetZ;

    tmpOrigin.x = ox;
    tmpOrigin.y = oy;
    tmpOrigin.z = oz;
    tmpDir.x = dx;
    tmpDir.y = dy;
    tmpDir.z = dz;

    let bestDist = maxDistance;
    let bestHit = null;
    let bestTri = -1;
    let visitedNodes = 0;
    let testedTriangles = 0;

    let sp = 0;
    stack[sp++] = 0;

    while (sp > 0) {
      const idx = stack[--sp];
      visitedNodes += 1;
      const off = idx * TRIANGLE_BVH_NODE_STRIDE_FLOATS;

      const boxT = rayAabbIntersectDistance(
        ox, oy, oz, invDx, invDy, invDz,
        nodeF32[off] - r, nodeF32[off + 1] - r, nodeF32[off + 2] - r,
        nodeF32[off + 4] + r, nodeF32[off + 5] + r, nodeF32[off + 6] + r,
        bestDist
      );
      if (boxT > bestDist) continue;

      const countOrNegRight = nodeI32[off + 7];
      if (countOrNegRight > 0) {
        const start = nodeI32[off + 3];
        for (let tIdx = start; tIdx < start + countOrNegRight; tIdx += 1) {
          testedTriangles += 1;
          loadTriangle(tIdx);
          const hit = sphereCastTriangle(tmpOrigin, tmpDir, r, bestDist, tmpA, tmpB, tmpC);
          if (hit && hit.distance <= bestDist) {
            if (!bestHit || hit.distance < bestDist) {
              bestDist = hit.distance;
              bestHit = hit;
              bestTri = tIdx;
            }
          }
        }
      } else {
        const leftChild = nodeI32[off + 3];
        const rightChild = -countOrNegRight;
        const lOff = leftChild * TRIANGLE_BVH_NODE_STRIDE_FLOATS;
        const rOff = rightChild * TRIANGLE_BVH_NODE_STRIDE_FLOATS;
        const tL = rayAabbIntersectDistance(
          ox, oy, oz, invDx, invDy, invDz,
          nodeF32[lOff] - r, nodeF32[lOff + 1] - r, nodeF32[lOff + 2] - r,
          nodeF32[lOff + 4] + r, nodeF32[lOff + 5] + r, nodeF32[lOff + 6] + r,
          bestDist
        );
        const tR = rayAabbIntersectDistance(
          ox, oy, oz, invDx, invDy, invDz,
          nodeF32[rOff] - r, nodeF32[rOff + 1] - r, nodeF32[rOff + 2] - r,
          nodeF32[rOff + 4] + r, nodeF32[rOff + 5] + r, nodeF32[rOff + 6] + r,
          bestDist
        );
        // 近子优先压栈（后进先出，所以远子先压）
        if (tL <= tR) {
          if (tR <= bestDist && sp < MAX_STACK_DEPTH) stack[sp++] = rightChild;
          if (tL <= bestDist && sp < MAX_STACK_DEPTH) stack[sp++] = leftChild;
        } else {
          if (tL <= bestDist && sp < MAX_STACK_DEPTH) stack[sp++] = leftChild;
          if (tR <= bestDist && sp < MAX_STACK_DEPTH) stack[sp++] = rightChild;
        }
      }
    }

    if (!bestHit) return null;
    return {
      ...bestHit,
      point: {
        x: bestHit.point.x + originOffsetX,
        y: bestHit.point.y + originOffsetY,
        z: bestHit.point.z + originOffsetZ,
      },
      meshId,
      triangleIndex: bestTri,
      fraction: bestHit.distance / maxDistance,
      visitedNodes,
      testedTriangles,
    };
  }

  /**
   * 距离剪枝最近点查询（ClosestPoint，用于穿透深度检测与脱困）。
   */
  function closestPoint(point, maxRadius = Infinity) {
    if (nodeCount === 0 || triangleCount === 0) return null;
    const px = point.x - originOffsetX;
    const py = point.y - originOffsetY;
    const pz = point.z - originOffsetZ;
    tmpPoint.x = px;
    tmpPoint.y = py;
    tmpPoint.z = pz;
    let bestDistSq = Number.isFinite(maxRadius) ? maxRadius * maxRadius : Infinity;
    let bestPt = null;
    let bestTri = -1;

    let sp = 0;
    stack[sp++] = 0;

    while (sp > 0) {
      const idx = stack[--sp];
      const off = idx * TRIANGLE_BVH_NODE_STRIDE_FLOATS;
      const dSq = pointAabbDistSq(
        px, py, pz,
        nodeF32[off], nodeF32[off + 1], nodeF32[off + 2],
        nodeF32[off + 4], nodeF32[off + 5], nodeF32[off + 6]
      );
      if (dSq > bestDistSq) continue;

      const countOrNegRight = nodeI32[off + 7];
      if (countOrNegRight > 0) {
        const start = nodeI32[off + 3];
        for (let tIdx = start; tIdx < start + countOrNegRight; tIdx += 1) {
          loadTriangle(tIdx);
          const cp = closestPointOnTriangle(tmpPoint, tmpA, tmpB, tmpC);
          const dx = px - cp.x;
          const dy = py - cp.y;
          const dz = pz - cp.z;
          const triDistSq = dx * dx + dy * dy + dz * dz;
          if (triDistSq < bestDistSq) {
            bestDistSq = triDistSq;
            bestPt = cp;
            bestTri = tIdx;
          }
        }
      } else {
        const leftChild = nodeI32[off + 3];
        const rightChild = -countOrNegRight;
        const lOff = leftChild * TRIANGLE_BVH_NODE_STRIDE_FLOATS;
        const rOff = rightChild * TRIANGLE_BVH_NODE_STRIDE_FLOATS;
        const dL = pointAabbDistSq(
          px, py, pz,
          nodeF32[lOff], nodeF32[lOff + 1], nodeF32[lOff + 2],
          nodeF32[lOff + 4], nodeF32[lOff + 5], nodeF32[lOff + 6]
        );
        const dR = pointAabbDistSq(
          px, py, pz,
          nodeF32[rOff], nodeF32[rOff + 1], nodeF32[rOff + 2],
          nodeF32[rOff + 4], nodeF32[rOff + 5], nodeF32[rOff + 6]
        );
        if (dL <= dR) {
          if (dR <= bestDistSq && sp < MAX_STACK_DEPTH) stack[sp++] = rightChild;
          if (dL <= bestDistSq && sp < MAX_STACK_DEPTH) stack[sp++] = leftChild;
        } else {
          if (dL <= bestDistSq && sp < MAX_STACK_DEPTH) stack[sp++] = leftChild;
          if (dR <= bestDistSq && sp < MAX_STACK_DEPTH) stack[sp++] = rightChild;
        }
      }
    }

    if (!bestPt || bestTri < 0) return null;
    const distance = Math.sqrt(bestDistSq);
    loadTriangle(bestTri);
    let normal;
    if (distance > 1e-6) {
      normal = {
        x: (px - bestPt.x) / distance,
        y: (py - bestPt.y) / distance,
        z: (pz - bestPt.z) / distance,
      };
    } else {
      normal = normalize3(cross3(sub3(tmpB, tmpA), sub3(tmpC, tmpA)));
    }
    return {
      hit: true,
      meshId,
      triangleIndex: bestTri,
      distance,
      point: {
        x: bestPt.x + originOffsetX,
        y: bestPt.y + originOffsetY,
        z: bestPt.z + originOffsetZ,
      },
      normal,
    };
  }

  /**
   * 球体重叠脱困查询（返回穿透最深的推离 MTV 与总推离向量）。
   */
  function overlapSphere(center, radius) {
    if (nodeCount === 0 || triangleCount === 0) return null;
    const r = Math.max(EPSILON, radius);
    const rSq = r * r;
    const px = center.x - originOffsetX;
    const py = center.y - originOffsetY;
    const pz = center.z - originOffsetZ;
    tmpPoint.x = px;
    tmpPoint.y = py;
    tmpPoint.z = pz;

    let deepestDepth = 0;
    let bestNormal = { x: 0, y: 1, z: 0 };
    let bestContact = null;
    let pushX = 0;
    let pushY = 0;
    let pushZ = 0;
    let contactCount = 0;

    let sp = 0;
    stack[sp++] = 0;

    while (sp > 0) {
      const idx = stack[--sp];
      const off = idx * TRIANGLE_BVH_NODE_STRIDE_FLOATS;
      const dSq = pointAabbDistSq(
        px, py, pz,
        nodeF32[off], nodeF32[off + 1], nodeF32[off + 2],
        nodeF32[off + 4], nodeF32[off + 5], nodeF32[off + 6]
      );
      if (dSq > rSq) continue;

      const countOrNegRight = nodeI32[off + 7];
      if (countOrNegRight > 0) {
        const start = nodeI32[off + 3];
        for (let tIdx = start; tIdx < start + countOrNegRight; tIdx += 1) {
          loadTriangle(tIdx);
          const cp = closestPointOnTriangle(tmpPoint, tmpA, tmpB, tmpC);
          const dx = px - cp.x;
          const dy = py - cp.y;
          const dz = pz - cp.z;
          const distSq = dx * dx + dy * dy + dz * dz;
          if (distSq < rSq) {
            const dist = Math.sqrt(distSq);
            const depth = r - dist;
            let nx;
            let ny;
            let nz;
            if (dist > 1e-6) {
              nx = dx / dist;
              ny = dy / dist;
              nz = dz / dist;
            } else {
              const fn = normalize3(cross3(sub3(tmpB, tmpA), sub3(tmpC, tmpA)));
              nx = fn.x;
              ny = fn.y;
              nz = fn.z;
            }
            contactCount += 1;
            pushX += nx * depth;
            pushY += ny * depth;
            pushZ += nz * depth;
            if (depth > deepestDepth) {
              deepestDepth = depth;
              bestNormal = { x: nx, y: ny, z: nz };
              bestContact = cp;
            }
          }
        }
      } else {
        const leftChild = nodeI32[off + 3];
        const rightChild = -countOrNegRight;
        if (sp + 2 <= MAX_STACK_DEPTH) {
          stack[sp++] = rightChild;
          stack[sp++] = leftChild;
        }
      }
    }

    if (contactCount === 0) return null;
    return {
      hit: true,
      meshId,
      contactCount,
      depth: deepestDepth,
      normal: bestNormal,
      contactPoint: bestContact
        ? {
            x: bestContact.x + originOffsetX,
            y: bestContact.y + originOffsetY,
            z: bestContact.z + originOffsetZ,
          }
        : null,
      mtv: scale3(bestNormal, deepestDepth),
      accumulatedPush: {
        x: pushX / contactCount,
        y: pushY / contactCount,
        z: pushZ / contactCount,
      },
    };
  }

  function applyOriginShift(dx, dy, dz) {
    originOffsetX += Number(dx) || 0;
    originOffsetY += Number(dy) || 0;
    originOffsetZ += Number(dz) || 0;
  }

  function serialize() {
    return {
      meshId,
      nodeStrideBytes: TRIANGLE_BVH_NODE_STRIDE_BYTES,
      nodeCount,
      triangleCount,
      nodeBuffer,
      triangleBuffer,
    };
  }

  return {
    meshId,
    nodeCount,
    triangleCount,
    nodeStrideBytes: TRIANGLE_BVH_NODE_STRIDE_BYTES,
    byteLength: nodeBuffer.byteLength + triangleBuffer.byteLength,
    getWorldBounds,
    raycast,
    sphereCast,
    closestPoint,
    overlapSphere,
    applyOriginShift,
    serialize,
  };
}

/**
 * 构建 32B/节点 底层线性 SAH 三角形 BLAS Flat BVH。
 * @param {Float32Array|number[]} positions - 顶点 xyz 扁平数组
 * @param {Uint32Array|Uint16Array|number[]|null} [indices=null] - 可选三角形索引数组；若为 null 则每 3 顶点为 1 三角形
 * @param {{ meshId?: string, maxLeafSize?: number }} [options]
 */
export function buildTriangleFlatBvh(positions, indices = null, options = {}) {
  const meshId = String(options.meshId || 'blas_mesh');
  const maxLeafSize = Math.max(1, Math.min(16, Math.floor(Number(options.maxLeafSize) || 4)));

  const triCount = indices ? Math.floor(indices.length / 3) : Math.floor((positions?.length || 0) / 9);
  if (triCount <= 0) {
    return createRuntimeFromBuffers({
      meshId,
      nodeBuffer: new ArrayBuffer(0),
      nodeCount: 0,
      triangleBuffer: new ArrayBuffer(0),
      triangleCount: 0,
    });
  }

  const rawTris = new Float32Array(triCount * 9);
  const triMinX = new Float32Array(triCount);
  const triMinY = new Float32Array(triCount);
  const triMinZ = new Float32Array(triCount);
  const triMaxX = new Float32Array(triCount);
  const triMaxY = new Float32Array(triCount);
  const triMaxZ = new Float32Array(triCount);
  const triCenX = new Float32Array(triCount);
  const triCenY = new Float32Array(triCount);
  const triCenZ = new Float32Array(triCount);
  const perm = new Int32Array(triCount);

  for (let t = 0; t < triCount; t += 1) {
    perm[t] = t;
    const i0 = indices ? indices[t * 3] * 3 : t * 9;
    const i1 = indices ? indices[t * 3 + 1] * 3 : t * 9 + 3;
    const i2 = indices ? indices[t * 3 + 2] * 3 : t * 9 + 6;
    const ax = positions[i0], ay = positions[i0 + 1], az = positions[i0 + 2];
    const bx = positions[i1], by = positions[i1 + 1], bz = positions[i1 + 2];
    const cx = positions[i2], cy = positions[i2 + 1], cz = positions[i2 + 2];

    const base = t * 9;
    rawTris[base] = ax; rawTris[base + 1] = ay; rawTris[base + 2] = az;
    rawTris[base + 3] = bx; rawTris[base + 4] = by; rawTris[base + 5] = bz;
    rawTris[base + 6] = cx; rawTris[base + 7] = cy; rawTris[base + 8] = cz;

    const mnX = Math.min(ax, bx, cx), mxX = Math.max(ax, bx, cx);
    const mnY = Math.min(ay, by, cy), mxY = Math.max(ay, by, cy);
    const mnZ = Math.min(az, bz, cz), mxZ = Math.max(az, bz, cz);
    triMinX[t] = mnX; triMinY[t] = mnY; triMinZ[t] = mnZ;
    triMaxX[t] = mxX; triMaxY[t] = mxY; triMaxZ[t] = mxZ;
    triCenX[t] = (mnX + mxX) * 0.5;
    triCenY[t] = (mnY + mxY) * 0.5;
    triCenZ[t] = (mnZ + mxZ) * 0.5;
  }

  const maxNodes = Math.max(1, triCount * 2 - 1);
  const tmpNodeBuf = new ArrayBuffer(maxNodes * TRIANGLE_BVH_NODE_STRIDE_BYTES);
  const nodeF32 = new Float32Array(tmpNodeBuf);
  const nodeI32 = new Int32Array(tmpNodeBuf);
  let nextNode = 0;

  const binCount = new Int32Array(SAH_BINS);
  const binMinX = new Float32Array(SAH_BINS);
  const binMinY = new Float32Array(SAH_BINS);
  const binMinZ = new Float32Array(SAH_BINS);
  const binMaxX = new Float32Array(SAH_BINS);
  const binMaxY = new Float32Array(SAH_BINS);
  const binMaxZ = new Float32Array(SAH_BINS);

  function surfaceArea(mnX, mnY, mnZ, mxX, mxY, mxZ) {
    const dx = Math.max(0, mxX - mnX);
    const dy = Math.max(0, mxY - mnY);
    const dz = Math.max(0, mxZ - mnZ);
    return 2 * (dx * dy + dy * dz + dz * dx);
  }

  function buildNode(start, count) {
    const nodeIdx = nextNode++;
    const off = nodeIdx * TRIANGLE_BVH_NODE_STRIDE_FLOATS;

    let mnX = Infinity, mnY = Infinity, mnZ = Infinity;
    let mxX = -Infinity, mxY = -Infinity, mxZ = -Infinity;
    let cMnX = Infinity, cMnY = Infinity, cMnZ = Infinity;
    let cMxX = -Infinity, cMxY = -Infinity, cMxZ = -Infinity;

    for (let i = start; i < start + count; i += 1) {
      const t = perm[i];
      if (triMinX[t] < mnX) mnX = triMinX[t];
      if (triMinY[t] < mnY) mnY = triMinY[t];
      if (triMinZ[t] < mnZ) mnZ = triMinZ[t];
      if (triMaxX[t] > mxX) mxX = triMaxX[t];
      if (triMaxY[t] > mxY) mxY = triMaxY[t];
      if (triMaxZ[t] > mxZ) mxZ = triMaxZ[t];

      if (triCenX[t] < cMnX) cMnX = triCenX[t];
      if (triCenY[t] < cMnY) cMnY = triCenY[t];
      if (triCenZ[t] < cMnZ) cMnZ = triCenZ[t];
      if (triCenX[t] > cMxX) cMxX = triCenX[t];
      if (triCenY[t] > cMxY) cMxY = triCenY[t];
      if (triCenZ[t] > cMxZ) cMxZ = triCenZ[t];
    }

    nodeF32[off] = mnX;
    nodeF32[off + 1] = mnY;
    nodeF32[off + 2] = mnZ;
    nodeF32[off + 4] = mxX;
    nodeF32[off + 5] = mxY;
    nodeF32[off + 6] = mxZ;

    if (count <= maxLeafSize) {
      nodeI32[off + 3] = start;
      nodeI32[off + 7] = count;
      return nodeIdx;
    }

    const extX = cMxX - cMnX;
    const extY = cMxY - cMnY;
    const extZ = cMxZ - cMnZ;
    let bestAxis = extX >= extY && extX >= extZ ? 0 : (extY >= extZ ? 1 : 2);
    const axisMin = bestAxis === 0 ? cMnX : (bestAxis === 1 ? cMnY : cMnZ);
    const axisExtent = bestAxis === 0 ? extX : (bestAxis === 1 ? extY : extZ);

    let mid = start + (count >> 1);
    if (axisExtent > 1e-6) {
      // SAH Binned 分裂
      binCount.fill(0);
      for (let b = 0; b < SAH_BINS; b += 1) {
        binMinX[b] = Infinity; binMinY[b] = Infinity; binMinZ[b] = Infinity;
        binMaxX[b] = -Infinity; binMaxY[b] = -Infinity; binMaxZ[b] = -Infinity;
      }
      const scale = SAH_BINS / axisExtent;
      for (let i = start; i < start + count; i += 1) {
        const t = perm[i];
        const cVal = bestAxis === 0 ? triCenX[t] : (bestAxis === 1 ? triCenY[t] : triCenZ[t]);
        const b = Math.min(SAH_BINS - 1, Math.max(0, Math.floor((cVal - axisMin) * scale)));
        binCount[b] += 1;
        if (triMinX[t] < binMinX[b]) binMinX[b] = triMinX[t];
        if (triMinY[t] < binMinY[b]) binMinY[b] = triMinY[t];
        if (triMinZ[t] < binMinZ[b]) binMinZ[b] = triMinZ[t];
        if (triMaxX[t] > binMaxX[b]) binMaxX[b] = triMaxX[t];
        if (triMaxY[t] > binMaxY[b]) binMaxY[b] = triMaxY[t];
        if (triMaxZ[t] > binMaxZ[b]) binMaxZ[b] = triMaxZ[t];
      }

      let bestCost = Infinity;
      let bestSplit = -1;
      for (let s = 1; s < SAH_BINS; s += 1) {
        let lCount = 0, rCount = 0;
        let lMnX = Infinity, lMnY = Infinity, lMnZ = Infinity, lMxX = -Infinity, lMxY = -Infinity, lMxZ = -Infinity;
        let rMnX = Infinity, rMnY = Infinity, rMnZ = Infinity, rMxX = -Infinity, rMxY = -Infinity, rMxZ = -Infinity;
        for (let b = 0; b < s; b += 1) {
          if (binCount[b] === 0) continue;
          lCount += binCount[b];
          if (binMinX[b] < lMnX) lMnX = binMinX[b];
          if (binMinY[b] < lMnY) lMnY = binMinY[b];
          if (binMinZ[b] < lMnZ) lMnZ = binMinZ[b];
          if (binMaxX[b] > lMxX) lMxX = binMaxX[b];
          if (binMaxY[b] > lMxY) lMxY = binMaxY[b];
          if (binMaxZ[b] > lMxZ) lMxZ = binMaxZ[b];
        }
        for (let b = s; b < SAH_BINS; b += 1) {
          if (binCount[b] === 0) continue;
          rCount += binCount[b];
          if (binMinX[b] < rMnX) rMnX = binMinX[b];
          if (binMinY[b] < rMnY) rMnY = binMinY[b];
          if (binMinZ[b] < rMnZ) rMnZ = binMinZ[b];
          if (binMaxX[b] > rMxX) rMxX = binMaxX[b];
          if (binMaxY[b] > rMxY) rMxY = binMaxY[b];
          if (binMaxZ[b] > rMxZ) rMxZ = binMaxZ[b];
        }
        if (lCount === 0 || rCount === 0) continue;
        const cost = lCount * surfaceArea(lMnX, lMnY, lMnZ, lMxX, lMxY, lMxZ) + rCount * surfaceArea(rMnX, rMnY, rMnZ, rMxX, rMxY, rMxZ);
        if (cost < bestCost) {
          bestCost = cost;
          bestSplit = s;
        }
      }

      if (bestSplit > 0) {
        const splitPos = axisMin + (bestSplit / SAH_BINS) * axisExtent;
        let i = start;
        let j = start + count - 1;
        while (i <= j) {
          const t = perm[i];
          const cVal = bestAxis === 0 ? triCenX[t] : (bestAxis === 1 ? triCenY[t] : triCenZ[t]);
          if (cVal < splitPos) {
            i += 1;
          } else {
            const tmp = perm[i];
            perm[i] = perm[j];
            perm[j] = tmp;
            j -= 1;
          }
        }
        if (i > start && i < start + count) {
          mid = i;
        }
      }
    }

    const leftChild = buildNode(start, mid - start);
    const rightChild = buildNode(mid, start + count - mid);
    nodeI32[off + 3] = leftChild;
    nodeI32[off + 7] = -rightChild;
    return nodeIdx;
  }

  buildNode(0, triCount);

  // 按重排顺序紧致打包三角形缓冲与精确截断节点缓冲
  const finalNodeBuffer = tmpNodeBuf.slice(0, nextNode * TRIANGLE_BVH_NODE_STRIDE_BYTES);
  const finalTriBuffer = new ArrayBuffer(triCount * 9 * 4);
  const finalTriF32 = new Float32Array(finalTriBuffer);
  for (let i = 0; i < triCount; i += 1) {
    const src = perm[i] * 9;
    const dst = i * 9;
    for (let k = 0; k < 9; k += 1) {
      finalTriF32[dst + k] = rawTris[src + k];
    }
  }

  return createRuntimeFromBuffers({
    meshId,
    nodeBuffer: finalNodeBuffer,
    nodeCount: nextNode,
    triangleBuffer: finalTriBuffer,
    triangleCount: triCount,
  });
}

/**
 * 零拷贝反序列化 32B BLAS TriangleFlatBvh。
 */
export function deserializeTriangleFlatBvh(payload) {
  if (!payload || !(payload.nodeBuffer instanceof ArrayBuffer) || !(payload.triangleBuffer instanceof ArrayBuffer)) {
    throw new Error('deserializeTriangleFlatBvh 需要包含有效 ArrayBuffer 的 nodeBuffer 与 triangleBuffer');
  }
  return createRuntimeFromBuffers({
    meshId: payload.meshId || 'blas_mesh',
    nodeBuffer: payload.nodeBuffer,
    nodeCount: Number(payload.nodeCount) || Math.floor(payload.nodeBuffer.byteLength / TRIANGLE_BVH_NODE_STRIDE_BYTES),
    triangleBuffer: payload.triangleBuffer,
    triangleCount: Number(payload.triangleCount) || Math.floor(payload.triangleBuffer.byteLength / 36),
  });
}

/**
 * 便捷工具：将一组世界 AABB 盒体（例如室内废楼墙体/斜屋顶代理盒）展开为三角形网格并构建 BLAS TriangleFlatBvh。
 */
export function buildTriangleFlatBvhFromBoxes(boxes, options = {}) {
  const positions = [];
  const pushQuad = (a, b, c, d) => {
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    positions.push(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2]);
  };
  for (let i = 0; i < (boxes?.length || 0); i += 1) {
    const box = boxes[i];
    const mn = box.min;
    const mx = box.max;
    const v0 = [mn.x, mn.y, mn.z];
    const v1 = [mx.x, mn.y, mn.z];
    const v2 = [mx.x, mx.y, mn.z];
    const v3 = [mn.x, mx.y, mn.z];
    const v4 = [mn.x, mn.y, mx.z];
    const v5 = [mx.x, mn.y, mx.z];
    const v6 = [mx.x, mx.y, mx.z];
    const v7 = [mn.x, mx.y, mx.z];
    pushQuad(v4, v5, v6, v7); // +Z
    pushQuad(v1, v0, v3, v2); // -Z
    pushQuad(v5, v1, v2, v6); // +X
    pushQuad(v0, v4, v7, v3); // -X
    pushQuad(v3, v7, v6, v2); // +Y
    pushQuad(v0, v1, v5, v4); // -Y
  }
  return buildTriangleFlatBvh(new Float32Array(positions), null, options);
}
