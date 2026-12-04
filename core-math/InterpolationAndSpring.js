// InterpolationAndSpring.js — 标量插值、角度最短路径阻尼与二阶弹簧动力学计算模块。
// 提供帧率无关的指数阻尼与半隐式阻尼弹簧，避免高刷屏与 30fps 设备之间出现相机/动画手感漂移。

const TWO_PI = Math.PI * 2;
const MINIMUM_SPRING_SUBSTEP_SECONDS = 1 / 240;

/**
 * 将标量钳制到 [minimumValue, maximumValue] 闭区间。
 * @param {number} value - 输入标量。
 * @param {number} minimumValue - 下界。
 * @param {number} maximumValue - 上界。
 * @returns {number} 钳制后的标量。
 */
export function clampScalar(value, minimumValue, maximumValue) {
  if (value < minimumValue) return minimumValue;
  if (value > maximumValue) return maximumValue;
  return value;
}

/**
 * 线性插值计算 startValue 到 endValue 之间的值。
 * @param {number} startValue - 起始值。
 * @param {number} endValue - 目标值。
 * @param {number} interpolationFactor - 插值因子（通常位于 [0, 1]）。
 * @returns {number} 插值结果。
 */
export function lerpScalar(startValue, endValue, interpolationFactor) {
  return startValue + (endValue - startValue) * interpolationFactor;
}

/**
 * 计算 currentValue 在 [startValue, endValue] 中对应的归一化插值比例。
 * @param {number} startValue - 起始值。
 * @param {number} endValue - 终止值。
 * @param {number} currentValue - 当前值。
 * @returns {number} 归一化比例；当起止值相等时返回 0 避免除零。
 */
export function inverseLerpScalar(startValue, endValue, currentValue) {
  const span = endValue - startValue;
  if (Math.abs(span) <= Number.EPSILON) {
    return 0;
  }
  return (currentValue - startValue) / span;
}

/**
 * 将数值从源区间线性映射到目标区间。
 * @param {number} value - 输入值。
 * @param {number} sourceStart - 源区间起点。
 * @param {number} sourceEnd - 源区间终点。
 * @param {number} targetStart - 目标区间起点。
 * @param {number} targetEnd - 目标区间终点。
 * @param {boolean} [shouldClamp=false] - 是否将归一化比例钳制到 [0, 1]。
 * @returns {number} 映射后的目标区间数值。
 */
export function remapScalar(value, sourceStart, sourceEnd, targetStart, targetEnd, shouldClamp = false) {
  let normalizedFactor = inverseLerpScalar(sourceStart, sourceEnd, value);
  if (shouldClamp) {
    normalizedFactor = clampScalar(normalizedFactor, 0, 1);
  }
  return lerpScalar(targetStart, targetEnd, normalizedFactor);
}

/**
 * 三次 Hermite 平滑阶跃函数（两端一阶导数为 0，适合过渡渐变）。
 * @param {number} edgeStart - 起始边界。
 * @param {number} edgeEnd - 终止边界。
 * @param {number} currentValue - 输入值。
 * @returns {number} 范围 [0, 1] 的平滑结果。
 */
export function smoothStepScalar(edgeStart, edgeEnd, currentValue) {
  const factor = clampScalar(inverseLerpScalar(edgeStart, edgeEnd, currentValue), 0, 1);
  return factor * factor * (3 - 2 * factor);
}

/**
 * 帧率无关的指数平滑阻尼（替代依赖帧率的 lerp(current, target, fixedAlpha)）。
 * @param {number} currentValue - 当前值。
 * @param {number} targetValue - 目标值。
 * @param {number} smoothingLambda - 衰减速率系数（越大收敛越快，<= 0 时不移动）。
 * @param {number} deltaSeconds - 本帧步长（秒）。
 * @returns {number} 步进后的新值。
 */
export function dampScalar(currentValue, targetValue, smoothingLambda, deltaSeconds) {
  if (deltaSeconds <= 0 || smoothingLambda <= 0) {
    return currentValue;
  }
  const interpolationFactor = 1 - Math.exp(-smoothingLambda * deltaSeconds);
  return lerpScalar(currentValue, targetValue, interpolationFactor);
}

/**
 * 将任意弧度角归一化到 (-PI, PI] 区间。
 * @param {number} angleRadians - 输入弧度角。
 * @returns {number} 归一化后的弧度角。
 */
export function wrapAngleRadians(angleRadians) {
  let wrapped = (angleRadians + Math.PI) % TWO_PI;
  if (wrapped <= 0) {
    wrapped += TWO_PI;
  }
  return wrapped - Math.PI;
}

/**
 * 计算从 fromAngleRadians 旋转到 toAngleRadians 的最短有符号弧度差。
 * @param {number} fromAngleRadians - 起始角（弧度）。
 * @param {number} toAngleRadians - 目标角（弧度）。
 * @returns {number} 范围 (-PI, PI] 的最短角度差。
 */
