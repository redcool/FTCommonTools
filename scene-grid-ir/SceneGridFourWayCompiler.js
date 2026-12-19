// SceneGridFourWayCompiler.js — FTSceneGridIR v1.0 单 JSON 四路零分歧编译器（一鱼四吃）：
// 1) renderManifest（消费 synty-boundaries.json 自动贴地对齐 + Chunk/材质分组 + SDF 洞崖网格 + 正交切片元数据）
// 2) physicsAndCameraColliders（行走面/墙体/掩体 + max(白盒占格, 实模AABB) 外扩防穿墙相机碰撞壳）
// 3) aiNavigationAndTactics（多楼层 NavGrid + A* 寻路 + 半身/全身掩体点 + 巡逻环 + 视野遮挡图）
// 4) gameplayTriggers（交互门洞 / 攀爬点 / 单向捷径 / 刷怪点 / 1cm 精度微摆物资机关）

import {
  L1_COVER_HEIGHTS,
  WALKABLE_L0_CELL_TYPES,
  buildL0WalkableGraph,
  findL0ShortestPath,
  normalizeL0Cell,
  validateL0Connectivity,
  validateSceneGridIR,
} from './SceneGridSchemaAndValidator.js';
import {
  evaluateSdfOperations,
  extractMarchingSquaresContours,
  extractSparseSdfSurfaceMesh,
} from './SdfMarchingCubesAndSquares.js';

function round4(value) {
  return Number(Number(value).toFixed(4));
}

function buildSyntyBoundaryLookup(syntyBoundaries) {
  const map = new Map();
  const addEntry = (item, keyHint) => {
    if (!item || typeof item !== 'object') return;
    if (keyHint) map.set(String(keyHint).toLowerCase(), item);
    if (item.id) map.set(String(item.id).toLowerCase(), item);
    if (item.name) map.set(String(item.name).toLowerCase(), item);
  };
  const source = syntyBoundaries instanceof Map || Array.isArray(syntyBoundaries)
    ? syntyBoundaries
    : (syntyBoundaries?.assets ?? syntyBoundaries);
  if (source instanceof Map) {
    for (const [key, item] of source.entries()) addEntry(item, key);
  } else if (Array.isArray(source)) {
    for (const item of source) addEntry(item, null);
  } else if (source && typeof source === 'object') {
    for (const [key, item] of Object.entries(source)) addEntry(item, key);
  }
  return map;
}

/**
 * 计算绕 Y 轴旋转 yawDeg 后的世界空间精确 AABB（零近似误差，支持任意 Synty 旋转朝向）。
 * @param {number[]} localMin - 局部 AABB 最小点 [x,y,z]。
 * @param {number[]} localMax - 局部 AABB 最大点 [x,y,z]。
 * @param {number[]} worldPos - 世界坐标 [x,y,z]。
 * @param {number} yawDeg - 绕 Y 轴偏航角（度）。
 * @param {number[]} [scale=[1,1,1]] - 缩放向量。
 * @returns {{ min: number[], max: number[], size: number[] }}
 */
export function computeRotatedWorldAabb(localMin, localMax, worldPos, yawDeg = 0, scale = [1, 1, 1]) {
  const rad = (Number(yawDeg) * Math.PI) / 180.0;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const xs = [localMin[0] * scale[0], localMax[0] * scale[0]];
  const ys = [localMin[1] * scale[1], localMax[1] * scale[1]];
  const zs = [localMin[2] * scale[2], localMax[2] * scale[2]];
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const lx of xs) {
    for (const ly of ys) {
      for (const lz of zs) {
        const wx = worldPos[0] + lx * c + lz * s;
        const wy = worldPos[1] + ly;
        const wz = worldPos[2] - lx * s + lz * c;
        if (wx < minX) minX = wx; if (wy < minY) minY = wy; if (wz < minZ) minZ = wz;
        if (wx > maxX) maxX = wx; if (wy > maxY) maxY = wy; if (wz > maxZ) maxZ = wz;
      }
    }
  }
  const min = [round4(minX), round4(minY), round4(minZ)];
  const max = [round4(maxX), round4(maxY), round4(maxZ)];
  return { min, max, size: [round4(max[0] - min[0]), round4(max[1] - min[1]), round4(max[2] - min[2])] };
}

/**
 * 合并白盒碰撞壳与实模 Synty AABB 并按 cameraPaddingMeters 外扩，生成零穿墙相机碰撞壳。
 * @param {{ min: number[], max: number[] }} whiteboxAabb - 白盒占格 AABB。
 * @param {{ min: number[], max: number[] } | null} visualAabb - 实模 Synty 世界 AABB。
 * @param {number} [paddingMeters=0.22] - 相机安全外扩厚度（米）。
 * @returns {{ min: number[], max: number[], size: number[] }}
 */
