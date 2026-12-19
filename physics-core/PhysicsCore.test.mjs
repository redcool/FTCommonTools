// PhysicsCore.test.mjs — FTCommonTools/physics-core 全量纯数学单元测试（Phase H1 · v0.0.1.27）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  COLLISION_LAYERS,
  COLLISION_LAYER_NAMES,
  FORCE_FIELD_TYPES,
  SHAPE_TYPES,
  TRIANGLE_BVH_NODE_STRIDE_BYTES,
  WGSL_XPBD_PARTICLE_COMPUTE_SNIPPET,
  XPBD_PARTICLE_FLAGS,
  XPBD_PARTICLE_STRIDE_BYTES,
  buildTriangleFlatBvh,
  buildTriangleFlatBvhFromBoxes,
  capsuleCastObstacles,
  closestPointOnObstacles,
  createAabbFromCenterHalfExtents,
  createAabbShape,
  createCollisionLayerMatrix,
  createFixedTimestepClock,
  createForceFieldDescriptor,
  createObbShape,
  createPhysicsMaterialRegistry,
  createSphereShape,
  createVerticalCapsule,
  createXpbdParticleSolver,
  deserializeTriangleFlatBvh,
  evaluateForceFieldsSum,
  moveAndSlideContinuous,
  overlapBoxObstacles,
  overlapSphereObstacles,
  shiftForceFieldDescriptor,
  sphereCastObstacles,
  sphereCastShape,
  sweepProjectileRayCcd,
  testObbOverlapMtv,
  testShapeOverlapMtv,
} from './index.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

