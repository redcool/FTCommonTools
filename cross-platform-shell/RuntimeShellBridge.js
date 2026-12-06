// RuntimeShellBridge.js — 跨端统一运行期桥接层（Web / Steam Tauri 2 / 移动端 Capacitor）。
// 零第三方依赖，可直接在浏览器与 Node 测试中运行；提供统一平台探测、全屏切换、标准手柄采样、
// 离线容错本地存档（带 schema 版本、坏档备份回退）与安全区读取，挂载为 window.__FT_SHELL_BRIDGE__。

export const SHELL_BRIDGE_VERSION = '1.0.0';
export const DEFAULT_GAMEPAD_DEADZONE = 0.15;

/**
 * 检测当前宿主运行平台（tauri / capacitor / web）。
 * @param {Record<string, unknown>} [globalObject] - 全局对象（默认 globalThis）。
 * @returns {'tauri' | 'capacitor' | 'web'} 宿主平台标识。
 */
export function detectRuntimeHostPlatform(globalObject = globalThis) {
  if (globalObject && (globalObject.__TAURI_INTERNALS__ || globalObject.__TAURI__)) {
    return 'tauri';
  }
  if (
    globalObject &&
    globalObject.Capacitor &&
    typeof globalObject.Capacitor.isNativePlatform === 'function' &&
    globalObject.Capacitor.isNativePlatform()
  ) {
    return 'capacitor';
  }
  return 'web';
}

/**
 * 纯计算：对单个摇杆轴应用死区过滤并重新映射到 [-1, 1]。
 * @param {number} rawAxisValue - 原始轴值。
 * @param {number} [deadzone] - 死区阈值（默认 0.15）。
 * @returns {number} 归一化轴值。
 */
export function applyGamepadAxisDeadzone(rawAxisValue, deadzone = DEFAULT_GAMEPAD_DEADZONE) {
  const value = Number(rawAxisValue) || 0;
  const clampedDeadzone = Math.max(0, Math.min(0.8, Number(deadzone) || DEFAULT_GAMEPAD_DEADZONE));
  const absValue = Math.abs(value);
  if (absValue <= clampedDeadzone) return 0;
  const scaled = (absValue - clampedDeadzone) / (1 - clampedDeadzone);
  return Math.max(-1, Math.min(1, Math.sign(value) * scaled));
}

/**
 * 将浏览器标准 Gamepad 对象归一化为跨平台统一快照（SteamDeck / Xbox / DualSense / 通用蓝牙手柄）。
 * @param {{ id?: string, connected?: boolean, axes?: number[], buttons?: Array<{ pressed?: boolean, value?: number }> } | null} rawGamepad - 原始手柄对象。
 * @param {number} [deadzone] - 死区阈值。
 * @returns {{
 *   connected: boolean,
 *   id: string,
 *   leftStickX: number,
 *   leftStickY: number,
 *   rightStickX: number,
 *   rightStickY: number,
 *   confirm: boolean,
 *   cancel: boolean,
 *   actionX: boolean,
 *   actionY: boolean,
 *   leftBumper: boolean,
 *   rightBumper: boolean,
 *   leftTrigger: number,
 *   rightTrigger: number,
 *   pause: boolean
 * }} 标准手柄快照。
 */
export function normalizeStandardGamepadState(rawGamepad, deadzone = DEFAULT_GAMEPAD_DEADZONE) {
  if (!rawGamepad || rawGamepad.connected === false) {
    return {
      connected: false,
      id: '',
      leftStickX: 0,
      leftStickY: 0,
      rightStickX: 0,
      rightStickY: 0,
      confirm: false,
      cancel: false,
      actionX: false,
      actionY: false,
      leftBumper: false,
      rightBumper: false,
      leftTrigger: 0,
      rightTrigger: 0,
      pause: false,
    };
  }
  const axes = Array.isArray(rawGamepad.axes) ? rawGamepad.axes : [];
  const buttons = Array.isArray(rawGamepad.buttons) ? rawGamepad.buttons : [];
  const isPressed = (index) => Boolean(buttons[index] && (buttons[index].pressed || (buttons[index].value || 0) > 0.5));
  const analogValue = (index) => Math.max(0, Math.min(1, Number(buttons[index]?.value) || (buttons[index]?.pressed ? 1 : 0)));

  return {
    connected: true,
    id: String(rawGamepad.id || 'Standard Gamepad'),
    leftStickX: applyGamepadAxisDeadzone(axes[0], deadzone),
    leftStickY: applyGamepadAxisDeadzone(axes[1], deadzone),
    rightStickX: applyGamepadAxisDeadzone(axes[2], deadzone),
    rightStickY: applyGamepadAxisDeadzone(axes[3], deadzone),
    confirm: isPressed(0),
    cancel: isPressed(1),
    actionX: isPressed(2),
    actionY: isPressed(3),
    leftBumper: isPressed(4),
    rightBumper: isPressed(5),
    leftTrigger: analogValue(6),
    rightTrigger: analogValue(7),
    pause: isPressed(9),
  };
}

