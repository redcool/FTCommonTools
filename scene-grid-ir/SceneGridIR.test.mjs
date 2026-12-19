// SceneGridIR.test.mjs — FTSceneGridIR v1.0 全链路单测：
// 1. L0 跨层连通性、孤立死区/堵门拦截、零盘符与 L1/L2 精度校验；
// 2. 2D Marching Squares 等高线 + 3D 稀疏 SDF Dual Surface Nets 联通双室地下洞穴网格提取与流形/法向审计；
// 3. 单 JSON 四路编译器：Synty 边界贴地对齐、max(白盒,实模AABB) 防穿墙相机包络壳、AI A* 绕掩体寻路与视野图、玩法触发器。

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildCameraAntiClipShell,
  compileSceneGridIR,
  computeRotatedWorldAabb,
  createSceneGridIRTemplate,
  evaluateSdfOperations,
  extractMarchingSquaresContours,
  extractSparseSdfSurfaceMesh,
  validateL0Connectivity,
  validateSceneGridIR,
} from './index.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const SHARED_SYNTY_BOUNDS_PATH = path.resolve(MODULE_DIR, '..', '..', 'SharedAssets', 'synty-boundaries.json');

function createSteelboneSampleIR() {
  const ir = createSceneGridIRTemplate({
    sceneId: 'steelbone_surface_and_rat_nest',
    unitMeters: 2.5,
    bounds: { minGridX: -4, maxGridX: 6, minGridZ: -4, maxGridZ: 6 },
  });
  ir.L0_Macro.layers = [
    {
      layerId: 'surface',
      yMeters: 0.0,
      cells: [
        [1, -1, 'road'], [2, -1, 'plaza'], [3, -1, 'road'],
        [0, 0, 'spawn'], [1, 0, 'road'], [2, 0, 'plaza'], [3, 0, 'door'], [4, 0, 'room'],
        [1, 1, 'road'], [2, 1, 'plaza'], [3, 1, 'wall'], [4, 1, 'room'],
        [2, 2, 'road'], [3, 2, 'cliff'], [4, 2, 'shortcut'],
      ],
    },
    {
      layerId: 'underground_u1',
      yMeters: -4.0,
      cells: [
        [4, 0, 'underground'], [4, 1, 'underground'], [4, 2, 'underground'], [5, 2, 'underground'],
      ],
    },
  ];
  ir.L0_Macro.verticalLinks = [
    {
      id: 'stairs_surface_to_u1',
      type: 'stairs',
      from: { layerId: 'surface', gx: 4, gz: 0 },
      to: { layerId: 'underground_u1', gx: 4, gz: 0 },
      oneWay: false,
    },
    {
      id: 'ladder_u1_shortcut_up',
      type: 'ladder',
      from: { layerId: 'underground_u1', gx: 4, gz: 2 },
      to: { layerId: 'surface', gx: 4, gz: 2 },
      oneWay: true,
    },
  ];
  ir.L0_Macro.anchors = [
    { id: 'player_spawn', type: 'spawn', layerId: 'surface', gx: 0, gz: 0 },
    { id: 'plaza_guard', type: 'npc', layerId: 'surface', gx: 2, gz: 0 },
    { id: 'room_chest', type: 'loot', layerId: 'surface', gx: 4, gz: 1 },
    { id: 'rat_boss_lair', type: 'boss', layerId: 'underground_u1', gx: 5, gz: 2 },
  ];
  ir.L1_Region.regions = {
    plaza_combat: {
      layerId: 'surface',
      doorways: [
        { id: 'door_bunker_east', position: [7.5, 0, 0], yawDeg: 90, clearWidthMeters: 1.4, clearHeightMeters: 2.4 },
      ],
      covers: [
        { id: 'cover_sandbag_mid', position: [5.0, 0, 0.0], yawDeg: 0, heightClass: 'half', widthMeters: 2.0, depthMeters: 0.6, blockNavCell: true },
        { id: 'cover_pillar_tall', position: [5.0, 0, 2.5], yawDeg: 90, heightClass: 'full', widthMeters: 1.2, depthMeters: 1.2, blockNavCell: false },
      ],
      syntySnaps: [
        {
          id: 'house_north_01',
          assetId: 'apocalypse/SM_Bld_House_01',
          position: [2.5, 0, -5.0],
          yawDeg: 90,
          whiteboxSize: [6.0, 4.0, 6.0],
        },
        {
          id: 'arch_underground_01',
          assetId: 'dungeons/SM_Env_Wall_Archway_01',
          position: [10.0, 0, 0.0],
          yawDeg: 0,
          solid: false,
        },
      ],
      sdfVolumes: [
        {
          id: 'rat_nest_dual_cave',
          materialTag: 'underground_rock',
          min: [-5.5, -2.5, -3.0],
          max: [5.5, 2.5, 3.0],
          voxelSize: 0.5,
          operations: [
            { type: 'box', center: [0, 0, 0], halfExtents: [5.0, 2.2, 2.6] },
            { op: 'smoothSubtract', type: 'sphere', center: [-2.6, 0, 0], radius: 1.6, smoothK: 0.35 },
            { op: 'smoothSubtract', type: 'sphere', center: [2.6, 0, 0], radius: 1.6, smoothK: 0.35 },
            { op: 'smoothSubtract', type: 'capsule', start: [-2.6, 0, 0], end: [2.6, 0, 0], radius: 0.95, smoothK: 0.35, noiseAmp: 0.08, noiseFreq: 0.7 },
          ],
        },
      ],
    },
  };
  ir.L2_Micro.zones = {
    workshop_corner: {
      layerId: 'surface',
      originMeters: [10.0, 0.0, 2.5],
      placements: [
        { id: 'workbench_01', assetId: 'apocalypse/SM_Prop_Crate_Large_02', localCm: [125, 0, -45], yawDeg: 45, interactType: 'craft' },
        { id: 'supply_chest_01', assetId: 'apocalypse/SM_Prop_BarrelStack_02', localCm: [-60, 0, 80], yawDeg: 180, interactType: 'chest' },
      ],
    },
  };
  return ir;
}