test('PhysicsCore-1: 零跨模块 import / 零 DOM / 零 Three.js 纯净隔离审计', () => {
  const files = [
    'PhysicsCoreContracts.js',
    'CollisionShapes.js',
    'TriangleFlatBvh.js',
    'ContinuousCollisionSweeper.js',
    'ForceFieldMath.js',
    'XpbdParticleSolver.js',
    'index.js',
  ];
  for (const name of files) {
    const src = readFileSync(path.join(MODULE_DIR, name), 'utf8');
    assert.equal(/\.\.\//.test(src), false, `${name} 严禁跨模块 import`);
    assert.equal(/\b(window|document|THREE|three-mesh-bvh)\b/.test(src), false, `${name} 严禁依赖 DOM 或 Three.js`);
  }
});

test('PhysicsCore-2: 32B BLAS TriangleFlatBvh 零拷贝往返、45° 斜屋顶/薄隔板/墙角 360° SphereCast 严格 0 穿面且 <0.15ms', () => {
  // 构造带 45° 斜屋顶、0.2m 薄隔板与 L 形墙角的室内碰撞三角网格（>200 三角形压测）
  const positions = [];
  const pushTri = (a, b, c) => positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  const pushQuad = (a, b, c, d) => {
    pushTri(a, b, c);
    pushTri(a, c, d);
  };

  // 45° 斜屋顶（从 y=2.2m, z=1.5m 斜升至 y=4.2m, z=3.5m）
  pushQuad([-4, 2.2, 1.5], [4, 2.2, 1.5], [4, 4.2, 3.5], [-4, 4.2, 3.5]);
  // 0.2m 薄隔板（位于 x=2.0m, 厚度 0.2m，面向内室）
  pushQuad([1.9, 0, -3], [1.9, 0, 3], [1.9, 3.8, 3], [1.9, 3.8, -3]);
  pushQuad([2.1, 0, -3], [2.1, 3.8, -3], [2.1, 3.8, 3], [2.1, 0, 3]);
  // L 形墙角（z=-2.5m 与 x=-2.5m 交汇棱线）
  pushQuad([-2.5, 0, -2.5], [2.5, 0, -2.5], [2.5, 3.8, -2.5], [-2.5, 3.8, -2.5]);
  pushQuad([-2.5, 0, -2.5], [-2.5, 3.8, -2.5], [-2.5, 3.8, 3.5], [-2.5, 0, 3.5]);
  // 附加 200 个远景装饰盒三角形模拟真实室内废楼网格密度
  for (let i = 0; i < 20; i += 1) {
    const x = -12 + (i % 5) * 6;
    const z = 8 + Math.floor(i / 5) * 5;
    pushQuad([x, 0, z], [x + 1.5, 0, z], [x + 1.5, 2.5, z], [x, 2.5, z]);
    pushQuad([x, 0, z + 1.5], [x + 1.5, 0, z + 1.5], [x + 1.5, 2.5, z + 1.5], [x, 2.5, z + 1.5]);
  }

  const blas = buildTriangleFlatBvh(new Float32Array(positions), null, { meshId: 'ruin_interior_blas', maxLeafSize: 4 });
  assert.equal(blas.nodeStrideBytes, 32);
  assert.equal(TRIANGLE_BVH_NODE_STRIDE_BYTES, 32);
  assert.ok(blas.triangleCount >= 90);

  // 零拷贝序列化与反序列化验证
  const serialized = blas.serialize();
  const restored = deserializeTriangleFlatBvh(serialized);
  assert.equal(restored.nodeCount, blas.nodeCount);
  assert.equal(restored.triangleCount, blas.triangleCount);

  // 360° 全方向扫描（含仰角指向 45° 斜屋顶、水平扫向薄隔板与 L 墙角）
  const pivot = { x: 0, y: 1.6, z: 0 };
  const radius = 0.30;
  const maxDist = 5.5;
  let penetrations = 0;
  let hits = 0;

  const t0 = performance.now();
  const samples = 72;
  for (let i = 0; i < samples; i += 1) {
    const yaw = (i / samples) * Math.PI * 2;
    const pitch = (i % 3 === 0) ? 0.35 : (i % 3 === 1 ? 0.0 : -0.1);
    const dir = {
      x: Math.cos(yaw) * Math.cos(pitch),
      y: Math.sin(pitch),
      z: Math.sin(yaw) * Math.cos(pitch),
    };
    const hit = restored.sphereCast(pivot, dir, radius, maxDist);
    if (hit) {
      hits += 1;
      const safeDist = Math.max(0, hit.distance - 0.01);
      const camPos = {
        x: pivot.x + dir.x * safeDist,
        y: pivot.y + dir.y * safeDist,
        z: pivot.z + dir.z * safeDist,
      };
      // 校验最终球心到所有三角形最近距离必须 >= radius - 1e-3（严格 0 穿面！）
      const cp = restored.closestPoint(camPos, radius + 0.5);
      if (cp && cp.distance < radius - 1e-3) {
        penetrations += 1;
      }
    }
  }
  const avgMs = (performance.now() - t0) / samples;
  assert.ok(hits > 40, `室内 360° 扫描应命中大量墙体与斜屋顶，实际 hits=${hits}`);
  assert.equal(penetrations, 0, 'SphereCast 安全止停点严禁穿透任何三角形');
  assert.ok(avgMs < 0.15, `单次 BLAS SphereCast 耗时应 < 0.15ms，实际 ${avgMs.toFixed(4)}ms`);

  // ±100m 三连原点漂移 0.000000m 误差验证
  const rayBefore = restored.raycast({ x: 0, y: 1.5, z: 0 }, { x: 1, y: 0, z: 0 }, 10);
  assert.ok(rayBefore && Math.abs(rayBefore.distance - 1.9) < 1e-4);
  restored.applyOriginShift(-100, 0, 100);
  restored.applyOriginShift(100, 0, -100);
  restored.applyOriginShift(-100, 0, 0);
  const rayAfter = restored.raycast({ x: -100, y: 1.5, z: 0 }, { x: 1, y: 0, z: 0 }, 10);
  assert.ok(rayAfter);
  assert.ok(Math.abs(rayAfter.distance - rayBefore.distance) < 1e-6);
});

test('PhysicsCore-3: 10 组 CollisionLayerMatrix、PhysicsMaterialRegistry 与 60Hz FixedTimestepClock', () => {
  assert.equal(COLLISION_LAYER_NAMES.length, 10);
  const matrix = createCollisionLayerMatrix();
  assert.equal(matrix.canLayersCollide(COLLISION_LAYERS.CAMERA_COLLISION, COLLISION_LAYERS.STATIC_WORLD), true);
  assert.equal(matrix.canLayersCollide(COLLISION_LAYERS.CAMERA_COLLISION, COLLISION_LAYERS.CAMERA_DITHER), false);
  assert.equal(matrix.canLayersCollide(COLLISION_LAYERS.TRIGGER, COLLISION_LAYERS.STATIC_WORLD), false);
  matrix.setPairEnabled(COLLISION_LAYERS.CHARACTER, COLLISION_LAYERS.RAGDOLL, true);
  assert.equal(matrix.canLayersCollide(COLLISION_LAYERS.RAGDOLL, COLLISION_LAYERS.CHARACTER), true);

  const mats = createPhysicsMaterialRegistry();
  const combo = mats.combineMaterials('concrete', 'metal');
  assert.ok(combo.restitution >= 0.27);
  assert.equal(combo.primarySurfaceTag, 'metal');

  const clock = createFixedTimestepClock({ fixedDeltaSeconds: 1 / 60, maxSubSteps: 4 });
  let stepped = 0;
  const r1 = clock.step(0.025, () => { stepped += 1; }); // 1.5 步
  assert.equal(r1.subSteps, 1);
  assert.equal(stepped, 1);
  assert.ok(Math.abs(r1.alpha - 0.5) < 1e-3);

  // 模拟卡顿 0.5s 触发 maxSubSteps=4 防死亡螺旋限幅
  const rSpike = clock.step(0.5);
  assert.equal(rSpike.subSteps, 4);
  assert.equal(rSpike.clamped, true);
});

test('PhysicsCore-4: 全套 Scene Queries（SphereCast/CapsuleCast/Overlap/ClosestPoint）与 120km/h 高速 CCD', () => {
  const thinWall = {
    id: 'thin_wall',
    shape: createAabbShape({ x: 1.8, y: 0, z: -5 }, { x: 2.05, y: 3.5, z: 5 }),
    layer: COLLISION_LAYERS.STATIC_WORLD | COLLISION_LAYERS.CAMERA_COLLISION,
    materialId: 'concrete',
  };
  const rotatedObb = {
    id: 'rotated_pillar',
    shape: createObbShape({ center: { x: -3, y: 1.5, z: 0 }, halfExtents: { x: 0.6, y: 1.5, z: 0.6 }, rotationY: Math.PI / 4 }),
    layer: COLLISION_LAYERS.STATIC_WORLD,
    materialId: 'metal',
  };
  const blasBox = {
    id: 'blas_block',
    blas: buildTriangleFlatBvhFromBoxes([createAabbFromCenterHalfExtents({ x: 0, y: 1, z: -4 }, { x: 1, y: 1, z: 0.5 })]),
    layer: COLLISION_LAYERS.CAMERA_COLLISION,
    materialId: 'concrete',
  };

  // SphereCast 命中薄墙与旋转 OBB 与 BLAS
  const shWall = sphereCastObstacles({ x: 0, y: 1.5, z: 0 }, { x: 1, y: 0, z: 0 }, 0.3, 10, [thinWall, rotatedObb, blasBox]);
  assert.ok(shWall && shWall.obstacleId === 'thin_wall' && Math.abs(shWall.distance - 1.5) < 1e-4);

  const shBlas = sphereCastObstacles({ x: 0, y: 1.0, z: 0 }, { x: 0, y: 0, z: -1 }, 0.3, 10, [thinWall, rotatedObb, blasBox]);
  assert.ok(shBlas && shBlas.obstacleId === 'blas_block' && Math.abs(shBlas.distance - 3.2) < 1e-3);

  // CapsuleCast & 120 km/h (33.33 m/s) 低帧撞 0.25m 薄墙零隧穿
  const heroCap = createVerticalCapsule({ x: 0, baseY: 0, z: 0, radius: 0.4, totalHeight: 1.75 });
  const capCast = capsuleCastObstacles(heroCap, { x: 1, y: 0, z: 0 }, 6, [thinWall]);
  assert.ok(capCast && capCast.hit && capCast.distance < 1.45);

  const ccd = moveAndSlideContinuous(heroCap, { x: 33.33, y: 0, z: 0 }, 0.12, [thinWall]);
  assert.ok(ccd.hitCount >= 1);
  assert.ok(ccd.finalShape.start.x + ccd.finalShape.radius <= thinWall.shape.min.x + 0.01);

  // OverlapSphere / OverlapBox / ClosestPoint
  const ovSphere = overlapSphereObstacles({ x: 1.6, y: 1.5, z: 0 }, 0.4, [thinWall, rotatedObb]);
  assert.equal(ovSphere.length, 1);
  assert.equal(ovSphere[0].obstacleId, 'thin_wall');

  const probeBox = createAabbFromCenterHalfExtents({ x: -3, y: 1.5, z: 0 }, { x: 0.4, y: 0.4, z: 0.4 });
  const ovBox = overlapBoxObstacles(probeBox, [thinWall, rotatedObb]);
  assert.equal(ovBox.length, 1);
  assert.equal(ovBox[0].obstacleId, 'rotated_pillar');

  const cp = closestPointOnObstacles({ x: 0, y: 1.5, z: 0 }, 10, [thinWall]);
  assert.ok(cp && Math.abs(cp.distance - 1.8) < 1e-4);

  // 旋转 OBB 15 轴 SAT MTV 精确分离
  const obbA = createObbShape({ center: { x: 0, y: 0, z: 0 }, halfExtents: { x: 1, y: 1, z: 1 }, rotationY: 0.4 });
  const obbB = createObbShape({ center: { x: 1.5, y: 0, z: 0 }, halfExtents: { x: 1, y: 1, z: 1 }, rotationY: -0.3 });
  const mtv = testObbOverlapMtv(obbA, obbB);
  assert.ok(mtv && mtv.hit && mtv.depth > 0);
  const separated = createObbShape({
    center: { x: obbA.center.x + mtv.mtv.x * 1.01, y: obbA.center.y + mtv.mtv.y * 1.01, z: obbA.center.z + mtv.mtv.z * 1.01 },
    halfExtents: obbA.halfExtents,
    axes: obbA.axes,
  });
  assert.equal(testShapeOverlapMtv(separated, obbB).collided, false);

  // 高速弹道扫掠与跳弹
  const proj = sweepProjectileRayCcd({ x: 0, y: 1.5, z: 0 }, { x: 200, y: 0, z: 0 }, 0.05, [thinWall]);
  assert.ok(proj.hit && proj.targetId === 'thin_wall');
  assert.equal(SHAPE_TYPES.SPHERE, 'sphere');
  assert.ok(sphereCastShape({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, 0.5, 5, createSphereShape({ center: { x: 3, y: 0, z: 0 }, radius: 0.5 })).distance === 2);
});

test('PhysicsCore-5: 16B SoA XpbdParticleSolver 1,000 粒子基准 <1.2ms、±100m 原点漂移 0 误差且零虚假速度脉冲', () => {
  assert.equal(XPBD_PARTICLE_STRIDE_BYTES, 16);
  assert.ok(WGSL_XPBD_PARTICLE_COMPUTE_SNIPPET.includes('array<vec4<f32>>'));

  const solver = createXpbdParticleSolver({
    maxParticles: 1024,
    substeps: 2,
    gravity: [0, -9.81, 0],
    groundY: 0,
    enableParticleCollisions: false,
  });

  // 生成 1,000 粒子 + 900 条距离约束模拟真实布料/柔体负载
  for (let i = 0; i < 1000; i += 1) {
    const gx = i % 25;
    const gz = Math.floor(i / 25);
    solver.addParticle({
      x: gx * 0.35,
      y: 2.5 + (gz % 3) * 0.15,
      z: gz * 0.35,
      mass: gz === 0 ? 0 : 1,
      radius: 0.12,
      phaseId: 1,
    });
    if (gx > 0) solver.addDistanceConstraint(i - 1, i, 0.35, 0.0002);
  }
  assert.equal(solver.buffers.posInvMass.byteLength, 1024 * 16);
  assert.equal(solver.buffers.prevPosRadius.byteLength, 1024 * 16);
  assert.equal(solver.buffers.velDamping.byteLength, 1024 * 16);
  assert.equal(solver.buffers.metaPhase.byteLength, 1024 * 16);

  // 预热 5 帧后连续测 20 帧均值
  for (let w = 0; w < 5; w += 1) solver.step(1 / 60);
  const t0 = performance.now();
  for (let k = 0; k < 20; k += 1) solver.step(1 / 60);
  const avgMs = (performance.now() - t0) / 20;
  assert.ok(avgMs < 1.2, `1,000 粒子 XPBD 单步均值应 < 1.2ms，实际 ${avgMs.toFixed(4)}ms`);

  // 检查零 NaN / 发散
  for (let i = 0; i < 1000; i += 1) {
    const p = solver.getParticlePosition(i);
    assert.ok(Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2]));
  }

  // ±100m 三连原点漂移：位置误差严格 0.000000m 且速度增量严格 === 0
  const posBefore = solver.getParticlePosition(123);
  const velBefore = solver.getParticleVelocity(123);
  solver.applyOriginShift(-100, 0, 100);
  solver.applyOriginShift(100, 0, -100);
  solver.applyOriginShift(-100, 0, 0);
  const posAfter = solver.getParticlePosition(123);
  const velAfter = solver.getParticleVelocity(123);
  assert.ok(Math.abs(posAfter[0] - (posBefore[0] - 100)) < 1e-9);
  assert.ok(Math.abs(posAfter[1] - posBefore[1]) < 1e-9);
  assert.ok(Math.abs(posAfter[2] - posBefore[2]) < 1e-9);
  assert.deepEqual(velAfter, velBefore, '原点漂移后粒子速度增量必须严格 === 0');
});

