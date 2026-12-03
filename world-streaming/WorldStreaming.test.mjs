// WorldStreaming.test.mjs — world-streaming 通用模块 Node 单元测试。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createWorldStreamingConfig,
  evaluateOriginShift,
  formatChunkKey,
  logicalToChunkCoordinate,
  logicalToRenderPosition,
  planChunkStreamingDelta,
  renderToLogicalPosition,
} from './WorldStreamingMath.js';
import { createWorldStreamingOrchestrator } from './WorldStreamingOrchestrator.js';

test('坐标换算支持负半轴与 100x100 大世界万米级双精度往返', () => {
  assert.deepEqual(logicalToChunkCoordinate(0, 0, 100), { chunkX: 0, chunkZ: 0 });
  assert.deepEqual(logicalToChunkCoordinate(-0.1, -99.9, 100), { chunkX: -1, chunkZ: -1 });
  assert.deepEqual(logicalToChunkCoordinate(4950.25, -4980.75, 100), { chunkX: 49, chunkZ: -50 });

  const originChunk = { chunkX: 49, chunkZ: -50 };
  const logical = { x: 4950.25, y: 1.5, z: -4980.75 };
  const render = logicalToRenderPosition(logical, originChunk, 100);
  assert.equal(render.x, 50.25);
  assert.equal(render.y, 1.5);
  assert.equal(render.z, 19.25);

  const roundTrip = renderToLogicalPosition(render, originChunk, 100);
  assert.deepEqual(roundTrip, logical);
});

test('原点漂移具备滞回阈值且严格按整格步进', () => {
  const config = createWorldStreamingConfig({
    chunkSizeMeters: 100,
    originShiftThresholdMeters: 75,
  });

  const noShift = evaluateOriginShift({ x: 74.9, y: 0, z: -74.9 }, { chunkX: 0, chunkZ: 0 }, config);
  assert.equal(noShift.didShift, false);

  const shiftPositive = evaluateOriginShift({ x: 80, y: 0, z: 10 }, { chunkX: 0, chunkZ: 0 }, config);
  assert.equal(shiftPositive.didShift, true);
  assert.equal(shiftPositive.deltaChunkX, 1);
  assert.equal(shiftPositive.deltaChunkZ, 0);
  assert.deepEqual(shiftPositive.nextOriginChunk, { chunkX: 1, chunkZ: 0 });
  assert.deepEqual(shiftPositive.renderTranslationOffset, { x: -100, y: 0, z: 0 });

  const shiftMultiChunk = evaluateOriginShift({ x: -245, y: 0, z: 160 }, { chunkX: 2, chunkZ: 1 }, config);
  assert.equal(shiftMultiChunk.didShift, true);
  assert.equal(shiftMultiChunk.deltaChunkX, -2);
  assert.equal(shiftMultiChunk.deltaChunkZ, 1);
  assert.deepEqual(shiftMultiChunk.nextOriginChunk, { chunkX: 0, chunkZ: 2 });
  assert.deepEqual(shiftMultiChunk.renderTranslationOffset, { x: 200, y: 0, z: -100 });
});

