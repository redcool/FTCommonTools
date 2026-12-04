// SpatialHashGrid.js — 2D 与 3D 均匀空间哈希网格（宽相近邻查询与大规模群体碰撞加速器）。
// 通过缓存每个实体当前占用的格子范围，当实体在同一格子内移动时跳过哈希表搬迁，显著降低每帧 GC 压力。

/**
 * 将整数网格坐标编码为稳定键值字符串。
 * @param {number} cellX - X 方向格索引。
 * @param {number} cellZ - Z/Y 方向格索引。
 * @returns {string} 2D 网格键。
 */
function formatCellKey2D(cellX, cellZ) {
  return `${cellX},${cellZ}`;
}

/**
 * 将三维整数网格坐标编码为稳定键值字符串。
 * @param {number} cellX - X 方向格索引。
 * @param {number} cellY - Y 方向格索引。
 * @param {number} cellZ - Z 方向格索引。
 * @returns {string} 3D 网格键。
 */
function formatCellKey3D(cellX, cellY, cellZ) {
  return `${cellX},${cellY},${cellZ}`;
}

/**
 * 创建二维空间哈希网格（适用于俯视/第三人称地表群体、弹幕宽相检测与索敌）。
 * 约定输入坐标采用 (x, z) 或 (x, y) 均可，内部统一以 (x, y) 字段读取（若缺少 y 则回退 z）。
 * @param {{ cellSize?: number }} [options] - 网格配置。
 * @returns {object} 2D 空间哈希网格实例。
 */
