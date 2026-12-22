// FlatBvhSahBuilder.js — L1 空间底盘纯无耦合核心子单元：SAH Binned 离线构树与 32B/节点紧凑二进制打包器（FTEngine v0.3.3.0 · R1-DEF-17 · SPEC-ENG-KISS-001 <= 350L）。
// 内存布局（严格 32 字节 / 节点，兼顾 CPU 缓存局部性与 WebGPU StorageBuffer 对齐）：
//   word[0..2] (f32): minX, minY, minZ
//   word[3]    (u32): leftOrFirst（内部节点 = 左子节点索引且右子节点 = left + 1；叶节点 = 首个图元槽位）
//   word[4..6] (f32): maxX, maxY, maxZ
//   word[7]    (u32): count（0 = 内部节点；>0 = 叶节点图元数量）

export const FLAT_BVH_MAGIC = 0x56425446; // 'FTBV' (Little-Endian)
export const FLAT_BVH_VERSION = 1;
export const FLAT_BVH_NODE_BYTES = 32;
export const FLAT_BVH_NODE_WORDS = 8;

const SAH_BIN_COUNT = 12;
const DEFAULT_MAX_LEAF_SIZE = 4;

function sanitizeFinite(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * 归一化图元包围盒（兼容 min/max、center/halfExtents 与 minX..maxZ）。
 */
export function normalizeFlatBvhItemBounds(item) {
  if (item?.min && item?.max) {
    return {
      minX: Math.min(sanitizeFinite(item.min.x), sanitizeFinite(item.max.x)),
      maxX: Math.max(sanitizeFinite(item.min.x), sanitizeFinite(item.max.x)),
      minY: Math.min(sanitizeFinite(item.min.y), sanitizeFinite(item.max.y)),
      maxY: Math.max(sanitizeFinite(item.min.y), sanitizeFinite(item.max.y)),
      minZ: Math.min(sanitizeFinite(item.min.z), sanitizeFinite(item.max.z)),
      maxZ: Math.max(sanitizeFinite(item.min.z), sanitizeFinite(item.max.z)),
    };
  }
  if (item?.center && item?.halfExtents) {
    const cx = sanitizeFinite(item.center.x);
    const cy = sanitizeFinite(item.center.y);
    const cz = sanitizeFinite(item.center.z);
    const hx = Math.abs(sanitizeFinite(item.halfExtents.x, 0.5));
    const hy = Math.abs(sanitizeFinite(item.halfExtents.y, 0.5));
    const hz = Math.abs(sanitizeFinite(item.halfExtents.z, 0.5));
    return { minX: cx - hx, minY: cy - hy, minZ: cz - hz, maxX: cx + hx, maxY: cy + hy, maxZ: cz + hz };
  }
  return {
    minX: Math.min(sanitizeFinite(item?.minX), sanitizeFinite(item?.maxX)),
    maxX: Math.max(sanitizeFinite(item?.minX), sanitizeFinite(item?.maxX)),
    minY: Math.min(sanitizeFinite(item?.minY), sanitizeFinite(item?.maxY)),
    maxY: Math.max(sanitizeFinite(item?.minY), sanitizeFinite(item?.maxY)),
    minZ: Math.min(sanitizeFinite(item?.minZ), sanitizeFinite(item?.maxZ)),
    maxZ: Math.max(sanitizeFinite(item?.minZ), sanitizeFinite(item?.maxZ)),
  };
}

export function computeAabbSurfaceArea(minX, minY, minZ, maxX, maxY, maxZ) {
  const dx = Math.max(0, maxX - minX);
  const dy = Math.max(0, maxY - minY);
  const dz = Math.max(0, maxZ - minZ);
  return 2 * (dx * dy + dy * dz + dz * dx);
}

/**
 * 校验序列化 FlatBVH 数据包头部魔数、版本、32B 步幅与缓冲长度。
 */
export function validateFlatBvhSerializedPayload(payload) {
  if (!payload || payload.magic !== FLAT_BVH_MAGIC) {
    throw new Error(`非法 StaticFlatBvh 魔数：${String(payload?.magic)}`);
  }
  if (payload.version !== FLAT_BVH_VERSION) {
    throw new Error(`不支持的 StaticFlatBvh 版本：${String(payload.version)}`);
  }
  if (payload.nodeByteStride !== FLAT_BVH_NODE_BYTES) {
    throw new Error(`非法 FlatBVH 节点字节步幅：期望 ${FLAT_BVH_NODE_BYTES}，实得 ${payload.nodeByteStride}`);
  }
  if (!payload.nodeBuffer || payload.nodeBuffer.byteLength < payload.nodeCount * FLAT_BVH_NODE_BYTES) {
    throw new Error('StaticFlatBvh nodeBuffer 字节长度不足');
  }
  return true;
}

/**
 * 迭代式 SAH Binned 离线构树并打包为紧凑 32B/节点二进制缓冲集合（零递归爆栈、零 DOM 依赖）。
 */
export function buildSahFlatBvhBuffers(items = [], options = {}) {
  const chunkKey = String(options.chunkKey ?? 'default');
  const maxLeafSize = Math.max(1, Math.min(32, Math.floor(sanitizeFinite(options.maxLeafSize, DEFAULT_MAX_LEAF_SIZE))));
  const n = Array.isArray(items) ? items.length : 0;

  if (n === 0) {
    return {
      chunkKey,
      nodeCount: 0,
      primitiveCount: 0,
      nodeBuffer: new ArrayBuffer(0),
      primBoundsBuffer: new ArrayBuffer(0),
      primOrderBuffer: new ArrayBuffer(0),
      primLayerMasksBuffer: new ArrayBuffer(0),
      itemIds: [],
      itemZoneIds: [],
    };
  }

  const srcMinX = new Float32Array(n);
  const srcMinY = new Float32Array(n);
  const srcMinZ = new Float32Array(n);
  const srcMaxX = new Float32Array(n);
  const srcMaxY = new Float32Array(n);
  const srcMaxZ = new Float32Array(n);
  const srcCx = new Float32Array(n);
  const srcCy = new Float32Array(n);
  const srcCz = new Float32Array(n);
  const srcMasks = new Uint32Array(n);
  const itemIds = new Array(n);
  const itemZoneIds = new Array(n);
  const order = new Uint32Array(n);

  for (let i = 0; i < n; i += 1) {
    const it = items[i];
    const b = normalizeFlatBvhItemBounds(it);
    srcMinX[i] = b.minX; srcMinY[i] = b.minY; srcMinZ[i] = b.minZ;
    srcMaxX[i] = b.maxX; srcMaxY[i] = b.maxY; srcMaxZ[i] = b.maxZ;
    srcCx[i] = (b.minX + b.maxX) * 0.5;
    srcCy[i] = (b.minY + b.maxY) * 0.5;
    srcCz[i] = (b.minZ + b.maxZ) * 0.5;
    srcMasks[i] = (it.layerMask !== undefined ? it.layerMask : 0xffffffff) >>> 0;
    itemIds[i] = it.id !== undefined ? String(it.id) : `static_${i}`;
    itemZoneIds[i] = it.zoneId !== undefined && it.zoneId !== null ? String(it.zoneId) : null;
    order[i] = i;
  }

  const maxNodes = Math.max(1, n * 2 + 1);
  const rawNodeBuffer = new ArrayBuffer(maxNodes * FLAT_BVH_NODE_BYTES);
  const nodeFloats = new Float32Array(rawNodeBuffer);
  const nodeU32s = new Uint32Array(rawNodeBuffer);
  let nextNodeIdx = 1;

  const binCount = new Int32Array(SAH_BIN_COUNT);
  const binMinX = new Float32Array(SAH_BIN_COUNT);
  const binMinY = new Float32Array(SAH_BIN_COUNT);
  const binMinZ = new Float32Array(SAH_BIN_COUNT);
  const binMaxX = new Float32Array(SAH_BIN_COUNT);
  const binMaxY = new Float32Array(SAH_BIN_COUNT);
  const binMaxZ = new Float32Array(SAH_BIN_COUNT);
  const leftArea = new Float32Array(SAH_BIN_COUNT - 1);
  const leftCount = new Int32Array(SAH_BIN_COUNT - 1);

  const taskNode = new Int32Array(128);
  const taskStart = new Int32Array(128);
  const taskCount = new Int32Array(128);
  let sp = 0;
  taskNode[sp] = 0; taskStart[sp] = 0; taskCount[sp] = n; sp += 1;

  const cArrs = [srcCx, srcCy, srcCz];

  while (sp > 0) {
    sp -= 1;
    const nodeIdx = taskNode[sp];
    const start = taskStart[sp];
    const count = taskCount[sp];
    const end = start + count;

    let bMinX = Infinity, bMinY = Infinity, bMinZ = Infinity;
    let bMaxX = -Infinity, bMaxY = -Infinity, bMaxZ = -Infinity;
    let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
    let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;

    for (let i = start; i < end; i += 1) {
      const p = order[i];
      if (srcMinX[p] < bMinX) bMinX = srcMinX[p];
      if (srcMinY[p] < bMinY) bMinY = srcMinY[p];
      if (srcMinZ[p] < bMinZ) bMinZ = srcMinZ[p];
      if (srcMaxX[p] > bMaxX) bMaxX = srcMaxX[p];
      if (srcMaxY[p] > bMaxY) bMaxY = srcMaxY[p];
      if (srcMaxZ[p] > bMaxZ) bMaxZ = srcMaxZ[p];
      const cx = srcCx[p], cy = srcCy[p], cz = srcCz[p];
      if (cx < cMinX) cMinX = cx;
      if (cx > cMaxX) cMaxX = cx;
      if (cy < cMinY) cMinY = cy;
      if (cy > cMaxY) cMaxY = cy;
      if (cz < cMinZ) cMinZ = cz;
      if (cz > cMaxZ) cMaxZ = cz;
    }

    const base = nodeIdx * FLAT_BVH_NODE_WORDS;
    nodeFloats[base + 0] = bMinX; nodeFloats[base + 1] = bMinY; nodeFloats[base + 2] = bMinZ;
    nodeFloats[base + 4] = bMaxX; nodeFloats[base + 5] = bMaxY; nodeFloats[base + 6] = bMaxZ;

    if (count <= maxLeafSize) {
      nodeU32s[base + 3] = start >>> 0;
      nodeU32s[base + 7] = count >>> 0;
      continue;
    }

    const parentArea = computeAabbSurfaceArea(bMinX, bMinY, bMinZ, bMaxX, bMaxY, bMaxZ);
    let bestAxis = -1;
    let bestSplitPos = 0;
    let bestCost = count * parentArea;
    const cMins = [cMinX, cMinY, cMinZ];
    const cMaxs = [cMaxX, cMaxY, cMaxZ];

    for (let axis = 0; axis < 3; axis += 1) {
      const extent = cMaxs[axis] - cMins[axis];
      if (extent <= 1e-5) continue;

      binCount.fill(0);
      for (let b = 0; b < SAH_BIN_COUNT; b += 1) {
        binMinX[b] = Infinity; binMinY[b] = Infinity; binMinZ[b] = Infinity;
        binMaxX[b] = -Infinity; binMaxY[b] = -Infinity; binMaxZ[b] = -Infinity;
      }

      const scale = SAH_BIN_COUNT / extent;
      const cMin = cMins[axis];
      const cArr = cArrs[axis];

      for (let i = start; i < end; i += 1) {
        const p = order[i];
        let b = Math.floor((cArr[p] - cMin) * scale);
        if (b < 0) b = 0;
        else if (b >= SAH_BIN_COUNT) b = SAH_BIN_COUNT - 1;
        binCount[b] += 1;
        if (srcMinX[p] < binMinX[b]) binMinX[b] = srcMinX[p];
        if (srcMinY[p] < binMinY[b]) binMinY[b] = srcMinY[p];
        if (srcMinZ[p] < binMinZ[b]) binMinZ[b] = srcMinZ[p];
        if (srcMaxX[p] > binMaxX[b]) binMaxX[b] = srcMaxX[p];
        if (srcMaxY[p] > binMaxY[b]) binMaxY[b] = srcMaxY[p];
        if (srcMaxZ[p] > binMaxZ[b]) binMaxZ[b] = srcMaxZ[p];
      }

      let lx0 = Infinity, ly0 = Infinity, lz0 = Infinity;
      let lx1 = -Infinity, ly1 = -Infinity, lz1 = -Infinity;
      let lCnt = 0;
      for (let b = 0; b < SAH_BIN_COUNT - 1; b += 1) {
        if (binCount[b] > 0) {
          lCnt += binCount[b];
          if (binMinX[b] < lx0) lx0 = binMinX[b];
          if (binMinY[b] < ly0) ly0 = binMinY[b];
          if (binMinZ[b] < lz0) lz0 = binMinZ[b];
          if (binMaxX[b] > lx1) lx1 = binMaxX[b];
          if (binMaxY[b] > ly1) ly1 = binMaxY[b];
          if (binMaxZ[b] > lz1) lz1 = binMaxZ[b];
        }
        leftCount[b] = lCnt;
        leftArea[b] = lCnt > 0 ? computeAabbSurfaceArea(lx0, ly0, lz0, lx1, ly1, lz1) : 0;
      }

      let rx0 = Infinity, ry0 = Infinity, rz0 = Infinity;
      let rx1 = -Infinity, ry1 = -Infinity, rz1 = -Infinity;
      let rCnt = 0;
      for (let b = SAH_BIN_COUNT - 1; b >= 1; b -= 1) {
        if (binCount[b] > 0) {
          rCnt += binCount[b];
          if (binMinX[b] < rx0) rx0 = binMinX[b];
          if (binMinY[b] < ry0) ry0 = binMinY[b];
          if (binMinZ[b] < rz0) rz0 = binMinZ[b];
          if (binMaxX[b] > rx1) rx1 = binMaxX[b];
          if (binMaxY[b] > ry1) ry1 = binMaxY[b];
          if (binMaxZ[b] > rz1) rz1 = binMaxZ[b];
        }
        const splitIdx = b - 1;
        const lc = leftCount[splitIdx];
        if (lc === 0 || rCnt === 0) continue;
        const cost = 0.5 * parentArea + lc * leftArea[splitIdx] + rCnt * computeAabbSurfaceArea(rx0, ry0, rz0, rx1, ry1, rz1);
        if (cost < bestCost) {
          bestCost = cost;
          bestAxis = axis;
          bestSplitPos = cMin + (b * extent) / SAH_BIN_COUNT;
        }
      }
    }

    let mid = start;
    if (bestAxis >= 0) {
      const cArr = cArrs[bestAxis];
      let i = start;
      let j = end - 1;
      while (i <= j) {
        if (cArr[order[i]] < bestSplitPos) i += 1;
        else { const tmp = order[i]; order[i] = order[j]; order[j] = tmp; j -= 1; }
      }
      mid = i;
    }

    if (mid <= start || mid >= end) {
      mid = start + (count >> 1);
      if (mid <= start || mid >= end) {
        nodeU32s[base + 3] = start >>> 0;
        nodeU32s[base + 7] = count >>> 0;
        continue;
      }
    }

    const leftIdx = nextNodeIdx;
    const rightIdx = nextNodeIdx + 1;
    nextNodeIdx += 2;
    nodeU32s[base + 3] = leftIdx >>> 0;
    nodeU32s[base + 7] = 0;

    taskNode[sp] = rightIdx; taskStart[sp] = mid; taskCount[sp] = end - mid; sp += 1;
    taskNode[sp] = leftIdx; taskStart[sp] = start; taskCount[sp] = mid - start; sp += 1;
  }

  const finalNodeBuffer = rawNodeBuffer.slice(0, nextNodeIdx * FLAT_BVH_NODE_BYTES);
  const primBoundsBuffer = new ArrayBuffer(n * 6 * 4);
  const primBounds = new Float32Array(primBoundsBuffer);
  const primLayerMasksBuffer = new ArrayBuffer(n * 4);
  const primLayerMasks = new Uint32Array(primLayerMasksBuffer);

  for (let i = 0; i < n; i += 1) {
    const orig = order[i];
    const pb = i * 6;
    primBounds[pb + 0] = srcMinX[orig]; primBounds[pb + 1] = srcMinY[orig]; primBounds[pb + 2] = srcMinZ[orig];
    primBounds[pb + 3] = srcMaxX[orig]; primBounds[pb + 4] = srcMaxY[orig]; primBounds[pb + 5] = srcMaxZ[orig];
    primLayerMasks[i] = srcMasks[orig];
  }

  return {
    chunkKey,
    nodeCount: nextNodeIdx,
    primitiveCount: n,
    nodeBuffer: finalNodeBuffer,
    primBoundsBuffer,
    primOrderBuffer: order.buffer,
    primLayerMasksBuffer,
    itemIds,
    itemZoneIds,
  };
}
