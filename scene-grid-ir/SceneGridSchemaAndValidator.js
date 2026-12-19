// SceneGridSchemaAndValidator.js — FTSceneGridIR v1.0 三层稀疏网格契约定义、零盘符校验与跨层 BFS/A* 连通性自检。
// 遵循《工作室AI自主游戏制作总宪章》§2.2：L0(2.5m/3m) -> L1(0.1m 局部) -> L2(0.01m 焦点)，零第三方依赖、零 DOM。

export const SCENE_GRID_IR_SCHEMA_VERSION = '1.0.0';
export const ALLOWED_L0_UNITS = Object.freeze([2.5, 3.0]);
export const L1_UNIT_METERS = 0.1;
export const L2_UNIT_METERS = 0.01;
export const L1_COVER_HEIGHTS = Object.freeze({ half: 1.15, full: 2.3 });
export const L0_CELL_TYPES = Object.freeze([
  'road', 'plaza', 'room', 'door', 'cliff', 'gully', 'underground', 'shortcut', 'spawn', 'wall', 'void',
]);
export const WALKABLE_L0_CELL_TYPES = Object.freeze(
  new Set(['road', 'plaza', 'room', 'door', 'underground', 'shortcut', 'spawn'])
);

const DRIVE_LETTER_RE = /(?<![A-Za-z0-9_])[A-Z]:[\\/]/;
const DIRS_4 = Object.freeze([[1, 0], [-1, 0], [0, 1], [0, -1]]);

function nodeKey(layerId, gx, gz) {
  return `${layerId}:${gx},${gz}`;
}

/**
 * 规范化单个 L0 网格单元（支持数组简写 [gx, gz, type] 或完整对象）。
 * @param {Array|Object} rawCell - 原始单元格。
 * @returns {{ gx: number, gz: number, type: string, tags: string[], regionId: string }}
 */
export function normalizeL0Cell(rawCell) {
  if (Array.isArray(rawCell)) {
    return { gx: Number(rawCell[0]), gz: Number(rawCell[1]), type: String(rawCell[2] || 'void'), tags: [], regionId: '' };
  }
  return {
    gx: Number(rawCell?.gx), gz: Number(rawCell?.gz), type: String(rawCell?.type || 'void'),
    tags: Array.isArray(rawCell?.tags) ? rawCell.tags.map(String) : [],
    regionId: typeof rawCell?.regionId === 'string' ? rawCell.regionId : '',
  };
}

/**
 * 生成一份合法的 FTSceneGridIR v1.0 空白模板，供关卡与编辑器初始化。
 * @param {{ sceneId?: string, unitMeters?: number, bounds?: Object }} [options] - 初始化配置。
 * @returns {Object} 标准 SceneGridIR 对象。
 */
export function createSceneGridIRTemplate(options = {}) {
  const unitMeters = ALLOWED_L0_UNITS.includes(options.unitMeters) ? options.unitMeters : 2.5;
  const b = options.bounds || { minGridX: -16, maxGridX: 16, minGridZ: -16, maxGridZ: 16 };
  return {
    schemaVersion: SCENE_GRID_IR_SCHEMA_VERSION,
    sceneId: options.sceneId || 'untitled_scene',
    bounds: { minGridX: Number(b.minGridX), maxGridX: Number(b.maxGridX), minGridZ: Number(b.minGridZ), maxGridZ: Number(b.maxGridZ) },
    L0_Macro: { unitMeters, layers: [], anchors: [], verticalLinks: [] },
    L1_Region: { unitMeters: L1_UNIT_METERS, regions: {} },
    L2_Micro: { unitMeters: L2_UNIT_METERS, zones: {} },
  };
}

/**
 * 全量校验 SceneGridIR v1.0 三层稀疏结构、坐标边界、门洞净空与零盘符红线。
 * @param {Object} ir - 待校验的场景网格 IR 对象。
 * @returns {{ valid: boolean, errors: string[], warnings: string[], summary: Object }}
 */
