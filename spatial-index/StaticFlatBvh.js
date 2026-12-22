// StaticFlatBvh.js — L1 空间底盘区块级离线 SAH 线性化数组 BVH 瘦主调度器（FTEngine v0.3.3.0 · R1-DEF-17 · SPEC-ENG-KISS-001 <= 180L）。
// 核心子单元（严格无反向导入、零 DOM）：
//   - FlatBvhSahBuilder.js：SAH Binned 离线构树与 32B/节点紧凑二进制打包器；
//   - FlatBvhTraversalMath.js：固定栈零 GC 视锥/射线/AABB/球体查询数学内核。

import {
  FLAT_BVH_MAGIC,
  FLAT_BVH_NODE_BYTES,
  FLAT_BVH_NODE_WORDS,
  FLAT_BVH_VERSION,
  buildSahFlatBvhBuffers,
  validateFlatBvhSerializedPayload,
} from './FlatBvhSahBuilder.js';
import {
  createFlatBvhTraversalScratch,
  extractFrustumPlanesFromMatrix,
  normalizeFrustumPlanes,
  traverseFlatBvhAabbInto,
  traverseFlatBvhFrustumInto,
  traverseFlatBvhRaycast,
  traverseFlatBvhSphereInto,
} from './FlatBvhTraversalMath.js';

export {
  FLAT_BVH_MAGIC,
  FLAT_BVH_VERSION,
  FLAT_BVH_NODE_BYTES,
  FLAT_BVH_NODE_WORDS,
  extractFrustumPlanesFromMatrix,
  normalizeFrustumPlanes,
};

