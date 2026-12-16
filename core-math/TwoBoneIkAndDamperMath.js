// TwoBoneIkAndDamperMath.js — L0 零 GC 纯数学双骨解析 IK、临界阻尼弹簧与俯仰分段曲线（<= 220L，零 DOM / 零 Three.js / 零跨模块引用）。
// 供 FTEngine Phase N3 主角 Foot IK、弯道倾身与相机阻尼零拷贝直接复用。

const MIN_BONE_LEN = 1e-5;
const STRETCH_LIMIT_FACTOR = 0.9995;
const MAX_DAMPER_DT = 0.05;

const clampNum = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const finiteOr = (v, fb) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fb;
};

// 模块内预分配演算暂存槽，保证 solveTwoBoneIk3D 热循环严格 0 堆分配
const SCRATCH_PLANAR = { hipAngle: 0, kneeAngle: 0, clampedDist: 0, stretched: false };

/** 平面双骨解析 IK（精确余弦定理，严守伸直奇点钳制防 NaN 与膝盖反向折弯，0 GC 复用 outAngles）。 */
export function solveTwoBoneIkPlanar(
  upperLen,
  lowerLen,
  targetDist,
  poleSign = 1,
  outAngles = { hipAngle: 0, kneeAngle: 0, clampedDist: 0, stretched: false }
) {
  const l1 = Math.max(MIN_BONE_LEN, finiteOr(upperLen, 1));
  const l2 = Math.max(MIN_BONE_LEN, finiteOr(lowerLen, 1));
  const rawDist = Math.max(0, finiteOr(targetDist, 0));
  const sign = finiteOr(poleSign, 1) < 0 ? -1 : 1;

  const minDist = Math.abs(l1 - l2) + 1e-4;
  const maxDist = Math.max(minDist + 1e-4, (l1 + l2) * STRETCH_LIMIT_FACTOR);
  const d = clampNum(rawDist, minDist, maxDist);

  const cosHip = clampNum((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d), -1, 1);
  const cosKnee = clampNum((l1 * l1 + l2 * l2 - d * d) / (2 * l1 * l2), -1, 1);

  outAngles.hipAngle = Math.acos(cosHip) * sign;
  outAngles.kneeAngle = (Math.PI - Math.acos(cosKnee)) * sign;
  outAngles.clampedDist = d;
  outAngles.stretched = rawDist >= maxDist;
  return outAngles;
}

/** 3D 双骨解析 IK 求解器（0 GC 复用 outJointPos，免疫 0 距离与共线极向量退化，支持预置 mid/end 写入）。 */
export function solveTwoBoneIk3D(
  rootPos,
  targetPos,
  poleHint,
  upperLen,
  lowerLen,
  outJointPos = { midX: 0, midY: 0, midZ: 0, endX: 0, endY: 0, endZ: 0, hipAngle: 0, kneeAngle: 0, clampedDist: 0, stretched: false }
) {
  const rx = finiteOr(rootPos?.x, 0);
  const ry = finiteOr(rootPos?.y, 0);
  const rz = finiteOr(rootPos?.z, 0);
  const tx = finiteOr(targetPos?.x, rx);
  const ty = finiteOr(targetPos?.y, ry - 1);
  const tz = finiteOr(targetPos?.z, rz);

  let dx = tx - rx;
  let dy = ty - ry;
  let dz = tz - rz;
  const dist = Math.hypot(dx, dy, dz);

  // 目标与根重合时安全回退至 -Y 方向，绝不产生 NaN
  if (dist > 1e-6) {
    const inv = 1 / dist;
    dx *= inv; dy *= inv; dz *= inv;
  } else {
    dx = 0; dy = -1; dz = 0;
  }

  // 将极向量投影到垂直于 dir 的平面内，确定无翻转弯曲朝向
  const px = finiteOr(poleHint?.x, rx) - rx;
  const py = finiteOr(poleHint?.y, ry) - ry;
  const pz = finiteOr(poleHint?.z, rz + 1) - rz;
  const dotP = px * dx + py * dy + pz * dz;
  let bx = px - dx * dotP;
  let by = py - dy * dotP;
  let bz = pz - dz * dotP;
  let bLen = Math.hypot(bx, by, bz);

  // 极向量与骨骼主轴共线时，按确定性正交基补救
  if (bLen < 1e-6) {
    const refX = Math.abs(dz) < 0.9 ? 0 : 1;
    const refY = 0;
    const refZ = Math.abs(dz) < 0.9 ? 1 : 0;
    const dotR = refX * dx + refY * dy + refZ * dz;
    bx = refX - dx * dotR;
    by = refY - dy * dotR;
    bz = refZ - dz * dotR;
    bLen = Math.hypot(bx, by, bz) || 1;
  }
  bx /= bLen; by /= bLen; bz /= bLen;

  const l1 = Math.max(MIN_BONE_LEN, finiteOr(upperLen, 1));
  const l2 = Math.max(MIN_BONE_LEN, finiteOr(lowerLen, 1));
  solveTwoBoneIkPlanar(l1, l2, dist, 1, SCRATCH_PLANAR);

  const along = l1 * Math.cos(SCRATCH_PLANAR.hipAngle);
  const perp = l1 * Math.sin(SCRATCH_PLANAR.hipAngle);
  const midX = rx + dx * along + bx * perp;
  const midY = ry + dy * along + by * perp;
  const midZ = rz + dz * along + bz * perp;
  const endX = rx + dx * SCRATCH_PLANAR.clampedDist;
  const endY = ry + dy * SCRATCH_PLANAR.clampedDist;
  const endZ = rz + dz * SCRATCH_PLANAR.clampedDist;

  outJointPos.midX = midX; outJointPos.midY = midY; outJointPos.midZ = midZ;
  outJointPos.endX = endX; outJointPos.endY = endY; outJointPos.endZ = endZ;
  if (outJointPos.mid && typeof outJointPos.mid === 'object') {
    outJointPos.mid.x = midX; outJointPos.mid.y = midY; outJointPos.mid.z = midZ;
  }
  if (outJointPos.end && typeof outJointPos.end === 'object') {
    outJointPos.end.x = endX; outJointPos.end.y = endY; outJointPos.end.z = endZ;
  }
  outJointPos.hipAngle = SCRATCH_PLANAR.hipAngle;
  outJointPos.kneeAngle = SCRATCH_PLANAR.kneeAngle;
  outJointPos.clampedDist = SCRATCH_PLANAR.clampedDist;
  outJointPos.stretched = SCRATCH_PLANAR.stretched;
  return outJointPos;
}

