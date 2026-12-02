// 手柄输入源。职责单一：读取第一个已连接手柄的轴与按钮数值。
// Gamepad API 是轮询式的，所以这里只提供读取方法，由编排器每帧调用。
export function createGamepadInputSource(options = {}) {
  const navigatorSource = options.navigatorSource ?? navigator;
  const preferredIndex = Number.isInteger(options.preferredIndex) ? options.preferredIndex : null;

  function listGamepads() {
    if (typeof navigatorSource?.getGamepads !== 'function') return [];
    return Array.from(navigatorSource.getGamepads()).filter(Boolean);
  }

  return {
    isAvailable() {
      return typeof navigatorSource?.getGamepads === 'function';
    },

    readRawInput() {
      const gamepads = listGamepads();
      if (gamepads.length === 0) return null;

      // 指定了序号就优先用它，否则取第一个已连接手柄。
      const gamepad = (preferredIndex !== null
        ? gamepads.find(candidate => candidate.index === preferredIndex)
        : gamepads[0]) ?? gamepads[0];

      return {
        axisValues: Array.from(gamepad.axes ?? []),
        buttonValues: (gamepad.buttons ?? []).map(button => (
          typeof button === 'number' ? button : (button?.value ?? 0)
        )),
      };
    },
  };
}
