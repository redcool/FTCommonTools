// SpatialCullerRegistry.js — 可插拔空间剔除工具统一契约（ISpatialCuller）与全局策略注册表（FTCommonTools v0.3.1.0 · <=240L）。
// 设计理念：
//   - FlatBVH / Hash3DSpace / Unity-Style CullingGroup / HybridScene 以及任何未来自定义算法（Octree / GPU Compute）全部实现同一套 ISpatialCuller 接口；
//   - 业务层只需喂入同一份标准数据（[{id, x, y, z, radius}] 或 Float32Array），即可按需一行切换剔除后端并得到完全一致的结果结构，零代码改动！

import { buildStaticFlatBvh } from './StaticFlatBvh.js';
import { createMultiScaleSpatialGrid } from './MultiScaleSpatialGrid.js';
import { createBoundingSphereCullingGroup } from './BoundingSphereCullingGroup.js';
import { createUnifiedSceneSpatialIndex, SPATIAL_ENTITY_CATEGORIES } from './UnifiedSceneSpatialIndex.js';

export const SPATIAL_CULLER_TYPES = Object.freeze({
  FLAT_BVH: 'flat_bvh',
  HASH_3D_SPACE: 'hash_3d_space',
  CULLING_GROUP: 'culling_group',
  HYBRID_SCENE: 'hybrid_scene',
});

const REQUIRED_METHODS = Object.freeze([
  'setItems', 'updateItem', 'removeItem', 'applyOriginShift', 'queryFrustum', 'querySphere', 'getCapabilities', 'dispose',
]);

/** 校验任意自定义剔除工具是否完整实现 ISpatialCuller 契约（快速暴露接口违约）。 */
export function assertValidSpatialCuller(culler, label = 'ISpatialCuller') {
  if (!culler || typeof culler !== 'object') throw new TypeError(`${label}: must be an object`);
  for (let i = 0; i < REQUIRED_METHODS.length; i += 1) {
    const m = REQUIRED_METHODS[i];
    if (typeof culler[m] !== 'function') throw new TypeError(`${label}: missing required method "${m}()"`);
  }
  return culler;
}

function toVec3Obj(p) {
  if (!p) return { x: 0, y: 0, z: 0 };
  return Array.isArray(p) || ArrayBuffer.isView(p)
    ? { x: Number(p[0]) || 0, y: Number(p[1]) || 0, z: Number(p[2]) || 0 }
    : { x: Number(p.x) || 0, y: Number(p.y) || 0, z: Number(p.z) || 0 };
}

function normalizeInputItems(items) {
  if (!items) return [];
  if (items instanceof Float32Array) {
    const n = Math.floor(items.length / 4);
    const out = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const o = i * 4;
      out[i] = { id: i, x: items[o], y: items[o + 1], z: items[o + 2], radius: Math.max(0.01, items[o + 3]) };
    }
    return out;
  }
  return items.map((it, i) => ({
    id: it.id !== undefined ? it.id : i,
    x: Number(it.x ?? it.position?.[0]) || 0,
    y: Number(it.y ?? it.position?.[1]) || 0,
    z: Number(it.z ?? it.position?.[2]) || 0,
    radius: Math.max(0.01, Number(it.radius ?? it.r) || 0.5),
    min: it.min || null,
    max: it.max || null,
    layerMask: it.layerMask,
    categoryMask: it.categoryMask,
    isStatic: it.isStatic,
  }));
}