export function buildCameraAntiClipShell(whiteboxAabb, visualAabb, paddingMeters = 0.22) {
  const pad = Math.max(0.0, Number(paddingMeters) || 0);
  const min = [0, 1, 2].map((i) => round4(Math.min(whiteboxAabb.min[i], visualAabb ? visualAabb.min[i] : whiteboxAabb.min[i]) - (i === 1 ? 0 : pad)));
  const max = [0, 1, 2].map((i) => round4(Math.max(whiteboxAabb.max[i], visualAabb ? visualAabb.max[i] : whiteboxAabb.max[i]) + pad));
  return { min, max, size: [round4(max[0] - min[0]), round4(max[1] - min[1]), round4(max[2] - min[2])] };
}

function hasGridLineOfSight(blockedSet, x0, z0, x1, z1) {
  let cx = x0, cz = z0;
  const dx = Math.abs(x1 - x0), dz = Math.abs(z1 - z0);
  const sx = x0 < x1 ? 1 : -1, sz = z0 < z1 ? 1 : -1;
  let err = dx - dz;
  while (true) {
    if ((cx !== x0 || cz !== z0) && (cx !== x1 || cz !== z1) && blockedSet.has(`${cx},${cz}`)) return false;
    if (cx === x1 && cz === z1) return true;
    const e2 = 2 * err;
    if (e2 > -dz) { err -= dz; cx += sx; }
    if (e2 < dx) { err += dx; cz += sz; }
  }
}

/**
 * FTSceneGridIR v1.0 单 JSON 四路编译器：同步输出渲染清单、防穿墙物理与相机碰撞壳、AI 战术导航图与玩法触发器。
 * @param {Object} ir - 合法的 FTSceneGridIR v1.0 JSON 对象。
 * @param {{ syntyBoundaries?: Object|Array, cameraPaddingMeters?: number, chunkSizeMeters?: number, wallHeightMeters?: number, strictValidate?: boolean }} [options] - 编译选项。
 * @returns {{ sceneId: string, schemaVersion: string, validation: Object, connectivity: Object, renderManifest: Object, physicsAndCameraColliders: Object, aiNavigationAndTactics: Object, gameplayTriggers: Object }}
 */
