// ZonePortalGraph.js — 室内外分区（Zone）与门洞（Portal）可见性控制器。
// 职责：
//   1. 支持 exterior（室外大世界）、interior（可进建筑内室，如钢骨村 B01~B05）、underground（封闭地下掩体/坑道）三类区域。
//   2. 相机进入封闭地下/室内空间且无开启可视门洞通往室外时，自动关停室外地表（renderExterior = false）。
//   3. 相机在室外未跨入且未透过开启门洞看到室内时，自动跳过室内琐碎小摆件（不在 visibleZoneIds 中）。
//   4. 开发态零配置回退（无注册 Zone 时自动全放行），原生支持 O(1) applyOriginShift(dx, dy, dz) 零误差漂移。

import { normalizeFrustumPlanes } from './StaticFlatBvh.js';

export const ZONE_TYPES = Object.freeze({
  EXTERIOR: 'exterior',
  INTERIOR: 'interior',
  UNDERGROUND: 'underground',
});

export const DEFAULT_EXTERIOR_ZONE_ID = '__exterior__';

function sanitizeFinite(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function normalizeAabb(bounds) {
  if (!bounds) return null;
  if (bounds.min && bounds.max) {
    return {
      minX: Math.min(sanitizeFinite(bounds.min.x), sanitizeFinite(bounds.max.x)),
      minY: Math.min(sanitizeFinite(bounds.min.y), sanitizeFinite(bounds.max.y)),
      minZ: Math.min(sanitizeFinite(bounds.min.z), sanitizeFinite(bounds.max.z)),
      maxX: Math.max(sanitizeFinite(bounds.min.x), sanitizeFinite(bounds.max.x)),
      maxY: Math.max(sanitizeFinite(bounds.min.y), sanitizeFinite(bounds.max.y)),
      maxZ: Math.max(sanitizeFinite(bounds.min.z), sanitizeFinite(bounds.max.z)),
    };
  }
  if (bounds.center && bounds.halfExtents) {
    const cx = sanitizeFinite(bounds.center.x);
    const cy = sanitizeFinite(bounds.center.y);
    const cz = sanitizeFinite(bounds.center.z);
    const hx = Math.abs(sanitizeFinite(bounds.halfExtents.x, 1));
    const hy = Math.abs(sanitizeFinite(bounds.halfExtents.y, 1));
    const hz = Math.abs(sanitizeFinite(bounds.halfExtents.z, 1));
    return {
      minX: cx - hx, minY: cy - hy, minZ: cz - hz,
      maxX: cx + hx, maxY: cy + hy, maxZ: cz + hz,
    };
  }
  return {
    minX: Math.min(sanitizeFinite(bounds.minX), sanitizeFinite(bounds.maxX)),
    minY: Math.min(sanitizeFinite(bounds.minY), sanitizeFinite(bounds.maxY)),
    minZ: Math.min(sanitizeFinite(bounds.minZ), sanitizeFinite(bounds.maxZ)),
    maxX: Math.max(sanitizeFinite(bounds.minX), sanitizeFinite(bounds.maxX)),
    maxY: Math.max(sanitizeFinite(bounds.minY), sanitizeFinite(bounds.maxY)),
    maxZ: Math.max(sanitizeFinite(bounds.minZ), sanitizeFinite(bounds.maxZ)),
  };
}

function pointInAabb(x, y, z, b) {
  if (!b) return false;
  return x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY && z >= b.minZ && z <= b.maxZ;
}

function distancePointToAabbSq(x, y, z, b) {
  let dx = 0;
  if (x < b.minX) dx = b.minX - x;
  else if (x > b.maxX) dx = x - b.maxX;
  let dy = 0;
  if (y < b.minY) dy = b.minY - y;
  else if (y > b.maxY) dy = y - b.maxY;
  let dz = 0;
  if (z < b.minZ) dz = b.minZ - z;
  else if (z > b.maxZ) dz = z - b.maxZ;
  return dx * dx + dy * dy + dz * dz;
}

function aabbIntersectsFrustum(planes, b) {
  for (let i = 0; i < 6; i += 1) {
    const o = i * 4;
    const nx = planes[o + 0];
    const ny = planes[o + 1];
    const nz = planes[o + 2];
    const d = planes[o + 3];
    const px = nx >= 0 ? b.maxX : b.minX;
    const py = ny >= 0 ? b.maxY : b.minY;
    const pz = nz >= 0 ? b.maxZ : b.minZ;
    if (nx * px + ny * py + nz * pz + d < 0) return false;
  }
  return true;
}

/**
 * 创建室内外分区与门洞可见性图。
 */
export function createZonePortalGraph() {
  const zones = new Map();   // zoneId -> { id, type, bounds, occludesExterior, priority }
  const portals = new Map(); // portalId -> { id, zoneA, zoneB, bounds, open, maxViewDistance }
  const adjPortals = new Map(); // zoneId -> Set<portalId>

  let originShiftX = 0;
  let originShiftY = 0;
  let originShiftZ = 0;
  const localPlanes = new Float32Array(24);
  const planeScratch = new Float32Array(24);

  function addZone(spec) {
    if (!spec || !spec.id) {
      throw new Error('ZonePortalGraph.addZone 需要有效 id');
    }
    const id = String(spec.id);
    const type = Object.values(ZONE_TYPES).includes(spec.type) ? spec.type : ZONE_TYPES.INTERIOR;
    const rawBounds = normalizeAabb(spec.bounds);
    // 将当前世界坐标转换为局部固定坐标，保证后续 applyOriginShift 零误差
    const bounds = rawBounds
      ? {
          minX: rawBounds.minX - originShiftX,
          minY: rawBounds.minY - originShiftY,
          minZ: rawBounds.minZ - originShiftZ,
          maxX: rawBounds.maxX - originShiftX,
          maxY: rawBounds.maxY - originShiftY,
          maxZ: rawBounds.maxZ - originShiftZ,
        }
      : null;

    const record = {
      id,
      type,
      bounds,
      occludesExterior:
        spec.occludesExterior !== undefined
          ? Boolean(spec.occludesExterior)
          : type === ZONE_TYPES.UNDERGROUND,
      priority: sanitizeFinite(
        spec.priority,
        type === ZONE_TYPES.UNDERGROUND ? 20 : type === ZONE_TYPES.INTERIOR ? 10 : 0
      ),
    };
    zones.set(id, record);
    if (!adjPortals.has(id)) adjPortals.set(id, new Set());
    return record;
  }

  function removeZone(zoneId) {
    const id = String(zoneId);
    const linked = adjPortals.get(id);
    if (linked) {
      for (const pid of Array.from(linked)) {
        removePortal(pid);
      }
      adjPortals.delete(id);
    }
    return zones.delete(id);
  }

  function addPortal(spec) {
    if (!spec || !spec.id || !spec.zoneA || !spec.zoneB) {
      throw new Error('ZonePortalGraph.addPortal 需要 id、zoneA 与 zoneB');
    }
    const id = String(spec.id);
    const zoneA = String(spec.zoneA);
    const zoneB = String(spec.zoneB);
    const rawBounds = normalizeAabb(spec.bounds);
    if (!rawBounds) {
      throw new Error(`Portal ${id} 必须提供有效 bounds`);
    }
    const bounds = {
      minX: rawBounds.minX - originShiftX,
      minY: rawBounds.minY - originShiftY,
      minZ: rawBounds.minZ - originShiftZ,
      maxX: rawBounds.maxX - originShiftX,
      maxY: rawBounds.maxY - originShiftY,
      maxZ: rawBounds.maxZ - originShiftZ,
    };

    const record = {
      id,
      zoneA,
      zoneB,
      bounds,
      open: spec.open !== false,
      maxViewDistance: Math.max(0.5, sanitizeFinite(spec.maxViewDistance, 45.0)),
    };
    portals.set(id, record);
    if (!adjPortals.has(zoneA)) adjPortals.set(zoneA, new Set());
    if (!adjPortals.has(zoneB)) adjPortals.set(zoneB, new Set());
    adjPortals.get(zoneA).add(id);
    adjPortals.get(zoneB).add(id);
    return record;
  }

  function removePortal(portalId) {
    const id = String(portalId);
    const p = portals.get(id);
    if (!p) return false;
    adjPortals.get(p.zoneA)?.delete(id);
    adjPortals.get(p.zoneB)?.delete(id);
    return portals.delete(id);
  }

  function setPortalOpen(portalId, isOpen) {
    const p = portals.get(String(portalId));
    if (!p) return false;
    p.open = Boolean(isOpen);
    return true;
  }

  function resolveCameraZoneId(worldPos) {
    const lx = sanitizeFinite(worldPos?.x, 0) - originShiftX;
    const ly = sanitizeFinite(worldPos?.y, 0) - originShiftY;
    const lz = sanitizeFinite(worldPos?.z, 0) - originShiftZ;

    let bestZone = null;
    for (const z of zones.values()) {
      if (!z.bounds) continue;
      if (pointInAabb(lx, ly, lz, z.bounds)) {
        if (!bestZone || z.priority > bestZone.priority) {
          bestZone = z;
        }
      }
    }
    if (bestZone) return bestZone.id;

    // 未落入任何室内/地下盒，默认视为室外区域
    for (const z of zones.values()) {
      if (z.type === ZONE_TYPES.EXTERIOR) return z.id;
    }
    return DEFAULT_EXTERIOR_ZONE_ID;
  }

  /**
   * 计算当前相机可见区域集与是否需要渲染室外地表（支持开发态零配置回退）。
   */
  function evaluateVisibleZones(cameraPos, frustumPlanes = null, options = {}) {
    if (zones.size === 0) {
      return {
        fallbackMode: true,
        activeZoneId: DEFAULT_EXTERIOR_ZONE_ID,
        activeZoneType: ZONE_TYPES.EXTERIOR,
        renderExterior: true,
        visibleZoneIds: null, // null 表示不按 Zone 过滤（全放行）
        traversedPortals: [],
      };
    }

    const lx = sanitizeFinite(cameraPos?.x, 0) - originShiftX;
    const ly = sanitizeFinite(cameraPos?.y, 0) - originShiftY;
    const lz = sanitizeFinite(cameraPos?.z, 0) - originShiftZ;
    const maxDepth = Math.max(1, Math.floor(sanitizeFinite(options.maxPortalDepth, 4)));

    let hasFrustum = false;
    if (frustumPlanes) {
      const p = normalizeFrustumPlanes(frustumPlanes, planeScratch);
      for (let i = 0; i < 6; i += 1) {
        const b = i * 4;
        localPlanes[b + 0] = p[b + 0];
        localPlanes[b + 1] = p[b + 1];
        localPlanes[b + 2] = p[b + 2];
        localPlanes[b + 3] = p[b + 3] + p[b + 0] * originShiftX + p[b + 1] * originShiftY + p[b + 2] * originShiftZ;
      }
      hasFrustum = true;
    }

    const activeZoneId = resolveCameraZoneId(cameraPos);
    const activeZone = zones.get(activeZoneId);
    const activeZoneType = activeZone ? activeZone.type : ZONE_TYPES.EXTERIOR;

    const visibleZoneIds = new Set([activeZoneId]);
    const traversedPortals = [];
    const queue = [{ zoneId: activeZoneId, depth: 0 }];
    let qHead = 0;

    while (qHead < queue.length) {
      const cur = queue[qHead++];
      if (cur.depth >= maxDepth) continue;
      const linked = adjPortals.get(cur.zoneId);
      if (!linked) continue;

      for (const pid of linked) {
        const portal = portals.get(pid);
        if (!portal || !portal.open) continue;

        const nextZoneId = portal.zoneA === cur.zoneId ? portal.zoneB : portal.zoneA;
        if (visibleZoneIds.has(nextZoneId)) continue;

        // 距离裁切：室外过远门洞不展开室内小物件
        const distSq = distancePointToAabbSq(lx, ly, lz, portal.bounds);
        if (distSq > portal.maxViewDistance * portal.maxViewDistance) continue;

        // 视锥裁切：仅穿过位于视锥内的门洞（除非相机就在门洞盒内）
        if (hasFrustum && distSq > 1e-4 && !aabbIntersectsFrustum(localPlanes, portal.bounds)) {
          continue;
        }

        visibleZoneIds.add(nextZoneId);
        traversedPortals.push(pid);
        queue.push({ zoneId: nextZoneId, depth: cur.depth + 1 });
      }
    }

    // 决定是否渲染室外大世界地表
    let renderExterior = false;
    if (activeZoneType === ZONE_TYPES.EXTERIOR) {
      renderExterior = true;
    } else if (activeZone && !activeZone.occludesExterior) {
      renderExterior = true;
    } else {
      for (const vid of visibleZoneIds) {
        if (vid === DEFAULT_EXTERIOR_ZONE_ID) {
          renderExterior = true;
          break;
        }
        const z = zones.get(vid);
        if (z && z.type === ZONE_TYPES.EXTERIOR) {
          renderExterior = true;
          break;
        }
      }
    }

    return {
      fallbackMode: false,
      activeZoneId,
      activeZoneType,
      renderExterior,
      visibleZoneIds,
      traversedPortals,
    };
  }

  function applyOriginShift(dx = 0, dy = 0, dz = 0) {
    originShiftX += sanitizeFinite(dx, 0);
    originShiftY += sanitizeFinite(dy, 0);
    originShiftZ += sanitizeFinite(dz, 0);
  }

  function getStats() {
    return {
      zoneCount: zones.size,
      portalCount: portals.size,
      openPortalCount: Array.from(portals.values()).filter((p) => p.open).length,
      originOffset: { x: originShiftX, y: originShiftY, z: originShiftZ },
    };
  }

  return {
    addZone,
    removeZone,
    addPortal,
    removePortal,
    setPortalOpen,
    resolveCameraZoneId,
    evaluateVisibleZones,
    applyOriginShift,
    getStats,
  };
}
