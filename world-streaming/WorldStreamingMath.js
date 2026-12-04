// WorldStreamingMath.js — 零引擎耦合的 100x100 大世界流式切块（3x3 井字 / 2x2 田字）与整格原点漂移纯数学计算模块。
// 所有逻辑坐标均采用 JavaScript 双精度浮点（IEEE-754 float64），确保在 10km+ 大世界边界不产生浮点抖动。

export const WORLD_STREAMING_GRID_MODES = Object.freeze({
  GRID_3X3: 'grid3x3',
  QUAD_2X2: 'quad2x2',
});

/**
 * 构建并校验大世界流式加载配置对象。
 */
export function createWorldStreamingConfig(options = {}) {
  const chunkSizeMeters = Number(options.chunkSizeMeters ?? 100);
  const gridMode = options.gridMode ?? WORLD_STREAMING_GRID_MODES.GRID_3X3;
  const loadRadiusChunks = Math.max(0, Math.floor(Number(options.loadRadiusChunks ?? 1)));
  const unloadRadiusChunks = Math.max(
    loadRadiusChunks,
    Math.floor(Number(options.unloadRadiusChunks ?? loadRadiusChunks + 1))
  );
  const originShiftThresholdMeters = Math.max(
    chunkSizeMeters * 0.5,
    Number(options.originShiftThresholdMeters ?? chunkSizeMeters * 0.75)
  );
  const quadHysteresisMeters = Number(options.quadHysteresisMeters ?? chunkSizeMeters * 0.1);

  const minChunkX = Number.isFinite(options.minChunkX) ? Math.floor(options.minChunkX) : -50;
  const maxChunkX = Number.isFinite(options.maxChunkX) ? Math.floor(options.maxChunkX) : 49;
  const minChunkZ = Number.isFinite(options.minChunkZ) ? Math.floor(options.minChunkZ) : -50;
  const maxChunkZ = Number.isFinite(options.maxChunkZ) ? Math.floor(options.maxChunkZ) : 49;

  if (!Number.isFinite(chunkSizeMeters) || chunkSizeMeters <= 0) {
    throw new Error(`chunkSizeMeters 必须为正数，收到: ${chunkSizeMeters}`);
  }
  if (
    gridMode !== WORLD_STREAMING_GRID_MODES.GRID_3X3 &&
    gridMode !== WORLD_STREAMING_GRID_MODES.QUAD_2X2
  ) {
    throw new Error(`gridMode 必须为 "grid3x3" 或 "quad2x2"，收到: ${String(gridMode)}`);
  }
  if (
    !Number.isFinite(quadHysteresisMeters) ||
    quadHysteresisMeters < 0 ||
    quadHysteresisMeters > chunkSizeMeters * 0.45
  ) {
    throw new Error(
      `quadHysteresisMeters 必须落在 [0, ${chunkSizeMeters * 0.45}] 区间，收到: ${quadHysteresisMeters}`
    );
  }
  if (minChunkX > maxChunkX || minChunkZ > maxChunkZ) {
    throw new Error('区块边界配置无效：最小值不得大于最大值');
  }

  return Object.freeze({
    chunkSizeMeters,
    gridMode,
    loadRadiusChunks,
    unloadRadiusChunks,
    originShiftThresholdMeters,
    quadHysteresisMeters,
    minChunkX,
    maxChunkX,
    minChunkZ,
    maxChunkZ,
  });
}

/**
 * 将区块整数坐标序列化为稳定的键值字符串。
 */
export function formatChunkKey(chunkX, chunkZ) {
  return `${Math.floor(chunkX)},${Math.floor(chunkZ)}`;
}

/**
 * 将区块键值字符串反解析为整数坐标对象。
 */
export function parseChunkKey(chunkKey) {
  const parts = String(chunkKey).split(',');
  if (parts.length !== 2) {
    throw new Error(`非法区块键格式: ${chunkKey}`);
  }
  const chunkX = Number(parts[0]);
  const chunkZ = Number(parts[1]);
  if (!Number.isInteger(chunkX) || !Number.isInteger(chunkZ)) {
    throw new Error(`区块键坐标必须为整数: ${chunkKey}`);
  }
  return { chunkX, chunkZ };
}