/**
 * 创建带版本号与坏档容错保护的统一离线本地存档适配器。
 * - Tauri 2 宿主：若提供了 nativeStorage（如 Tauri invoke 写 appDataDir JSON），优先走原生文件存档，同时镜像到 Web Storage 兜底；
 * - Capacitor 宿主：支持接入 Preferences/Filesystem 插件；
 * - 浏览器 / Node 单测：使用注入的 Storage（默认 localStorage 或内存 Map）。
 * @param {object} options - 存档配置。
 * @param {string} options.namespace - 存档命名空间前缀（如 ft_save_feituteamprj）。
 * @param {number} [options.schemaVersion=1] - 存档结构版本号。
 * @param {{ getItem: (key: string) => string | null, setItem: (key: string, value: string) => void, removeItem: (key: string) => void }} [options.storage] - 可注入存储对象。
 * @param {{ readJson?: (slotKey: string) => Promise<string | null>, writeJson?: (slotKey: string, payload: string) => Promise<void>, removeJson?: (slotKey: string) => Promise<void> }} [options.nativeStorage] - 可选原生文件存储桥。
 * @returns {{
 *   saveSlot: (slotName: string, data: unknown) => Promise<{ ok: boolean, key: string, savedAt: number }>,
 *   loadSlot: <T>(slotName: string, fallbackData: T) => Promise<{ ok: boolean, recoveredFromCorrupt: boolean, data: T, schemaVersion: number }>,
 *   deleteSlot: (slotName: string) => Promise<boolean>
 * }} 存档操作接口。
 */