/** 经典临界阻尼弹簧（SmoothDamp 精确解析解，严守 dt <= 0.05 防切屏发散，无超调收敛，原地更新 velocityRef.value）。 */
export function stepCriticallyDampedSpring(current, target, velocityRef, smoothTimeSec, dt, maxSpeed = Infinity) {
  const cur = finiteOr(current, 0);
  const origTarget = finiteOr(target, cur);
  const clampedDt = clampNum(finiteOr(dt, 0), 0, MAX_DAMPER_DT);
  if (clampedDt <= 0) return cur;

  const smoothTime = Math.max(1e-4, finiteOr(smoothTimeSec, 0.1));
  const omega = 2.0 / smoothTime;
  const x = omega * clampedDt;
  const exp = 1.0 / (1.0 + x + 0.48 * x * x + 0.235 * x * x * x);

  let change = cur - origTarget;
  const maxSpd = Number.isFinite(Number(maxSpeed)) && Number(maxSpeed) > 0 ? Number(maxSpeed) : Infinity;
  if (Number.isFinite(maxSpd)) {
    const maxChange = maxSpd * smoothTime;
    change = clampNum(change, -maxChange, maxChange);
  }
  const clampedTarget = cur - change;
  const vel = velocityRef && typeof velocityRef === 'object' ? finiteOr(velocityRef.value, 0) : 0;
  const temp = (vel + omega * change) * clampedDt;
  let nextVel = (vel - omega * temp) * exp;
  let output = clampedTarget + (change + temp) * exp;

  // 防超调守门：禁止跨过真实目标点
  if ((origTarget - cur > 0) === (output > origTarget)) {
    output = origTarget;
    nextVel = 0;
  }
  if (velocityRef && typeof velocityRef === 'object') {
    velocityRef.value = nextVel;
  }
  return output;
}

/** 俯仰角分段 Hermite（Fritsch-Carlson 保单调防过冲）或线性平滑曲线采样（0 堆分配）。 */
export function samplePiecewisePitchCurve(pitchDeg, knots, mode = 'hermite') {
  if (!Array.isArray(knots) || knots.length === 0) return 0;
  const getP = (k) => (Array.isArray(k) ? finiteOr(k[0], 0) : finiteOr(k?.pitch, 0));
  const getV = (k) => (Array.isArray(k) ? finiteOr(k[1], 0) : finiteOr(k?.value, 0));

  const n = knots.length;
  if (n === 1) return getV(knots[0]);
  const p = finiteOr(pitchDeg, getP(knots[0]));
  if (p <= getP(knots[0])) return getV(knots[0]);
  if (p >= getP(knots[n - 1])) return getV(knots[n - 1]);

  let i = 0;
  while (i < n - 2 && p > getP(knots[i + 1])) i += 1;

  const x0 = getP(knots[i]);
  const x1 = getP(knots[i + 1]);
  const y0 = getV(knots[i]);
  const y1 = getV(knots[i + 1]);
  const span = x1 - x0;
  if (span <= 1e-7) return y0;
  const t = clampNum((p - x0) / span, 0, 1);
  if (mode === 'linear') return y0 + (y1 - y0) * t;

  const sec = (y1 - y0) / span;
  const tangentAt = (idx) => {
    if (idx === 0) return sec;
    if (idx === n - 1) {
      const sp = getP(knots[n - 1]) - getP(knots[n - 2]);
      return sp > 1e-7 ? (getV(knots[n - 1]) - getV(knots[n - 2])) / sp : 0;
    }
    const spL = getP(knots[idx]) - getP(knots[idx - 1]);
    const spR = getP(knots[idx + 1]) - getP(knots[idx]);
    const mL = spL > 1e-7 ? (getV(knots[idx]) - getV(knots[idx - 1])) / spL : 0;
    const mR = spR > 1e-7 ? (getV(knots[idx + 1]) - getV(knots[idx])) / spR : 0;
    if (mL * mR <= 0) return 0; // 保单调：局部极值处斜率归零，杜绝 Hermite 振铃过冲
    return (2 * mL * mR) / (mL + mR);
  };

  const m0 = tangentAt(i) * span;
  const m1 = tangentAt(i + 1) * span;
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * y0 + (t3 - 2 * t2 + t) * m0 + (-2 * t3 + 3 * t2) * y1 + (t3 - t2) * m1;
}