test('1. SceneGridSchemaAndValidator：合法多尺度 IR 校验、跨层 BFS/A* 连通性与断路/堵门/盘符拦截', () => {
  const ir = createSteelboneSampleIR();
  const val = validateSceneGridIR(ir);
  assert.equal(val.valid, true, `预期合法 IR，收到错误：${val.errors.join('；')}`);
  assert.equal(val.summary.layerCount, 2);
  assert.equal(val.summary.l1RegionCount, 1);
  assert.equal(val.summary.l2PropCount, 2);

  const conn = validateL0Connectivity(ir);
  assert.equal(conn.connected, true, `预期跨层全连通，收到错误：${conn.errors.join('；')}`);
  assert.equal(conn.unreachableCells.length, 0);
  assert.equal(conn.blockedDoors.length, 0);
  assert.equal(conn.anchorPaths.rat_boss_lair.found, true);
  assert.ok(conn.anchorPaths.rat_boss_lair.steps >= 7, '跨层最短路径应跨越地面至地下层');

  // 负向 1：注入孤立死区房间 + 堵死门洞
  const broken = structuredClone(ir);
  broken.L0_Macro.layers[0].cells.push([-3, -3, 'room']);
  broken.L0_Macro.layers[0].cells.push([-3, 3, 'door']);
  const brokenConn = validateL0Connectivity(broken);
  assert.equal(brokenConn.connected, false);
  assert.ok(brokenConn.unreachableCells.includes('surface:-3,-3'));
  assert.ok(brokenConn.blockedDoors.includes('surface:-3,3'));

  // 负向 2：拦截 Windows 绝对盘符与净空不足门洞
  const dirty = structuredClone(ir);
  dirty.L1_Region.regions.plaza_combat.doorways[0].clearWidthMeters = 0.6;
  dirty.L2_Micro.zones.workshop_corner.placements[0].assetId = 'H:\\Assets\\bad.glb';
  const dirtyVal = validateSceneGridIR(dirty);
  assert.equal(dirtyVal.valid, false);
  assert.ok(dirtyVal.errors.some((e) => e.includes('盘符')));
  assert.ok(dirtyVal.errors.some((e) => e.includes('净空不足')));
});