export function shortestAngleDeltaRadians(fromAngleRadians, toAngleRadians) {
  return wrapAngleRadians(toAngleRadians - fromAngleRadians);
}

/**
 * 沿最短弧度路径执行帧率无关的平滑角度阻尼。
 * @param {number} currentAngleRadians - 当前角度（弧度）。
 * @param {number} targetAngleRadians - 目标角度（弧度）。
 * @param {number} smoothingLambda - 衰减速率系数。
 * @param {number} deltaSeconds - 本帧步长（秒）。
 * @returns {number} 阻尼后的归一化弧度角。
 */
export function dampAngleRadians(currentAngleRadians, targetAngleRadians, smoothingLambda, deltaSeconds) {
  if (deltaSeconds <= 0 || smoothingLambda <= 0) {
    return wrapAngleRadians(currentAngleRadians);
  }
  const deltaAngle = shortestAngleDeltaRadians(currentAngleRadians, targetAngleRadians);
  const interpolationFactor = 1 - Math.exp(-smoothingLambda * deltaSeconds);
  return wrapAngleRadians(currentAngleRadians + deltaAngle * interpolationFactor);
}

/**
 * 推进一维二阶阻尼弹簧（支持过阻尼、临界阻尼与欠阻尼弹性），内部按最大子步拆解以防卡顿大步长发散。
 * @param {{ value: number, velocity: number }} springState - 弹簧当前位置与速度（返回新状态，不篡改原对象）。
 * @param {number} targetValue - 弹簧目标平衡位置。
 * @param {number} stiffness - 刚度系数（正数，建议 20~400）。
 * @param {number} dampingRatio - 阻尼比（1.0 为临界阻尼无过冲，<1 产生弹性回弹，>1 缓慢收敛）。
 * @param {number} deltaSeconds - 本帧步长（秒）。
 * @returns {{ value: number, velocity: number }} 推进后的弹簧状态。
 */
export function stepDampedSpringScalar(springState, targetValue, stiffness, dampingRatio, deltaSeconds) {
  if (deltaSeconds <= 0 || stiffness <= 0) {
    return {
      value: springState.value,
      velocity: springState.velocity,
    };
  }

  // 阻尼系数 c = 2 * zeta * sqrt(k)，使 dampingRatio = 1 精确对应临界阻尼
  const dampingCoefficient = 2 * Math.max(0, dampingRatio) * Math.sqrt(stiffness);
  const substepCount = Math.max(1, Math.ceil(deltaSeconds / MINIMUM_SPRING_SUBSTEP_SECONDS));
  const substepDeltaSeconds = deltaSeconds / substepCount;

  let currentValue = springState.value;
  let currentVelocity = springState.velocity;

  for (let substepIndex = 0; substepIndex < substepCount; substepIndex += 1) {
    const springAcceleration =
      (targetValue - currentValue) * stiffness - currentVelocity * dampingCoefficient;
    // 半隐式欧拉先更新速度再更新位置，能量守恒稳定性显著优于显式欧拉
    currentVelocity += springAcceleration * substepDeltaSeconds;
    currentValue += currentVelocity * substepDeltaSeconds;
  }

  return {
    value: currentValue,
    velocity: currentVelocity,
  };
}

/**
 * 推进三维二阶阻尼弹簧（可用于摄影机跟随、骨骼披风/背包挂件惯性模拟）。
 * @param {{ x: number, y: number, z: number }} currentPosition - 当前三维位置。
 * @param {{ x: number, y: number, z: number }} currentVelocity - 当前三维速度。
 * @param {{ x: number, y: number, z: number }} targetPosition - 目标三维位置。
 * @param {number} stiffness - 刚度系数。
 * @param {number} dampingRatio - 阻尼比。
 * @param {number} deltaSeconds - 本帧步长（秒）。
 * @returns {{ position: { x: number, y: number, z: number }, velocity: { x: number, y: number, z: number } }} 推进后的三维位置与速度。
 */
export function stepDampedSpringVector3(
  currentPosition,
  currentVelocity,
  targetPosition,
  stiffness,
  dampingRatio,
  deltaSeconds
) {
  const nextAxisX = stepDampedSpringScalar(
    { value: currentPosition.x, velocity: currentVelocity.x },
    targetPosition.x,
    stiffness,
    dampingRatio,
    deltaSeconds
  );
  const nextAxisY = stepDampedSpringScalar(
    { value: currentPosition.y, velocity: currentVelocity.y },
    targetPosition.y,
    stiffness,
    dampingRatio,
    deltaSeconds
  );
  const nextAxisZ = stepDampedSpringScalar(
    { value: currentPosition.z, velocity: currentVelocity.z },
    targetPosition.z,
    stiffness,
    dampingRatio,
    deltaSeconds
  );

  return {
    position: {
      x: nextAxisX.value,
      y: nextAxisY.value,
      z: nextAxisZ.value,
    },
    velocity: {
      x: nextAxisX.velocity,
      y: nextAxisY.velocity,
      z: nextAxisZ.velocity,
    },
  };
}