/**
 * 判定区块坐标是否落在世界合法边界内。
 */
export function isChunkWithinWorldBounds(chunkX, chunkZ, config) {
  return (
    chunkX >= config.minChunkX &&
    chunkX <= config.maxChunkX &&
    chunkZ >= config.minChunkZ &&
    chunkZ <= config.maxChunkZ
  );
}

/**
 * 将双精度逻辑世界坐标换算为所属区块整数坐标（负半轴使用 Math.floor 保证连续无零点重影）。
 */
export function logicalToChunkCoordinate(logicalX, logicalZ, chunkSizeMeters) {
  return {
    chunkX: Math.floor(logicalX / chunkSizeMeters),
    chunkZ: Math.floor(logicalZ / chunkSizeMeters),
  };
}

/**
 * 将双精度逻辑坐标换算为相对当前原点区块的渲染空间局部坐标（始终保持在原点附近避免 float32 精度退化）。
 */
export function logicalToRenderPosition(logicalPosition, originChunkCoordinate, chunkSizeMeters) {
  const originWorldOffsetX = originChunkCoordinate.chunkX * chunkSizeMeters;
  const originWorldOffsetZ = originChunkCoordinate.chunkZ * chunkSizeMeters;
  return {
    x: logicalPosition.x - originWorldOffsetX,
    y: logicalPosition.y ?? 0,
    z: logicalPosition.z - originWorldOffsetZ,
  };
}

/**
 * 将渲染空间坐标还原为双精度逻辑世界坐标。
 */
export function renderToLogicalPosition(renderPosition, originChunkCoordinate, chunkSizeMeters) {
  const originWorldOffsetX = originChunkCoordinate.chunkX * chunkSizeMeters;
  const originWorldOffsetZ = originChunkCoordinate.chunkZ * chunkSizeMeters;
  return {
    x: renderPosition.x + originWorldOffsetX,
    y: renderPosition.y ?? 0,
    z: renderPosition.z + originWorldOffsetZ,
  };
}

/**
 * 计算区块西南角（局部原点）在当前渲染空间中的位置。
 */
export function getChunkOriginRenderPosition(chunkCoordinate, originChunkCoordinate, chunkSizeMeters) {
  return {
    x: (chunkCoordinate.chunkX - originChunkCoordinate.chunkX) * chunkSizeMeters,
    y: 0,
    z: (chunkCoordinate.chunkZ - originChunkCoordinate.chunkZ) * chunkSizeMeters,
  };
}

/**
 * 评估是否需要执行整格原点漂移（带滞回阈值，避免玩家在边界来回走动时高频触发漂移）。
 * 漂移步长严格对齐 chunkSizeMeters 的整数倍，确保区块根节点平移零亚米误差。
 */
export function evaluateOriginShift(trackedRenderPosition, currentOriginChunk, config) {
  const threshold = config.originShiftThresholdMeters;
  const chunkSizeMeters = config.chunkSizeMeters;

  const deltaChunkX =
    Math.abs(trackedRenderPosition.x) >= threshold
      ? Math.trunc(trackedRenderPosition.x / chunkSizeMeters) ||
        Math.sign(trackedRenderPosition.x)
      : 0;

  const deltaChunkZ =
    Math.abs(trackedRenderPosition.z) >= threshold
      ? Math.trunc(trackedRenderPosition.z / chunkSizeMeters) ||
        Math.sign(trackedRenderPosition.z)
      : 0;

  if (deltaChunkX === 0 && deltaChunkZ === 0) {
    return {
      didShift: false,
      deltaChunkX: 0,
      deltaChunkZ: 0,
      nextOriginChunk: {
        chunkX: currentOriginChunk.chunkX,
        chunkZ: currentOriginChunk.chunkZ,
      },
      renderTranslationOffset: { x: 0, y: 0, z: 0 },
    };
  }

  const nextOriginChunk = {
    chunkX: currentOriginChunk.chunkX + deltaChunkX,
    chunkZ: currentOriginChunk.chunkZ + deltaChunkZ,
  };

  // 所有已挂载到渲染空间的物体需要叠加此平移量（减去新增的原点偏移），并消除 -0
  const renderTranslationOffset = {
    x: deltaChunkX === 0 ? 0 : -deltaChunkX * chunkSizeMeters,
    y: 0,
    z: deltaChunkZ === 0 ? 0 : -deltaChunkZ * chunkSizeMeters,
  };

  return {
    didShift: true,
    deltaChunkX,
    deltaChunkZ,
    nextOriginChunk,
    renderTranslationOffset,
  };
}

