// CoreMath.test.mjs — core-math 基础数学库全量 Node 单元测试。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addVector3,
  clampScalar,
  closestPointOnSegment3D,
  composeTranslationRotationScaleMatrix4,
  containsPointInAabb3D,
  createDeterministicRandomGenerator,
  createIdentityMatrix4Array,
  createSpatialHashGrid2D,
  createSpatialHashGrid3D,
  crossVector3,
  dampAngleRadians,
  dampScalar,
  distanceVector3,
  dotVector3,
  hashSeedString,
  intersectRayAndAabb3D,
  intersectRayAndSphere3D,
  intersectsAabb3D,
  intersectsCapsule3D,
  intersectsCircle2D,
  intersectsSphereAndAabb3D,
  inverseLerpScalar,
  lerpScalar,
  multiplyMatrix4Arrays,
  normalizeVector3,
  projectVector3OntoPlane,
  remapScalar,
  shortestAngleDeltaRadians,
  smoothStepScalar,
  stepDampedSpringScalar,
  stepDampedSpringVector3,
  wrapAngleRadians,
} from './index.js';

test('确定性 PRNG 同种子序列完全一致，且支持状态快照与子流隔离派生', () => {
  assert.equal(hashSeedString('wasteland-chunk-0-0'), hashSeedString('wasteland-chunk-0-0'));
  assert.notEqual(hashSeedString('chunk-0-0'), hashSeedString('chunk-0-1'));

  const firstGenerator = createDeterministicRandomGenerator('feitu-seed-2026');
  const secondGenerator = createDeterministicRandomGenerator('feitu-seed-2026');

  for (let sampleIndex = 0; sampleIndex < 32; sampleIndex += 1) {
    assert.equal(firstGenerator.nextUint32(), secondGenerator.nextUint32());
  }

  const savedState = firstGenerator.getState();
  const branchA = firstGenerator.fork('sector-east');
  const branchB = secondGenerator.fork('sector-east');
  assert.equal(branchA.nextFloat(), branchB.nextFloat());

  const snapshotSequence = [
    firstGenerator.nextRange(-10, 10),
    firstGenerator.nextIntegerRange(1, 6),
    firstGenerator.nextBoolean(0.5),
  ];
  firstGenerator.setState(savedState);
  assert.deepEqual(
    [
      firstGenerator.nextRange(-10, 10),
      firstGenerator.nextIntegerRange(1, 6),
      firstGenerator.nextBoolean(0.5),
    ],
    snapshotSequence
  );

  const deckA = [1, 2, 3, 4, 5, 6, 7, 8];
  const deckB = [1, 2, 3, 4, 5, 6, 7, 8];
  createDeterministicRandomGenerator(42).shuffleInPlace(deckA);
  createDeterministicRandomGenerator(42).shuffleInPlace(deckB);
  assert.deepEqual(deckA, deckB);
  assert.deepEqual([...deckA].sort((first, second) => first - second), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('帧率无关阻尼与最短角度路径在不同帧率步长下收敛一致', () => {
  assert.equal(clampScalar(15, 0, 10), 10);
  assert.equal(lerpScalar(10, 20, 0.25), 12.5);
  assert.equal(inverseLerpScalar(10, 20, 15), 0.5);
  assert.equal(remapScalar(5, 0, 10, 100, 200, true), 150);
  assert.equal(smoothStepScalar(0, 1, 0.5), 0.5);

  // 1 秒总时长：按 60fps 推进与按 120fps 推进结果应精确一致
  let valueAt60Fps = 0;
  for (let frameIndex = 0; frameIndex < 60; frameIndex += 1) {
    valueAt60Fps = dampScalar(valueAt60Fps, 100, 6, 1 / 60);
  }
  let valueAt120Fps = 0;
  for (let frameIndex = 0; frameIndex < 120; frameIndex += 1) {
    valueAt120Fps = dampScalar(valueAt120Fps, 100, 6, 1 / 120);
  }
  assert.ok(Math.abs(valueAt60Fps - valueAt120Fps) < 1e-9);

  // 跨越 ±PI 边界时应沿最短路径旋转
  const startAngle = Math.PI - 0.1;
  const targetAngle = -Math.PI + 0.1;
  assert.ok(Math.abs(shortestAngleDeltaRadians(startAngle, targetAngle) - 0.2) < 1e-9);
  const dampedAngle = dampAngleRadians(startAngle, targetAngle, 12, 0.25);
  assert.ok(Math.abs(shortestAngleDeltaRadians(dampedAngle, targetAngle)) < 0.02);
  assert.ok(Math.abs(wrapAngleRadians(Math.PI * 3) - Math.PI) < 1e-9);
});

test('二阶阻尼弹簧临界阻尼无过冲、欠阻尼具备弹性，且大步长稳定收敛', () => {
  let criticalState = { value: 0, velocity: 0 };
  let observedMaxCritical = 0;
  for (let stepIndex = 0; stepIndex < 120; stepIndex += 1) {
    criticalState = stepDampedSpringScalar(criticalState, 10, 120, 1.0, 1 / 60);
    if (criticalState.value > observedMaxCritical) {
      observedMaxCritical = criticalState.value;
    }
  }
  assert.ok(observedMaxCritical <= 10.02, `临界阻尼不应明显过冲，实测峰值 ${observedMaxCritical}`);
  assert.ok(Math.abs(criticalState.value - 10) < 1e-3);

  // 欠阻尼弹簧（dampingRatio=0.3）应产生明显过冲并最终衰减收敛
  let underdampedState = { value: 0, velocity: 0 };
  let observedMaxUnderdamped = 0;
  for (let stepIndex = 0; stepIndex < 240; stepIndex += 1) {
    underdampedState = stepDampedSpringScalar(underdampedState, 10, 100, 0.3, 1 / 60);
    if (underdampedState.value > observedMaxUnderdamped) {
      observedMaxUnderdamped = underdampedState.value;
    }
  }
  assert.ok(observedMaxUnderdamped > 12.5, '欠阻尼弹簧应出现明显弹性过冲');
  assert.ok(Math.abs(underdampedState.value - 10) < 0.05);

  // 3D 弹簧即使遇到 0.5 秒卡顿大步长也因内部子步拆解而不会发散
  const vectorStep = stepDampedSpringVector3(
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 5, y: -3, z: 8 },
    180,
    1.0,
    0.5
  );
  assert.ok(Number.isFinite(vectorStep.position.x) && Math.abs(vectorStep.position.x - 5) < 0.2);
  assert.ok(Number.isFinite(vectorStep.position.y) && Math.abs(vectorStep.position.y + 3) < 0.2);
  assert.ok(Number.isFinite(vectorStep.position.z) && Math.abs(vectorStep.position.z - 8) < 0.2);
});

test('向量运算与列主序 4x4 矩阵合成/乘法与解析解一致', () => {
  const sum = addVector3({ x: 1, y: 2, z: 3 }, { x: 4, y: -2, z: 1 });
  assert.deepEqual(sum, { x: 5, y: 0, z: 4 });
  assert.equal(dotVector3({ x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }), 0);
  assert.deepEqual(crossVector3({ x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }), { x: 0, y: 0, z: 1 });
  assert.deepEqual(normalizeVector3({ x: 0, y: 0, z: 0 }), { x: 0, y: 0, z: 0 });
  assert.equal(distanceVector3({ x: 0, y: 0, z: 0 }, { x: 3, y: 4, z: 0 }), 5);

  const projected = projectVector3OntoPlane({ x: 3, y: 5, z: -2 }, { x: 0, y: 1, z: 0 });
  assert.deepEqual(projected, { x: 3, y: 0, z: -2 });

  // 绕 Y 轴旋转 90° + 平移 (10, 2, -4) + 缩放 (2, 2, 2)
  const halfAngle = Math.PI / 4;
  const matrixA = composeTranslationRotationScaleMatrix4(
    { x: 10, y: 2, z: -4 },
    { x: 0, y: Math.sin(halfAngle), z: 0, w: Math.cos(halfAngle) },
    { x: 2, y: 2, z: 2 }
  );
  const identity = createIdentityMatrix4Array();
  const product = multiplyMatrix4Arrays(matrixA, identity);
  assert.ok(Math.abs(product[0] - 0) < 1e-5);
  assert.ok(Math.abs(product[2] - -2) < 1e-5);
  assert.ok(Math.abs(product[5] - 2) < 1e-5);
  assert.ok(Math.abs(product[8] - 2) < 1e-5);
  assert.equal(product[12], 10);
  assert.equal(product[13], 2);
  assert.equal(product[14], -4);
  assert.equal(product[15], 1);
});

test('AABB、球体、2D 圆、3D 胶囊体与射线几何相交检测精确无误', () => {
  const closest = closestPointOnSegment3D(
    { x: 5, y: 3, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 10, y: 0, z: 0 }
  );
  assert.deepEqual(closest, { x: 5, y: 0, z: 0 });

  const boxA = { minX: 0, minY: 0, minZ: 0, maxX: 4, maxY: 4, maxZ: 4 };
  const boxB = { minX: 3, minY: 3, minZ: 3, maxX: 6, maxY: 6, maxZ: 6 };
  const boxC = { minX: 5, minY: 0, minZ: 0, maxX: 7, maxY: 2, maxZ: 2 };
  assert.equal(intersectsAabb3D(boxA, boxB), true);
  assert.equal(intersectsAabb3D(boxA, boxC), false);
  assert.equal(containsPointInAabb3D(boxA, { x: 2, y: 2, z: 2 }), true);
  assert.equal(intersectsSphereAndAabb3D({ x: 5, y: 2, z: 2 }, 1.2, boxA), true);
  assert.equal(intersectsSphereAndAabb3D({ x: 6, y: 2, z: 2 }, 1.2, boxA), false);

  const circleHit = intersectsCircle2D({ x: 3, y: 0 }, 2, { x: 0, y: 0 }, 2);
  assert.equal(circleHit.intersected, true);
  assert.ok(Math.abs(circleHit.penetrationDepth - 1) < 1e-9);
  assert.deepEqual(circleHit.normal, { x: 1, y: 0 });

  const capsuleHit = intersectsCapsule3D(
    { start: { x: 0, y: 0, z: 0 }, end: { x: 0, y: 2, z: 0 }, radius: 0.6 },
    { start: { x: 1, y: 0.5, z: 0 }, end: { x: 1, y: 2.5, z: 0 }, radius: 0.6 }
  );
  assert.equal(capsuleHit.intersected, true);
  assert.ok(Math.abs(capsuleHit.penetrationDepth - 0.2) < 1e-6);
  assert.ok(Math.abs(capsuleHit.normal.x + 1) < 1e-6);

  const rayBoxHit = intersectRayAndAabb3D(
    { x: -5, y: 2, z: 2 },
    { x: 1, y: 0, z: 0 },
    boxA,
    20
  );
  assert.equal(rayBoxHit.hit, true);
  assert.ok(Math.abs(rayBoxHit.distance - 5) < 1e-9);
  assert.deepEqual(rayBoxHit.point, { x: 0, y: 2, z: 2 });

  const raySphereHit = intersectRayAndSphere3D(
    { x: 0, y: 0, z: -10 },
    { x: 0, y: 0, z: 1 },
    { x: 0, y: 0, z: 0 },
    2,
    20
  );
  assert.equal(raySphereHit.hit, true);
  assert.ok(Math.abs(raySphereHit.distance - 8) < 1e-9);
});

test('2D 与 3D 空间哈希网格支持跨格更新、半径查询去重与清理回收', () => {
  const grid2D = createSpatialHashGrid2D({ cellSize: 10 });
  grid2D.upsertEntity('player', { x: 9.5, z: 9.5 }, 2);
  grid2D.upsertEntity('enemy-near', { x: 12, z: 10 }, 1);
  grid2D.upsertEntity('enemy-far', { x: 45, z: 45 }, 1);

  const nearHits = grid2D.queryRadius({ x: 10, z: 10 }, 3);
  assert.deepEqual(nearHits.sort(), ['enemy-near', 'player']);

  // 实体移动到远处后应脱离原桶，不再出现在原区域查询结果中
  grid2D.upsertEntity('enemy-near', { x: -30, z: -30 }, 1);
  const afterMoveHits = grid2D.queryRadius({ x: 10, z: 10 }, 3);
  assert.deepEqual(afterMoveHits, ['player']);

  assert.equal(grid2D.removeEntity('player'), true);
  assert.equal(grid2D.removeEntity('missing-entity'), false);
  assert.equal(grid2D.getStatistics().entityCount, 2);

  const grid3D = createSpatialHashGrid3D({ cellSize: 5 });
  grid3D.upsertEntity('drone-alpha', { x: 4.5, y: 4.5, z: 4.5 }, 1.5);
  grid3D.upsertEntity('drone-beta', { x: 6.0, y: 5.0, z: 5.0 }, 1.0);
  grid3D.upsertEntity('drone-high', { x: 5.0, y: 25.0, z: 5.0 }, 1.0);

  const sphereHits = grid3D.queryRadius({ x: 5, y: 5, z: 5 }, 2.5);
  assert.deepEqual(sphereHits.sort(), ['drone-alpha', 'drone-beta']);
  grid3D.clear();
  assert.equal(grid3D.getStatistics().activeBucketCount, 0);
});