function sanitizeFinite(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * 在已有二进制缓冲上封装运行时只读 Flat BVH 视图（供构建器与零拷贝反序列化共用）。
 */
function wrapFlatBvhBuffers({
  chunkKey = 'default',
  nodeCount,
  primitiveCount,
  nodeBuffer,
  primBoundsBuffer,
  primOrderBuffer,
  primLayerMasksBuffer,
  itemIds,
  itemZoneIds,
  originOffset = [0, 0, 0],
}) {
  const nodeFloats = new Float32Array(nodeBuffer, 0, nodeCount * FLAT_BVH_NODE_WORDS);
  const nodeU32s = new Uint32Array(nodeBuffer, 0, nodeCount * FLAT_BVH_NODE_WORDS);
  const primBounds = new Float32Array(primBoundsBuffer, 0, primitiveCount * 6);
  const primOrder = new Uint32Array(primOrderBuffer, 0, primitiveCount);
  const primLayerMasks = new Uint32Array(primLayerMasksBuffer, 0, primitiveCount);

  const views = {
    nodeCount,
    primitiveCount,
    nodeFloats,
    nodeU32s,
    primBounds,
    primOrder,
    primLayerMasks,
    itemIds,
    itemZoneIds,
  };
  const scratch = createFlatBvhTraversalScratch();
  const originState = {
    x: sanitizeFinite(originOffset[0], 0),
    y: sanitizeFinite(originOffset[1], 0),
    z: sanitizeFinite(originOffset[2], 0),
  };

  function queryFrustum(frustumPlanes, options = {}) {
    return traverseFlatBvhFrustumInto(views, scratch, originState, frustumPlanes, options);
  }

  function queryAabb(minPos, maxPos, options = {}) {
    return traverseFlatBvhAabbInto(views, scratch, originState, minPos, maxPos, options);
  }

  function querySphere(center, radius, options = {}) {
    return traverseFlatBvhSphereInto(views, scratch, originState, center, radius, options);
  }

  function raycast(origin, direction, maxDistance = 1000, options = {}) {
    return traverseFlatBvhRaycast(views, scratch, originState, origin, direction, maxDistance, options);
  }

  function applyOriginShift(dx = 0, dy = 0, dz = 0) {
    originState.x += sanitizeFinite(dx, 0);
    originState.y += sanitizeFinite(dy, 0);
    originState.z += sanitizeFinite(dz, 0);
  }

  function getOriginOffset() {
    return { x: originState.x, y: originState.y, z: originState.z };
  }

  function getRootWorldBounds() {
    if (nodeCount === 0) return null;
    return {
      min: {
        x: nodeFloats[0] + originState.x,
        y: nodeFloats[1] + originState.y,
        z: nodeFloats[2] + originState.z,
      },
      max: {
        x: nodeFloats[4] + originState.x,
        y: nodeFloats[5] + originState.y,
        z: nodeFloats[6] + originState.z,
      },
    };
  }

  function serialize({ cloneBuffers = false } = {}) {
    const outNodeBuf = cloneBuffers ? nodeBuffer.slice(0) : nodeBuffer;
    const outBoundsBuf = cloneBuffers ? primBoundsBuffer.slice(0) : primBoundsBuffer;
    const outOrderBuf = cloneBuffers ? primOrderBuffer.slice(0) : primOrderBuffer;
    const outMaskBuf = cloneBuffers ? primLayerMasksBuffer.slice(0) : primLayerMasksBuffer;
    return {
      magic: FLAT_BVH_MAGIC,
      version: FLAT_BVH_VERSION,
      chunkKey,
      nodeByteStride: FLAT_BVH_NODE_BYTES,
      nodeCount,
      primitiveCount,
      originOffset: [originState.x, originState.y, originState.z],
      nodeBuffer: outNodeBuf,
      primBoundsBuffer: outBoundsBuf,
      primOrderBuffer: outOrderBuf,
      primLayerMasksBuffer: outMaskBuf,
      itemIds: itemIds ? itemIds.slice() : null,
      itemZoneIds: itemZoneIds ? itemZoneIds.slice() : null,
      transferables: [outNodeBuf, outBoundsBuf, outOrderBuf, outMaskBuf],
    };
  }

  function getStats() {
    return {
      chunkKey,
      nodeCount,
      primitiveCount,
      nodeByteStride: FLAT_BVH_NODE_BYTES,
      nodeBufferBytes: nodeBuffer.byteLength,
      totalBinaryBytes:
        nodeBuffer.byteLength +
        primBoundsBuffer.byteLength +
        primOrderBuffer.byteLength +
        primLayerMasksBuffer.byteLength,
    };
  }

  return {
    chunkKey,
    nodeCount,
    primitiveCount,
    nodeByteStride: FLAT_BVH_NODE_BYTES,
    nodeBuffer,
    nodeFloats,
    nodeU32s,
    primBounds,
    primOrder,
    primLayerMasks,
    itemIds,
    itemZoneIds,
    queryFrustum,
    queryAabb,
    querySphere,
    raycast,
    applyOriginShift,
    getOriginOffset,
    getRootWorldBounds,
    serialize,
    getStats,
  };
}

/**
 * 离线/加载期构建区块级 SAH Flat BVH（严格 32B/节点紧凑二进制布局）。
 */
export function buildStaticFlatBvh(items = [], options = {}) {
  return wrapFlatBvhBuffers(buildSahFlatBvhBuffers(items, options));
}

/**
 * 从 serialize() 生成的二进制数据包零拷贝还原 StaticFlatBvh 实例。
 */
export function deserializeStaticFlatBvh(payload) {
  validateFlatBvhSerializedPayload(payload);
  return wrapFlatBvhBuffers({
    chunkKey: payload.chunkKey,
    nodeCount: payload.nodeCount,
    primitiveCount: payload.primitiveCount,
    nodeBuffer: payload.nodeBuffer,
    primBoundsBuffer: payload.primBoundsBuffer,
    primOrderBuffer: payload.primOrderBuffer,
    primLayerMasksBuffer: payload.primLayerMasksBuffer,
    itemIds: payload.itemIds,
    itemZoneIds: payload.itemZoneIds,
    originOffset: payload.originOffset || [0, 0, 0],
  });
}