export function createSpatialHashGrid2D(options = {}) {
  const cellSize = Number(options.cellSize ?? 8);
  if (!Number.isFinite(cellSize) || cellSize <= 0) {
    throw new Error(`SpatialHashGrid2D 的 cellSize 必须为正数，收到: ${cellSize}`);
  }
  const inverseCellSize = 1 / cellSize;

  /** @type {Map<string, Set<any>>} */
  const bucketMap = new Map();
  /** @type {Map<any, { minCellX: number, maxCellX: number, minCellY: number, maxCellY: number, x: number, y: number, radius: number }>} */
  const entityRecordMap = new Map();

  function resolveSecondAxis(position) {
    if (Number.isFinite(position.y) && !Number.isFinite(position.z)) {
      return position.y;
    }
    if (Number.isFinite(position.z)) {
      return position.z;
    }
    return Number(position.y ?? 0);
  }

  function addEntityToCellRange(entityId, minCellX, maxCellX, minCellY, maxCellY) {
    for (let cellY = minCellY; cellY <= maxCellY; cellY += 1) {
      for (let cellX = minCellX; cellX <= maxCellX; cellX += 1) {
        const cellKey = formatCellKey2D(cellX, cellY);
        let bucket = bucketMap.get(cellKey);
        if (!bucket) {
          bucket = new Set();
          bucketMap.set(cellKey, bucket);
        }
        bucket.add(entityId);
      }
    }
  }

  function removeEntityFromCellRange(entityId, minCellX, maxCellX, minCellY, maxCellY) {
    for (let cellY = minCellY; cellY <= maxCellY; cellY += 1) {
      for (let cellX = minCellX; cellX <= maxCellX; cellX += 1) {
        const cellKey = formatCellKey2D(cellX, cellY);
        const bucket = bucketMap.get(cellKey);
        if (!bucket) continue;
        bucket.delete(entityId);
        if (bucket.size === 0) {
          bucketMap.delete(cellKey);
        }
      }
    }
  }

  /**
   * 插入或更新实体在 2D 空间哈希中的位置与包围半径。
   * @param {any} entityId - 实体唯一标识或引用。
   * @param {{ x: number, y?: number, z?: number }} position - 实体二维坐标（支持 {x,y} 或 {x,z}）。
   * @param {number} [radius=0] - 实体包围半径。
   */
  function upsertEntity(entityId, position, radius = 0) {
    const safeRadius = Math.max(0, Number(radius));
    const axisX = Number(position.x);
    const axisY = resolveSecondAxis(position);

    const minCellX = Math.floor((axisX - safeRadius) * inverseCellSize);
    const maxCellX = Math.floor((axisX + safeRadius) * inverseCellSize);
    const minCellY = Math.floor((axisY - safeRadius) * inverseCellSize);
    const maxCellY = Math.floor((axisY + safeRadius) * inverseCellSize);

    const existingRecord = entityRecordMap.get(entityId);
    if (existingRecord) {
      const cellsUnchanged =
        existingRecord.minCellX === minCellX &&
        existingRecord.maxCellX === maxCellX &&
        existingRecord.minCellY === minCellY &&
        existingRecord.maxCellY === maxCellY;
      existingRecord.x = axisX;
      existingRecord.y = axisY;
      existingRecord.radius = safeRadius;
      if (cellsUnchanged) {
        return;
      }
      removeEntityFromCellRange(
        entityId,
        existingRecord.minCellX,
        existingRecord.maxCellX,
        existingRecord.minCellY,
        existingRecord.maxCellY
      );
      existingRecord.minCellX = minCellX;
      existingRecord.maxCellX = maxCellX;
      existingRecord.minCellY = minCellY;
      existingRecord.maxCellY = maxCellY;
      addEntityToCellRange(entityId, minCellX, maxCellX, minCellY, maxCellY);
      return;
    }

    entityRecordMap.set(entityId, {
      minCellX,
      maxCellX,
      minCellY,
      maxCellY,
      x: axisX,
      y: axisY,
      radius: safeRadius,
    });
    addEntityToCellRange(entityId, minCellX, maxCellX, minCellY, maxCellY);
  }

  /**
   * 将实体从空间哈希网格中移除。
   * @param {any} entityId - 实体唯一标识。
   * @returns {boolean} 实体存在并成功移除返回 true。
   */
  function removeEntity(entityId) {
    const existingRecord = entityRecordMap.get(entityId);
    if (!existingRecord) {
      return false;
    }
    removeEntityFromCellRange(
      entityId,
      existingRecord.minCellX,
      existingRecord.maxCellX,
      existingRecord.minCellY,
      existingRecord.maxCellY
    );
    entityRecordMap.delete(entityId);
    return true;
  }

  /**
   * 查询与指定二维包围矩形重叠的去重实体列表。
   * @param {number} minimumX - 最小 X。
   * @param {number} minimumY - 最小 Y/Z。
   * @param {number} maximumX - 最大 X。
   * @param {number} maximumY - 最大 Y/Z。
   * @param {((entityId: any) => boolean) | null} [filterPredicate=null] - 可选过滤函数。
   * @returns {any[]} 去重后的候选实体数组。
   */
  function queryBounds(minimumX, minimumY, maximumX, maximumY, filterPredicate = null) {
    const minCellX = Math.floor(minimumX * inverseCellSize);
    const maxCellX = Math.floor(maximumX * inverseCellSize);
    const minCellY = Math.floor(minimumY * inverseCellSize);
    const maxCellY = Math.floor(maximumY * inverseCellSize);

    const visitedEntities = new Set();
    const matchedEntities = [];

    for (let cellY = minCellY; cellY <= maxCellY; cellY += 1) {
      for (let cellX = minCellX; cellX <= maxCellX; cellX += 1) {
        const bucket = bucketMap.get(formatCellKey2D(cellX, cellY));
        if (!bucket) continue;
        for (const entityId of bucket) {
          if (visitedEntities.has(entityId)) continue;
          visitedEntities.add(entityId);
          if (filterPredicate && !filterPredicate(entityId)) continue;
          matchedEntities.push(entityId);
        }
      }
    }

    return matchedEntities;
  }

  /**
   * 查询与指定圆心和半径相交（含实体自身半径）的精确去重实体列表。
   * @param {{ x: number, y?: number, z?: number }} centerPosition - 圆心坐标。
   * @param {number} searchRadius - 查询半径。
   * @param {((entityId: any) => boolean) | null} [filterPredicate=null] - 可选过滤函数。
   * @returns {any[]} 命中的实体数组。
   */
  function queryRadius(centerPosition, searchRadius, filterPredicate = null) {
    const safeRadius = Math.max(0, Number(searchRadius));
    const centerX = Number(centerPosition.x);
    const centerY = resolveSecondAxis(centerPosition);
    const candidates = queryBounds(
      centerX - safeRadius,
      centerY - safeRadius,
      centerX + safeRadius,
      centerY + safeRadius,
      filterPredicate
    );

    const matchedEntities = [];
    for (const entityId of candidates) {
      const record = entityRecordMap.get(entityId);
      if (!record) continue;
      const deltaX = record.x - centerX;
      const deltaY = record.y - centerY;
      const combinedRadius = safeRadius + record.radius;
      if (deltaX * deltaX + deltaY * deltaY <= combinedRadius * combinedRadius) {
        matchedEntities.push(entityId);
      }
    }
    return matchedEntities;
  }

  function clear() {
    bucketMap.clear();
    entityRecordMap.clear();
  }

  function getStatistics() {
    return {
      cellSize,
      entityCount: entityRecordMap.size,
      activeBucketCount: bucketMap.size,
    };
  }

  return {
    cellSize,
    upsertEntity,
    removeEntity,
    queryBounds,
    queryRadius,
    clear,
    getStatistics,
  };
}