export function validateSceneGridIR(ir) {
  const errors = [];
  const warnings = [];
  if (!ir || typeof ir !== 'object') {
    return { valid: false, errors: ['SceneGridIR 必须为非空对象'], warnings, summary: {} };
  }
  if (ir.schemaVersion !== SCENE_GRID_IR_SCHEMA_VERSION) errors.push(`schemaVersion 必须为 "${SCENE_GRID_IR_SCHEMA_VERSION}"`);
  if (typeof ir.sceneId !== 'string' || !ir.sceneId.trim()) errors.push('sceneId 必须为非空字符串');

  let serialized = '';
  try { serialized = JSON.stringify(ir); } catch (err) { errors.push(`JSON 序列化失败: ${err.message}`); }
  if (serialized && DRIVE_LETTER_RE.test(serialized)) {
    errors.push('安全红线拦截：SceneGridIR 禁止包含任何 Windows 绝对盘符路径');
  }

  const b = ir.bounds;
  const boundsOk = Boolean(
    b && Number.isInteger(b.minGridX) && Number.isInteger(b.maxGridX)
    && Number.isInteger(b.minGridZ) && Number.isInteger(b.maxGridZ)
    && b.minGridX <= b.maxGridX && b.minGridZ <= b.maxGridZ
  );
  if (!boundsOk) errors.push('bounds 必须包含合法整数范围 minGridX<=maxGridX 与 minGridZ<=maxGridZ');

  const macro = ir.L0_Macro;
  const layerIds = new Set();
  const cellLookup = new Map();
  let totalL0Cells = 0;

  if (!macro || typeof macro !== 'object') {
    errors.push('缺少 L0_Macro 对象');
  } else {
    if (!ALLOWED_L0_UNITS.includes(macro.unitMeters)) errors.push(`L0_Macro.unitMeters 仅允许 2.5 或 3.0，收到 ${macro.unitMeters}`);
    if (!Array.isArray(macro.layers) || macro.layers.length === 0) {
      errors.push('L0_Macro.layers 必须至少包含 1 层平地切片');
    } else {
      for (const layer of macro.layers) {
        if (!layer || typeof layer.layerId !== 'string' || !layer.layerId.trim()) {
          errors.push('L0_Macro.layers 存在缺少 layerId 的楼层');
          continue;
        }
        if (layerIds.has(layer.layerId)) {
          errors.push(`L0_Macro.layers 存在重复 layerId: ${layer.layerId}`);
          continue;
        }
        layerIds.add(layer.layerId);
        if (!Number.isFinite(layer.yMeters)) errors.push(`楼层 ${layer.layerId} 缺少合法 yMeters`);
        if (!Array.isArray(layer.cells)) {
          errors.push(`楼层 ${layer.layerId} 的 cells 必须为数组`);
          continue;
        }
        for (const rawCell of layer.cells) {
          const cell = normalizeL0Cell(rawCell);
          totalL0Cells++;
          if (!Number.isInteger(cell.gx) || !Number.isInteger(cell.gz)) {
            errors.push(`楼层 ${layer.layerId} 存在非整数网格坐标 (${cell.gx},${cell.gz})`);
            continue;
          }
          if (!L0_CELL_TYPES.includes(cell.type)) errors.push(`楼层 ${layer.layerId} (${cell.gx},${cell.gz}) 非法格子类型 "${cell.type}"`);
          if (boundsOk && (cell.gx < b.minGridX || cell.gx > b.maxGridX || cell.gz < b.minGridZ || cell.gz > b.maxGridZ)) {
            errors.push(`楼层 ${layer.layerId} (${cell.gx},${cell.gz}) 超出 bounds 范围`);
          }
          const key = nodeKey(layer.layerId, cell.gx, cell.gz);
          if (cellLookup.has(key)) errors.push(`楼层 ${layer.layerId} 存在重复坐标 (${cell.gx},${cell.gz})`);
          else cellLookup.set(key, cell);
        }
      }
    }
    for (const link of Array.isArray(macro.verticalLinks) ? macro.verticalLinks : []) {
      const fk = link?.from ? nodeKey(link.from.layerId, link.from.gx, link.from.gz) : '';
      const tk = link?.to ? nodeKey(link.to.layerId, link.to.gx, link.to.gz) : '';
      if (!cellLookup.has(fk) || !cellLookup.has(tk)) errors.push(`verticalLink "${link?.id || 'unnamed'}" 端点未落在已声明 L0 格上`);
    }
  }

  let l1RegionCount = 0;
  if (ir.L1_Region) {
    if (ir.L1_Region.unitMeters !== L1_UNIT_METERS) errors.push(`L1_Region.unitMeters 必须为 ${L1_UNIT_METERS}`);
    for (const [regionId, region] of Object.entries(ir.L1_Region.regions || {})) {
      l1RegionCount++;
      if (!layerIds.has(region?.layerId)) errors.push(`L1_Region "${regionId}" 引用了不存在的 layerId "${region?.layerId}"`);
      for (const dw of Array.isArray(region?.doorways) ? region.doorways : []) {
        if (Number(dw.clearWidthMeters) < 0.85 || Number(dw.clearHeightMeters) < 2.0) {
          errors.push(`L1_Region "${regionId}" 门洞 "${dw.id || 'unnamed'}" 净空不足（需宽>=0.85m且高>=2.0m）`);
        }
      }
      for (const cv of Array.isArray(region?.covers) ? region.covers : []) {
        const h = cv.heightMeters ?? L1_COVER_HEIGHTS[cv.heightClass];
        if (!Number.isFinite(h) || h <= 0.3) errors.push(`L1_Region "${regionId}" 掩体 "${cv.id || 'unnamed'}" 缺少合法高度`);
      }
    }
  }

  let l2ZoneCount = 0;
  let l2PropCount = 0;
  if (ir.L2_Micro) {
    if (ir.L2_Micro.unitMeters !== L2_UNIT_METERS) errors.push(`L2_Micro.unitMeters 必须为 ${L2_UNIT_METERS}`);
    for (const [zoneId, zone] of Object.entries(ir.L2_Micro.zones || {})) {
      l2ZoneCount++;
      if (!layerIds.has(zone?.layerId)) errors.push(`L2_Micro "${zoneId}" 引用了不存在的 layerId "${zone?.layerId}"`);
      for (const prop of Array.isArray(zone?.placements) ? zone.placements : []) {
        l2PropCount++;
        if (!Array.isArray(prop?.localCm) || prop.localCm.length !== 3 || !prop.localCm.every(Number.isFinite)) {
          errors.push(`L2_Micro "${zoneId}" 精摆道具 "${prop?.id || 'unnamed'}" 缺少合法 3D 厘米坐标 localCm`);
        }
      }
    }
  }
  if (totalL0Cells === 0) warnings.push('L0_Macro 当前未包含任何网格单元');

  return {
    valid: errors.length === 0, errors, warnings,
    summary: { layerCount: layerIds.size, totalL0Cells, l1RegionCount, l2ZoneCount, l2PropCount },
  };
}