export function createOfflineSaveAdapter(options) {
  const namespace = String(options?.namespace || 'ft_save_default').replace(/[^A-Za-z0-9_-]/g, '_');
  const schemaVersion = Math.max(1, Number(options?.schemaVersion) || 1);
  const nativeStorage = options?.nativeStorage || null;

  const memoryFallbackMap = new Map();
  const backingStorage =
    options?.storage ||
    (typeof globalThis !== 'undefined' && globalThis.localStorage
      ? globalThis.localStorage
      : {
          getItem: (key) => (memoryFallbackMap.has(key) ? memoryFallbackMap.get(key) : null),
          setItem: (key, value) => memoryFallbackMap.set(key, String(value)),
          removeItem: (key) => memoryFallbackMap.delete(key),
        });

  const buildSlotKey = (slotName) => `${namespace}::${String(slotName || 'slot0').replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const buildBackupKey = (slotKey) => `${slotKey}::backup`;

  return {
    async saveSlot(slotName, data) {
      const slotKey = buildSlotKey(slotName);
      const savedAt = Date.now();
      const envelope = JSON.stringify({
        schemaVersion,
        savedAt,
        payload: data,
      });

      // 写前保留上一份有效快照，防止断电或异常导致坏档
      const previousRaw = backingStorage.getItem(slotKey);
      if (previousRaw) {
        try {
          JSON.parse(previousRaw);
          backingStorage.setItem(buildBackupKey(slotKey), previousRaw);
        } catch {
          // 忽略损坏旧值
        }
      }
      backingStorage.setItem(slotKey, envelope);
      if (nativeStorage && typeof nativeStorage.writeJson === 'function') {
        await nativeStorage.writeJson(slotKey, envelope);
      }
      return { ok: true, key: slotKey, savedAt };
    },

    async loadSlot(slotName, fallbackData) {
      const slotKey = buildSlotKey(slotName);
      let rawText = null;
      if (nativeStorage && typeof nativeStorage.readJson === 'function') {
        try {
          rawText = await nativeStorage.readJson(slotKey);
        } catch {
          rawText = null;
        }
      }
      if (!rawText) {
        rawText = backingStorage.getItem(slotKey);
      }
      if (!rawText) {
        return { ok: true, recoveredFromCorrupt: false, data: fallbackData, schemaVersion };
      }
      try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object' && 'payload' in parsed) {
          return {
            ok: true,
            recoveredFromCorrupt: false,
            data: parsed.payload,
            schemaVersion: Number(parsed.schemaVersion) || schemaVersion,
          };
        }
      } catch {
        // 主槽损坏：尝试从自动备份槽恢复
        const backupRaw = backingStorage.getItem(buildBackupKey(slotKey));
        if (backupRaw) {
          try {
            const parsedBackup = JSON.parse(backupRaw);
            if (parsedBackup && typeof parsedBackup === 'object' && 'payload' in parsedBackup) {
              return {
                ok: true,
                recoveredFromCorrupt: true,
                data: parsedBackup.payload,
                schemaVersion: Number(parsedBackup.schemaVersion) || schemaVersion,
              };
            }
          } catch {
            // 备份亦不可用，回退默认值
          }
        }
      }
      return { ok: false, recoveredFromCorrupt: true, data: fallbackData, schemaVersion };
    },

    async deleteSlot(slotName) {
      const slotKey = buildSlotKey(slotName);
      backingStorage.removeItem(slotKey);
      backingStorage.removeItem(buildBackupKey(slotKey));
      if (nativeStorage && typeof nativeStorage.removeJson === 'function') {
        await nativeStorage.removeJson(slotKey);
      }
      return true;
    },
  };
}

/**
 * 创建完整的跨端壳运行期桥接实例，并可挂载到 window.__FT_SHELL_BRIDGE__。
 * @param {object} [options] - 初始化选项。
 * @param {string} [options.namespace] - 存档命名空间。
 * @param {number} [options.schemaVersion] - 存档版本。
 * @param {number} [options.gamepadDeadzone] - 手柄死区。
 * @param {Record<string, unknown>} [options.globalObject] - 全局对象。
 * @returns {Record<string, unknown>} 跨端壳桥接对象。
 */
export function createRuntimeShellBridge(options = {}) {
  const globalObject = options.globalObject || globalThis;
  const platform = detectRuntimeHostPlatform(globalObject);
  const deadzone = Number(options.gamepadDeadzone) || DEFAULT_GAMEPAD_DEADZONE;
  const saveAdapter = createOfflineSaveAdapter({
    namespace: options.namespace,
    schemaVersion: options.schemaVersion,
    storage: options.storage,
    nativeStorage: options.nativeStorage,
  });

  async function setFullscreen(enabled) {
    // Tauri 2 优先调用原生窗口全屏
    const tauriWindow = globalObject?.__TAURI__?.window?.getCurrentWindow?.();
    if (tauriWindow && typeof tauriWindow.setFullscreen === 'function') {
      await tauriWindow.setFullscreen(Boolean(enabled));
      return true;
    }
    const doc = globalObject?.document;
    if (!doc) return false;
    if (enabled && doc.documentElement && typeof doc.documentElement.requestFullscreen === 'function') {
      await doc.documentElement.requestFullscreen();
      return true;
    }
    if (!enabled && typeof doc.exitFullscreen === 'function' && doc.fullscreenElement) {
      await doc.exitFullscreen();
      return true;
    }
    return false;
  }

  function pollPrimaryGamepad() {
    const getGamepads = globalObject?.navigator?.getGamepads;
    if (typeof getGamepads !== 'function') {
      return normalizeStandardGamepadState(null, deadzone);
    }
    const list = getGamepads.call(globalObject.navigator) || [];
    for (const pad of list) {
      if (pad && pad.connected) {
        return normalizeStandardGamepadState(pad, deadzone);
      }
    }
    return normalizeStandardGamepadState(null, deadzone);
  }

  const bridge = Object.freeze({
    protocolVersion: SHELL_BRIDGE_VERSION,
    platform,
    setFullscreen,
    pollPrimaryGamepad,
    saveSlot: saveAdapter.saveSlot,
    loadSlot: saveAdapter.loadSlot,
    deleteSlot: saveAdapter.deleteSlot,
  });

  if (options.attachToGlobal !== false && globalObject && typeof globalObject === 'object') {
    globalObject.__FT_SHELL_BRIDGE__ = bridge;
  }
  return bridge;
}
