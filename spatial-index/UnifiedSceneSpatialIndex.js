// UnifiedSceneSpatialIndex.js — 统一场景空间底盘门面聚合器（一套底盘六方复用）。
// 聚合三大核心结构：
//   1. 静态区块级离线 Flat BVH（StaticFlatBvh）
//   2. 动态实体三尺度 3D 空间哈希网格（MultiScaleSpatialGrid: 4m/16m/64m）
//   3. 室内外分区与门洞图（ZonePortalGraph）
// 对外统一暴露 6 大消费接口：
//   ① 渲染可见性裁剪（queryRenderVisible）
//   ② 物理宽相桥接 physics-kit（queryPhysicsBroadphase / createPhysicsBroadphaseAdapter）
//   ③ AI 感知范围查询（queryAiPerception）
//   ④ 联机 AOI 兴趣集（queryNetworkAoi）
//   ⑤ 射线拾取供准星与 FTEditor（raycastPick）
//   ⑥ 3D 音频距衰优先级 Top-K 裁切（queryAudioSources）

import {
  buildStaticFlatBvh,
  deserializeStaticFlatBvh,
} from './StaticFlatBvh.js';
import { createMultiScaleSpatialGrid } from './MultiScaleSpatialGrid.js';
import { DEFAULT_EXTERIOR_ZONE_ID, createZonePortalGraph } from './ZonePortalGraph.js';

export const SPATIAL_ENTITY_CATEGORIES = Object.freeze({
  RENDERABLE: 1 << 0,
  PHYSICS: 1 << 1,
  AI_AGENT: 1 << 2,
  NETWORK_ACTOR: 1 << 3,
  PICKABLE: 1 << 4,
  AUDIO_SOURCE: 1 << 5,
  LIGHT: 1 << 6,
  ALL: 0xffffffff,
});