test('2. SdfMarchingCubesAndSquares：2D 等高线提取与 3D 稀疏 SDF 联通双室地下洞穴网格流形/法向验证', () => {
  // 2D Marching Squares 圆形台地轮廓
  const ms = extractMarchingSquaresContours(
    (x, z) => Math.hypot(x, z) - 3.2,
    { minX: -5, minZ: -5, stepMeters: 0.5, cols: 20, rows: 20, isoLevel: 0 }
  );
  assert.ok(ms.segmentCount >= 24, `等高线段数过少: ${ms.segmentCount}`);
  assert.equal(ms.contourCount, 1, '完整单圆台地应拼接为 1 条连续闭合轮廓');
  for (const [ptA] of ms.segments) {
    assert.ok(Math.abs(Math.hypot(ptA[0], ptA[1]) - 3.2) < 0.25, '轮廓点应紧贴等值圆半径');
  }

  // 3D 稀疏 SDF：实心岩体挖出两座联通球形洞室 + 胶囊通道（模拟钢骨村地下鼠巢）
  const caveOps = [
    { type: 'box', center: [0, 0, 0], halfExtents: [5.0, 2.2, 2.6] },
    { op: 'smoothSubtract', type: 'sphere', center: [-2.6, 0, 0], radius: 1.6, smoothK: 0.35 },
    { op: 'smoothSubtract', type: 'sphere', center: [2.6, 0, 0], radius: 1.6, smoothK: 0.35 },
    { op: 'smoothSubtract', type: 'capsule', start: [-2.6, 0, 0], end: [2.6, 0, 0], radius: 0.95, smoothK: 0.35, noiseAmp: 0.08, noiseFreq: 0.7 },
  ];
  // 实证洞室中心与联通走廊中点均为空气（SDF > 0），外侧岩壁为实体（SDF < 0）
  assert.ok(evaluateSdfOperations(caveOps, -2.6, 0, 0) > 0.8, '左洞室中心应为畅通空气');
  assert.ok(evaluateSdfOperations(caveOps, 0.0, 0, 0) > 0.5, '联通隧道中点应畅通无阻');
  assert.ok(evaluateSdfOperations(caveOps, 2.6, 0, 0) > 0.8, '右洞室中心应为畅通空气');
  assert.ok(evaluateSdfOperations(caveOps, 0.0, 0, 2.2) < -0.1, '走廊外侧岩壁应为实心岩体');

  const mesh = extractSparseSdfSurfaceMesh((x, y, z) => evaluateSdfOperations(caveOps, x, y, z), {
    min: [-5.5, -2.5, -3.0], max: [5.5, 2.5, 3.0], voxelSize: 0.5,
  });
  assert.ok(mesh.positions instanceof Float32Array && mesh.vertexCount > 300);
  assert.ok(mesh.normals instanceof Float32Array && mesh.normals.length === mesh.positions.length);
  assert.ok(mesh.indices instanceof Uint32Array && mesh.triangleCount > 500);

  // 逐顶点法向单位长度 & 0 NaN 校验
  for (let i = 0; i < mesh.normals.length; i += 3) {
    const len = Math.hypot(mesh.normals[i], mesh.normals[i + 1], mesh.normals[i + 2]);
    assert.ok(Number.isFinite(len) && Math.abs(len - 1.0) < 1e-3, `法向非单位向量: ${len}`);
  }
  // 流形边校验：任意无向边最多被 2 个三角面共享（0 非流形分叉边）
  const edgeUse = new Map();
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const a = mesh.indices[i], b = mesh.indices[i + 1], c = mesh.indices[i + 2];
    assert.ok(a < mesh.vertexCount && b < mesh.vertexCount && c < mesh.vertexCount);
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const k = u < v ? `${u}_${v}` : `${v}_${u}`;
      edgeUse.set(k, (edgeUse.get(k) || 0) + 1);
    }
  }
  const nonManifoldCount = Array.from(edgeUse.values()).filter((cnt) => cnt > 2).length;
  assert.equal(nonManifoldCount, 0, `Dual Surface Nets 网格不得产生非流形分叉边，实测 ${nonManifoldCount}`);
});