/** 适配器 1：StaticFlatBvh → ISpatialCuller（静态大场景/建筑/地形块极速 SAH BVH 剔除）。 */
function createFlatBvhCullerAdapter(options = {}) {
  let bvh = null;
  let itemMap = new Map();
  let dirty = false;

  function rebuildIfNeeded() {
    if (!dirty && bvh) return;
    const list = [];
    for (const it of itemMap.values()) {
      const r = it.radius;
      const mn = it.min, mx = it.max;
      list.push({
        id: it.id,
        minX: mn ? (mn.x ?? mn[0]) : it.x - r, minY: mn ? (mn.y ?? mn[1]) : it.y - r, minZ: mn ? (mn.z ?? mn[2]) : it.z - r,
        maxX: mx ? (mx.x ?? mx[0]) : it.x + r, maxY: mx ? (mx.y ?? mx[1]) : it.y + r, maxZ: mx ? (mx.z ?? mx[2]) : it.z + r,
        layerMask: it.layerMask ?? 0xffffffff,
      });
    }
    bvh = buildStaticFlatBvh(list, { maxLeafSize: options.maxLeafSize ?? 4 });
    dirty = false;
  }

  return {
    name: SPATIAL_CULLER_TYPES.FLAT_BVH,
    getCapabilities: () => ({ dynamicUpdate: false, distanceBands: false, stateEvents: false, exactAabb: true, originShift: true }),
    setItems(items) {
      itemMap.clear();
      const norm = normalizeInputItems(items);
      for (let i = 0; i < norm.length; i += 1) itemMap.set(norm[i].id, norm[i]);
      dirty = true;
      rebuildIfNeeded();
      return itemMap.size;
    },
    updateItem(id, x, y, z, radius = 0.5) {
      itemMap.set(id, { id, x: Number(x) || 0, y: Number(y) || 0, z: Number(z) || 0, radius: Math.max(0.01, Number(radius) || 0.5) });
      dirty = true;
    },
    removeItem(id) {
      const ok = itemMap.delete(id);
      if (ok) dirty = true;
      return ok;
    },
    applyOriginShift(dx = 0, dy = 0, dz = 0) {
      for (const it of itemMap.values()) { it.x += dx; it.y += dy; it.z += dz; }
      if (bvh) bvh.applyOriginShift(dx, dy, dz);
    },
    queryFrustum(frustumPlanes, camPos3, qOpts = {}) {
      rebuildIfNeeded();
      if (!bvh || itemMap.size === 0) return { ids: [], count: 0, stats: { backend: 'flat_bvh', tested: 0, visible: 0 } };
      const res = bvh.queryFrustum(frustumPlanes, qOpts);
      const ids = res.indices.map((idx) => bvh.itemIds[idx]);
      return { ids, count: ids.length, stats: { backend: 'flat_bvh', tested: res.stats.visitedNodes, pruned: res.stats.prunedNodes, visible: ids.length } };
    },
    querySphere(center3, radius, qOpts = {}) {
      rebuildIfNeeded();
      if (!bvh || itemMap.size === 0) return { ids: [], count: 0, stats: { backend: 'flat_bvh', tested: 0, visible: 0 } };
      const raw = bvh.querySphere(toVec3Obj(center3), radius, qOpts);
      const idxs = Array.isArray(raw) ? raw : (raw?.indices || []);
      const ids = idxs.map((idx) => bvh.itemIds[idx]);
      return { ids, count: ids.length, stats: { backend: 'flat_bvh', tested: itemMap.size, visible: ids.length } };
    },
    getItemCount: () => itemMap.size,
    dispose() { itemMap.clear(); bvh = null; dirty = false; },
  };
}