function sanitizeFinite(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * 创建统一场景空间索引门面（零 DOM、零外部依赖、支持 100m 整格漂移全链路同步）。
 */
export function createUnifiedSceneSpatialIndex(options = {}) {
  const staticChunks = new Map(); // chunkKey -> { chunkKey, bvh, isExteriorChunk, itemsMeta }
  let activeChunkKeys = null; // null = 全部已注册静态区块均活跃；Set<string> = 仅活跃区块
  const dynamicGrid = createMultiScaleSpatialGrid(options.dynamicGridOptions);
  const zoneGraph = createZonePortalGraph();

  let totalOriginShiftX = 0;
  let totalOriginShiftY = 0;
  let totalOriginShiftZ = 0;

  /**
   * 注册静态区块：支持直接传入已构建 StaticFlatBvh、serialize() 二进制包，或静态图元数组即时建树。
   */
  function registerStaticChunk(chunkKey, bvhOrPayloadOrItems, chunkOptions = {}) {
    const key = String(chunkKey);
    let bvh;
    if (bvhOrPayloadOrItems && typeof bvhOrPayloadOrItems.queryFrustum === 'function') {
      bvh = bvhOrPayloadOrItems;
    } else if (bvhOrPayloadOrItems && bvhOrPayloadOrItems.nodeBuffer instanceof ArrayBuffer) {
      bvh = deserializeStaticFlatBvh(bvhOrPayloadOrItems);
    } else {
      bvh = buildStaticFlatBvh(Array.isArray(bvhOrPayloadOrItems) ? bvhOrPayloadOrItems : [], {
        chunkKey: key,
        maxLeafSize: chunkOptions.maxLeafSize,
      });
    }

    staticChunks.set(key, {
      chunkKey: key,
      bvh,
      isExteriorChunk: chunkOptions.isExteriorChunk !== false,
      zoneId: chunkOptions.zoneId ? String(chunkOptions.zoneId) : null,
      itemsMeta: chunkOptions.itemsMeta || null,
    });
    return bvh;
  }

  function unregisterStaticChunk(chunkKey) {
    return staticChunks.delete(String(chunkKey));
  }

  function setActiveChunkKeys(keysIterable) {
    if (keysIterable === null || keysIterable === undefined) {
      activeChunkKeys = null;
      return;
    }
    activeChunkKeys = new Set();
    for (const k of keysIterable) {
      activeChunkKeys.add(String(k));
    }
  }

  function getActiveStaticChunks() {
    const list = [];
    for (const entry of staticChunks.values()) {
      if (activeChunkKeys !== null && !activeChunkKeys.has(entry.chunkKey)) continue;
      list.push(entry);
    }
    return list;
  }

  // 动态体管理直通
  function upsertDynamicEntity(spec) {
    return dynamicGrid.upsert(spec);
  }

  function updateDynamicEntityPosition(handleOrId, x, y, z) {
    return dynamicGrid.updatePosition(handleOrId, x, y, z);
  }

  function removeDynamicEntity(handleOrId) {
    return dynamicGrid.remove(handleOrId);
  }

  function getDynamicEntity(handleOrId) {
    return dynamicGrid.getEntity(handleOrId);
  }

  // =========================================================================
  // 消费接口 ①：渲染可见性裁剪（Zone/Portal + 区块 Flat BVH + 动态多尺度网格）
  // =========================================================================
  function queryRenderVisible(frustumPlanes, cameraPos, options = {}) {
    const zoneEval = zoneGraph.evaluateVisibleZones(cameraPos, frustumPlanes, options.zoneOptions);
    const allowedZoneSet = zoneEval.visibleZoneIds;
    const layerMask = options.layerMask !== undefined ? options.layerMask >>> 0 : 0xffffffff;

    const visibleStaticChunks = [];
    let totalStaticVisible = 0;
    let totalVisitedBvhNodes = 0;
    let totalPrunedBvhNodes = 0;
    let skippedExteriorChunks = 0;

    for (const chunk of getActiveStaticChunks()) {
      if (!zoneEval.fallbackMode) {
        if (!zoneEval.renderExterior && chunk.isExteriorChunk && !chunk.zoneId) {
          skippedExteriorChunks += 1;
          continue;
        }
        if (chunk.zoneId && allowedZoneSet && !allowedZoneSet.has(chunk.zoneId)) {
          continue;
        }
      }

      const res = chunk.bvh.queryFrustum(frustumPlanes, {
        layerMask,
        allowedZoneSet,
      });
      totalVisitedBvhNodes += res.stats.visitedNodes;
      totalPrunedBvhNodes += res.stats.prunedNodes;
      if (res.indices.length > 0) {
        totalStaticVisible += res.indices.length;
        visibleStaticChunks.push({
          chunkKey: chunk.chunkKey,
          indices: res.indices,
          ids: options.includeIds ? res.indices.map((idx) => chunk.bvh.itemIds[idx]) : undefined,
        });
      }
    }

    const dynamicSlots = dynamicGrid.queryFrustum(frustumPlanes, {
      categoryMask: options.categoryMask ?? SPATIAL_ENTITY_CATEGORIES.RENDERABLE,
      layerMask,
      allowedZoneSet,
      returnEntities: Boolean(options.returnDynamicEntities),
    });

    // 若关闭室外地表且处于非回退态，过滤掉归属室外/默认室外的动态体
    let visibleDynamic = dynamicSlots;
    if (!zoneEval.fallbackMode && !zoneEval.renderExterior) {
      visibleDynamic = dynamicSlots.filter((item) => {
        const entity = typeof item === 'number' ? dynamicGrid.getEntity(item) : item;
        if (!entity) return false;
        const zId = entity.zoneId;
        return Boolean(zId && zId !== DEFAULT_EXTERIOR_ZONE_ID && allowedZoneSet?.has(zId));
      });
    }

    return {
      zoneVisibility: zoneEval,
      staticChunks: visibleStaticChunks,
      dynamic: visibleDynamic,
      stats: {
        totalStaticVisible,
        totalDynamicVisible: visibleDynamic.length,
        totalVisitedBvhNodes,
        totalPrunedBvhNodes,
        skippedExteriorChunks,
      },
    };
  }

  // =========================================================================
  // 消费接口 ②：物理宽相桥接（兼容 FTEngine/physics-kit）
  // =========================================================================
  function queryPhysicsBroadphase(aabb, options = {}) {
    const min = aabb.min || { x: aabb.minX, y: aabb.minY, z: aabb.minZ };
    const max = aabb.max || { x: aabb.maxX, y: aabb.maxY, z: aabb.maxZ };
    const layerMask = options.layerMask !== undefined ? options.layerMask >>> 0 : 0xffffffff;

    const staticHits = [];
    for (const chunk of getActiveStaticChunks()) {
      const indices = chunk.bvh.queryAabb(min, max, { layerMask });
      for (let i = 0; i < indices.length; i += 1) {
        const idx = indices[i];
        staticHits.push({
          chunkKey: chunk.chunkKey,
          index: idx,
          id: chunk.bvh.itemIds[idx],
        });
      }
    }

    const dynamicHits = dynamicGrid.queryAabb(min, max, {
      categoryMask: SPATIAL_ENTITY_CATEGORIES.PHYSICS,
      layerMask,
      returnEntities: true,
    });

    return { staticHits, dynamicHits };
  }

  function createPhysicsBroadphaseAdapter() {
    return {
      queryAabb(aabb, layerMask = 0xffffffff) {
        return queryPhysicsBroadphase(aabb, { layerMask });
      },
      raycast(origin, direction, maxDistance = 1000, layerMask = 0xffffffff) {
        return raycastPick(origin, direction, maxDistance, {
          includeStatic: true,
          includeDynamic: true,
          categoryMask: SPATIAL_ENTITY_CATEGORIES.PHYSICS,
          layerMask,
        });
      },
    };
  }

  // =========================================================================
  // 消费接口 ③：AI 感知范围查询（距离 + 可选视野锥 + 阵营过滤）
  // =========================================================================
  function queryAiPerception(origin, radius, options = {}) {
    const candidates = dynamicGrid.querySphere(origin, radius, {
      categoryMask: options.categoryMask ?? SPATIAL_ENTITY_CATEGORIES.AI_AGENT,
      layerMask: options.layerMask,
      returnEntities: true,
    });

    const excludeId = options.excludeId ? String(options.excludeId) : null;
    const forward = options.forward || null;
    const minFovCos = options.minFovCos !== undefined ? sanitizeFinite(options.minFovCos, -1) : -1;
    let fwdX = 0, fwdY = 0, fwdZ = 0;
    let useFov = false;
    if (forward && minFovCos > -0.999) {
      const len = Math.hypot(forward.x, forward.y, forward.z);
      if (len > 1e-6) {
        fwdX = forward.x / len;
        fwdY = forward.y / len;
        fwdZ = forward.z / len;
        useFov = true;
      }
    }

    const results = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const e = candidates[i];
      if (excludeId && e.id === excludeId) continue;
      if (typeof options.predicate === 'function' && !options.predicate(e)) continue;

      if (useFov && e.distance > 1e-4) {
        const dx = (e.x - origin.x) / e.distance;
        const dy = (e.y - origin.y) / e.distance;
        const dz = (e.z - origin.z) / e.distance;
        if (dx * fwdX + dy * fwdY + dz * fwdZ < minFovCos) continue;
      }
      results.push(e);
    }

    results.sort((a, b) => a.distanceSq - b.distanceSq);
    return results;
  }

  // =========================================================================
  // 消费接口 ④：联机 AOI 兴趣集查询（供 FTCommonTools/net-sync 同步裁剪）
  // =========================================================================
  function queryNetworkAoi(viewerPos, radius, options = {}) {
    const list = dynamicGrid.querySphere(viewerPos, radius, {
      categoryMask: options.categoryMask ?? SPATIAL_ENTITY_CATEGORIES.NETWORK_ACTOR,
      layerMask: options.layerMask,
      returnEntities: true,
    });
    list.sort((a, b) => a.distanceSq - b.distanceSq);
    const maxCount = options.maxCount !== undefined ? Math.max(0, Math.floor(options.maxCount)) : list.length;
    return list.length > maxCount ? list.slice(0, maxCount) : list;
  }

  // =========================================================================
  // 消费接口 ⑤：射线拾取（供准星瞄准与 FTEditor 场景点选）
  // =========================================================================
  function raycastPick(origin, direction, maxDistance = 1000, options = {}) {
    const includeStatic = options.includeStatic !== false;
    const includeDynamic = options.includeDynamic !== false;
    const layerMask = options.layerMask !== undefined ? options.layerMask >>> 0 : 0xffffffff;
    const allowedZoneSet = options.allowedZoneSet instanceof Set ? options.allowedZoneSet : null;

    let bestHit = {
      hit: false,
      kind: null,
      distance: Infinity,
      id: null,
      chunkKey: null,
      index: -1,
      point: null,
    };

    if (includeStatic) {
      for (const chunk of getActiveStaticChunks()) {
        const res = chunk.bvh.raycast(origin, direction, Math.min(maxDistance, bestHit.distance), {
          layerMask,
          allowedZoneSet,
        });
        if (res.hit && res.distance < bestHit.distance) {
          bestHit = {
            hit: true,
            kind: 'static',
            distance: res.distance,
            id: res.id,
            chunkKey: chunk.chunkKey,
            index: res.index,
            zoneId: res.zoneId,
            point: res.point,
          };
        }
      }
    }

    if (includeDynamic) {
      const dynHit = dynamicGrid.raycast(origin, direction, Math.min(maxDistance, bestHit.distance), {
        categoryMask: options.categoryMask ?? SPATIAL_ENTITY_CATEGORIES.PICKABLE,
        layerMask,
        allowedZoneSet,
      });
      if (dynHit.hit && dynHit.distance < bestHit.distance) {
        bestHit = {
          hit: true,
          kind: 'dynamic',
          distance: dynHit.distance,
          id: dynHit.id,
          chunkKey: null,
          index: dynHit.slot,
          zoneId: dynHit.zoneId,
          userData: dynHit.userData,
          point: dynHit.point,
        };
      }
    }

    return bestHit;
  }

  // =========================================================================
  // 消费接口 ⑥：3D 音频距衰优先级 Top-K 裁切（防大世界同时爆音轨）
  // =========================================================================
  function queryAudioSources(listenerPos, options = {}) {
    const maxVoices = Math.max(1, Math.floor(sanitizeFinite(options.maxVoices, 12)));
    const maxDistance = Math.max(1, sanitizeFinite(options.maxDistance, 80));

    const candidates = dynamicGrid.querySphere(listenerPos, maxDistance, {
      categoryMask: SPATIAL_ENTITY_CATEGORIES.AUDIO_SOURCE,
      layerMask: options.layerMask,
      includeEntityRadius: false,
      returnEntities: true,
    });

    const scored = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const e = candidates[i];
      const basePriority = sanitizeFinite(e.userData?.priority, 1.0);
      const sourceMaxDist = Math.max(1, sanitizeFinite(e.userData?.maxDistance, maxDistance));
      if (e.distance > sourceMaxDist) continue;
      const attenuation = Math.max(0, 1 - e.distance / sourceMaxDist);
      const score = basePriority * attenuation * attenuation;
      scored.push({
        id: e.id,
        distance: e.distance,
        attenuation,
        priority: basePriority,
        score,
        position: { x: e.x, y: e.y, z: e.z },
        userData: e.userData,
      });
    }

    scored.sort((a, b) => b.score - a.score || a.distance - b.distance);
    return {
      totalInRange: scored.length,
      activeVoices: scored.slice(0, maxVoices),
      culledCount: Math.max(0, scored.length - maxVoices),
    };
  }

  /**
   * 100m 整格原点漂移全链路同步（StaticFlatBvh + MultiScaleSpatialGrid + ZonePortalGraph 误差严格 0.000000m）。
   */
  function applyOriginShift(dx = 0, dy = 0, dz = 0) {
    const sdx = sanitizeFinite(dx, 0);
    const sdy = sanitizeFinite(dy, 0);
    const sdz = sanitizeFinite(dz, 0);
    totalOriginShiftX += sdx;
    totalOriginShiftY += sdy;
    totalOriginShiftZ += sdz;

    for (const chunk of staticChunks.values()) {
      chunk.bvh.applyOriginShift(sdx, sdy, sdz);
    }
    dynamicGrid.applyOriginShift(sdx, sdy, sdz);
    zoneGraph.applyOriginShift(sdx, sdy, sdz);
  }

  function getStats() {
    let staticChunkCount = 0;
    let totalStaticPrimitives = 0;
    let totalStaticNodes = 0;
    for (const chunk of staticChunks.values()) {
      staticChunkCount += 1;
      totalStaticPrimitives += chunk.bvh.primitiveCount;
      totalStaticNodes += chunk.bvh.nodeCount;
    }
    return {
      staticChunkCount,
      activeStaticChunkCount: activeChunkKeys ? activeChunkKeys.size : staticChunkCount,
      totalStaticPrimitives,
      totalStaticNodes,
      dynamicGrid: dynamicGrid.getStats(),
      zoneGraph: zoneGraph.getStats(),
      originOffset: { x: totalOriginShiftX, y: totalOriginShiftY, z: totalOriginShiftZ },
    };
  }

  return {
    dynamicGrid,
    zoneGraph,
    registerStaticChunk,
    unregisterStaticChunk,
    setActiveChunkKeys,
    upsertDynamicEntity,
    updateDynamicEntityPosition,
    removeDynamicEntity,
    getDynamicEntity,
    queryRenderVisible,
    queryPhysicsBroadphase,
    createPhysicsBroadphaseAdapter,
    queryAiPerception,
    queryNetworkAoi,
    raycastPick,
    queryAudioSources,
    applyOriginShift,
    getStats,
  };
}