/**
 * 根据中心区块与当前已加载集合，计算待加载队列（按距离由近到远排序）与待卸载队列（带滞回防抖半径）。
 */
export function planChunkStreamingDelta(centerChunk, loadedChunkKeys, config) {
  const loadedSet =
    loadedChunkKeys instanceof Set
      ? loadedChunkKeys
      : loadedChunkKeys instanceof Map
        ? new Set(loadedChunkKeys.keys())
        : new Set(loadedChunkKeys);
  const chunksToLoad = [];
  const chunksToUnload = [];

  for (let offsetZ = -config.loadRadiusChunks; offsetZ <= config.loadRadiusChunks; offsetZ += 1) {
    for (let offsetX = -config.loadRadiusChunks; offsetX <= config.loadRadiusChunks; offsetX += 1) {
      const targetChunkX = centerChunk.chunkX + offsetX;
      const targetChunkZ = centerChunk.chunkZ + offsetZ;

      if (!isChunkWithinWorldBounds(targetChunkX, targetChunkZ, config)) {
        continue;
      }

      const key = formatChunkKey(targetChunkX, targetChunkZ);
      if (!loadedSet.has(key)) {
        chunksToLoad.push({
          key,
          chunkX: targetChunkX,
          chunkZ: targetChunkZ,
          squaredChunkDistance: offsetX * offsetX + offsetZ * offsetZ,
        });
      }
    }
  }

  chunksToLoad.sort((first, second) => {
    if (first.squaredChunkDistance !== second.squaredChunkDistance) {
      return first.squaredChunkDistance - second.squaredChunkDistance;
    }
    if (first.chunkZ !== second.chunkZ) {
      return first.chunkZ - second.chunkZ;
    }
    return first.chunkX - second.chunkX;
  });

  for (const loadedKey of loadedSet) {
    const parsed = parseChunkKey(loadedKey);
    const chebyshevDistance = Math.max(
      Math.abs(parsed.chunkX - centerChunk.chunkX),
      Math.abs(parsed.chunkZ - centerChunk.chunkZ)
    );
    if (
      chebyshevDistance > config.unloadRadiusChunks ||
      !isChunkWithinWorldBounds(parsed.chunkX, parsed.chunkZ, config)
    ) {
      chunksToUnload.push({
        key: loadedKey,
        chunkX: parsed.chunkX,
        chunkZ: parsed.chunkZ,
      });
    }
  }

  return {
    chunksToLoad: chunksToLoad.map(({ key, chunkX, chunkZ }) => ({ key, chunkX, chunkZ })),
    chunksToUnload,
  };
}

/**
 * 依据玩家在当前区块内的局部偏移与历史象限方向，计算带滞回防抖的田字 2x2 象限方向（-1 或 +1）。
 * 当玩家跨过区块边界进入相邻区块时，局部坐标跳变到靠近旧区块的一侧，象限方向会自动反转指向旧区块，
 * 从而保持 2x2 活跃集合完全连续、零瞬时卸载/重载抖动。
 */
export function evaluateQuadDirection(logicalPosition, centerChunk, previousQuadDirection, config) {
  const chunkSizeMeters = config.chunkSizeMeters;
  const halfChunkSize = chunkSizeMeters * 0.5;
  const hysteresis = config.quadHysteresisMeters;

  const localOffsetX = logicalPosition.x - centerChunk.chunkX * chunkSizeMeters;
  const localOffsetZ = logicalPosition.z - centerChunk.chunkZ * chunkSizeMeters;

  let directionX;
  if (previousQuadDirection && previousQuadDirection.directionX === -1) {
    directionX = localOffsetX >= halfChunkSize + hysteresis ? 1 : -1;
  } else if (previousQuadDirection && previousQuadDirection.directionX === 1) {
    directionX = localOffsetX <= halfChunkSize - hysteresis ? -1 : 1;
  } else {
    directionX = localOffsetX >= halfChunkSize ? 1 : -1;
  }

  let directionZ;
  if (previousQuadDirection && previousQuadDirection.directionZ === -1) {
    directionZ = localOffsetZ >= halfChunkSize + hysteresis ? 1 : -1;
  } else if (previousQuadDirection && previousQuadDirection.directionZ === 1) {
    directionZ = localOffsetZ <= halfChunkSize - hysteresis ? -1 : 1;
  } else {
    directionZ = localOffsetZ >= halfChunkSize ? 1 : -1;
  }

  return { directionX, directionZ };
}

