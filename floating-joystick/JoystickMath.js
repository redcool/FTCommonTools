// 浮动虚拟摇杆纯计算模块。
// 职责单一：根据按下原点、当前指针位置、死区与最大半径，计算归一化方向向量与摇杆头偏移。
// 不依赖 DOM 或任何渲染引擎，可直接用于 PC 鼠标拖动与手机触屏单指驾驶，并可在 Node 里测试。

/**
 * 计算单次拖曳采样后的摇杆输入与视觉偏移。
 *
 * @param {object} input - 摇杆计算输入参数。
 * @param {number} input.originX - 按下起始横坐标（CSS 像素）。
 * @param {number} input.originY - 按下起始纵坐标（CSS 像素）。
 * @param {number} input.currentX - 当前指针横坐标（CSS 像素）。
 * @param {number} input.currentY - 当前指针纵坐标（CSS 像素）。
 * @param {number} [input.maximumRadiusPixels] - 摇杆最大拖曳半径（像素），默认 54。
 * @param {number} [input.deadZonePixels] - 中心防抖死区（像素），默认 6。
 * @returns {{
 *   active: boolean,
 *   horizontal: number,
 *   vertical: number,
 *   magnitude: number,
 *   knobOffsetX: number,
 *   knobOffsetY: number
 * }} 归一化摇杆结果与视觉偏移。
 */
export function resolveJoystickVector(input) {
  const originX = Number(input.originX) || 0;
  const originY = Number(input.originY) || 0;
  const currentX = Number(input.currentX) || 0;
  const currentY = Number(input.currentY) || 0;
  const maximumRadiusPixels = Math.max(8, Number(input.maximumRadiusPixels) || 54);
  const deadZonePixels = Math.max(0, Math.min(maximumRadiusPixels - 1, Number(input.deadZonePixels) || 6));

  const deltaX = currentX - originX;
  const deltaY = currentY - originY;
  const rawDistance = Math.hypot(deltaX, deltaY);

  if (rawDistance <= deadZonePixels) {
    return {
      active: true,
      horizontal: 0,
      vertical: 0,
      magnitude: 0,
      knobOffsetX: deltaX,
      knobOffsetY: deltaY,
    };
  }

  const clampedDistance = Math.min(rawDistance, maximumRadiusPixels);
  const directionX = deltaX / rawDistance;
  const directionY = deltaY / rawDistance;
  // 扣除死区后再归一化，保证刚走出死区时从 0 平滑起步，无突然跳变。
  const effectiveSpan = Math.max(1, maximumRadiusPixels - deadZonePixels);
  const strength = Math.min(1, (clampedDistance - deadZonePixels) / effectiveSpan);

  return {
    active: true,
    horizontal: directionX * strength,
    vertical: directionY * strength,
    magnitude: strength,
    knobOffsetX: directionX * clampedDistance,
    knobOffsetY: directionY * clampedDistance,
  };
}

/**
 * 生成未激活时的静止摇杆快照。
 *
 * @returns {{
 *   active: boolean,
 *   originX: number,
 *   originY: number,
 *   horizontal: number,
 *   vertical: number,
 *   magnitude: number,
 *   knobOffsetX: number,
 *   knobOffsetY: number
 * }} 静止摇杆状态。
 */
export function createIdleJoystickState() {
  return {
    active: false,
    originX: 0,
    originY: 0,
    horizontal: 0,
    vertical: 0,
    magnitude: 0,
    knobOffsetX: 0,
    knobOffsetY: 0,
  };
}
