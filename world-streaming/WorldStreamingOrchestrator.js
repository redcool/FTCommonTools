// WorldStreamingOrchestrator.js — 引擎无关的大世界流式加载与原点漂移集中编排器。
// 业务层（Three.js / WebGPU / 服务端模拟器）仅需注入加载、卸载与漂移平移回调即可接入 100x100 大世界。

import {
  WORLD_STREAMING_GRID_MODES,
  createWorldStreamingConfig,
  evaluateOriginShift,
  formatChunkKey,
  getChunkOriginRenderPosition,
  logicalToChunkCoordinate,
  logicalToRenderPosition,
  planChunkStreamingDelta,
  planQuad2x2StreamingDelta,
  renderToLogicalPosition,
} from './WorldStreamingMath.js';

export { WORLD_STREAMING_GRID_MODES };

/**
 * 创建大世界流式与原点漂移集中编排器实例。
 */
export function createWorldStreamingOrchestrator(options = {}) {
  const config = createWorldStreamingConfig(options.config || options);
  const onLoadChunk = typeof options.onLoadChunk === 'function' ? options.onLoadChunk : () => {};
  const onUnloadChunk = typeof options.onUnloadChunk === 'function' ? options.onUnloadChunk : () => {};
  const onOriginShifted = typeof options.onOriginShifted === 'function' ? options.onOriginShifted : () => {};
  const onTrackedChunkChanged =
    typeof options.onTrackedChunkChanged === 'function' ? options.onTrackedChunkChanged : () => {};

  let originChunkCoordinate = {
    chunkX: Math.floor(Number(options.initialOriginChunkX ?? 0)),
    chunkZ: Math.floor(Number(options.initialOriginChunkZ ?? 0)),
  };

  let currentTrackedChunk = null;
  let currentQuadDirection = null;
  let totalOriginShiftCount = 0;
  const loadedChunkMap = new Map();

  /**
   * 依据追踪目标在当前渲染空间中的坐标，先评估原点漂移，再同步流式加载/卸载区块。
   */
  function updateTrackedRenderPosition(trackedRenderPosition) {
    let workingRenderPosition = {
      x: trackedRenderPosition.x,
      y: trackedRenderPosition.y ?? 0,
      z: trackedRenderPosition.z,
    };

    const shiftResult = evaluateOriginShift(workingRenderPosition, originChunkCoordinate, config);
    if (shiftResult.didShift) {
      const previousOriginChunk = { ...originChunkCoordinate };
      originChunkCoordinate = shiftResult.nextOriginChunk;
      totalOriginShiftCount += 1;

      workingRenderPosition = {
        x: workingRenderPosition.x + shiftResult.renderTranslationOffset.x,
        y: workingRenderPosition.y + shiftResult.renderTranslationOffset.y,
        z: workingRenderPosition.z + shiftResult.renderTranslationOffset.z,
      };

      onOriginShifted({
        previousOriginChunk,
        nextOriginChunk: { ...originChunkCoordinate },
        deltaChunkX: shiftResult.deltaChunkX,
        deltaChunkZ: shiftResult.deltaChunkZ,
        renderTranslationOffset: { ...shiftResult.renderTranslationOffset },
        totalOriginShiftCount,
      });
    }

    const logicalPosition = renderToLogicalPosition(
      workingRenderPosition,
      originChunkCoordinate,
      config.chunkSizeMeters
    );
    const nextTrackedChunk = logicalToChunkCoordinate(
      logicalPosition.x,
      logicalPosition.z,
      config.chunkSizeMeters
    );

    const chunkChanged =
      currentTrackedChunk === null ||
      currentTrackedChunk.chunkX !== nextTrackedChunk.chunkX ||
      currentTrackedChunk.chunkZ !== nextTrackedChunk.chunkZ;

    if (chunkChanged) {
      const previousChunk = currentTrackedChunk ? { ...currentTrackedChunk } : null;
      currentTrackedChunk = { ...nextTrackedChunk };
      onTrackedChunkChanged(previousChunk, { ...currentTrackedChunk });
    }

    let delta;
    if (config.gridMode === WORLD_STREAMING_GRID_MODES.QUAD_2X2) {
      delta = planQuad2x2StreamingDelta(
        logicalPosition,
        currentTrackedChunk,
        loadedChunkMap,
        currentQuadDirection,
        config
      );
      currentQuadDirection = { ...delta.activeQuadDirection };
    } else {
      delta = planChunkStreamingDelta(currentTrackedChunk, loadedChunkMap, config);
    }

    for (const chunkInfo of delta.chunksToUnload) {
      const unloadedEntry = loadedChunkMap.get(chunkInfo.key);
      loadedChunkMap.delete(chunkInfo.key);
      onUnloadChunk(chunkInfo, unloadedEntry);
    }

    for (const chunkInfo of delta.chunksToLoad) {
      const renderOrigin = getChunkOriginRenderPosition(
        chunkInfo,
        originChunkCoordinate,
        config.chunkSizeMeters
      );
      const loadedHandle = onLoadChunk(chunkInfo, renderOrigin);
      loadedChunkMap.set(chunkInfo.key, loadedHandle ?? true);
    }

    return {
      gridMode: config.gridMode,
      activeQuadDirection: currentQuadDirection ? { ...currentQuadDirection } : null,
      didShift: shiftResult.didShift,
      renderTranslationOffset: shiftResult.renderTranslationOffset,
      adjustedRenderPosition: workingRenderPosition,
      logicalPosition,
      trackedChunk: { ...currentTrackedChunk },
      originChunk: { ...originChunkCoordinate },
      loadedChunkCount: loadedChunkMap.size,
      loadedThisTick: delta.chunksToLoad,
      unloadedThisTick: delta.chunksToUnload,
    };
  }

  /**
   * 直接按双精度逻辑坐标传送（例如回 03 号掩体安全点重生），自动对齐原点并刷新九宫格。
   */
  function teleportToLogicalPosition(targetLogicalPosition) {
    const renderPosition = logicalToRenderPosition(
      targetLogicalPosition,
      originChunkCoordinate,
      config.chunkSizeMeters
    );
    return updateTrackedRenderPosition(renderPosition);
  }

  function isChunkLoaded(chunkX, chunkZ) {
    return loadedChunkMap.has(formatChunkKey(chunkX, chunkZ));
  }

  function getLoadedChunkHandle(chunkX, chunkZ) {
    return loadedChunkMap.get(formatChunkKey(chunkX, chunkZ));
  }

  function getLoadedChunkEntries() {
    return Array.from(loadedChunkMap.entries());
  }

  function getSnapshot() {
    return {
      config,
      gridMode: config.gridMode,
      activeQuadDirection: currentQuadDirection ? { ...currentQuadDirection } : null,
      originChunk: { ...originChunkCoordinate },
      trackedChunk: currentTrackedChunk ? { ...currentTrackedChunk } : null,
      totalOriginShiftCount,
      loadedChunkKeys: Array.from(loadedChunkMap.keys()),
    };
  }

  return {
    config,
    updateTrackedRenderPosition,
    teleportToLogicalPosition,
    isChunkLoaded,
    getLoadedChunkHandle,
    getLoadedChunkEntries,
    getSnapshot,
    logicalToRenderPosition(logicalPosition) {
      return logicalToRenderPosition(logicalPosition, originChunkCoordinate, config.chunkSizeMeters);
    },
    renderToLogicalPosition(renderPosition) {
      return renderToLogicalPosition(renderPosition, originChunkCoordinate, config.chunkSizeMeters);
    },
  };
}