/**
 * 构建跨层 L0 可通行邻接图（含水平四邻与垂直楼梯/梯子/竖井连接）。
 * @param {Object} ir - 合法的 SceneGridIR 对象。
 * @returns {{ nodes: Map<string, Object>, adjacency: Map<string, Array<{ to: string, cost: number, linkType: string }>> }}
 */
export function buildL0WalkableGraph(ir) {
  const nodes = new Map();
  const adjacency = new Map();
  for (const layer of ir?.L0_Macro?.layers || []) {
    const yMeters = Number(layer.yMeters) || 0;
    for (const rawCell of layer.cells || []) {
      const cell = normalizeL0Cell(rawCell);
      if (!WALKABLE_L0_CELL_TYPES.has(cell.type)) continue;
      const key = nodeKey(layer.layerId, cell.gx, cell.gz);
      nodes.set(key, { key, layerId: layer.layerId, yMeters, ...cell });
      adjacency.set(key, []);
    }
  }
  for (const [key, node] of nodes.entries()) {
    const edges = adjacency.get(key);
    for (const [dx, dz] of DIRS_4) {
      const nb = nodeKey(node.layerId, node.gx + dx, node.gz + dz);
      if (nodes.has(nb)) edges.push({ to: nb, cost: 1.0, linkType: 'horizontal' });
    }
  }
  for (const link of ir?.L0_Macro?.verticalLinks || []) {
    if (!link?.from || !link?.to) continue;
    const fk = nodeKey(link.from.layerId, link.from.gx, link.from.gz);
    const tk = nodeKey(link.to.layerId, link.to.gx, link.to.gz);
    if (!nodes.has(fk) || !nodes.has(tk)) continue;
    const cost = Number.isFinite(link.cost) && link.cost > 0 ? link.cost : 1.5;
    adjacency.get(fk).push({ to: tk, cost, linkType: link.type || 'stairs' });
    if (!link.oneWay) adjacency.get(tk).push({ to: fk, cost, linkType: link.type || 'stairs' });
  }
  return { nodes, adjacency };
}

/**
 * 确定性跨层 A* 最短路径求解器（用于连通性验真与 AI 导航）。
 * @param {{ nodes: Map, adjacency: Map }} graph - 可通行图。
 * @param {string} startKey - 起点键。
 * @param {string} goalKey - 终点键。
 * @returns {{ found: boolean, path: string[], cost: number }}
 */
