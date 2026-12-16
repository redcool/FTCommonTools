// TwoBoneIkAndDamperMath.test.mjs — L0 双骨解析 IK、临界阻尼弹簧与俯仰分段曲线全量单测（含奇点免疫与 1,000 帧 0 GC）。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  solveTwoBoneIkPlanar,
  solveTwoBoneIk3D,
  stepCriticallyDampedSpring,
  samplePiecewisePitchCurve,
} from './index.js';

test('1. solveTwoBoneIkPlanar：解析余弦精确度、极限伸直/折叠/0 距离奇点防 NaN 与极向量方向锁死', () => {
  const out = { hipAngle: 0, kneeAngle: 0, clampedDist: 0, stretched: false };

  // 直角三角形验证：L1=0.45, L2=0.45, targetDist=0.45*sqrt(2) -> hip=45°, knee=90°
  const dRight = 0.45 * Math.SQRT2;
  const r1 = solveTwoBoneIkPlanar(0.45, 0.45, dRight, 1, out);
  assert.strictEqual(r1, out);
  assert.ok(Math.abs(out.hipAngle - Math.PI / 4) < 1e-6);
  assert.ok(Math.abs(out.kneeAngle - Math.PI / 2) < 1e-6);
  assert.equal(out.stretched, false);

  // 反向 poleSign=-1 严格镜像且绝不反转
  solveTwoBoneIkPlanar(0.45, 0.45, dRight, -1, out);
  assert.ok(Math.abs(out.hipAngle + Math.PI / 4) < 1e-6);
  assert.ok(Math.abs(out.kneeAngle + Math.PI / 2) < 1e-6);

  // 超伸直奇点（targetDist >> L1+L2）：stretched=true、严格防 NaN 且保留微屈不反折
  solveTwoBoneIkPlanar(0.5, 0.5, 99.0, 1, out);
  assert.equal(out.stretched, true);
  assert.equal(Number.isFinite(out.hipAngle), true);
  assert.equal(Number.isFinite(out.kneeAngle), true);
  assert.ok(out.kneeAngle > 0 && out.clampedDist < 1.0);

  // 0 距离 / 极限折叠奇点：防 NaN，clampedDist >= |L1-L2| + 1e-4
  solveTwoBoneIkPlanar(0.6, 0.4, 0.0, 1, out);
  assert.equal(Number.isFinite(out.hipAngle), true);
  assert.equal(Number.isFinite(out.kneeAngle), true);
  assert.ok(out.clampedDist >= 0.2);
});

test('2. solveTwoBoneIk3D：严格保骨长、极向量朝向精准、0 距离与共线退化免疫及 1,000 帧 0 GC', () => {
  const root = { x: 0, y: 0.9, z: 0 };
  const target = { x: 0, y: 0.25, z: 0.1 };
  const pole = { x: 0, y: 0.55, z: 1.0 }; // 膝盖朝 +Z 前方弯曲
  const l1 = 0.45;
  const l2 = 0.45;
  const out = {
    midX: 0, midY: 0, midZ: 0, endX: 0, endY: 0, endZ: 0,
    mid: { x: 0, y: 0, z: 0 }, end: { x: 0, y: 0, z: 0 },
    hipAngle: 0, kneeAngle: 0, clampedDist: 0, stretched: false,
  };
  const midRef = out.mid;
  const endRef = out.end;

  solveTwoBoneIk3D(root, target, pole, l1, l2, out);
  const seg1 = Math.hypot(out.midX - root.x, out.midY - root.y, out.midZ - root.z);
  const seg2 = Math.hypot(out.endX - out.midX, out.endY - out.midY, out.endZ - out.midZ);
  assert.ok(Math.abs(seg1 - l1) < 1e-5, `上骨长应严格守恒 ${l1}，实测 ${seg1}`);
  assert.ok(Math.abs(seg2 - l2) < 1e-5, `下骨长应严格守恒 ${l2}，实测 ${seg2}`);
  assert.ok(out.midZ > root.z, '膝盖中关节必须朝向 poleHint (+Z) 弯曲');
  assert.ok(Math.hypot(out.endX - target.x, out.endY - target.y, out.endZ - target.z) < 1e-5);

  // 退化 1：目标与根重合（0 距离）
  solveTwoBoneIk3D(root, root, pole, l1, l2, out);
  assert.equal(Number.isFinite(out.midX) && Number.isFinite(out.midY) && Number.isFinite(out.midZ), true);

  // 退化 2：极向量与 root->target 完全共线
  solveTwoBoneIk3D(root, { x: 0, y: 0.3, z: 0 }, { x: 0, y: 0.6, z: 0 }, l1, l2, out);
  const seg1Col = Math.hypot(out.midX - root.x, out.midY - root.y, out.midZ - root.z);
  assert.ok(Math.abs(seg1Col - l1) < 1e-5);

  // 1,000 帧稳态复用同一输出对象（0 GC）
  for (let i = 0; i < 1000; i += 1) {
    target.y = 0.15 + 0.15 * Math.sin(i * 0.05);
    const res = solveTwoBoneIk3D(root, target, pole, l1, l2, out);
    assert.strictEqual(res, out);
    assert.strictEqual(res.mid, midRef);
    assert.strictEqual(res.end, endRef);
  }
});

