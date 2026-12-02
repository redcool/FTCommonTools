// 输入动作编排器。职责单一：每帧汇总各输入源，产出一份动作快照。
// 这是模块里唯一做组装的地方；纯计算仍留在 ActionBindings 与 ActionSnapshot。
//
// 与 floating-joystick 的关系：本模块不 import 它，而是接受调用方注入的模拟轴来源。
// 这样两个模块互不依赖，由游戏做组装根。
import { readKeyboardActions, readGamepadActions } from './ActionBindings.js';
import { mergeActionValues, resolveActionSnapshot, createEmptyActionValues } from './ActionSnapshot.js';
import { createKeyboardInputSource } from './KeyboardInputSource.js';
import { createGamepadInputSource } from './GamepadInputSource.js';

/**
 * @param {object} [options]
 * @param {object} [options.keyboardSource] 自定义键盘源，不传则自动创建
 * @param {object} [options.gamepadSource]  自定义手柄源，不传则自动创建
 * @param {Array<() => ({ steer?: number, accelerate?: number, brake?: number })>} [options.analogSources]
 *        外部模拟轴来源，例如把 floating-joystick 的 horizontal / magnitude 换算后注入
 * @param {number} [options.analogThreshold] 模拟动作判定为按下的阈值，默认 0.5
 * @param {boolean} [options.enableKeyboard] 是否启用键盘，默认启用
 * @param {boolean} [options.enableGamepad] 是否启用手柄，默认启用
 */
export function createInputActionResolver(options = {}) {
  const keyboardSource = options.enableKeyboard === false
    ? null
    : (options.keyboardSource ?? createKeyboardInputSource());
  const gamepadSource = options.enableGamepad === false
    ? null
    : (options.gamepadSource ?? createGamepadInputSource());
  const analogSources = Array.isArray(options.analogSources) ? options.analogSources : [];
  const analogThreshold = Number.isFinite(Number(options.analogThreshold))
    ? Number(options.analogThreshold)
    : 0.5;

  let previousValues = createEmptyActionValues();
  let lastSnapshot = resolveActionSnapshot(null, createEmptyActionValues(), { analogThreshold });

  return {
    /** 每帧调用一次，返回动作快照。 */
    sample() {
      const sources = [];

      if (keyboardSource) sources.push(readKeyboardActions(keyboardSource.readRawInput()));
      if (gamepadSource) {
        const rawGamepad = gamepadSource.readRawInput();
        if (rawGamepad) sources.push(readGamepadActions(rawGamepad));
      }
      // 外部模拟源（触控摇杆等）按同样形状并入。
      for (const readAnalogSource of analogSources) {
        const analogValues = readAnalogSource?.();
        if (analogValues) sources.push(analogValues);
      }

      const currentValues = mergeActionValues(sources);
      lastSnapshot = resolveActionSnapshot(previousValues, currentValues, { analogThreshold });
      previousValues = currentValues;
      return lastSnapshot;
    },

    /** 取上一帧快照，不重新采样。 */
    getLastSnapshot() {
      return lastSnapshot;
    },

    /** 清空按住状态，用于暂停、切场景等场景。 */
    clear() {
      keyboardSource?.clear();
      previousValues = createEmptyActionValues();
      lastSnapshot = resolveActionSnapshot(null, previousValues, { analogThreshold });
    },

    dispose() {
      keyboardSource?.dispose();
    },
  };
}