export function findL0ShortestPath(graph, startKey, goalKey) {
  const { nodes, adjacency } = graph;
  if (!nodes.has(startKey) || !nodes.has(goalKey)) return { found: false, path: [], cost: Infinity };
  const goal = nodes.get(goalKey);
  const heuristic = (k) => {
    const n = nodes.get(k);
    return Math.abs(n.gx - goal.gx) + Math.abs(n.gz - goal.gz) + Math.abs(n.yMeters - goal.yMeters) * 0.25;
  };
  const open = new Set([startKey]);
  const cameFrom = new Map();
  const gScore = new Map([[startKey, 0]]);
  const fScore = new Map([[startKey, heuristic(startKey)]]);

  while (open.size > 0) {
    let cur = '';
    let bestF = Infinity;
    for (const cand of open) {
      const f = fScore.get(cand) ?? Infinity;
      if (f < bestF) { bestF = f; cur = cand; }
    }
    if (cur === goalKey) {
      const path = [cur];
      while (cameFrom.has(cur)) { cur = cameFrom.get(cur); path.push(cur); }
      path.reverse();
      return { found: true, path, cost: Number((gScore.get(goalKey) ?? 0).toFixed(4)) };
    }
    open.delete(cur);
    const curG = gScore.get(cur) ?? Infinity;
    for (const edge of adjacency.get(cur) || []) {
      const nextG = curG + edge.cost;
      if (nextG < (gScore.get(edge.to) ?? Infinity)) {
        cameFrom.set(edge.to, cur);
        gScore.set(edge.to, nextG);
        fScore.set(edge.to, nextG + heuristic(edge.to));
        open.add(edge.to);
      }
    }
  }
  return { found: false, path: [], cost: Infinity };
}

/**
 * 基于跨层 BFS + A* 自动校验全图连通性、孤立死区、堵门检测与核心锚点可达性。
 * @param {Object} ir - 待检 SceneGridIR。
 * @returns {{ connected: boolean, spawnKey: string, reachableCount: number, totalWalkableCount: number, unreachableCells: string[], blockedDoors: string[], anchorPaths: Object, errors: string[] }}
 */
export function validateL0Connectivity(ir) {
  const graph = buildL0WalkableGraph(ir);
  const { nodes, adjacency } = graph;
  const errors = [];
  if (nodes.size === 0) {
    return {
      connected: false, spawnKey: '', reachableCount: 0, totalWalkableCount: 0,
      unreachableCells: [], blockedDoors: [], anchorPaths: {}, errors: ['L0 图内无任何可通行格子'],
    };
  }
  const anchors = Array.isArray(ir?.L0_Macro?.anchors) ? ir.L0_Macro.anchors : [];
  const spawnAnchor = anchors.find((a) => a.type === 'spawn');
  let spawnKey = spawnAnchor ? nodeKey(spawnAnchor.layerId, spawnAnchor.gx, spawnAnchor.gz) : '';
  if (!nodes.has(spawnKey)) {
    const spawnCell = Array.from(nodes.values()).find((n) => n.type === 'spawn');
    spawnKey = spawnCell ? spawnCell.key : nodes.keys().next().value;
  }

  const visited = new Set([spawnKey]);
  const queue = [spawnKey];
  for (let head = 0; head < queue.length; head++) {
    for (const edge of adjacency.get(queue[head]) || []) {
      if (!visited.has(edge.to)) { visited.add(edge.to); queue.push(edge.to); }
    }
  }

  const unreachableCells = [];
  const blockedDoors = [];
  for (const [key, node] of nodes.entries()) {
    if (!visited.has(key)) unreachableCells.push(key);
    if (node.type === 'door' && (adjacency.get(key)?.length || 0) < 2) blockedDoors.push(key);
  }
  if (unreachableCells.length > 0) errors.push(`存在 ${unreachableCells.length} 个孤立不可达死区格：${unreachableCells.slice(0, 6).join(', ')}`);
  if (blockedDoors.length > 0) errors.push(`存在 ${blockedDoors.length} 处堵门或死胡同门洞：${blockedDoors.join(', ')}`);

  const anchorPaths = {};
  for (const anchor of anchors) {
    const targetKey = nodeKey(anchor.layerId, anchor.gx, anchor.gz);
    const res = findL0ShortestPath(graph, spawnKey, targetKey);
    anchorPaths[anchor.id || targetKey] = { targetKey, found: res.found, steps: res.path.length, cost: res.cost };
    if (!res.found) errors.push(`核心锚点 "${anchor.id || targetKey}" 从出生点不可达`);
  }
  return {
    connected: errors.length === 0, spawnKey, reachableCount: visited.size, totalWalkableCount: nodes.size,
    unreachableCells, blockedDoors, anchorPaths, errors,
  };
}
