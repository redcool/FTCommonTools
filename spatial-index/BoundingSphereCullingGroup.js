// BoundingSphereCullingGroup.js — Unity CullingGroup 风格紧凑包围球空间剔除器（纯 SoA Float32Array · 距离分层 Bands · 可见性/层级跳变事件 · 零每帧 GC，FTCommonTools v0.3.1.0 · <=210L）。
// 零 Three.js/DOM 依赖，完全独立可单测；既可单独作为空间球体剔除工具使用，也无缝接入 SpatialCullerRegistry 的 ISpatialCuller 统一接口！

import { normalizeFrustumPlanes } from './FlatBvhTraversalMath.js';

const DEFAULT_BANDS = Object.freeze([30, 80, 180, 450]);

/**
 * 创建 Unity CullingGroup 风格的包围球空间剔除与距离分层工具。
 * @param {{ capacity?: number, distanceBands?: number[], onStateChanged?: Function|null }} [options]
 */
export function createBoundingSphereCullingGroup({
  capacity = 1024,
  distanceBands = DEFAULT_BANDS,
  onStateChanged = null,
} = {}) {
  let cap = Math.max(16, Math.trunc(Number(capacity) || 1024));
  let count = 0;
  let bandsSq = Float32Array.from(
    (Array.isArray(distanceBands) && distanceBands.length > 0 ? distanceBands : DEFAULT_BANDS)
      .map((d) => { const v = Math.max(0.01, Number(d) || 0.01); return v * v; })
      .sort((a, b) => a - b)
  );
  let maxDistSq = bandsSq.length > 0 ? bandsSq[bandsSq.length - 1] : Infinity;
  let stateCallback = typeof onStateChanged === 'function' ? onStateChanged : null;

  // 紧凑 SoA 存储（L1 缓存友好，零对象数组寻址开销）
  let cx = new Float32Array(cap);
  let cy = new Float32Array(cap);
  let cz = new Float32Array(cap);
  let cr = new Float32Array(cap);
  let alive = new Uint8Array(cap);
  let prevVis = new Uint8Array(cap);
  let prevBand = new Uint8Array(cap);
  let itemIds = new Array(cap);
  const idToSlot = new Map();

  // 预分配零 GC 查询输出与复用事件池
  let outVisibleIds = new Array(cap);
  let outVisibleSlots = new Uint32Array(cap);
  let outBands = new Uint8Array(cap);
  let outEvents = [];
  const planeScratch = new Float32Array(24);
  let disposed = false;

  function ensureCap(needed) {
    if (needed <= cap) return;
    let next = cap;
    while (next < needed) next *= 2;
    const growF32 = (old) => { const a = new Float32Array(next); a.set(old); return a; };
    const growU8 = (old) => { const a = new Uint8Array(next); a.set(old); return a; };
    cx = growF32(cx); cy = growF32(cy); cz = growF32(cz); cr = growF32(cr);
    alive = growU8(alive); prevVis = growU8(prevVis); prevBand = growU8(prevBand);
    outBands = growU8(outBands);
    const nextSlots = new Uint32Array(next); nextSlots.set(outVisibleSlots); outVisibleSlots = nextSlots;
    itemIds.length = next;
    outVisibleIds.length = next;
    cap = next;
  }

  function setDistanceBands(bands) {
    if (!Array.isArray(bands) || bands.length === 0) return;
    bandsSq = Float32Array.from(bands.map((d) => { const v = Math.max(0.01, Number(d) || 0.01); return v * v; }).sort((a, b) => a - b));
    maxDistSq = bandsSq[bandsSq.length - 1];
  }

  function setOnStateChanged(cb) {
    stateCallback = typeof cb === 'function' ? cb : null;
  }

  function clear() {
    count = 0;
    alive.fill(0);
    prevVis.fill(0);
    prevBand.fill(255);
    idToSlot.clear();
  }

  /** 支持标准对象数组 [{id,x,y,z,radius}] 或紧凑 Float32Array([x,y,z,r,...]) 喂入！ */
  function setItems(items) {
    clear();
    if (!items) return 0;
    if (items instanceof Float32Array) {
      const n = Math.floor(items.length / 4);
      ensureCap(n);
      for (let i = 0; i < n; i += 1) {
        const o = i * 4;
        cx[i] = items[o]; cy[i] = items[o + 1]; cz[i] = items[o + 2]; cr[i] = Math.max(0, items[o + 3]);
        alive[i] = 1; prevVis[i] = 0; prevBand[i] = 255; itemIds[i] = i;
        idToSlot.set(i, i);
      }
      count = n;
      return count;
    }
    const n = items.length || 0;
    ensureCap(n);
    for (let i = 0; i < n; i += 1) {
      const it = items[i];
      const id = it.id !== undefined ? it.id : i;
      cx[i] = Number(it.x ?? it.position?.[0]) || 0;
      cy[i] = Number(it.y ?? it.position?.[1]) || 0;
      cz[i] = Number(it.z ?? it.position?.[2]) || 0;
      cr[i] = Math.max(0, Number(it.radius ?? it.r) || 0.5);
      alive[i] = 1; prevVis[i] = 0; prevBand[i] = 255; itemIds[i] = id;
      idToSlot.set(id, i);
    }
    count = n;
    return count;
  }

  function updateItem(id, x, y, z, radius) {
    let slot = idToSlot.get(id);
    if (slot === undefined) {
      slot = count;
      ensureCap(slot + 1);
      count += 1;
      itemIds[slot] = id;
      idToSlot.set(id, slot);
      prevVis[slot] = 0;
      prevBand[slot] = 255;
    }
    cx[slot] = Number(x) || 0;
    cy[slot] = Number(y) || 0;
    cz[slot] = Number(z) || 0;
    if (radius !== undefined) cr[slot] = Math.max(0, Number(radius) || 0);
    alive[slot] = 1;
    return slot;
  }

  function removeItem(id) {
    const slot = idToSlot.get(id);
    if (slot === undefined) return false;
    alive[slot] = 0;
    idToSlot.delete(id);
    return true;
  }

  function applyOriginShift(dx = 0, dy = 0, dz = 0) {
    const sx = Number(dx) || 0, sy = Number(dy) || 0, sz = Number(dz) || 0;
    for (let i = 0; i < count; i += 1) {
      if (!alive[i]) continue;
      cx[i] += sx; cy[i] += sy; cz[i] += sz;
    }
  }

  function evalBand(distSq) {
    const bl = bandsSq.length;
    for (let b = 0; b < bl; b += 1) {
      if (distSq <= bandsSq[b]) return b;
    }
    return bl;
  }

  /** 视锥 6 平面 + 距离分层剔除，自动产出可见集合、每球距离分层及状态跳变事件（兼容 Unity CullingGroup）。 */
  function queryFrustum(frustumPlanes, camPos3 = [0, 0, 0], options = {}) {
    if (disposed) return { ids: [], count: 0, bands: outBands, events: [], stats: { backend: 'culling_group', tested: 0, visible: 0 } };
    const planes = normalizeFrustumPlanes(frustumPlanes, planeScratch);
    const px = Number(camPos3?.[0] ?? camPos3?.x) || 0;
    const py = Number(camPos3?.[1] ?? camPos3?.y) || 0;
    const pz = Number(camPos3?.[2] ?? camPos3?.z) || 0;
    const useMaxDistSq = options.maxDistance > 0 ? options.maxDistance * options.maxDistance : maxDistSq;
    const collectEvents = Boolean(options.collectEvents || stateCallback);
    if (collectEvents) outEvents.length = 0;

    let visCount = 0;
    let tested = 0;
    const bl = bandsSq.length;
    const p0x = planes[0], p0y = planes[1], p0z = planes[2], p0w = planes[3];
    const p1x = planes[4], p1y = planes[5], p1z = planes[6], p1w = planes[7];
    const p2x = planes[8], p2y = planes[9], p2z = planes[10], p2w = planes[11];
    const p3x = planes[12], p3y = planes[13], p3z = planes[14], p3w = planes[15];
    const p4x = planes[16], p4y = planes[17], p4z = planes[18], p4w = planes[19];
    const p5x = planes[20], p5y = planes[21], p5z = planes[22], p5w = planes[23];

    for (let i = 0; i < count; i += 1) {
      if (!alive[i]) continue;
      tested += 1;
      const x = cx[i], y = cy[i], z = cz[i], r = cr[i];
      const dx = x - px, dy = y - py, dz = z - pz;
      const dSq = dx * dx + dy * dy + dz * dz;
      const band = evalBand(dSq);
      outBands[i] = band;

      let vis = 0;
      if (dSq <= useMaxDistSq || band < bl) {
        if (
          p0x * x + p0y * y + p0z * z + p0w >= -r &&
          p1x * x + p1y * y + p1z * z + p1w >= -r &&
          p2x * x + p2y * y + p2z * z + p2w >= -r &&
          p3x * x + p3y * y + p3z * z + p3w >= -r &&
          p4x * x + p4y * y + p4z * z + p4w >= -r &&
          p5x * x + p5y * y + p5z * z + p5w >= -r
        ) {
          vis = 1;
          outVisibleSlots[visCount] = i;
          outVisibleIds[visCount] = itemIds[i];
          visCount += 1;
        }
      }
      if (collectEvents && (vis !== prevVis[i] || band !== prevBand[i])) {
        const ev = {
          slot: i, id: itemIds[i],
          wasVisible: prevVis[i] === 1, isVisible: vis === 1,
          previousBand: prevBand[i], currentBand: band,
        };
        outEvents.push(ev);
        if (stateCallback) stateCallback(ev);
      }
      prevVis[i] = vis;
      prevBand[i] = band;
    }

    return {
      ids: outVisibleIds.slice(0, visCount),
      slots: outVisibleSlots.subarray(0, visCount),
      count: visCount,
      bands: outBands.subarray(0, count),
      events: collectEvents ? outEvents : [],
      stats: { backend: 'culling_group', tested, visible: visCount },
    };
  }

  function querySphere(center3, radius) {
    const qx = Number(center3?.[0] ?? center3?.x) || 0;
    const qy = Number(center3?.[1] ?? center3?.y) || 0;
    const qz = Number(center3?.[2] ?? center3?.z) || 0;
    const qr = Math.max(0, Number(radius) || 0);
    let hits = 0;
    for (let i = 0; i < count; i += 1) {
      if (!alive[i]) continue;
      const dx = cx[i] - qx, dy = cy[i] - qy, dz = cz[i] - qz;
      const sumR = qr + cr[i];
      if (dx * dx + dy * dy + dz * dz <= sumR * sumR) {
        outVisibleIds[hits++] = itemIds[i];
      }
    }
    return { ids: outVisibleIds.slice(0, hits), count: hits, stats: { backend: 'culling_group', tested: count, visible: hits } };
  }

  return {
    name: 'culling_group',
    getCapabilities: () => ({ dynamicUpdate: true, distanceBands: true, stateEvents: true, exactAabb: false, originShift: true }),
    setDistanceBands,
    setOnStateChanged,
    setItems,
    updateItem,
    removeItem,
    applyOriginShift,
    queryFrustum,
    querySphere,
    getItemCount: () => idToSlot.size,
    dispose() { disposed = true; clear(); stateCallback = null; outEvents = []; },
  };
}