export function compileSceneGridIR(ir, options = {}) {
  const validation = validateSceneGridIR(ir);
  if (!validation.valid && options.strictValidate !== false) {
    throw new Error(`SceneGridIR 校验失败：${validation.errors.join('；')}`);
  }
  const connectivity = validateL0Connectivity(ir);
  const boundaryMap = buildSyntyBoundaryLookup(options.syntyBoundaries);
  const unit = ir.L0_Macro.unitMeters;
  const halfU = unit * 0.5;
  const wallHeight = Number(options.wallHeightMeters ?? 3.2);
  const cameraPadding = Number(options.cameraPaddingMeters ?? 0.22);
  const chunkSize = Math.max(8, Number(options.chunkSizeMeters ?? 32));
  const layerY = new Map((ir.L0_Macro.layers || []).map((l) => [l.layerId, Number(l.yMeters) || 0]));

  const moduleInstances = [];
  const sdfMeshes = [];
  const contours2D = [];
  const topDownSliceMeta = [];
  const batchesByChunkAndPack = {};

  const walkableSurfaces = [];
  const solidColliders = [];
  const cameraAntiClipShells = [];

  const coverNodes = [];
  const patrolRings = [];
  const gameplayTriggers = { doorways: [], climbables: [], shortcuts: [], spawns: [], lootPoints: [], interactables: [] };

  const addBatch = (inst) => {
    const cx = Math.floor(inst.position[0] / chunkSize);
    const cz = Math.floor(inst.position[2] / chunkSize);
    const key = `${cx}_${cz}::${inst.pack}`;
    if (!batchesByChunkAndPack[key]) batchesByChunkAndPack[key] = [];
    batchesByChunkAndPack[key].push(inst.id);
  };

  // === 1. 遍历 L0 分层平地：生成行走面、墙/崖物理碰撞盒、2D 等高线、巡逻环与视野阻挡图 ===
  const opaqueByLayer = new Map();
  const walkableByLayer = new Map();
  for (const layer of ir.L0_Macro.layers || []) {
    const y = Number(layer.yMeters) || 0;
    const opaqueSet = new Set();
    const walkCells = [];
    const cellTypeMap = new Map();
    for (const raw of layer.cells || []) {
      const c = normalizeL0Cell(raw);
      cellTypeMap.set(`${c.gx},${c.gz}`, c.type);
      const wx = round4(c.gx * unit), wz = round4(c.gz * unit);
      if (WALKABLE_L0_CELL_TYPES.has(c.type)) {
        walkCells.push(c);
        walkableSurfaces.push({
          id: `floor_${layer.layerId}_${c.gx}_${c.gz}`, layerId: layer.layerId, cellType: c.type,
          min: [round4(wx - halfU), round4(y - 0.15), round4(wz - halfU)],
          max: [round4(wx + halfU), round4(y), round4(wz + halfU)],
        });
        if (c.type === 'shortcut') {
          gameplayTriggers.shortcuts.push({ id: `shortcut_${layer.layerId}_${c.gx}_${c.gz}`, layerId: layer.layerId, position: [wx, y, wz] });
        }
      } else if (c.type === 'wall' || c.type === 'cliff') {
        opaqueSet.add(`${c.gx},${c.gz}`);
        const wbAabb = {
          min: [round4(wx - halfU), round4(y), round4(wz - halfU)],
          max: [round4(wx + halfU), round4(y + wallHeight), round4(wz + halfU)],
        };
        solidColliders.push({ id: `solid_${layer.layerId}_${c.gx}_${c.gz}`, kind: c.type, layerId: layer.layerId, ...wbAabb });
        cameraAntiClipShells.push({
          id: `cam_${layer.layerId}_${c.gx}_${c.gz}`, sourceId: `solid_${layer.layerId}_${c.gx}_${c.gz}`,
          layerId: layer.layerId, ...buildCameraAntiClipShell(wbAabb, null, cameraPadding),
        });
      }
    }
    opaqueByLayer.set(layer.layerId, opaqueSet);
    walkableByLayer.set(layer.layerId, walkCells);

    // 2D Marching Squares 提取每层可通行台地边界等高线
    const b = ir.bounds;
    const ms = extractMarchingSquaresContours(
      (x, z) => {
        const gx = Math.round(x / unit), gz = Math.round(z / unit);
        const t = cellTypeMap.get(`${gx},${gz}`);
        return WALKABLE_L0_CELL_TYPES.has(t) ? -1.0 : 1.0;
      },
      { minX: b.minGridX * unit, minZ: b.minGridZ * unit, stepMeters: unit, cols: Math.max(1, b.maxGridX - b.minGridX), rows: Math.max(1, b.maxGridZ - b.minGridZ) }
    );
    contours2D.push({ layerId: layer.layerId, yMeters: y, ...ms });

    const ringPts = walkCells.filter((c) => c.type === 'road' || c.type === 'plaza' || c.type === 'underground')
      .map((c) => [round4(c.gx * unit), y, round4(c.gz * unit)]);
    if (ringPts.length >= 2) patrolRings.push({ id: `patrol_${layer.layerId}`, layerId: layer.layerId, waypoints: ringPts });
  }

  for (const anchor of ir.L0_Macro.anchors || []) {
    const pos = [round4(anchor.gx * unit), layerY.get(anchor.layerId) ?? 0, round4(anchor.gz * unit)];
    const entry = { id: anchor.id, type: anchor.type, layerId: anchor.layerId, position: pos, metadata: anchor.metadata || {} };
    if (anchor.type === 'spawn' || anchor.type === 'enemy_spawn' || anchor.type === 'boss') gameplayTriggers.spawns.push(entry);
    else if (anchor.type === 'loot' || anchor.type === 'chest') gameplayTriggers.lootPoints.push(entry);
    else gameplayTriggers.interactables.push(entry);
  }
  for (const link of ir.L0_Macro.verticalLinks || []) {
    const fromY = layerY.get(link.from.layerId) ?? 0, toY = layerY.get(link.to.layerId) ?? 0;
    const item = {
      id: link.id, type: link.type || 'stairs', oneWay: Boolean(link.oneWay),
      from: [round4(link.from.gx * unit), fromY, round4(link.from.gz * unit)],
      to: [round4(link.to.gx * unit), toY, round4(link.to.gz * unit)],
    };
    if (link.type === 'ladder' || link.type === 'climb') gameplayTriggers.climbables.push(item);
    else if (link.oneWay) gameplayTriggers.shortcuts.push(item);
  }

  // === 2. 编译 L1 0.1m 局部细化区（Synty 吸附 + 防穿墙相机壳 + 掩体 + 门洞 + SDF 洞崖） ===
  const l1BlockedNavKeys = new Set();
  for (const [regionId, region] of Object.entries(ir.L1_Region?.regions || {})) {
    const baseY = layerY.get(region.layerId) ?? 0;
    for (const dw of region.doorways || []) {
      gameplayTriggers.doorways.push({
        id: dw.id, regionId, layerId: region.layerId,
        position: [round4(dw.position[0]), round4(baseY + (dw.position[1] || 0)), round4(dw.position[2])],
        yawDeg: Number(dw.yawDeg || 0), clearWidthMeters: Number(dw.clearWidthMeters), clearHeightMeters: Number(dw.clearHeightMeters),
      });
    }
    for (const cv of region.covers || []) {
      const h = Number(cv.heightMeters ?? L1_COVER_HEIGHTS[cv.heightClass] ?? 1.15);
      const w = Number(cv.widthMeters ?? 1.6), d = Number(cv.depthMeters ?? 0.5);
      const cx = round4(cv.position[0]), cy = round4(baseY + (cv.position[1] || 0)), cz = round4(cv.position[2]);
      const aabb = computeRotatedWorldAabb([-w * 0.5, 0, -d * 0.5], [w * 0.5, h, d * 0.5], [cx, cy, cz], cv.yawDeg || 0);
      solidColliders.push({ id: cv.id, kind: 'cover', regionId, layerId: region.layerId, ...aabb });
      coverNodes.push({
        id: cv.id, regionId, layerId: region.layerId, heightClass: h >= 1.8 ? 'full' : 'half',
        heightMeters: h, position: [cx, cy, cz], yawDeg: Number(cv.yawDeg || 0),
        shieldNormal: [round4(Math.sin(((cv.yawDeg || 0) * Math.PI) / 180)), 0, round4(Math.cos(((cv.yawDeg || 0) * Math.PI) / 180))],
      });
      if (cv.blockNavCell) {
        l1BlockedNavKeys.add(`${region.layerId}:${Math.round(cx / unit)},${Math.round(cz / unit)}`);
      }
      if (h >= 1.8) opaqueByLayer.get(region.layerId)?.add(`${Math.round(cx / unit)},${Math.round(cz / unit)}`);
    }
    for (const snap of region.syntySnaps || []) {
      const bound = boundaryMap.get(String(snap.assetId || '').toLowerCase()) || null;
      const scale = Array.isArray(snap.scale) ? snap.scale : [1, 1, 1];
      const floorTargetY = baseY + Number(snap.yOffsetMeters || 0);
      // 自动依据 synty-boundaries.json 的 minY 做 0.000m 贴地补偿，彻底消灭悬空或陷入
      const groundedY = bound ? round4(floorTargetY - Number(bound.minY || 0) * scale[1]) : round4(floorTargetY);
      const worldPos = [round4(snap.position[0]), groundedY, round4(snap.position[2])];
      const yawDeg = Number(snap.yawDeg || 0);
      const visualAabb = bound
        ? computeRotatedWorldAabb(bound.min, bound.max, worldPos, yawDeg, scale)
        : computeRotatedWorldAabb([-halfU, 0, -halfU], [halfU, wallHeight, halfU], worldPos, yawDeg, scale);
      const whiteboxAabb = Array.isArray(snap.whiteboxSize)
        ? computeRotatedWorldAabb(
            [-snap.whiteboxSize[0] * 0.5, 0, -snap.whiteboxSize[2] * 0.5],
            [snap.whiteboxSize[0] * 0.5, snap.whiteboxSize[1], snap.whiteboxSize[2] * 0.5],
            [round4(snap.position[0]), round4(floorTargetY), round4(snap.position[2])], yawDeg
          )
        : visualAabb;
      const inst = {
        id: snap.id, regionId, layerId: region.layerId, assetId: snap.assetId,
        pack: bound?.pack || 'custom', category: bound?.category || snap.category || 'building',
        glbPath: bound?.glbPath || '', url: bound?.url || '',
        position: worldPos, yawDeg, scale, visualAabb, snapGrid: bound?.snapGrid || unit,
      };
      moduleInstances.push(inst);
      addBatch(inst);
      topDownSliceMeta.push({
        id: inst.id, assetId: inst.assetId, layerId: inst.layerId, position: inst.position, yawDeg,
        size: visualAabb.size, footprintMin: [visualAabb.min[0], visualAabb.min[2]], footprintMax: [visualAabb.max[0], visualAabb.max[2]],
      });
      if (snap.solid !== false) {
        const mergedSolid = buildCameraAntiClipShell(whiteboxAabb, visualAabb, 0.0);
        solidColliders.push({ id: `col_${inst.id}`, kind: 'module', regionId, layerId: region.layerId, ...mergedSolid });
        cameraAntiClipShells.push({
          id: `cam_${inst.id}`, sourceId: inst.id, regionId, layerId: region.layerId,
          ...buildCameraAntiClipShell(whiteboxAabb, visualAabb, cameraPadding),
        });
      }
    }
    for (const vol of region.sdfVolumes || []) {
      const sdfFn = (x, y, z) => evaluateSdfOperations(vol.operations || [], x, y, z);
      const mesh = extractSparseSdfSurfaceMesh(sdfFn, vol);
      sdfMeshes.push({ id: vol.id, regionId, layerId: region.layerId, materialTag: vol.materialTag || 'rock_cliff', ...mesh });
    }
  }

  // === 3. 编译 L2 0.01m 焦点微摆道具 ===
  for (const [zoneId, zone] of Object.entries(ir.L2_Micro?.zones || {})) {
    const baseY = layerY.get(zone.layerId) ?? 0;
    const origin = Array.isArray(zone.originMeters) ? zone.originMeters : [0, 0, 0];
    for (const prop of zone.placements || []) {
      const bound = boundaryMap.get(String(prop.assetId || '').toLowerCase()) || null;
      const wx = round4(origin[0] + prop.localCm[0] * 0.01);
      const wyRaw = baseY + origin[1] + prop.localCm[1] * 0.01;
      const wy = bound ? round4(wyRaw - Number(bound.minY || 0)) : round4(wyRaw);
      const wz = round4(origin[2] + prop.localCm[2] * 0.01);
      const inst = {
        id: prop.id, zoneId, layerId: zone.layerId, assetId: prop.assetId, pack: bound?.pack || 'micro',
        category: bound?.category || 'prop', glbPath: bound?.glbPath || '', url: bound?.url || '',
        position: [wx, wy, wz], yawDeg: Number(prop.yawDeg || 0), scale: [1, 1, 1],
        visualAabb: bound ? computeRotatedWorldAabb(bound.min, bound.max, [wx, wy, wz], prop.yawDeg || 0) : null,
      };
      moduleInstances.push(inst);
      addBatch(inst);
      if (prop.interactType) {
        const trig = { id: prop.id, zoneId, layerId: zone.layerId, interactType: prop.interactType, position: [wx, wy, wz], yawDeg: inst.yawDeg };
        if (prop.interactType === 'loot' || prop.interactType === 'chest') gameplayTriggers.lootPoints.push(trig);
        else gameplayTriggers.interactables.push(trig);
      }
    }
  }

  // === 4. 生成 AI NavGrid（扣减 L1 阻挡掩体格）、可运行 A* 与视野遮挡图 ===
  const rawGraph = buildL0WalkableGraph(ir);
  for (const blockedKey of l1BlockedNavKeys) {
    rawGraph.nodes.delete(blockedKey);
    rawGraph.adjacency.delete(blockedKey);
    for (const edges of rawGraph.adjacency.values()) {
      for (let i = edges.length - 1; i >= 0; i--) if (edges[i].to === blockedKey) edges.splice(i, 1);
    }
  }
  const sightlineNodes = (ir.L0_Macro.anchors || []).map((a) => ({ id: a.id, layerId: a.layerId, gx: a.gx, gz: a.gz }));
  const sightlineEdges = [];
  for (let i = 0; i < sightlineNodes.length; i++) {
    for (let j = i + 1; j < sightlineNodes.length; j++) {
      const a = sightlineNodes[i], b = sightlineNodes[j];
      if (a.layerId !== b.layerId) continue;
      const clear = hasGridLineOfSight(opaqueByLayer.get(a.layerId) || new Set(), a.gx, a.gz, b.gx, b.gz);
      sightlineEdges.push({ from: a.id, to: b.id, layerId: a.layerId, clear });
    }
  }

  return {
    sceneId: ir.sceneId, schemaVersion: ir.schemaVersion, validation, connectivity,
    renderManifest: { moduleInstances, sdfMeshes, contours2D, topDownSliceMeta, batchesByChunkAndPack },
    physicsAndCameraColliders: { walkableSurfaces, solidColliders, cameraAntiClipShells, cameraPaddingMeters: cameraPadding },
    aiNavigationAndTactics: {
      navGrid: {
        unitMeters: unit, walkableKeys: Array.from(rawGraph.nodes.keys()), blockedByL1Keys: Array.from(l1BlockedNavKeys),
      },
      findNavPath: (startKey, goalKey) => findL0ShortestPath(rawGraph, startKey, goalKey),
      coverNodes, patrolRings, sightlineGraph: { nodes: sightlineNodes, edges: sightlineEdges },
    },
    gameplayTriggers,
  };
}
