// input-actions 的单元测试。只测纯计算部分，不碰 DOM 与 Gamepad API。
// 运行：node --test .\input-actions\ActionSnapshot.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_NAME,
  DEFAULT_KEYBOARD_BINDINGS,
  DEFAULT_GAMEPAD_BINDINGS,
  readKeyboardActions,
  readGamepadActions,
} from './ActionBindings.js';
import {
  createEmptyActionValues,
  mergeActionValues,
  resolveActionSnapshot,
  hasJustPressed,
  hasJustReleased,
} from './ActionSnapshot.js';

test('键盘：W 与方向键都能加速，A 与左方向键都是左打方向', () => {
  const withW = readKeyboardActions({ pressedCodes: ['KeyW', 'KeyA'] });
  assert.equal(withW[ACTION_NAME.accelerate], 1);
  assert.equal(withW[ACTION_NAME.steer], -1);

  const withArrows = readKeyboardActions({ pressedCodes: ['ArrowUp', 'ArrowRight'] });
  assert.equal(withArrows[ACTION_NAME.accelerate], 1);
  assert.equal(withArrows[ACTION_NAME.steer], 1);
});

test('键盘：左右同时按住时方向归零', () => {
  const actions = readKeyboardActions({ pressedCodes: ['KeyA', 'KeyD'] });
  assert.equal(actions[ACTION_NAME.steer], 0);
});

test('键盘：空格是漂移，E 是道具', () => {
  const actions = readKeyboardActions({ pressedCodes: ['Space', 'KeyE'] });
  assert.equal(actions[ACTION_NAME.drift], true);
  assert.equal(actions[ACTION_NAME.item], true);
});

test('手柄：扳机是模拟量，加速与刹车取最大值', () => {
  const actions = readGamepadActions({
    axisValues: [0.4],
    buttonValues: [0, 0, 0, 0, 0, 0, 0.25, 0.9],
  });
  assert.equal(actions[ACTION_NAME.accelerate], 0.9);
  assert.equal(actions[ACTION_NAME.brake], 0.25);
  assert.equal(actions[ACTION_NAME.steer], 0.4);
});

test('手柄：按钮超过半程才算按下', () => {
  const belowHalf = readGamepadActions({ axisValues: [], buttonValues: [0, 0, 0, 0, 0, 0.4] });
  assert.equal(belowHalf[ACTION_NAME.drift], false);

  const aboveHalf = readGamepadActions({ axisValues: [], buttonValues: [0, 0, 0, 0, 0, 0.7] });
  assert.equal(aboveHalf[ACTION_NAME.drift], true);
});

test('合并：布尔取或，模拟取绝对值更大者，并做范围钳制', () => {
  const merged = mergeActionValues([
    { [ACTION_NAME.drift]: true, [ACTION_NAME.steer]: -0.3, [ACTION_NAME.accelerate]: 0.4 },
    { [ACTION_NAME.steer]: 0.8, [ACTION_NAME.accelerate]: 0.2 },
  ]);
  assert.equal(merged[ACTION_NAME.drift], true);
  assert.equal(merged[ACTION_NAME.steer], 0.8);
  assert.equal(merged[ACTION_NAME.accelerate], 0.4);

  const clamped = mergeActionValues([{ [ACTION_NAME.steer]: 3, [ACTION_NAME.brake]: -5 }]);
  assert.equal(clamped[ACTION_NAME.steer], 1);
  assert.equal(clamped[ACTION_NAME.brake], 0);
});

test('边缘检测：本帧新按下与抬起各只出现一次', () => {
  const first = resolveActionSnapshot(createEmptyActionValues(), {
    [ACTION_NAME.drift]: true,
    [ACTION_NAME.steer]: 1,
  });
  assert.ok(hasJustPressed(first, ACTION_NAME.drift));
  assert.ok(hasJustPressed(first, ACTION_NAME.steer));
  assert.equal(first.justReleased.length, 0);

  const second = resolveActionSnapshot(first.values, {
    [ACTION_NAME.drift]: true,
    [ACTION_NAME.steer]: 0,
  });
  assert.equal(hasJustPressed(second, ACTION_NAME.drift), false);
  assert.ok(hasJustReleased(second, ACTION_NAME.steer));
});

test('边缘检测：模拟动作按阈值判定，低于阈值不算按下', () => {
  const snapshot = resolveActionSnapshot(null, {
    [ACTION_NAME.accelerate]: 0.3,
    [ACTION_NAME.brake]: 0.8,
  }, { analogThreshold: 0.5 });
  assert.equal(snapshot.isHeld(ACTION_NAME.accelerate), false);
  assert.equal(snapshot.isHeld(ACTION_NAME.brake), true);
  assert.deepEqual(snapshot.justPressed, [ACTION_NAME.brake]);
});

test('绑定表可替换：自定义键位立即生效', () => {
  const customBindings = { ...DEFAULT_KEYBOARD_BINDINGS, drift: ['KeyQ'] };
  assert.equal(readKeyboardActions({ pressedCodes: ['KeyQ'] }, customBindings)[ACTION_NAME.drift], true);
  assert.equal(readKeyboardActions({ pressedCodes: ['Space'] }, customBindings)[ACTION_NAME.drift], false);
});

test('手柄绑定表可替换：改轴序号后读到不同轴', () => {
  const customBindings = { ...DEFAULT_GAMEPAD_BINDINGS, steerAxisIndex: 2 };
  const actions = readGamepadActions({ axisValues: [0.9, 0, -0.6], buttonValues: [] }, customBindings);
  assert.equal(actions[ACTION_NAME.steer], -0.6);
});