test('3. stepCriticallyDampedSpring：临界阻尼无超调收敛、切屏 dt>0.05 钳制防发散与 maxSpeed 限速', () => {
  const velRef = { value: 0 };
  let cur = 0;
  let peak = -Infinity;
  for (let i = 0; i < 120; i += 1) {
    cur = stepCriticallyDampedSpring(cur, 10, velRef, 0.12, 1 / 60);
    if (cur > peak) peak = cur;
    assert.ok(cur <= 10.0001, `临界阻尼绝不可超调，实测=${cur}`);
  }
  assert.ok(Math.abs(cur - 10) < 1e-3, `2 秒内应精确收敛至目标，实测=${cur}`);

  // 切屏大帧间隔 dt=5.0s 严格按 0.05s 钳制，绝不发散或瞬移超调
  const spikeVel = { value: 0 };
  const afterSpike = stepCriticallyDampedSpring(0, 100, spikeVel, 0.25, 5.0);
  assert.ok(afterSpike > 0 && afterSpike < 50, `dt 钳制后单步推进应平稳有限，实测=${afterSpike}`);

  // maxSpeed 限速生效
  const limitVel = { value: 0 };
  const limited = stepCriticallyDampedSpring(0, 1000, limitVel, 0.05, 0.016, 10);
  assert.ok(limited < 1.0, `maxSpeed=10 在 16ms 内推进应显著受限，实测=${limited}`);
});

test('4. samplePiecewisePitchCurve：俯仰分段 Hermite/线性连续采样、保单调防过冲与端点钳制', () => {
  const knots = [
    { pitch: -45, value: 2.2 },
    { pitch: 0, value: 3.6 },
    { pitch: 35, value: 4.8 },
    { pitch: 70, value: 2.8 },
  ];
  assert.equal(samplePiecewisePitchCurve(-90, knots), 2.2);
  assert.equal(samplePiecewisePitchCurve(90, knots), 2.8);
  assert.ok(Math.abs(samplePiecewisePitchCurve(0, knots) - 3.6) < 1e-9);

  // 上升段 [-45, 35] 严格单调递增无振铃过冲
  let prev = samplePiecewisePitchCurve(-45, knots);
  for (let deg = -44; deg <= 35; deg += 1) {
    const val = samplePiecewisePitchCurve(deg, knots);
    assert.ok(val >= prev - 1e-9 && val <= 4.8 + 1e-9, `Hermite 曲线在 ${deg}° 不得出现过冲或回折`);
    prev = val;
  }

  // 线性模式精确中点与二元组兼容
  const tuples = [[-20, 1.0], [20, 3.0]];
  assert.ok(Math.abs(samplePiecewisePitchCurve(0, tuples, 'linear') - 2.0) < 1e-9);
});