test('九宫格流式规划按距离由近到远加载，并用滞回卸载半径防止抖动', () => {
  const config = createWorldStreamingConfig({
    chunkSizeMeters: 100,
    loadRadiusChunks: 1,
    unloadRadiusChunks: 2,
    minChunkX: -2,
    maxChunkX: 2,
    minChunkZ: -2,
    maxChunkZ: 2,
  });

  const firstPlan = planChunkStreamingDelta({ chunkX: 0, chunkZ: 0 }, new Set(), config);
  assert.equal(firstPlan.chunksToLoad.length, 9);
  assert.deepEqual(firstPlan.chunksToLoad[0], { key: '0,0', chunkX: 0, chunkZ: 0 });
  assert.equal(firstPlan.chunksToUnload.length, 0);

  // 向东移动一格到 (1,0)：原本 (-1,*) 距中心距离为 2，正好处于 unloadRadiusChunks=2 内，不应抖动卸载
  const loadedAfterFirst = new Set(firstPlan.chunksToLoad.map((entry) => entry.key));
  const secondPlan = planChunkStreamingDelta({ chunkX: 1, chunkZ: 0 }, loadedAfterFirst, config);
  assert.equal(secondPlan.chunksToLoad.length, 3);
  assert.equal(secondPlan.chunksToUnload.length, 0);

  // 再向东移动一格到 (2,0)：(-1,*) 距中心距离变为 3 > 2，必须触发卸载
  for (const entry of secondPlan.chunksToLoad) {
    loadedAfterFirst.add(entry.key);
  }
  const thirdPlan = planChunkStreamingDelta({ chunkX: 2, chunkZ: 0 }, loadedAfterFirst, config);
  assert.equal(thirdPlan.chunksToUnload.length, 3);
  assert.ok(thirdPlan.chunksToUnload.every((entry) => entry.chunkX === -1));
});

test('编排器在跨区块行走与跨漂移逻辑传送时保持零偏差同步', () => {
  const loadedHistory = [];
  const unloadedHistory = [];
  const shiftHistory = [];
  const trackedChanges = [];

  const orchestrator = createWorldStreamingOrchestrator({
    config: {
      chunkSizeMeters: 100,
      loadRadiusChunks: 1,
      unloadRadiusChunks: 2,
      originShiftThresholdMeters: 75,
      minChunkX: -2,
      maxChunkX: 2,
      minChunkZ: -2,
      maxChunkZ: 2,
    },
    onLoadChunk(chunkInfo, renderOrigin) {
      loadedHistory.push(chunkInfo.key);
      return { key: chunkInfo.key, renderOrigin };
    },
    onUnloadChunk(chunkInfo) {
      unloadedHistory.push(chunkInfo.key);
    },
    onOriginShifted(shiftEvent) {
      shiftHistory.push(shiftEvent);
    },
    onTrackedChunkChanged(previousChunk, nextChunk) {
      trackedChanges.push({ previousChunk, nextChunk });
    },
  });

  // 初始落点 (50, 0.5, 50) -> 区块 (0,0)，加载九宫格 9 块
  const initResult = orchestrator.updateTrackedRenderPosition({ x: 50, y: 0.5, z: 50 });
  assert.equal(initResult.loadedChunkCount, 9);
  assert.equal(orchestrator.isChunkLoaded(0, 0), true);
  assert.equal(trackedChanges.length, 1);

  // 行走至渲染坐标 x=82（超过 75m 滞回阈值）-> 触发整格漂移 +1 格
  const moveResult = orchestrator.updateTrackedRenderPosition({ x: 82, y: 0.5, z: 50 });
  assert.equal(moveResult.didShift, true);
  assert.equal(shiftHistory.length, 1);
  assert.equal(moveResult.adjustedRenderPosition.x, -18);
  assert.equal(moveResult.logicalPosition.x, 82);

  // 传送至白河断桥 Boss 区块 (2,1) 逻辑坐标 (250, 0.5, 150)
  const bossTeleport = orchestrator.teleportToLogicalPosition({ x: 250, y: 0.5, z: 150 });
  assert.deepEqual(bossTeleport.trackedChunk, { chunkX: 2, chunkZ: 1 });
  assert.equal(orchestrator.isChunkLoaded(2, 1), true);
  assert.ok(unloadedHistory.includes(formatChunkKey(-1, -1)));

  // 传送回 03 号掩体逻辑坐标 (50, 0.5, 55.8)
  const shelterReturn = orchestrator.teleportToLogicalPosition({ x: 50, y: 0.5, z: 55.8 });
  assert.equal(shelterReturn.logicalPosition.x, 50);
  assert.equal(shelterReturn.logicalPosition.z, 55.8);
  assert.equal(orchestrator.isChunkLoaded(0, 0), true);
  assert.ok(loadedHistory.length >= 12);
});
