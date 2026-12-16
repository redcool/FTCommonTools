// InputAssistProfile.js — L0 设备分层 6 项辅助策略纯数学契约（<= 180L，零 DOM，零跨模块引用，零 GC）。
// 落实 DESIGN-ENG-INPUT-SYSTEM-001 v1.2：新增第 6 项全平台可开关 autoJumpOnLedge（边缘自动跳跃与下落重击）。

export const TABLET_MIN_SHORT_EDGE_PX = 600;
export const TOUCH_LAYOUT_MODE = Object.freeze({
  PORTRAIT_SINGLE_BTN: 'portrait_single_btn',
  LANDSCAPE_DUAL: 'landscape_dual',
  TABLET_DUAL_HAND: 'tablet_dual_hand',
});

export const ASSIST_KEYS = Object.freeze([
  'smartContextAction',
  'autoGuardOnIdle',
  'autoJumpOnLedge',
  'touchAutoCameraFollow',
  'aimFrictionAndMagnetism',
  'inputForgivenessScale',
]);

export const DEFAULT_ASSIST_BY_DEVICE = Object.freeze({
  touch: Object.freeze({
    smartContextAction: true,
    autoGuardOnIdle: true,
    autoJumpOnLedge: true,
    touchAutoCameraFollow: true,
    aimFrictionAndMagnetism: true,
    inputForgivenessScale: 1.2,
  }),
  keyboard_mouse: Object.freeze({
    smartContextAction: false,
    autoGuardOnIdle: false,
    autoJumpOnLedge: false,
    touchAutoCameraFollow: false,
    aimFrictionAndMagnetism: false,
    inputForgivenessScale: 1.0,
  }),
  gamepad: Object.freeze({
    smartContextAction: false,
    autoGuardOnIdle: false,
    autoJumpOnLedge: false,
    touchAutoCameraFollow: false,
    aimFrictionAndMagnetism: false,
    inputForgivenessScale: 1.0,
  }),
});

const finiteOr = (v, fb) => { const n = Number(v); return Number.isFinite(n) ? n : fb; };
const clampScale = (v) => { const n = finiteOr(v, 1.0); return n < 0.5 ? 0.5 : n > 2.0 ? 2.0 : n; };

/** 纯视口最短边布局判定：min(w,h) >= 600 一律锁死 tablet_dual_hand（绝不更改 activeDevice）。 */
export function resolveTouchLayoutMode(viewportWidth, viewportHeight) {
  const w = Math.max(1, finiteOr(viewportWidth, 1280));
  const h = Math.max(1, finiteOr(viewportHeight, 720));
  if (Math.min(w, h) >= TABLET_MIN_SHORT_EDGE_PX) return TOUCH_LAYOUT_MODE.TABLET_DUAL_HAND;
  return h > w ? TOUCH_LAYOUT_MODE.PORTRAIT_SINGLE_BTN : TOUCH_LAYOUT_MODE.LANDSCAPE_DUAL;
}

/** 创建零 GC 设备分层 6 项辅助策略实例（支持每项独立用户覆盖与 JSON 存档往返）。 */
export function createInputAssistProfile(options = {}) {
  const overrides = Object.create(null);
  let lastDevice = options.initialDevice || 'keyboard_mouse';
  let lastW = Math.max(1, finiteOr(options.viewportWidth, 1280));
  let lastH = Math.max(1, finiteOr(options.viewportHeight, 720));
  const resolved = {
    smartContextAction: false,
    autoGuardOnIdle: false,
    autoJumpOnLedge: false,
    touchAutoCameraFollow: false,
    aimFrictionAndMagnetism: false,
    inputForgivenessScale: 1.0,
    layoutMode: resolveTouchLayoutMode(lastW, lastH),
    activeDevice: lastDevice,
  };

  function resolveForDevice(device = lastDevice, viewportW = lastW, viewportH = lastH) {
    lastDevice = device === 'touch' || device === 'gamepad' ? device : 'keyboard_mouse';
    if (Number.isFinite(Number(viewportW)) && Number(viewportW) > 0) lastW = Number(viewportW);
    if (Number.isFinite(Number(viewportH)) && Number(viewportH) > 0) lastH = Number(viewportH);
    const base = DEFAULT_ASSIST_BY_DEVICE[lastDevice];
    resolved.activeDevice = lastDevice;
    resolved.layoutMode = resolveTouchLayoutMode(lastW, lastH);
    for (let i = 0; i < ASSIST_KEYS.length; i += 1) {
      const k = ASSIST_KEYS[i];
      resolved[k] = overrides[k] !== undefined ? overrides[k] : base[k];
    }
    return resolved;
  }

  function applyOverride(key, val) {
    overrides[key] = key === 'inputForgivenessScale' ? clampScale(val) : Boolean(val);
  }

  function setAssistOverride(key, value) {
    if (!ASSIST_KEYS.includes(key)) throw new Error(`未知辅助配置项: ${key}`);
    applyOverride(key, value);
    return resolveForDevice(lastDevice, lastW, lastH);
  }

  function clearAssistOverride(key) {
    if (key === undefined || key === null) { for (const k in overrides) delete overrides[k]; }
    else if (ASSIST_KEYS.includes(key)) { delete overrides[key]; }
    return resolveForDevice(lastDevice, lastW, lastH);
  }

  if (options.overrides && typeof options.overrides === 'object') {
    for (const [k, v] of Object.entries(options.overrides)) {
      if (ASSIST_KEYS.includes(k)) applyOverride(k, v);
    }
  }
  resolveForDevice(lastDevice, lastW, lastH);

  return {
    resolved,
    resolveForDevice,
    setAssistOverride,
    clearAssistOverride,
    getOverrides() { return { ...overrides }; },
    exportAssistJson() { return JSON.stringify({ overrides: { ...overrides } }, null, 2); },
    importAssistJson(jsonText) {
      const parsed = JSON.parse(String(jsonText || '{}'));
      const src = parsed && typeof parsed.overrides === 'object' && parsed.overrides !== null ? parsed.overrides : parsed;
      clearAssistOverride();
      if (src && typeof src === 'object') {
        for (let i = 0; i < ASSIST_KEYS.length; i += 1) {
          const k = ASSIST_KEYS[i];
          if (Object.prototype.hasOwnProperty.call(src, k) && src[k] !== undefined && src[k] !== null) applyOverride(k, src[k]);
        }
      }
      return resolveForDevice(lastDevice, lastW, lastH);
    },
  };
}
