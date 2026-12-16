// InputAssistProfile.js — L0 设备分层辅助策略与单主钮触屏纯数学手势状态机（<= 260L，零 DOM，零跨模块引用，零 GC）。
// 落实圆桌 M-20261216-TOUCH-SINGLE-BTN 条款 #1 / #2 / #3 / #5 / #7。

export const TABLET_MIN_SHORT_EDGE_PX = 600;
export const TOUCH_LAYOUT_MODE = Object.freeze({
  PORTRAIT_SINGLE_BTN: 'portrait_single_btn',
  LANDSCAPE_DUAL: 'landscape_dual',
  TABLET_DUAL_HAND: 'tablet_dual_hand',
});
export const ASSIST_KEYS = Object.freeze([
  'smartContextAction', 'autoGuardOnIdle', 'touchAutoCameraFollow', 'aimFrictionAndMagnetism', 'inputForgivenessScale',
]);
export const DEFAULT_ASSIST_BY_DEVICE = Object.freeze({
  touch: Object.freeze({ smartContextAction: true, autoGuardOnIdle: true, touchAutoCameraFollow: true, aimFrictionAndMagnetism: true, inputForgivenessScale: 1.2 }),
  keyboard_mouse: Object.freeze({ smartContextAction: false, autoGuardOnIdle: false, touchAutoCameraFollow: false, aimFrictionAndMagnetism: false, inputForgivenessScale: 1.0 }),
  gamepad: Object.freeze({ smartContextAction: false, autoGuardOnIdle: false, touchAutoCameraFollow: false, aimFrictionAndMagnetism: false, inputForgivenessScale: 1.0 }),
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

/** 创建零 GC 设备分层辅助策略实例（支持每项独立用户覆盖与 JSON 存档往返）。 */
export function createInputAssistProfile(options = {}) {
  const overrides = Object.create(null);
  let lastDevice = options.initialDevice || 'keyboard_mouse';
  let lastW = Math.max(1, finiteOr(options.viewportWidth, 1280));
  let lastH = Math.max(1, finiteOr(options.viewportHeight, 720));
  const resolved = {
    smartContextAction: false, autoGuardOnIdle: false, touchAutoCameraFollow: false,
    aimFrictionAndMagnetism: false, inputForgivenessScale: 1.0,
    layoutMode: resolveTouchLayoutMode(lastW, lastH), activeDevice: lastDevice,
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

  function applyOverride(key, val) { overrides[key] = key === 'inputForgivenessScale' ? clampScale(val) : Boolean(val); }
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
    for (const [k, v] of Object.entries(options.overrides)) if (ASSIST_KEYS.includes(k)) applyOverride(k, v);
  }
  resolveForDevice(lastDevice, lastW, lastH);

  return {
    resolved, resolveForDevice, setAssistOverride, clearAssistOverride,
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

const newSlot = () => ({ active: false, id: -1, startX: 0, startY: 0, lastX: 0, lastY: 0, startSec: 0, heldSec: 0, dragging: false, outerHoldSec: 0 });
const clearSlot = (s) => { s.active = false; s.id = -1; s.heldSec = 0; s.dragging = false; s.outerHoldSec = 0; };
const initSlot = (s, id, x, y, t) => { s.active = true; s.id = id; s.startX = s.lastX = x; s.startY = s.lastY = y; s.startSec = t; s.heldSec = 0; s.dragging = false; s.outerHoldSec = 0; };

/** 创建固定槽零 GC 单主钮触屏多指纯数学手势状态机（无灰区 [0,220ms) Tap / >=220ms Charge / 主钮与底缘快划翻滚）。 */
export function createTouchSingleButtonGestureEngine(options = {}) {
  const tapMaxSec = Math.max(0.05, finiteOr(options.tapMaxSec, 0.22));
  const fullChargeSec = Math.max(tapMaxSec + 0.05, finiteOr(options.fullChargeSec, 1.1));
  const dragMovePx = Math.max(4, finiteOr(options.dragMoveThresholdPx, 14));
  const moveRadiusPx = Math.max(dragMovePx + 8, finiteOr(options.moveMaxRadiusPx, 64));
  const sprintRatio = Math.max(0.5, Math.min(1, finiteOr(options.sprintRadiusRatio, 0.85)));
  const sprintHoldSec = Math.max(0.05, finiteOr(options.sprintHoldSec, 0.30));
  const mainFlickDistPx = Math.max(20, finiteOr(options.mainButtonFlickDistPx, 42));
  const mainFlickSpeed = Math.max(200, finiteOr(options.mainButtonFlickSpeedPxPerSec, 720));
  const mainFlickMaxSec = Math.max(0.05, finiteOr(options.mainButtonFlickMaxSec, 0.14));
  const stripFlickDistPx = Math.max(16, finiteOr(options.bottomStripFlickDistPx, 36));
  const stripFlickSpeed = Math.max(200, finiteOr(options.bottomStripFlickSpeedPxPerSec, 650));
  const stripFlickMaxSec = Math.max(0.05, finiteOr(options.bottomStripFlickMaxSec, 0.16));
  const camDragPx = Math.max(4, finiteOr(options.cameraDragThresholdPx, 16));
  const camTapMaxSec = Math.max(0.05, finiteOr(options.cameraTapMaxSec, 0.24));
  let layoutMode = options.layoutMode || resolveTouchLayoutMode(options.viewportWidth ?? 390, options.viewportHeight ?? 844);
  let mainState = 'idle'; let clockSec = 0;
  const mainSlot = newSlot(); const stickSlot = newSlot(); const camSlot = newSlot(); const stripSlot = newSlot();
  let pendTap = false; let pendChargeRel = false; let pendDodge = false; let pendWorldTap = false; let pendCamTakeover = false;
  let pendDodgeX = 0; let pendDodgeY = 0; let pendWorldX = 0; let pendWorldY = 0; let pendLookDx = 0; let pendLookDy = 0;
  const out = {
    layoutMode, mainState: 'idle', moveX: 0, moveY: 0, sprintActive: false, lookDeltaX: 0, lookDeltaY: 0, cameraTakeover: false,
    mainPrimaryDown: false, mainTapTriggered: false, mainCharging: false, mainChargeRatio: 0, mainChargeReleased: false,
    mainThumbOffsetX: 0, mainThumbOffsetY: 0, dodgeRollTriggered: false, dodgeDirX: 0, dodgeDirY: 0,
    worldTapTriggered: false, worldTapX: 0, worldTapY: 0,
  };
  function triggerDodge(dx, dy) { const l = Math.hypot(dx, dy) || 1; pendDodge = true; pendDodgeX = dx / l; pendDodgeY = -dy / l; }
  function writeMove(dx, dy, writeThumb) {
    const dist = Math.hypot(dx, dy); const ratio = dist > 1e-6 ? Math.min(1, dist / moveRadiusPx) : 0; const inv = dist > 1e-6 ? ratio / dist : 0;
    out.moveX = dx * inv; out.moveY = -dy * inv;
    out.mainThumbOffsetX = writeThumb ? dx * inv * moveRadiusPx : 0; out.mainThumbOffsetY = writeThumb ? dy * inv * moveRadiusPx : 0;
  }
  function releaseMainSlot() {
    clearSlot(mainSlot); mainState = 'idle'; out.mainPrimaryDown = out.mainCharging = false; out.mainChargeRatio = out.mainThumbOffsetX = out.mainThumbOffsetY = 0;
    if (!stickSlot.active) { out.moveX = out.moveY = 0; out.sprintActive = false; }
  }

  function handlePointerDown(pointerId, zone, x, y, nowSec = clockSec) {
    const px = finiteOr(x, 0); const py = finiteOr(y, 0); const t = finiteOr(nowSec, clockSec);
    if (zone === 'main_button' && !mainSlot.active) {
      initSlot(mainSlot, pointerId, px, py, t);
      const isPortrait = layoutMode === TOUCH_LAYOUT_MODE.PORTRAIT_SINGLE_BTN;
      mainState = isPortrait ? 'pending' : 'immediate_attack';
      out.mainPrimaryDown = !isPortrait;
      return true;
    }
    const target = zone === 'left_stick' ? stickSlot : zone === 'camera_zone' ? camSlot : zone === 'dodge_strip' ? stripSlot : null;
    if (!target || target.active) return false;
    initSlot(target, pointerId, px, py, t);
    return true;
  }

  function handlePointerMove(pointerId, x, y, nowSec = clockSec) {
    const px = finiteOr(x, 0); const py = finiteOr(y, 0); const t = finiteOr(nowSec, clockSec);
    if (mainSlot.active && mainSlot.id === pointerId) {
      mainSlot.lastX = px; mainSlot.lastY = py;
      if (layoutMode !== TOUCH_LAYOUT_MODE.PORTRAIT_SINGLE_BTN) return;
      const dx = px - mainSlot.startX; const dy = py - mainSlot.startY;
      const dist = Math.hypot(dx, dy); const dt = Math.max(1e-4, t - mainSlot.startSec);
      if ((mainState === 'pending' || mainState === 'move_drag') && dist >= mainFlickDistPx && (dist / dt >= mainFlickSpeed || dt <= mainFlickMaxSec)) {
        mainState = 'flick_dodge'; out.moveX = out.moveY = out.mainThumbOffsetX = out.mainThumbOffsetY = 0; out.sprintActive = false;
        triggerDodge(dx, dy); return;
      }
      if (mainState === 'pending' && dist >= dragMovePx) mainState = 'move_drag';
      if (mainState === 'move_drag') writeMove(dx, dy, true);
      return;
    }
    if (stickSlot.active && stickSlot.id === pointerId) { stickSlot.lastX = px; stickSlot.lastY = py; writeMove(px - stickSlot.startX, py - stickSlot.startY, false); return; }
    if (camSlot.active && camSlot.id === pointerId) {
      const dx = px - camSlot.lastX; const dy = py - camSlot.lastY;
      camSlot.lastX = px; camSlot.lastY = py;
      if (!camSlot.dragging && Math.hypot(px - camSlot.startX, py - camSlot.startY) >= camDragPx) camSlot.dragging = true;
      if (camSlot.dragging) { pendLookDx += dx; pendLookDy += dy; pendCamTakeover = true; }
      return;
    }
    if (stripSlot.active && stripSlot.id === pointerId && !stripSlot.dragging) {
      stripSlot.lastX = px; stripSlot.lastY = py;
      const dx = px - stripSlot.startX; const dy = py - stripSlot.startY;
      const dist = Math.hypot(dx, dy); const dt = Math.max(1e-4, t - stripSlot.startSec);
      if (dist >= stripFlickDistPx && (dist / dt >= stripFlickSpeed || dt <= stripFlickMaxSec)) { stripSlot.dragging = true; triggerDodge(dx, dy); }
    }
  }

  function handlePointerUp(pointerId, x, y, nowSec = clockSec) {
    handlePointerMove(pointerId, x, y, nowSec);
    const px = finiteOr(x, 0); const py = finiteOr(y, 0); const t = finiteOr(nowSec, clockSec);
    if (mainSlot.active && mainSlot.id === pointerId) {
      const elapsed = Math.max(mainSlot.heldSec, Math.max(0, t - mainSlot.startSec));
      if (layoutMode === TOUCH_LAYOUT_MODE.PORTRAIT_SINGLE_BTN) {
        if (mainState === 'pending' && Math.hypot(px - mainSlot.startX, py - mainSlot.startY) < dragMovePx) {
          if (elapsed < tapMaxSec) pendTap = true; else pendChargeRel = true;
        } else if (mainState === 'charge') pendChargeRel = true;
      }
      releaseMainSlot(); return;
    }
    if (stickSlot.active && stickSlot.id === pointerId) { clearSlot(stickSlot); out.moveX = out.moveY = 0; out.sprintActive = false; return; }
    if (camSlot.active && camSlot.id === pointerId) {
      const elapsed = Math.max(camSlot.heldSec, Math.max(0, t - camSlot.startSec));
      if (!camSlot.dragging && Math.hypot(px - camSlot.startX, py - camSlot.startY) < camDragPx && elapsed < camTapMaxSec) {
        pendWorldTap = true; pendWorldX = px; pendWorldY = py;
      }
      clearSlot(camSlot); return;
    }
    if (stripSlot.active && stripSlot.id === pointerId) clearSlot(stripSlot);
  }

  function handlePointerCancel(pointerId) {
    if (mainSlot.active && mainSlot.id === pointerId) releaseMainSlot();
    if (stickSlot.active && stickSlot.id === pointerId) { clearSlot(stickSlot); out.moveX = out.moveY = 0; out.sprintActive = false; }
    if (camSlot.active && camSlot.id === pointerId) clearSlot(camSlot);
    if (stripSlot.active && stripSlot.id === pointerId) clearSlot(stripSlot);
  }

  function resetAll() {
    clearSlot(mainSlot); clearSlot(stickSlot); clearSlot(camSlot); clearSlot(stripSlot);
    mainState = 'idle'; pendTap = pendChargeRel = pendDodge = pendWorldTap = pendCamTakeover = false;
    pendLookDx = pendLookDy = pendDodgeX = pendDodgeY = pendWorldX = pendWorldY = 0;
    out.mainState = 'idle'; out.moveX = out.moveY = out.lookDeltaX = out.lookDeltaY = 0;
    out.sprintActive = out.cameraTakeover = out.mainPrimaryDown = out.mainTapTriggered = out.mainCharging = out.mainChargeReleased = false;
    out.mainChargeRatio = out.mainThumbOffsetX = out.mainThumbOffsetY = out.dodgeDirX = out.dodgeDirY = out.worldTapX = out.worldTapY = 0;
    out.dodgeRollTriggered = out.worldTapTriggered = false;
  }

  function step(dtSeconds = 0, nowSec) {
    const dt = Math.max(0, finiteOr(dtSeconds, 0));
    clockSec = Number.isFinite(Number(nowSec)) ? Number(nowSec) : clockSec + dt;
    if (mainSlot.active) {
      mainSlot.heldSec += dt;
      if (layoutMode === TOUCH_LAYOUT_MODE.PORTRAIT_SINGLE_BTN && mainState === 'pending' && mainSlot.heldSec >= tapMaxSec) mainState = 'charge';
      if (mainState === 'charge') {
        out.mainCharging = true;
        const r = (mainSlot.heldSec - tapMaxSec) / Math.max(0.05, fullChargeSec - tapMaxSec);
        out.mainChargeRatio = r >= 1 ? 1 : r <= 0 ? 0 : r;
      } else if (mainState === 'move_drag') {
        mainSlot.outerHoldSec = Math.hypot(out.moveX, out.moveY) >= sprintRatio ? mainSlot.outerHoldSec + dt : 0;
        out.sprintActive = mainSlot.outerHoldSec >= sprintHoldSec;
      }
    }
    if (stickSlot.active) {
      stickSlot.heldSec += dt;
      stickSlot.outerHoldSec = Math.hypot(out.moveX, out.moveY) >= sprintRatio ? stickSlot.outerHoldSec + dt : 0;
      out.sprintActive = stickSlot.outerHoldSec >= sprintHoldSec;
    }
    if (camSlot.active) camSlot.heldSec += dt;
    if (stripSlot.active) stripSlot.heldSec += dt;

    out.layoutMode = layoutMode; out.mainState = mainState;
    out.mainTapTriggered = pendTap; out.mainChargeReleased = pendChargeRel;
    out.dodgeRollTriggered = pendDodge; out.dodgeDirX = pendDodge ? pendDodgeX : 0; out.dodgeDirY = pendDodge ? pendDodgeY : 0;
    out.worldTapTriggered = pendWorldTap; out.worldTapX = pendWorldTap ? pendWorldX : 0; out.worldTapY = pendWorldTap ? pendWorldY : 0;
    out.lookDeltaX = pendLookDx; out.lookDeltaY = pendLookDy; out.cameraTakeover = pendCamTakeover;
    pendTap = pendChargeRel = pendDodge = pendWorldTap = pendCamTakeover = false;
    pendLookDx = pendLookDy = 0;
    return out;
  }

  return {
    output: out,
    setLayoutMode(mode) { layoutMode = mode; out.layoutMode = mode; },
    setViewportSize(w, h) { layoutMode = resolveTouchLayoutMode(w, h); out.layoutMode = layoutMode; return layoutMode; },
    handlePointerDown, handlePointerMove, handlePointerUp, handlePointerCancel, step, resetAll,
  };
}