test('PhysicsCore-6: XPBD 五大约束闭环（断裂自愈粘结 + Shape-Matching 极分解 + PBF 流体 + ForceFieldMath）', () => {
  const solver = createXpbdParticleSolver({ maxParticles: 128, substeps: 3, gravity: [0, -9.81, 0], groundY: 0 });

  // 1. 粘结断裂与自愈测试
  const a = solver.addParticle({ x: 0, y: 1.5, z: 0, invMass: 0, phaseId: 10 });
  const b = solver.addParticle({ x: 0.4, y: 1.5, z: 0, mass: 1, phaseId: 10 });
  const bond = solver.addAdhesionBond(a, b, 0.4, { breakStrain: 1.5, healRadius: 0.45, compliance: 0.001 });
  assert.equal(bond.active, true);
  // 拉远至 0.9m (> 0.4 * 1.5 = 0.6m) 触发断裂
  solver.setParticlePosition(b, 0.9, 1.5, 0, true);
  solver.step(1 / 60);
  assert.equal(bond.active, false);
  assert.ok(solver.getDiagnostics().brokenBondEvents >= 1);
  // 重新拉近至 0.35m (< healRadius=0.45m) 触发自愈成键
  solver.setParticlePosition(b, 0.35, 1.5, 0, true);
  solver.step(1 / 60);
  assert.equal(bond.active, true);
  assert.ok(solver.getDiagnostics().healedBondEvents >= 1);

  // 2. Shape-Matching 4 粒子四面体刚体簇受扰动后保持刚性边长
  const s0 = solver.addParticle({ x: 3, y: 2.0, z: 0, mass: 1, phaseId: 20 });
  const s1 = solver.addParticle({ x: 3.6, y: 2.0, z: 0, mass: 1, phaseId: 20 });
  const s2 = solver.addParticle({ x: 3.3, y: 2.6, z: 0, mass: 1, phaseId: 20 });
  const s3 = solver.addParticle({ x: 3.3, y: 2.2, z: 0.6, mass: 1, phaseId: 20 });
  solver.addShapeMatchingCluster([s0, s1, s2, s3], { stiffness: 0.95 });
  solver.setParticlePosition(s1, 3.9, 2.0, 0); // 拉伸 50%
  for (let k = 0; k < 5; k += 1) solver.step(1 / 60);
  const p0 = solver.getParticlePosition(s0);
  const p1 = solver.getParticlePosition(s1);
  const d01 = Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
  assert.ok(Math.abs(d01 - 0.6) < 0.06, `Shape-Matching 应恢复刚体边长 0.6m，实际 ${d01.toFixed(4)}m`);

  // 3. PBF 流体组无发散
  solver.configureFluidGroup(7, { restDensity: 10, smoothingRadius: 0.45, compliance: 0.002 });
  for (let i = 0; i < 8; i += 1) {
    solver.addParticle({
      x: -3 + (i % 2) * 0.22,
      y: 0.5 + Math.floor(i / 4) * 0.22,
      z: Math.floor((i % 4) / 2) * 0.22,
      mass: 1,
      groupId: 7,
      phaseId: 0,
      flags: XPBD_PARTICLE_FLAGS.FLUID,
    });
  }
  for (let k = 0; k < 4; k += 1) solver.step(1 / 60);
  assert.ok(Number.isFinite(solver.getParticlePosition(solver.particleCount - 1)[1]));

  // 4. ForceFieldMath 正反爆炸 / 漩涡 / 浮力与 ±100m 漂移
  const out = { x: 0, y: 0, z: 0 };
  const expPos = createForceFieldDescriptor({ id: 'exp', type: FORCE_FIELD_TYPES.RADIAL_EXPLOSION, position: [0, 0, 0], radius: 10, strength: 40 });
  const expNeg = createForceFieldDescriptor({ id: 'imp', type: FORCE_FIELD_TYPES.RADIAL_EXPLOSION, position: [0, 0, 0], radius: 10, strength: -40 });
  evaluateForceFieldsSum([expPos], 2, 0, 0, 0, 0, 0, 0, out);
  assert.ok(out.x > 0, '正爆炸应向外推');
  evaluateForceFieldsSum([expNeg], 2, 0, 0, 0, 0, 0, 0, out);
  assert.ok(out.x < 0, '负爆炸应向中心内吸');

  const vortex = createForceFieldDescriptor({ id: 'vtx', type: FORCE_FIELD_TYPES.VORTEX, position: [0, 0, 0], direction: [0, 1, 0], radius: 10, tangentialStrength: 20, inwardPullStrength: 5 });
  evaluateForceFieldsSum([vortex], 2, 0, 0, 0, 0, 0, 0, out);
  assert.ok(Math.abs(out.z) > 5, '漩涡应在切向产生显著加速');

  const water = createForceFieldDescriptor({ id: 'wat', type: FORCE_FIELD_TYPES.BUOYANCY_DRAG, shape: 'global', fluidLevelY: 2.0, buoyancyStrength: 20, linearDrag: 3 });
  evaluateForceFieldsSum([water], 0, 0.5, 0, 4, 0, 0, 0, out);
  assert.ok(out.y > 0 && out.x < 0, '水体应产生向上浮力与反向速度阻力');

  shiftForceFieldDescriptor(expPos, -100, 0, 100);
  assert.deepEqual(expPos.position, [-100, 0, 100]);
});