/** 适配器 2：MultiScaleSpatialGrid (4m/16m/64m) → ISpatialCuller（高频动态实体/角色/弹道 3D 哈希剔除）。 */
function createHash3dCullerAdapter(options = {}) {
  let grid = createMultiScaleSpatialGrid(options);
  return {
    name: SPATIAL_CULLER_TYPES.HASH_3D_SPACE,
    getCapabilities: () => ({ dynamicUpdate: true, distanceBands: false, stateEvents: false, exactAabb: true, originShift: true }),
    setItems(items) {
      grid = createMultiScaleSpatialGrid(options);
      const norm = normalizeInputItems(items);
      for (let i = 0; i < norm.length; i += 1) {
        const it = norm[i];
        grid.upsert({ id: it.id, x: it.x, y: it.y, z: it.z, radius: it.radius, categoryMask: it.categoryMask ?? SPATIAL_ENTITY_CATEGORIES.RENDERABLE });
      }
      return norm.length;
    },
    updateItem(id, x, y, z, radius) {
      if (grid.getEntity(id)) {
        if (radius !== undefined) grid.upsert({ id, x, y, z, radius, categoryMask: SPATIAL_ENTITY_CATEGORIES.RENDERABLE });
        else grid.updatePosition(id, x, y, z);
      } else {
        grid.upsert({ id, x, y, z, radius: Math.max(0.01, Number(radius) || 0.5), categoryMask: SPATIAL_ENTITY_CATEGORIES.RENDERABLE });
      }
    },
    removeItem(id) { return grid.remove(id); },
    applyOriginShift(dx = 0, dy = 0, dz = 0) { grid.applyOriginShift(dx, dy, dz); },
    queryFrustum(frustumPlanes, camPos3, qOpts = {}) {
      const slots = grid.queryFrustum(frustumPlanes, { categoryMask: qOpts.categoryMask ?? SPATIAL_ENTITY_CATEGORIES.RENDERABLE, returnEntities: true });
      const ids = slots.map((s) => s.id);
      return { ids, count: ids.length, stats: { backend: 'hash_3d_space', tested: grid.getStats?.()?.entityCount ?? ids.length, visible: ids.length } };
    },
    querySphere(center3, radius, qOpts = {}) {
      const slots = grid.querySphere(toVec3Obj(center3), radius, { categoryMask: qOpts.categoryMask ?? SPATIAL_ENTITY_CATEGORIES.RENDERABLE, returnEntities: true });
      const ids = slots.map((s) => s.id);
      return { ids, count: ids.length, stats: { backend: 'hash_3d_space', tested: grid.getStats?.()?.entityCount ?? ids.length, visible: ids.length } };
    },
    getItemCount: () => grid.getStats?.()?.entityCount ?? 0,
    dispose() { grid.clear?.(); },
  };
}

