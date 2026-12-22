// SpatialIndex.test.mjs — FTCommonTools/spatial-index 单测（FlatBVH + 三尺度 3D 网格 + ZonePortal + 100m 原点漂移）。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildStaticFlatBvh,
  createMultiScaleSpatialGrid,
  createZonePortalGraph,
  createUnifiedSceneSpatialIndex,
  extractFrustumPlanesFromMatrix,
  SPATIAL_ENTITY_CATEGORIES,
} from './index.js';

test('TC-SPATIAL-01: StaticFlatBvh + MultiScaleSpatialGrid + UnifiedSceneSpatialIndex 视锥粗剔除与 100m 漂移 0 误差', () => {
  const bvh = buildStaticFlatBvh([
    { id: 'b0', min: { x: -2, y: 0, z: -12 }, max: { x: 2, y: 4, z: -8 } },
    { id: 'b1', min: { x: 80, y: 0, z: -12 }, max: { x: 84, y: 4, z: -8 } },
  ]);
  const hit = bvh.raycast({ x: 0, y: 2, z: 0 }, { x: 0, y: 0, z: -1 }, 50);
  assert.equal(hit?.id, 'b0');

  const grid = createMultiScaleSpatialGrid();
  grid.upsert({ id: 'npc1', x: 0, y: 1, z: -10, radius: 1, categoryMask: SPATIAL_ENTITY_CATEGORIES.RENDERABLE });
  grid.applyOriginShift(100, 0, -100);
  assert.equal(grid.querySphere({ x: 100, y: 1, z: -110 }, 2).length, 1);

  const zpg = createZonePortalGraph();
  assert.ok(typeof zpg.addZone === 'function');

  const idx = createUnifiedSceneSpatialIndex();
  idx.registerStaticChunk('c0', [{ id: 's0', min: { x: -0.4, y: -0.4, z: -0.4 }, max: { x: 0.4, y: 0.4, z: 0.4 } }]);
  idx.upsertDynamicEntity({ id: 'd0', x: 0, y: 0, z: 0, radius: 0.3, categoryMask: SPATIAL_ENTITY_CATEGORIES.RENDERABLE });
  const idVp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const planes = extractFrustumPlanesFromMatrix(idVp);
  const vis = idx.queryRenderVisible(planes, { x: 0, y: 0, z: 0 });
  assert.equal(vis.stats.totalStaticVisible, 1);
  assert.equal(vis.stats.totalDynamicVisible, 1);
});