test('3. SceneGridFourWayCompiler：单 JSON 四路编译（Synty 贴地/防穿墙相机包络壳/AI 绕掩体 A*/触发器）', () => {
  const ir = createSteelboneSampleIR();
  const mockSyntyBoundaries = {
    assets: [
      {
        id: 'apocalypse/SM_Bld_House_01', name: 'SM_Bld_House_01', pack: 'apocalypse', category: 'building',
        glbPath: 'glb/synty-modular-kit/apocalypse/SM_Bld_House_01.glb',
        url: '/shared-assets/glb/synty-modular-kit/apocalypse/SM_Bld_House_01.glb',
        min: [-7.08, -0.54, -5.99], max: [7.09, 5.82, 6.0], size: [14.17, 6.36, 11.99], minY: -0.54, snapGrid: 10,
      },
      {
        id: 'dungeons/SM_Env_Wall_Archway_01', name: 'SM_Env_Wall_Archway_01', pack: 'dungeons', category: 'underground',
        glbPath: 'glb/synty-modular-kit/dungeons/SM_Env_Wall_Archway_01.glb',
        url: '/shared-assets/glb/synty-modular-kit/dungeons/SM_Env_Wall_Archway_01.glb',
        min: [-2.56, 0, -0.32], max: [2.57, 3.68, 0.33], size: [5.13, 3.68, 0.65], minY: 0, snapGrid: 5,
      },
      {
        id: 'apocalypse/SM_Prop_Crate_Large_02', name: 'SM_Prop_Crate_Large_02', pack: 'apocalypse', category: 'prop',
        glbPath: 'glb/synty-modular-kit/apocalypse/SM_Prop_Crate_Large_02.glb',
        url: '/shared-assets/glb/synty-modular-kit/apocalypse/SM_Prop_Crate_Large_02.glb',
        min: [-0.6, 0, -0.6], max: [0.6, 1.1, 0.6], size: [1.2, 1.1, 1.2], minY: 0, snapGrid: 1,
      },
    ],
  };

  const compiled = compileSceneGridIR(ir, { syntyBoundaries: mockSyntyBoundaries, cameraPaddingMeters: 0.25 });

  // 路 1：renderManifest — Synty 自动按 minY=-0.54 补偿贴地（0 悬空），90° 旋转尺寸交换精确，SDF 洞穴非空
  const houseInst = compiled.renderManifest.moduleInstances.find((m) => m.id === 'house_north_01');
  assert.ok(houseInst);
  assert.equal(houseInst.position[1], 0.54, 'minY=-0.54 的房屋必须抬升 +0.54m 实现地面 0.000m 精确贴合');
  assert.equal(houseInst.visualAabb.min[1], 0, '贴地补偿后视觉 AABB 底面必须精确等于 0.000m');
  assert.ok(Math.abs(houseInst.visualAabb.size[0] - 11.99) < 0.02, '90° 旋转后 X/Z 宽深应互换');
  assert.equal(compiled.renderManifest.sdfMeshes.length, 1);
  assert.ok(compiled.renderManifest.sdfMeshes[0].triangleCount > 500);
  assert.equal(compiled.renderManifest.contours2D.length, 2);
  assert.ok(compiled.renderManifest.topDownSliceMeta.some((m) => m.id === 'house_north_01' && m.yawDeg === 90));

  // L2 0.01m 精摆厘米换算精度验证
  const workbench = compiled.renderManifest.moduleInstances.find((m) => m.id === 'workbench_01');
  assert.deepEqual(workbench.position, [11.25, 0, 2.05]);

  // 路 2：physicsAndCameraColliders — 防穿墙相机壳必须严格包络实模 Synty 大尺寸 AABB（远超 6x6 白盒）+ 0.25m padding！
  const houseCamShell = compiled.physicsAndCameraColliders.cameraAntiClipShells.find((s) => s.sourceId === 'house_north_01');
  assert.ok(houseCamShell);
  for (let axis = 0; axis < 3; axis++) {
    assert.ok(houseCamShell.min[axis] <= houseInst.visualAabb.min[axis] + 1e-4, `相机壳 min[${axis}] 必须包络实模`);
    assert.ok(houseCamShell.max[axis] >= houseInst.visualAabb.max[axis] + 0.24, `相机壳 max[${axis}] 必须含外扩厚度`);
  }
  const directShell = buildCameraAntiClipShell({ min: [-3, 0, -3], max: [3, 3, 3] }, { min: [-6, 0, -5], max: [6, 5, 5] }, 0.22);
  assert.deepEqual(directShell.min, [-6.22, 0, -5.22]);
  assert.deepEqual(directShell.max, [6.22, 5.22, 5.22]);

  // 路 3：aiNavigationAndTactics — L1 掩体阻挡 (2,0) 格后，A* 必须自动绕行 (1,1)->(2,1) 通达门洞与地下 Boss！
  assert.ok(compiled.aiNavigationAndTactics.navGrid.blockedByL1Keys.includes('surface:2,0'));
  const detour = compiled.aiNavigationAndTactics.findNavPath('surface:0,0', 'surface:3,0');
  assert.equal(detour.found, true, 'AI 必须能绕过半身沙袋掩体抵达门洞');
  assert.equal(detour.path.includes('surface:2,0'), false, '寻路不得穿过被 L1 掩体阻挡的格子');
  const bossRoute = compiled.aiNavigationAndTactics.findNavPath('surface:0,0', 'underground_u1:5,2');
  assert.equal(bossRoute.found, true, 'AI 必须能跨层寻路直达地下鼠王巢穴');
  assert.equal(compiled.aiNavigationAndTactics.coverNodes.length, 2);
  assert.ok(compiled.aiNavigationAndTactics.patrolRings.length >= 2);
  const losSpawnToGuard = compiled.aiNavigationAndTactics.sightlineGraph.edges.find(
    (e) => (e.from === 'player_spawn' && e.to === 'plaza_guard') || (e.from === 'plaza_guard' && e.to === 'player_spawn')
  );
  assert.equal(losSpawnToGuard?.clear, true, '半身掩体不阻断站姿视野');

  // 路 4：gameplayTriggers — 门洞 / 攀爬梯 / 单向捷径 / 刷怪点 / 宝箱 / 精摆交互机关齐备
  assert.equal(compiled.gameplayTriggers.doorways.length, 1);
  assert.equal(compiled.gameplayTriggers.climbables.length, 1);
  assert.ok(compiled.gameplayTriggers.shortcuts.length >= 1);
  assert.ok(compiled.gameplayTriggers.spawns.some((s) => s.id === 'rat_boss_lair'));
  assert.ok(compiled.gameplayTriggers.lootPoints.some((l) => l.id === 'supply_chest_01'));
  assert.ok(compiled.gameplayTriggers.interactables.some((i) => i.id === 'workbench_01'));
});