/** 适配器 3：UnifiedSceneSpatialIndex → ISpatialCuller（静态自动入 FlatBVH + 动态自动入 Hash3D）。 */
function createHybridSceneCullerAdapter(options = {}) {
  let idx = createUnifiedSceneSpatialIndex(options);
  let staticBvh = null;
  let totalCount = 0;
  return {
    name: SPATIAL_CULLER_TYPES.HYBRID_SCENE,
    getCapabilities: () => ({ dynamicUpdate: true, distanceBands: false, stateEvents: false, exactAabb: true, originShift: true }),
    setItems(items) {
      idx = createUnifiedSceneSpatialIndex(options);
      staticBvh = null;
      const norm = normalizeInputItems(items);
      const statics = [];
      for (let i = 0; i < norm.length; i += 1) {
        const it = norm[i];
        if (it.isStatic === true) {
          const r = it.radius;
          const mn = it.min, mx = it.max;
          statics.push({
            id: it.id,
            minX: mn ? (mn.x ?? mn[0]) : it.x - r, minY: mn ? (mn.y ?? mn[1]) : it.y - r, minZ: mn ? (mn.z ?? mn[2]) : it.z - r,
            maxX: mx ? (mx.x ?? mx[0]) : it.x + r, maxY: mx ? (mx.y ?? mx[1]) : it.y + r, maxZ: mx ? (mx.z ?? mx[2]) : it.z + r,
          });
        } else {
          idx.upsertDynamicEntity({ id: it.id, x: it.x, y: it.y, z: it.z, radius: it.radius, categoryMask: SPATIAL_ENTITY_CATEGORIES.RENDERABLE });
        }
      }
      if (statics.length > 0) staticBvh = idx.registerStaticChunk('default_static', statics);
      totalCount = norm.length;
      return totalCount;
    },
    updateItem(id, x, y, z, radius) {
      if (idx.getDynamicEntity(id)) idx.updateDynamicEntityPosition(id, x, y, z);
      else { idx.upsertDynamicEntity({ id, x, y, z, radius: Math.max(0.01, Number(radius) || 0.5), categoryMask: SPATIAL_ENTITY_CATEGORIES.RENDERABLE }); totalCount += 1; }
    },
    removeItem(id) { return idx.removeDynamicEntity(id); },
    applyOriginShift(dx = 0, dy = 0, dz = 0) { idx.applyOriginShift(dx, dy, dz); },
    queryFrustum(frustumPlanes, camPos3 = [0, 0, 0], qOpts = {}) {
      const res = idx.queryRenderVisible(frustumPlanes, toVec3Obj(camPos3), { ...qOpts, includeIds: true, returnDynamicEntities: true });
      const ids = [];
      for (let c = 0; c < res.staticChunks.length; c += 1) {
        const cIds = res.staticChunks[c].ids || [];
        for (let k = 0; k < cIds.length; k += 1) ids.push(cIds[k]);
      }
      for (let d = 0; d < res.dynamic.length; d += 1) ids.push(res.dynamic[d].id);
      return { ids, count: ids.length, stats: { backend: 'hybrid_scene', tested: totalCount, visible: ids.length } };
    },
    querySphere(center3, radius) {
      const c = toVec3Obj(center3);
      const ids = [];
      if (staticBvh) {
        const raw = staticBvh.querySphere(c, radius);
        const idxs = Array.isArray(raw) ? raw : (raw?.indices || []);
        for (let i = 0; i < idxs.length; i += 1) ids.push(staticBvh.itemIds[idxs[i]]);
      }
      const dyn = idx.queryAiPerception(c, radius, { categoryMask: SPATIAL_ENTITY_CATEGORIES.ALL });
      for (let i = 0; i < dyn.length; i += 1) ids.push(dyn[i].id);
      return { ids, count: ids.length, stats: { backend: 'hybrid_scene', tested: totalCount, visible: ids.length } };
    },
    getItemCount: () => totalCount,
    dispose() { idx = createUnifiedSceneSpatialIndex(options); staticBvh = null; totalCount = 0; },
  };
}

const registry = new Map([
  [SPATIAL_CULLER_TYPES.FLAT_BVH, createFlatBvhCullerAdapter],
  [SPATIAL_CULLER_TYPES.HASH_3D_SPACE, createHash3dCullerAdapter],
  [SPATIAL_CULLER_TYPES.CULLING_GROUP, (opts) => createBoundingSphereCullingGroup(opts)],
  [SPATIAL_CULLER_TYPES.HYBRID_SCENE, createHybridSceneCullerAdapter],
]);

/** 注册自定义空间剔除实现（如 Octree / Quadtree / GPU Compute Culler），一键接入全局生态！ */
export function registerSpatialCuller(typeName, factoryFn) {
  const key = String(typeName || '').trim().toLowerCase();
  if (!key || typeof factoryFn !== 'function') throw new TypeError('registerSpatialCuller(typeName, factoryFn) requires valid name and function');
  registry.set(key, factoryFn);
  return key;
}

/** 按策略名统一创建空间剔除器，喂入相同数据即可无感互换 FlatBVH / Hash3DSpace / CullingGroup / 自定义插件。 */
export function createSpatialCuller(typeName = SPATIAL_CULLER_TYPES.CULLING_GROUP, options = {}) {
  const key = String(typeName || '').trim().toLowerCase();
  const factory = registry.get(key);
  if (!factory) {
    throw new Error(`Unknown spatial culler "${typeName}". Registered: ${Array.from(registry.keys()).join(', ')}`);
  }
  return assertValidSpatialCuller(factory(options), `SpatialCuller(${key})`);
}

export function listSpatialCullers() {
  return Array.from(registry.keys());
}
