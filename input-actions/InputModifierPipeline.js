// InputModifierPipeline.js — L0 纯数学输入修饰器管线（<= 180L，零 DOM，零反向依赖，预分配 out 槽 0 GC）。
// 职责（DESIGN-ENG-INPUT-SYSTEM-001）：
//   1. 径向死区（Radial Deadzone，默认 0.12），消除摇杆漂移与十字轴吸附感；
//   2. 非线性幂次响应曲线（默认镜头 1.65 / 移动 1.15）；
//   3. 移动 2D 轴斜向归一化（防斜向加速 > 1.0）；
//   4. 鼠标单帧位移尖峰钳制（默认 <= 120px，防指针锁切换瞬移甩镜）。

export const DEFAULT_RADIAL_DEADZONE = 0.12;
export const DEFAULT_MOVE_EXPONENT = 1.15;
export const DEFAULT_LOOK_EXPONENT = 1.65;
export const DEFAULT_MOUSE_SPIKE_CLAMP_PX = 120;

function sanitizeFinite(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function clampUnitScalar(value) {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * 径向死区重映射：|v| < deadzone 严格归零，否则线性拉伸至 [0, 1]（写入 out 零 GC）。
 * @param {number} x - 原始 X 轴。
 * @param {number} y - 原始 Y 轴。
 * @param {number} [deadzone=0.12] - 径向死区阈值 [0, 0.95]。
 * @param {{ x: number, y: number }} [out] - 可选复用输出槽。
 * @returns {{ x: number, y: number }} 归一化结果。
 */
export function applyRadialDeadzone(x, y, deadzone = DEFAULT_RADIAL_DEADZONE, out = { x: 0, y: 0 }) {
  const sx = sanitizeFinite(x);
  const sy = sanitizeFinite(y);
  const dz = Math.max(0, Math.min(0.95, sanitizeFinite(deadzone)));
  const mag = Math.hypot(sx, sy);
  if (mag <= dz || mag <= 1e-6) {
    out.x = 0;
    out.y = 0;
    return out;
  }
  const clampedMag = mag > 1 ? 1 : mag;
  const remapped = clampUnitScalar((clampedMag - dz) / (1 - dz));
  const scale = remapped / mag;
  out.x = sx * scale;
  out.y = sy * scale;
  return out;
}

/**
 * 对已归一化 2D 向量应用幂次响应曲线（保持方向不变，幅值映射为 pow(mag, exponent)）。
 * @param {number} x - X 分量。
 * @param {number} y - Y 分量。
 * @param {number} [exponent=1.15] - 幂次指数（> 0）。
 * @param {{ x: number, y: number }} [out] - 可选复用输出槽。
 * @returns {{ x: number, y: number }} 曲线映射后的 2D 向量。
 */
export function applyResponseCurve(x, y, exponent = DEFAULT_MOVE_EXPONENT, out = { x: 0, y: 0 }) {
  const sx = sanitizeFinite(x);
  const sy = sanitizeFinite(y);
  const mag = Math.hypot(sx, sy);
  if (mag <= 1e-6) {
    out.x = 0;
    out.y = 0;
    return out;
  }
  const exp = sanitizeFinite(exponent);
  const safeExp = exp > 0 ? exp : 1;
  const clampedMag = mag > 1 ? 1 : mag;
  const curved = Math.pow(clampedMag, safeExp);
  const scale = curved / mag;
  out.x = sx * scale;
  out.y = sy * scale;
  return out;
}

/**
 * 鼠标单帧位移尖峰钳制（严格限制 |dx|, |dy| <= maxDeltaPx，屏蔽 NaN/Infinity）。
 * @param {number} dx - 原始鼠标 X 增量（px）。
 * @param {number} dy - 原始鼠标 Y 增量（px）。
 * @param {number} [maxDeltaPx=120] - 单帧最大允许绝对值。
 * @param {{ x: number, y: number }} [out] - 可选复用输出槽。
 * @returns {{ x: number, y: number }} 钳制结果。
 */
export function clampMouseDelta(dx, dy, maxDeltaPx = DEFAULT_MOUSE_SPIKE_CLAMP_PX, out = { x: 0, y: 0 }) {
  const limit = Math.max(1, sanitizeFinite(maxDeltaPx) || DEFAULT_MOUSE_SPIKE_CLAMP_PX);
  const sx = sanitizeFinite(dx);
  const sy = sanitizeFinite(dy);
  out.x = sx > limit ? limit : sx < -limit ? -limit : sx;
  out.y = sy > limit ? limit : sy < -limit ? -limit : sy;
  return out;
}

/**
 * 移动 2D 轴完整修饰管线：径向死区 + 幂次曲线 + 单位圆防斜向超速（写入 out 零 GC）。
 * @param {number} x - 原始横向输入。
 * @param {number} y - 原始纵向输入。
 * @param {{ deadzone?: number, exponent?: number }} [options] - 参数。
 * @param {{ x: number, y: number }} [out] - 复用输出槽。
 * @returns {{ x: number, y: number }} 最终移动向量（模长 <= 1.0）。
 */
export function normalizeMoveAxis2D(x, y, options = {}, out = { x: 0, y: 0 }) {
  const deadzone = options.deadzone ?? DEFAULT_RADIAL_DEADZONE;
  const exponent = options.exponent ?? DEFAULT_MOVE_EXPONENT;
  applyRadialDeadzone(x, y, deadzone, out);
  return applyResponseCurve(out.x, out.y, exponent, out);
}

/**
 * 镜头摇杆 2D 轴完整修饰管线：径向死区（默认 0.12）+ 幂次响应曲线（默认 1.65）。
 * @param {number} x - 原始右摇杆 X。
 * @param {number} y - 原始右摇杆 Y。
 * @param {{ deadzone?: number, exponent?: number }} [options] - 参数。
 * @param {{ x: number, y: number }} [out] - 复用输出槽。
 * @returns {{ x: number, y: number }} 最终镜头角速度输入。
 */
export function applyLookStickModifier(x, y, options = {}, out = { x: 0, y: 0 }) {
  const deadzone = options.deadzone ?? DEFAULT_RADIAL_DEADZONE;
  const exponent = options.exponent ?? DEFAULT_LOOK_EXPONENT;
  applyRadialDeadzone(x, y, deadzone, out);
  return applyResponseCurve(out.x, out.y, exponent, out);
}

/**
 * 创建零 GC 复用修饰器管线实例，供 InputMappingContextStack 每帧热路径直接调用。
 * @param {{
 *   moveDeadzone?: number,
 *   moveExponent?: number,
 *   lookDeadzone?: number,
 *   lookExponent?: number,
 *   mouseSpikeClampPx?: number
 * }} [config] - 修饰器配置。
 */
export function createInputModifierPipeline(config = {}) {
  const moveOpts = {
    deadzone: config.moveDeadzone ?? DEFAULT_RADIAL_DEADZONE,
    exponent: config.moveExponent ?? DEFAULT_MOVE_EXPONENT,
  };
  const lookOpts = {
    deadzone: config.lookDeadzone ?? DEFAULT_RADIAL_DEADZONE,
    exponent: config.lookExponent ?? DEFAULT_LOOK_EXPONENT,
  };
  const mouseClampPx = Math.max(1, sanitizeFinite(config.mouseSpikeClampPx) || DEFAULT_MOUSE_SPIKE_CLAMP_PX);

  return {
    config: Object.freeze({
      moveDeadzone: moveOpts.deadzone,
      moveExponent: moveOpts.exponent,
      lookDeadzone: lookOpts.deadzone,
      lookExponent: lookOpts.exponent,
      mouseSpikeClampPx: mouseClampPx,
    }),
    processMove(x, y, out) {
      return normalizeMoveAxis2D(x, y, moveOpts, out);
    },
    processLookStick(x, y, out) {
      return applyLookStickModifier(x, y, lookOpts, out);
    },
    processMouseDelta(dx, dy, out) {
      return clampMouseDelta(dx, dy, mouseClampPx, out);
    },
  };
}