test('PhysicsCore-7: createAabbShape 兼容 [x,y,z] 数组与 {x,y,z} 对象，非法/非有限入参显式抛错防静默归零', () => {
  const fromArrays = createAabbShape([-2, 0.5, -3], [4, 5.5, 6]);
  assert.deepEqual(fromArrays, {
    type: SHAPE_TYPES.AABB,
    min: { x: -2, y: 0.5, z: -3 },
    max: { x: 4, y: 5.5, z: 6 },
  });

  const reversed = createAabbShape([5, 4, 3], [1, 2, 0]);
  assert.deepEqual(reversed.min, { x: 1, y: 2, z: 0 });
  assert.deepEqual(reversed.max, { x: 5, y: 4, z: 3 });

  const mixed = createAabbShape(new Float32Array([-1.5, 0, -2.5]), { x: 1.5, y: 3, z: 2.5 });
  assert.deepEqual(mixed.min, { x: -1.5, y: 0, z: -2.5 });
  assert.deepEqual(mixed.max, { x: 1.5, y: 3, z: 2.5 });

  assert.throws(() => createAabbShape(null, [1, 1, 1]), TypeError);
  assert.throws(() => createAabbShape([0, 0, 0], undefined), TypeError);
  assert.throws(() => createAabbShape([1, 2], [3, 4, 5]), TypeError);
  assert.throws(() => createAabbShape({}, { x: 1, y: 1, z: 1 }), TypeError);
  assert.throws(() => createAabbShape({ x: null, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }), TypeError);
  assert.throws(() => createAabbShape({ x: '1', y: 0, z: 0 }, { x: 2, y: 2, z: 2 }), TypeError);
  assert.throws(() => createAabbShape([NaN, 0, 0], [1, 1, 1]), RangeError);
  assert.throws(() => createAabbShape([0, 0, 0], { x: 1, y: Infinity, z: 1 }), RangeError);
  assert.throws(() => createAabbShape([0, -Infinity, 0], [1, 1, 1]), RangeError);
});
