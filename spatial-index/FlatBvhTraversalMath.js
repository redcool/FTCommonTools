// FlatBvhTraversalMath.js — L1 空间底盘纯无耦合核心子单元：固定栈零 GC 视锥/射线/AABB/球体查询数学内核（FTEngine v0.3.3.0 · R1-DEF-17 · SPEC-ENG-KISS-001 <= 400L）。

import { FLAT_BVH_NODE_WORDS } from './FlatBvhSahBuilder.js';

function sanitizeFinite(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * 从列主序 4x4 视图投影矩阵提取 6 个单位化视锥平面（Float32Array(24) = [nx,ny,nz,d] × 6，法线指向视锥内部）。
 */
export function extractFrustumPlanesFromMatrix(viewProjMat16, isZeroToOneDepth = false) {
  const m = viewProjMat16?.elements || viewProjMat16;
  const out = new Float32Array(24);
  if (!m || m.length < 16) return out;

  const r00 = m[0], r01 = m[4], r02 = m[8],  r03 = m[12];
  const r10 = m[1], r11 = m[5], r12 = m[9],  r13 = m[13];
  const r20 = m[2], r21 = m[6], r22 = m[10], r23 = m[14];
  const r30 = m[3], r31 = m[7], r32 = m[11], r33 = m[15];

  const writePlane = (slot, nx, ny, nz, d) => {
    const len = Math.hypot(nx, ny, nz);
    const inv = len > 1e-8 ? 1 / len : 0;
    const base = slot * 4;
    out[base] = nx * inv; out[base + 1] = ny * inv; out[base + 2] = nz * inv; out[base + 3] = d * inv;
  };

  writePlane(0, r30 + r00, r31 + r01, r32 + r02, r33 + r03);
  writePlane(1, r30 - r00, r31 - r01, r32 - r02, r33 - r03);
  writePlane(2, r30 + r10, r31 + r11, r32 + r12, r33 + r13);
  writePlane(3, r30 - r10, r31 - r11, r32 - r12, r33 - r13);
  if (isZeroToOneDepth) writePlane(4, r20, r21, r22, r23);
  else writePlane(4, r30 + r20, r31 + r21, r32 + r22, r33 + r23);
  writePlane(5, r30 - r20, r31 - r21, r32 - r22, r33 - r23);
  return out;
}

/**
 * 归一化视锥平面输入：支持 Float32Array(24) 或 [{ nx, ny, nz, d } | { a, b, c, d } | { normal, constant }] × 6。
 */
export function normalizeFrustumPlanes(planesInput, scratchOut = null) {
  if (planesInput instanceof Float32Array && planesInput.length >= 24) return planesInput;
  const out = scratchOut && scratchOut.length >= 24 ? scratchOut : new Float32Array(24);
  if (Array.isArray(planesInput) && planesInput.length >= 6) {
    if (typeof planesInput[0] === 'number' && planesInput.length >= 24) {
      for (let i = 0; i < 24; i += 1) out[i] = planesInput[i];
      return out;
    }
    for (let i = 0; i < 6; i += 1) {
      const p = planesInput[i];
      const base = i * 4;
      if (p?.normal) {
        out[base] = sanitizeFinite(p.normal.x, 0); out[base + 1] = sanitizeFinite(p.normal.y, 0);
        out[base + 2] = sanitizeFinite(p.normal.z, 0); out[base + 3] = sanitizeFinite(p.constant ?? p.d, 0);
      } else {
        out[base] = sanitizeFinite(p?.nx ?? p?.a ?? p?.[0], 0); out[base + 1] = sanitizeFinite(p?.ny ?? p?.b ?? p?.[1], 0);
        out[base + 2] = sanitizeFinite(p?.nz ?? p?.c ?? p?.[2], 0); out[base + 3] = sanitizeFinite(p?.d ?? p?.w ?? p?.[3], 0);
      }
    }
  }
  return out;
}

/**
 * 创建预分配零 GC 遍历工作栈与复用统计槽。
 */
export function createFlatBvhTraversalScratch() {
  return {
    stackNodes: new Int32Array(64), collectStack: new Int32Array(64), stackRayDist: new Float64Array(64),
    localPlanes: new Float32Array(24), planeScratch: new Float32Array(24),
    frustumStats: { visitedNodes: 0, prunedNodes: 0, fastAcceptedNodes: 0, testedPrimitives: 0 },
    frustumResult: { indices: null, stats: null },
    rayPoint: { x: 0, y: 0, z: 0 },
    rayResult: { hit: false, distance: Infinity, index: -1, id: null, zoneId: null, point: null, visitedNodes: 0 },
  };
}

/**
 * 3 态视锥盒测试：0 = 完全在外部，1 = 相交，2 = 完全在内部。
 */
export function classifyAabbFrustum(planes, minX, minY, minZ, maxX, maxY, maxZ) {
  let allInside = true;
  for (let i = 0; i < 6; i += 1) {
    const b = i * 4;
    const nx = planes[b + 0], ny = planes[b + 1], nz = planes[b + 2], d = planes[b + 3];
    const px = nx >= 0 ? maxX : minX;
    const py = ny >= 0 ? maxY : minY;
    const pz = nz >= 0 ? maxZ : minZ;
    if (nx * px + ny * py + nz * pz + d < 0) return 0;
    if (allInside) {
      const qx = nx >= 0 ? minX : maxX;
      const qy = ny >= 0 ? minY : maxY;
      const qz = nz >= 0 ? minZ : maxZ;
      if (nx * qx + ny * qy + nz * qz + d < 0) allInside = false;
    }
  }
  return allInside ? 2 : 1;
}

/**
 * Slab 射线-AABB 求交（命中返回最近进入距离 >=0，未命中返回 -1）。
 */
export function intersectRayAabb(ox, oy, oz, invDx, invDy, invDz, minX, minY, minZ, maxX, maxY, maxZ, maxT) {
  let t1 = (minX - ox) * invDx;
  let t2 = (maxX - ox) * invDx;
  let tmin = t1 < t2 ? t1 : t2;
  let tmax = t1 > t2 ? t1 : t2;

  t1 = (minY - oy) * invDy;
  t2 = (maxY - oy) * invDy;
  const tymin = t1 < t2 ? t1 : t2;
  const tymax = t1 > t2 ? t1 : t2;
  if (tymin > tmin) tmin = tymin;
  if (tymax < tmax) tmax = tymax;

  t1 = (minZ - oz) * invDz;
  t2 = (maxZ - oz) * invDz;
  const tzmin = t1 < t2 ? t1 : t2;
  const tzmax = t1 > t2 ? t1 : t2;
  if (tzmin > tmin) tmin = tzmin;
  if (tzmax < tmax) tmax = tzmax;

  if (tmax < 0 || tmin > tmax || tmin > maxT) return -1;
  return tmin >= 0 ? tmin : 0;
}

function sphereIntersectsAabbSq(cx, cy, cz, rSq, minX, minY, minZ, maxX, maxY, maxZ) {
  const dx = cx < minX ? minX - cx : cx > maxX ? cx - maxX : 0;
  const dy = cy < minY ? minY - cy : cy > maxY ? cy - maxY : 0;
  const dz = cz < minZ ? minZ - cz : cz > maxZ ? cz - maxZ : 0;
  return dx * dx + dy * dy + dz * dz <= rSq;
}

function collectSubtreePrimitives(views, scratch, rootNodeIdx, layerMask, allowedZoneSet, outIndices, stats) {
  const { nodeU32s, primOrder, primLayerMasks, itemZoneIds } = views;
  const { collectStack } = scratch;
  let sp = 0;
  collectStack[sp++] = rootNodeIdx;
  while (sp > 0) {
    const idx = collectStack[--sp];
    const base = idx * FLAT_BVH_NODE_WORDS;
    const count = nodeU32s[base + 7];
    const leftOrFirst = nodeU32s[base + 3];
    if (count > 0) {
      const end = leftOrFirst + count;
      for (let i = leftOrFirst; i < end; i += 1) {
        if (layerMask !== 0xffffffff && (primLayerMasks[i] & layerMask) === 0) continue;
        const origIdx = primOrder[i];
        if (allowedZoneSet !== null && itemZoneIds) {
          const zId = itemZoneIds[origIdx];
          if (zId && !allowedZoneSet.has(zId)) continue;
        }
        outIndices.push(origIdx);
      }
    } else {
      stats.fastAcceptedNodes += 1;
      collectStack[sp++] = leftOrFirst + 1;
      collectStack[sp++] = leftOrFirst;
    }
  }
}

/**
 * 固定栈零 GC 视锥剪枝查询（传入 outIndices + reuseResult: true 稳态严格 0 堆分配）。
 */
export function traverseFlatBvhFrustumInto(views, scratch, originOffset, frustumPlanes, options = {}) {
  const outIndices = Array.isArray(options.outIndices) ? options.outIndices : [];
  if (options.resetOut !== false && Array.isArray(options.outIndices)) outIndices.length = 0;

  const stats = options.reuseResult ? scratch.frustumStats : { visitedNodes: 0, prunedNodes: 0, fastAcceptedNodes: 0, testedPrimitives: 0 };
  stats.visitedNodes = 0; stats.prunedNodes = 0; stats.fastAcceptedNodes = 0; stats.testedPrimitives = 0;

  const wrap = (indices) => {
    if (options.reuseResult) {
      scratch.frustumResult.indices = indices;
      scratch.frustumResult.stats = stats;
      return scratch.frustumResult;
    }
    return { indices, stats };
  };

  if (views.nodeCount === 0 || views.primitiveCount === 0) return wrap(outIndices);

  const p = normalizeFrustumPlanes(frustumPlanes, scratch.planeScratch);
  const localPlanes = scratch.localPlanes;
  const ox = originOffset.x, oy = originOffset.y, oz = originOffset.z;
  for (let i = 0; i < 6; i += 1) {
    const b = i * 4;
    const nx = p[b + 0], ny = p[b + 1], nz = p[b + 2];
    localPlanes[b + 0] = nx; localPlanes[b + 1] = ny; localPlanes[b + 2] = nz;
    localPlanes[b + 3] = p[b + 3] + nx * ox + ny * oy + nz * oz;
  }

  const layerMask = options.layerMask !== undefined ? options.layerMask >>> 0 : 0xffffffff;
  const allowedZoneSet = options.allowedZoneSet instanceof Set ? options.allowedZoneSet : null;
  const { nodeFloats, nodeU32s, primBounds, primOrder, primLayerMasks, itemZoneIds } = views;
  const { stackNodes } = scratch;

  let sp = 0;
  stackNodes[sp++] = 0;
  while (sp > 0) {
    const idx = stackNodes[--sp];
    const base = idx * FLAT_BVH_NODE_WORDS;
    stats.visitedNodes += 1;

    const status = classifyAabbFrustum(
      localPlanes,
      nodeFloats[base + 0], nodeFloats[base + 1], nodeFloats[base + 2],
      nodeFloats[base + 4], nodeFloats[base + 5], nodeFloats[base + 6]
    );
    if (status === 0) { stats.prunedNodes += 1; continue; }

    const count = nodeU32s[base + 7];
    const leftOrFirst = nodeU32s[base + 3];
    if (status === 2) {
      if (count > 0) {
        const end = leftOrFirst + count;
        for (let i = leftOrFirst; i < end; i += 1) {
          if (layerMask !== 0xffffffff && (primLayerMasks[i] & layerMask) === 0) continue;
          const origIdx = primOrder[i];
          if (allowedZoneSet !== null && itemZoneIds) {
            const zId = itemZoneIds[origIdx];
            if (zId && !allowedZoneSet.has(zId)) continue;
          }
          outIndices.push(origIdx);
        }
      } else {
        stats.fastAcceptedNodes += 1;
        collectSubtreePrimitives(views, scratch, leftOrFirst, layerMask, allowedZoneSet, outIndices, stats);
        collectSubtreePrimitives(views, scratch, leftOrFirst + 1, layerMask, allowedZoneSet, outIndices, stats);
      }
      continue;
    }

    if (count > 0) {
      const end = leftOrFirst + count;
      for (let i = leftOrFirst; i < end; i += 1) {
        if (layerMask !== 0xffffffff && (primLayerMasks[i] & layerMask) === 0) continue;
        stats.testedPrimitives += 1;
        const pb = i * 6;
        if (classifyAabbFrustum(localPlanes, primBounds[pb], primBounds[pb + 1], primBounds[pb + 2], primBounds[pb + 3], primBounds[pb + 4], primBounds[pb + 5]) !== 0) {
          const origIdx = primOrder[i];
          if (allowedZoneSet !== null && itemZoneIds) {
            const zId = itemZoneIds[origIdx];
            if (zId && !allowedZoneSet.has(zId)) continue;
          }
          outIndices.push(origIdx);
        }
      }
    } else {
      stackNodes[sp++] = leftOrFirst + 1;
      stackNodes[sp++] = leftOrFirst;
    }
  }
  return wrap(outIndices);
}

/**
 * 固定栈 3D AABB 范围查询（支持传入复用 outIndices 实现零 GC）。
 */
export function traverseFlatBvhAabbInto(views, scratch, originOffset, minPos, maxPos, options = {}) {
  const outIndices = Array.isArray(options.outIndices) ? options.outIndices : [];
  if (options.resetOut !== false && Array.isArray(options.outIndices)) outIndices.length = 0;
  if (views.nodeCount === 0 || views.primitiveCount === 0) return outIndices;

  const qMinX = Math.min(minPos.x, maxPos.x) - originOffset.x;
  const qMaxX = Math.max(minPos.x, maxPos.x) - originOffset.x;
  const qMinY = Math.min(minPos.y, maxPos.y) - originOffset.y;
  const qMaxY = Math.max(minPos.y, maxPos.y) - originOffset.y;
  const qMinZ = Math.min(minPos.z, maxPos.z) - originOffset.z;
  const qMaxZ = Math.max(minPos.z, maxPos.z) - originOffset.z;
  const layerMask = options.layerMask !== undefined ? options.layerMask >>> 0 : 0xffffffff;
  const { nodeFloats, nodeU32s, primBounds, primOrder, primLayerMasks } = views;
  const { stackNodes } = scratch;

  let sp = 0;
  stackNodes[sp++] = 0;
  while (sp > 0) {
    const idx = stackNodes[--sp];
    const base = idx * FLAT_BVH_NODE_WORDS;
    if (
      nodeFloats[base + 4] < qMinX || nodeFloats[base + 0] > qMaxX ||
      nodeFloats[base + 5] < qMinY || nodeFloats[base + 1] > qMaxY ||
      nodeFloats[base + 6] < qMinZ || nodeFloats[base + 2] > qMaxZ
    ) continue;

    const count = nodeU32s[base + 7];
    const leftOrFirst = nodeU32s[base + 3];
    if (count > 0) {
      const end = leftOrFirst + count;
      for (let i = leftOrFirst; i < end; i += 1) {
        if (layerMask !== 0xffffffff && (primLayerMasks[i] & layerMask) === 0) continue;
        const pb = i * 6;
        if (
          primBounds[pb + 3] >= qMinX && primBounds[pb + 0] <= qMaxX &&
          primBounds[pb + 4] >= qMinY && primBounds[pb + 1] <= qMaxY &&
          primBounds[pb + 5] >= qMinZ && primBounds[pb + 2] <= qMaxZ
        ) outIndices.push(primOrder[i]);
      }
    } else {
      stackNodes[sp++] = leftOrFirst + 1;
      stackNodes[sp++] = leftOrFirst;
    }
  }
  return outIndices;
}

/**
 * 固定栈球体重叠查询（零 GC 复用 outIndices）。
 */
export function traverseFlatBvhSphereInto(views, scratch, originOffset, center, radius, options = {}) {
  const outIndices = Array.isArray(options.outIndices) ? options.outIndices : [];
  if (options.resetOut !== false && Array.isArray(options.outIndices)) outIndices.length = 0;
  if (views.nodeCount === 0 || views.primitiveCount === 0) return outIndices;

  const r = Math.max(0, sanitizeFinite(radius, 0));
  const rSq = r * r;
  const cx = sanitizeFinite(center?.x, 0) - originOffset.x;
  const cy = sanitizeFinite(center?.y, 0) - originOffset.y;
  const cz = sanitizeFinite(center?.z, 0) - originOffset.z;
  const layerMask = options.layerMask !== undefined ? options.layerMask >>> 0 : 0xffffffff;
  const { nodeFloats, nodeU32s, primBounds, primOrder, primLayerMasks } = views;
  const { stackNodes } = scratch;

  let sp = 0;
  stackNodes[sp++] = 0;
  while (sp > 0) {
    const idx = stackNodes[--sp];
    const base = idx * FLAT_BVH_NODE_WORDS;
    if (!sphereIntersectsAabbSq(cx, cy, cz, rSq, nodeFloats[base], nodeFloats[base + 1], nodeFloats[base + 2], nodeFloats[base + 4], nodeFloats[base + 5], nodeFloats[base + 6])) continue;
    const count = nodeU32s[base + 7];
    const leftOrFirst = nodeU32s[base + 3];
    if (count > 0) {
      const end = leftOrFirst + count;
      for (let i = leftOrFirst; i < end; i += 1) {
        if (layerMask !== 0xffffffff && (primLayerMasks[i] & layerMask) === 0) continue;
        const pb = i * 6;
        if (sphereIntersectsAabbSq(cx, cy, cz, rSq, primBounds[pb], primBounds[pb + 1], primBounds[pb + 2], primBounds[pb + 3], primBounds[pb + 4], primBounds[pb + 5])) {
          outIndices.push(primOrder[i]);
        }
      }
    } else {
      stackNodes[sp++] = leftOrFirst + 1;
      stackNodes[sp++] = leftOrFirst;
    }
  }
  return outIndices;
}

/**
 * 近节点优先射线求交（Slab + 自动剪枝远子树；支持 options.out 零 GC 原地回写）。
 */
export function traverseFlatBvhRaycast(views, scratch, originOffset, origin, direction, maxDistance = 1000, options = {}) {
  const out = options.out || null;
  const finishMiss = (visited) => {
    if (out) {
      out.hit = false; out.distance = Infinity; out.index = -1; out.id = null; out.zoneId = null; out.point = null; out.visitedNodes = visited;
      return out;
    }
    return { hit: false, distance: Infinity, index: -1, id: null, point: null, visitedNodes: visited };
  };

  if (views.nodeCount === 0 || views.primitiveCount === 0) return finishMiss(0);
  const dirLen = Math.hypot(direction.x, direction.y, direction.z);
  if (dirLen < 1e-8) return finishMiss(0);

  const dx = direction.x / dirLen, dy = direction.y / dirLen, dz = direction.z / dirLen;
  const invDx = Math.abs(dx) > 1e-12 ? 1 / dx : (dx >= 0 ? 1e12 : -1e12);
  const invDy = Math.abs(dy) > 1e-12 ? 1 / dy : (dy >= 0 ? 1e12 : -1e12);
  const invDz = Math.abs(dz) > 1e-12 ? 1 / dz : (dz >= 0 ? 1e12 : -1e12);

  const ox = origin.x - originOffset.x, oy = origin.y - originOffset.y, oz = origin.z - originOffset.z;
  const layerMask = options.layerMask !== undefined ? options.layerMask >>> 0 : 0xffffffff;
  const allowedZoneSet = options.allowedZoneSet instanceof Set ? options.allowedZoneSet : null;
  const { nodeFloats, nodeU32s, primBounds, primOrder, primLayerMasks, itemIds, itemZoneIds } = views;
  const { stackNodes, stackRayDist } = scratch;

  let bestT = Math.max(0, sanitizeFinite(maxDistance, 1000));
  let bestOrigIdx = -1;
  let visitedNodes = 0;

  const rootT = intersectRayAabb(ox, oy, oz, invDx, invDy, invDz, nodeFloats[0], nodeFloats[1], nodeFloats[2], nodeFloats[4], nodeFloats[5], nodeFloats[6], bestT);
  if (rootT < 0) return finishMiss(1);

  let sp = 0;
  stackNodes[sp] = 0; stackRayDist[sp] = rootT; sp += 1;

  while (sp > 0) {
    sp -= 1;
    if (stackRayDist[sp] > bestT) continue;
    const idx = stackNodes[sp];
    const base = idx * FLAT_BVH_NODE_WORDS;
    visitedNodes += 1;
    const count = nodeU32s[base + 7];
    const leftOrFirst = nodeU32s[base + 3];

    if (count > 0) {
      const end = leftOrFirst + count;
      for (let i = leftOrFirst; i < end; i += 1) {
        if (layerMask !== 0xffffffff && (primLayerMasks[i] & layerMask) === 0) continue;
        const origIdx = primOrder[i];
        if (allowedZoneSet !== null && itemZoneIds) {
          const zId = itemZoneIds[origIdx];
          if (zId && !allowedZoneSet.has(zId)) continue;
        }
        const pb = i * 6;
        const t = intersectRayAabb(ox, oy, oz, invDx, invDy, invDz, primBounds[pb], primBounds[pb + 1], primBounds[pb + 2], primBounds[pb + 3], primBounds[pb + 4], primBounds[pb + 5], bestT);
        if (t >= 0 && t < bestT) { bestT = t; bestOrigIdx = origIdx; }
      }
    } else {
      const leftIdx = leftOrFirst, rightIdx = leftOrFirst + 1;
      const lBase = leftIdx * FLAT_BVH_NODE_WORDS, rBase = rightIdx * FLAT_BVH_NODE_WORDS;
      const tLeft = intersectRayAabb(ox, oy, oz, invDx, invDy, invDz, nodeFloats[lBase], nodeFloats[lBase + 1], nodeFloats[lBase + 2], nodeFloats[lBase + 4], nodeFloats[lBase + 5], nodeFloats[lBase + 6], bestT);
      const tRight = intersectRayAabb(ox, oy, oz, invDx, invDy, invDz, nodeFloats[rBase], nodeFloats[rBase + 1], nodeFloats[rBase + 2], nodeFloats[rBase + 4], nodeFloats[rBase + 5], nodeFloats[rBase + 6], bestT);
      if (tLeft >= 0 && tRight >= 0) {
        if (tLeft <= tRight) {
          stackNodes[sp] = rightIdx; stackRayDist[sp++] = tRight;
          stackNodes[sp] = leftIdx; stackRayDist[sp++] = tLeft;
        } else {
          stackNodes[sp] = leftIdx; stackRayDist[sp++] = tLeft;
          stackNodes[sp] = rightIdx; stackRayDist[sp++] = tRight;
        }
      } else if (tLeft >= 0) {
        stackNodes[sp] = leftIdx; stackRayDist[sp++] = tLeft;
      } else if (tRight >= 0) {
        stackNodes[sp] = rightIdx; stackRayDist[sp++] = tRight;
      }
    }
  }

  if (bestOrigIdx < 0) return finishMiss(visitedNodes);
  const px = origin.x + dx * bestT, py = origin.y + dy * bestT, pz = origin.z + dz * bestT;
  const hitId = itemIds ? itemIds[bestOrigIdx] : String(bestOrigIdx);
  const hitZone = itemZoneIds ? itemZoneIds[bestOrigIdx] : null;
  if (out) {
    out.hit = true; out.distance = bestT; out.index = bestOrigIdx; out.id = hitId; out.zoneId = hitZone;
    if (!out.point) out.point = { x: px, y: py, z: pz };
    else { out.point.x = px; out.point.y = py; out.point.z = pz; }
    out.visitedNodes = visitedNodes;
    return out;
  }
  return { hit: true, distance: bestT, index: bestOrigIdx, id: hitId, zoneId: hitZone, point: { x: px, y: py, z: pz }, visitedNodes };
}