/**
 * 田字 2x2 流式规划器：按玩家所在四象限动态维持最多 4 个相邻区块常驻，显著降低大世界显存与几何负载。
 */
export function planQuad2x2StreamingDelta(
  logicalPosition,
  centerChunk,
  loadedChunkKeys,
  previousQuadDirection,
  config
) {
  const loadedSet =
    loadedChunkKeys instanceof Set
      ? loadedChunkKeys
      : loadedChunkKeys instanceof Map
        ? new Set(loadedChunkKeys.keys())
        : new Set(loadedChunkKeys);

  const activeQuadDirection = evaluateQuadDirection(
    logicalPosition,
    centerChunk,
    previousQuadDirection,
    config
  );

  const candidateOffsets = [
    { offsetX: 0, offsetZ: 0 },
    { offsetX: activeQuadDirection.directionX, offsetZ: 0 },
    { offsetX: 0, offsetZ: activeQuadDirection.directionZ },
    { offsetX: activeQuadDirection.directionX, offsetZ: activeQuadDirection.directionZ },
  ];

  const desiredKeys = new Set();
  const chunksToLoad = [];
  const halfChunkSize = config.chunkSizeMeters * 0.5;

  for (const offset of candidateOffsets) {
    const targetChunkX = centerChunk.chunkX + offset.offsetX;
    const targetChunkZ = centerChunk.chunkZ + offset.offsetZ;

    if (!isChunkWithinWorldBounds(targetChunkX, targetChunkZ, config)) {
      continue;
    }

    const key = formatChunkKey(targetChunkX, targetChunkZ);
    desiredKeys.add(key);

    if (!loadedSet.has(key)) {
      // 以区块中心到玩家逻辑坐标的平方距离排序，确保玩家脚下区块与最近前方区块优先加载
      const chunkCenterX = targetChunkX * config.chunkSizeMeters + halfChunkSize;
      const chunkCenterZ = targetChunkZ * config.chunkSizeMeters + halfChunkSize;
      const deltaX = chunkCenterX - logicalPosition.x;
      const deltaZ = chunkCenterZ - logicalPosition.z;
      chunksToLoad.push({
        key,
        chunkX: targetChunkX,
        chunkZ: targetChunkZ,
        isCurrentChunk: offset.offsetX === 0 && offset.offsetZ === 0,
        squaredDistanceMeters: deltaX * deltaX + deltaZ * deltaZ,
      });
    }
  }

  chunksToLoad.sort((first, second) => {
    if (first.isCurrentChunk !== second.isCurrentChunk) {
      return first.isCurrentChunk ? -1 : 1;
    }
    if (first.squaredDistanceMeters !== second.squaredDistanceMeters) {
      return first.squaredDistanceMeters - second.squaredDistanceMeters;
    }
    if (first.chunkZ !== second.chunkZ) {
      return first.chunkZ - second.chunkZ;
    }
    return first.chunkX - second.chunkX;
  });

  const chunksToUnload = [];
  for (const loadedKey of loadedSet) {
    if (!desiredKeys.has(loadedKey)) {
      const parsed = parseChunkKey(loadedKey);
      chunksToUnload.push({
        key: loadedKey,
        chunkX: parsed.chunkX,
        chunkZ: parsed.chunkZ,
      });
    }
  }

  return {
    activeQuadDirection,
    chunksToLoad: chunksToLoad.map(({ key, chunkX, chunkZ }) => ({ key, chunkX, chunkZ })),
    chunksToUnload,
  };
}