test('4. 真实 SharedAssets/synty-boundaries.json 零耦合实盘直连验证（存在时必检）', () => {
  if (!existsSync(SHARED_SYNTY_BOUNDS_PATH)) return;
  const realBounds = JSON.parse(readFileSync(SHARED_SYNTY_BOUNDS_PATH, 'utf8'));
  const ir = createSteelboneSampleIR();
  const compiled = compileSceneGridIR(ir, { syntyBoundaries: realBounds });
  const house = compiled.renderManifest.moduleInstances.find((m) => m.id === 'house_north_01');
  assert.ok(house && house.glbPath.includes('SM_Bld_House_01.glb'));
  assert.equal(house.visualAabb.min[1], 0, '消费真实 synty-boundaries.json 时底面精确贴地 0.000m');
  assert.ok(computeRotatedWorldAabb([-1, 0, -2], [1, 3, 2], [0, 0, 0], 90).size[0] === 4);
});

test('5. 实战防雷回归：syntyBoundaries 字典/Map 兼容 + 缺省 whiteboxSize 45°/90° 禁二次旋转误扩', () => {
  const ir = createSceneGridIRTemplate({ sceneId: 'regression_dict_and_yaw', unitMeters: 2.5 });
  ir.L0_Macro.layers = [{ layerId: 'surface', yMeters: 0, cells: [[0, 0, 'spawn'], [1, 0, 'road']] }];
  ir.L0_Macro.anchors = [{ id: 'sp', type: 'spawn', layerId: 'surface', gx: 0, gz: 0 }];
  ir.L1_Region.regions = {
    wall_zone: {
      layerId: 'surface',
      syntySnaps: [
        { id: 'wall_45', assetId: 'apocalypse/SM_Env_Wall_45', position: [0, 0, 0], yawDeg: 45 },
        { id: 'wall_90', assetId: 'SM_Env_Wall_45', position: [10, 0, 0], yawDeg: 90 },
      ],
    },
  };
  const wallBound = {
    name: 'SM_Env_Wall_45', pack: 'apocalypse', category: 'wall',
    glbPath: 'glb/synty-modular-kit/apocalypse/SM_Env_Wall_45.glb',
    min: [-3.0, -0.2, -0.25], max: [3.0, 3.0, 0.25], size: [6.0, 3.2, 0.5], minY: -0.2,
  };
  const dictBounds = { assets: { 'apocalypse/SM_Env_Wall_45': wallBound } };
  const mapBounds = new Map([['apocalypse/SM_Env_Wall_45', wallBound]]);
  const arrayBounds = [{ ...wallBound, id: 'apocalypse/SM_Env_Wall_45' }];

  for (const boundsInput of [dictBounds, mapBounds, arrayBounds]) {
    const compiled = compileSceneGridIR(ir, { syntyBoundaries: boundsInput, cameraPaddingMeters: 0.25 });
    const inst45 = compiled.renderManifest.moduleInstances.find((m) => m.id === 'wall_45');
    const col45 = compiled.physicsAndCameraColliders.solidColliders.find((c) => c.id === 'col_wall_45');
    const cam45 = compiled.physicsAndCameraColliders.cameraAntiClipShells.find((s) => s.sourceId === 'wall_45');
    assert.ok(inst45 && inst45.glbPath.endsWith('SM_Env_Wall_45.glb'), '应兼容字典/Map/数组边界查找');
    assert.equal(inst45.position[1], 0.2, '字典边界 minY=-0.2 应正确贴地补偿');
    // 45° 旋转墙体（6.0x0.5）：精确外接宽深 = (6 + 0.5) * cos(45°) ≈ 4.5962m，绝不可二次旋转误扩为 6.50m
    assert.ok(Math.abs(inst45.visualAabb.size[0] - 4.5962) < 1e-3);
    assert.deepEqual(col45.size, inst45.visualAabb.size, '缺省 whiteboxSize 实模碰撞体不得二次施加 yawDeg');
    assert.ok(Math.abs(cam45.size[0] - (inst45.visualAabb.size[0] + 0.5)) < 1e-3, '45° 相机防穿墙壳严禁 1.41 倍误扩');
    assert.ok(Math.abs(cam45.size[2] - (inst45.visualAabb.size[2] + 0.5)) < 1e-3);

    // 90° 旋转墙体：X/Z 互换为 0.5 x 6.0，缺省 whiteboxSize 不得二次旋转90°导致回翻为 6.0 x 0.5
    const col90 = compiled.physicsAndCameraColliders.solidColliders.find((c) => c.id === 'col_wall_90');
    assert.ok(Math.abs(col90.size[0] - 0.5) < 1e-3 && Math.abs(col90.size[2] - 6.0) < 1e-3);
  }
});
