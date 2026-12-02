// 键盘输入源。职责单一：维护当前按下的按键码集合。
// 只收集原始状态，不做动作换算——换算在纯计算的 ActionBindings 里。
export function createKeyboardInputSource(options = {}) {
  const target = options.target ?? window;
  const pressedCodes = new Set();

  const handleKeyDown = event => {
    pressedCodes.add(event.code);
  };
  const handleKeyUp = event => {
    pressedCodes.delete(event.code);
  };
  // 失焦时必须清空，否则切回来会残留按住状态。
  const handleBlur = () => pressedCodes.clear();

  target.addEventListener('keydown', handleKeyDown);
  target.addEventListener('keyup', handleKeyUp);
  target.addEventListener('blur', handleBlur);

  return {
    readRawInput() {
      return { pressedCodes };
    },
    clear() {
      pressedCodes.clear();
    },
    dispose() {
      target.removeEventListener('keydown', handleKeyDown);
      target.removeEventListener('keyup', handleKeyUp);
      target.removeEventListener('blur', handleBlur);
      pressedCodes.clear();
    },
  };
}
