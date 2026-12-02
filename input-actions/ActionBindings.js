// 动作绑定表与原始设备读数的纯换算。
// 职责单一：把键盘按键码、手柄按钮/摇杆状态，换算成统一的动作数值。
// 不碰 DOM、不碰 Gamepad API 实例，因此可以在 Node 里直接测试。

/** 动作名。同一概念只用这一个名字，游戏侧也按这套名字读。 */
export const ACTION_NAME = Object.freeze({
  accelerate: 'accelerate',
  brake: 'brake',
  steer: 'steer',
  drift: 'drift',
  item: 'item',
  lookBack: 'lookBack',
  pause: 'pause',
  mute: 'mute',
  confirm: 'confirm',
});

/** 键盘按键码到动作的绑定。同一动作允许多个键。 */
export const DEFAULT_KEYBOARD_BINDINGS = Object.freeze({
  accelerate: ['ArrowUp', 'KeyW'],
  brake: ['ArrowDown', 'KeyS'],
  steerLeft: ['ArrowLeft', 'KeyA'],
  steerRight: ['ArrowRight', 'KeyD'],
  drift: ['Space'],
  item: ['KeyE', 'ShiftLeft'],
  lookBack: ['KeyC'],
  pause: ['Escape', 'KeyP'],
  mute: ['KeyM'],
  confirm: ['Enter'],
});

/**
 * 手柄标准映射下的按钮与轴。
 * 按钮 0=A 1=B 2=X 3=Y 4=LB 5=RB 6=LT 7=RT 8=Back 9=Start。
 */
export const DEFAULT_GAMEPAD_BINDINGS = Object.freeze({
  accelerateButtons: [0, 7],
  brakeButtons: [1, 6],
  driftButtons: [5, 2],
  itemButtons: [4, 3],
  pauseButtons: [9],
  confirmButtons: [0],
  steerAxisIndex: 0,
});

const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));

/**
 * 键盘原始输入换算成动作。
 * @param {{ pressedCodes: Set<string> | string[] }} rawInput
 * @returns {object} 只包含被按下的动作；steer 为 -1 / 0 / 1
 */
export function readKeyboardActions(rawInput, bindings = DEFAULT_KEYBOARD_BINDINGS) {
  const pressedCodes = rawInput?.pressedCodes instanceof Set
    ? rawInput.pressedCodes
    : new Set(rawInput?.pressedCodes ?? []);
  const isPressed = actionKeys => actionKeys.some(code => pressedCodes.has(code));

  const steerLeft = isPressed(bindings.steerLeft);
  const steerRight = isPressed(bindings.steerRight);
  // 同时按住左右时互相抵消，避免出现无法预期的方向。
  const steer = steerLeft === steerRight ? 0 : (steerLeft ? -1 : 1);

  return {
    [ACTION_NAME.accelerate]: isPressed(bindings.accelerate) ? 1 : 0,
    [ACTION_NAME.brake]: isPressed(bindings.brake) ? 1 : 0,
    [ACTION_NAME.steer]: steer,
    [ACTION_NAME.drift]: isPressed(bindings.drift),
    [ACTION_NAME.item]: isPressed(bindings.item),
    [ACTION_NAME.lookBack]: isPressed(bindings.lookBack),
    [ACTION_NAME.pause]: isPressed(bindings.pause),
    [ACTION_NAME.mute]: isPressed(bindings.mute),
    [ACTION_NAME.confirm]: isPressed(bindings.confirm),
  };
}

/**
 * 手柄原始状态换算成动作。
 * @param {{ axisValues?: number[], buttonValues?: number[] }} rawInput
 * @returns {object} 与键盘同形状；加速与刹车取按钮与扳机中的较大值
 */
export function readGamepadActions(rawInput, bindings = DEFAULT_GAMEPAD_BINDINGS) {
  const axisValues = rawInput?.axisValues ?? [];
  const buttonValues = rawInput?.buttonValues ?? [];

  const readButtons = indexes => indexes.reduce(
    (maximum, index) => Math.max(maximum, Number(buttonValues[index]) || 0),
    0,
  );

  const rawSteer = Number(axisValues[bindings.steerAxisIndex]) || 0;

  return {
    [ACTION_NAME.accelerate]: clamp(readButtons(bindings.accelerateButtons), 0, 1),
    [ACTION_NAME.brake]: clamp(readButtons(bindings.brakeButtons), 0, 1),
    // 摇杆本身带死区，这里只做范围钳制。
    [ACTION_NAME.steer]: clamp(rawSteer, -1, 1),
    [ACTION_NAME.drift]: readButtons(bindings.driftButtons) > 0.5,
    [ACTION_NAME.item]: readButtons(bindings.itemButtons) > 0.5,
    [ACTION_NAME.lookBack]: false,
    [ACTION_NAME.pause]: readButtons(bindings.pauseButtons) > 0.5,
    [ACTION_NAME.mute]: false,
    [ACTION_NAME.confirm]: readButtons(bindings.confirmButtons) > 0.5,
  };
}
