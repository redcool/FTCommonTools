// 动作快照的合并与边缘检测。纯计算，不碰 DOM。
// 职责单一：把多个输入源（键盘、手柄、外部摇杆）合并成一份动作值，并与上一帧比较得出按下/抬起事件。
import { ACTION_NAME } from './ActionBindings.js';

const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));

/** 布尔类动作：任一来源为真即为真，按“或”合并。 */
const BOOLEAN_ACTIONS = [
  ACTION_NAME.drift,
  ACTION_NAME.item,
  ACTION_NAME.lookBack,
  ACTION_NAME.pause,
  ACTION_NAME.mute,
  ACTION_NAME.confirm,
];

/** 模拟类动作：取绝对值更大的来源，保留推杆方向。 */
const ANALOG_ACTIONS = [ACTION_NAME.accelerate, ACTION_NAME.brake, ACTION_NAME.steer];

/** 空动作值，作为没有输入时的基线。 */
export function createEmptyActionValues() {
  return {
    [ACTION_NAME.accelerate]: 0,
    [ACTION_NAME.brake]: 0,
    [ACTION_NAME.steer]: 0,
    [ACTION_NAME.drift]: false,
    [ACTION_NAME.item]: false,
    [ACTION_NAME.lookBack]: false,
    [ACTION_NAME.pause]: false,
    [ACTION_NAME.mute]: false,
    [ACTION_NAME.confirm]: false,
  };
}

/**
 * 合并多个来源的动作。
 * 后一个来源不会覆盖前一个，而是按动作类型合并：布尔取或，模拟取绝对值更大者。
 * @param {object[]} sources 每个来源都是 readKeyboardActions / readGamepadActions 的形状，允许只给部分动作
 * @returns {object} 完整动作值
 */
export function mergeActionValues(sources) {
  const merged = createEmptyActionValues();
  for (const source of sources ?? []) {
    if (!source) continue;
    for (const actionName of BOOLEAN_ACTIONS) {
      if (source[actionName]) merged[actionName] = true;
    }
    for (const actionName of ANALOG_ACTIONS) {
      const candidate = Number(source[actionName]);
      if (!Number.isFinite(candidate)) continue;
      if (Math.abs(candidate) > Math.abs(merged[actionName])) merged[actionName] = candidate;
    }
  }
  merged[ACTION_NAME.accelerate] = clamp(merged[ACTION_NAME.accelerate], 0, 1);
  merged[ACTION_NAME.brake] = clamp(merged[ACTION_NAME.brake], 0, 1);
  merged[ACTION_NAME.steer] = clamp(merged[ACTION_NAME.steer], -1, 1);
  return merged;
}

/** 把动作值归一成布尔，用于边缘检测。模拟动作超过阈值才算按下。 */
function toBoolean(actionName, value, threshold) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Math.abs(value) >= threshold;
  return false;
}

/**
 * 生成动作快照：当前值 + 与上一帧相比的按下/抬起事件。
 * @param {object|null} previousValues 上一帧动作值，没有则视为全零
 * @param {object} currentValues 本帧动作值
 * @param {{ analogThreshold?: number }} [options] 模拟动作判定为按下的阈值，默认 0.5
 * @returns {{ values: object, justPressed: string[], justReleased: string[], isHeld: (name: string) => boolean }}
 */
export function resolveActionSnapshot(previousValues, currentValues, options = {}) {
  const threshold = Number.isFinite(Number(options.analogThreshold)) ? Number(options.analogThreshold) : 0.5;
  const previous = previousValues ?? createEmptyActionValues();
  const current = { ...createEmptyActionValues(), ...currentValues };
  const justPressed = [];
  const justReleased = [];

  for (const actionName of Object.values(ACTION_NAME)) {
    const wasDown = toBoolean(actionName, previous[actionName], threshold);
    const isDown = toBoolean(actionName, current[actionName], threshold);
    if (isDown && !wasDown) justPressed.push(actionName);
    if (!isDown && wasDown) justReleased.push(actionName);
  }

  return {
    values: current,
    justPressed,
    justReleased,
    isHeld(actionName) {
      return toBoolean(actionName, current[actionName], threshold);
    },
  };
}

/** 本帧是否刚刚按下某个动作。 */
export function hasJustPressed(snapshot, actionName) {
  return Boolean(snapshot?.justPressed?.includes(actionName));
}

/** 本帧是否刚刚抬起某个动作。 */
export function hasJustReleased(snapshot, actionName) {
  return Boolean(snapshot?.justReleased?.includes(actionName));
}