/**
 * 创建三维空间哈希网格（适用于立体空战、多层建筑内部拾取与 3D 物理宽相检测）。
 * @param {{ cellSize?: number }} [options] - 网格配置。
 * @returns {object} 3D 空间哈希网格实例。
 */
export function createSpatialHashGrid3D(options = {}) {
  const cellSize = Number(options.cellSize ?? 8);
  if (!Number.isFinite(cellSize) || cellSize <= 0) {
    throw new Error(`SpatialHashGrid3D 的 cellSize 必须为正数，收到: ${cellSize}`);
  }
  const inverseCellSize = 1 / cellSize;

  /** @type {Map<string, Set<any>>} */
  const bucketMap = new Map();
  /** @type {Map<any, { minCellX: number, maxCellX: number, minCellY: number, maxCellY: number, minCellZ: number, maxCellZ: number, x: number, y: number, z: number, radius: number }>} */
  const entityRecordMap = new Map();

  function addEntityToCellRange(
    entityId,
    minCellX,
    maxCellX,
    minCellY,
    maxCellY,
    minCellZ,
    maxCellZ
  ) {
    for (let cellZ = minCellZ; cellZ <= maxCellZ; cellZ += 1) {
      for (let cellY = minCellY; cellY <= maxCellY; cellY += 1) {
        for (let cellX = minCellX; cellX <= maxCellX; cellX += 1) {
          const cellKey = formatCellKey3D(cellX, cellY, cellZ);
          let bucket = bucketMap.get(cellKey);
          if (!bucket) {
            bucket = new Set();
            bucketMap.set(cellKey, bucket);
          }
          bucket.add(entityId);
        }
      }
    }
  }

  function removeEntityFromCellRange(
    entityId,
    minCellX,
    maxCellX,
    minCellY,
    maxCellY,
    minCellZ,
    maxCellZ
  ) {
    for (let cellZ = minCellZ; cellZ <= maxCellZ; cellZ += 1) {
      for (let cellY = minCellY; cellY <= maxCellY; cellY += 1) {
        for (let cellX = minCellX; cellX <= maxCellX; cellX += 1) {
          const cellKey = formatCellKey3D(cellX, cellY, cellZ);
          const bucket = bucketMap.get(cellKey);
          if (!bucket) continue;
          bucket.delete(entityId);
          if (bucket.size === 0) {
            bucketMap.delete(cellKey);
          }
        }
      }
    }
  }

  /**
   * 插入或更新实体在 3D 空间哈希中的位置与包围球半径。
   * @param {any} entityId - 实体唯一标识。
   * @param {{ x: number, y: number, z: number }} position - 三维坐标。
   * @param {number} [radius=0] - 实体包围球半径。
   */
  function upsertEntity(entityId, position, radius = 0) {
    const safeRadius = Math.max(0, Number(radius));
    const axisX = Number(position.x);
    const axisY = Number(position.y);
    const axisZ = Number(position.z);

    const minCellX = Math.floor((axisX - safeRadius) * inverseCellSize);
    const maxCellX = Math.floor((axisX + safeRadius) * inverseCellSize);
    const minCellY = Math.floor((axisY - safeRadius) * inverseCellSize);
    const maxCellY = Math.floor((axisY + safeRadius) * inverseCellSize);
    const minCellZ = Math.floor((axisZ - safeRadius) * inverseCellSize);
    const maxCellZ = Math.floor((axisZ + safeRadius) * inverseCellSize);

    const existingRecord = entityRecordMap.get(entityId);
    if (existingRecord) {
      const cellsUnchanged =
        existingRecord.minCellX === minCellX &&
        existingRecord.maxCellX === maxCellX &&
        existingRecord.minCellY === minCellY &&
        existingRecord.maxCellY === maxCellY &&
        existingRecord.minCellZ === minCellZ &&
        existingRecord.maxCellZ === maxCellZ;
      existingRecord.x = axisX;
      existingRecord.y = axisY;
      existingRecord.z = axisZ;
      existingRecord.radius = safeRadius;
      if (cellsUnchanged) {
        return;
      }
      removeEntityFromCellRange(
        entityId,
        existingRecord.minCellX,
        existingRecord.maxCellX,
        existingRecord.minCellY,
        existingRecord.maxCellY,
        existingRecord.minCellZ,
        existingRecord.maxCellZ
      );
      existingRecord.minCellX = minCellX;
      existingRecord.maxCellX = maxCellX;
      existingRecord.minCellY = minCellY;
      existingRecord.maxCellY = maxCellY;
      existingRecord.minCellZ = minCellZ;
      existingRecord.maxCellZ = maxCellZ;
      addEntityToCellRange(entityId, minCellX, maxCellX, minCellY, maxCellY, minCellZ, maxCellZ);
      return;
    }

    entityRecordMap.set(entityId, {
      minCellX,
      maxCellX,
      minCellY,
      maxCellY,
      minCellZ,
      maxCellZ,
      x: axisX,
      y: axisY,
      z: axisZ,
      radius: safeRadius,
    });
    addEntityToCellRange(entityId, minCellX, maxCellX, minCellY, maxCellY, minCellZ, maxCellZ);
  }

  /**
   * 移除指定实体。
   * @param {any} entityId - 实体唯一标识。
   * @returns {boolean} 成功移除返回 true。
   */
  function removeEntity(entityId) {
    const existingRecord = entityRecordMap.get(entityId);
    if (!existingRecord) {
      return false;
    }
    removeEntityFromCellRange(
      entityId,
      existingRecord.minCellX,
      existingRecord.maxCellX,
      existingRecord.minCellY,
      existingRecord.maxCellY,
      existingRecord.minCellZ,
      existingRecord.maxCellZ
    );
    entityRecordMap.delete(entityId);
    return true;
  }

  /**
   * 查询与指定三维包围盒重叠的去重候选实体列表。
   * @param {{ minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number }} bounds - 三维包围盒。
   * @param {((entityId: any) => boolean) | null} [filterPredicate=null] - 可选过滤函数。
   * @returns {any[]} 候选实体数组。
   */
  function queryBounds(bounds, filterPredicate = null) {
    const minCellX = Math.floor(bounds.minX * inverseCellSize);
    const maxCellX = Math.floor(bounds.maxX * inverseCellSize);
    const minCellY = Math.floor(bounds.minY * inverseCellSize);
    const maxCellY = Math.floor(bounds.maxY * inverseCellSize);
    const minCellZ = Math.floor(bounds.minZ * inverseCellSize);
    const maxCellZ = Math.floor(bounds.maxZ * inverseCellSize);

    const visitedEntities = new Set();
    const matchedEntities = [];

    for (let cellZ = minCellZ; cellZ <= maxCellZ; cellZ += 1) {
      for (let cellY = minCellY; cellY <= maxCellY; cellY += 1) {
        for (let cellX = minCellX; cellX <= maxCellX; cellX += 1) {
          const bucket = bucketMap.get(formatCellKey3D(cellX, cellY, cellZ));
          if (!bucket) continue;
          for (const entityId of bucket) {
            if (visitedEntities.has(entityId)) continue;
            visitedEntities.add(entityId);
            if (filterPredicate && !filterPredicate(entityId)) continue;
            matchedEntities.push(entityId);
          }
        }
      }
    }

    return matchedEntities;
  }

  /**
   * 查询与指定球体相交（含实体自身半径）的精确去重实体列表。
   * @param {{ x: number, y: number, z: number }} centerPosition - 球心坐标。
   * @param {number} searchRadius - 查询半径。
   * @param {((entityId: any) => boolean) | null} [filterPredicate=null] - 可选过滤函数。
   * @returns {any[]} 命中的实体数组。
   */
  function queryRadius(centerPosition, searchRadius, filterPredicate = null) {
    const safeRadius = Math.max(0, Number(searchRadius));
    const candidates = queryBounds(
      {
        minX: centerPosition.x - safeRadius,
        minY: centerPosition.y - safeRadius,
        minZ: centerPosition.z - safeRadius,
        maxX: centerPosition.x + safeRadius,
        maxY: centerPosition.y + safeRadius,
        maxZ: centerPosition.z + safeRadius,
      },
      filterPredicate
    );

    const matchedEntities = [];
    for (const entityId of candidates) {
      const record = entityRecordMap.get(entityId);
      if (!record) continue;
      const deltaX = record.x - centerPosition.x;
      const deltaY = record.y - centerPosition.y;
      const deltaZ = record.z - centerPosition.z;
      const combinedRadius = safeRadius + record.radius;
      if (
        deltaX * deltaX + deltaY * deltaY + deltaZ * deltaZ <=
        combinedRadius * combinedRadius
      ) {
        matchedEntities.push(entityId);
      }
    }
    return matchedEntities;
  }

  function clear() {
    bucketMap.clear();
    entityRecordMap.clear();
  }

  function getStatistics() {
    return {
      cellSize,
      entityCount: entityRecordMap.size,
      activeBucketCount: bucketMap.size,
    };
  }

  return {
    cellSize,
    upsertEntity,
    removeEntity,
    queryBounds,
    queryRadius,
    clear,
    getStatistics,
  };
}
