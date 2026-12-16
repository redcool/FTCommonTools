// TouchGestureEngine.js — L0 固定槽零 GC 单主钮触屏多指纯数学手势状态机（<= 260L，零 DOM，零跨模块引用）。
// 落实 DESIGN-ENG-INPUT-SYSTEM-001 v1.1 + v1.2：
//   1. 竖屏无灰区 [0,220ms) Tap / >=220ms Charge / >=14px 推杆冲刺 / 主钮与周围底缘快划任意方向翻滚；
//   2. 横屏 & Pad 保留 0ms 轻攻起手；
//   3. 上区 3D 视口：>=16px 相机 0ms 接管、<16px & <200ms 短按点选(tapPick/worldTap)、<16px & >=200ms 摁住远怪直射(holdTargetFire)；
//   4. 主钮点击输出零 GC mainButtonTapScreenPos 供 L2/L3 非战斗态射线穿透底层物体交互。

import { TOUCH_LAYOUT_MODE, resolveTouchLayoutMode } from './InputAssistProfile.js';

const finiteOr = (v, fb) => { const n = Number(v); return Number.isFinite(n) ? n : fb; };
const newSlot = () => ({
  active: false, id: -1, startX: 0, startY: 0, lastX: 0, lastY: 0,
  startSec: 0, heldSec: 0, dragging: false, holdingFire: false, outerHoldSec: 0,
});
const clearSlot = (s) => { s.active = false; s.id = -1; s.heldSec = 0; s.dragging = false; s.holdingFire = false; s.outerHoldSec = 0; };
const initSlot = (s, id, x, y, t) => {
  s.active = true; s.id = id; s.startX = s.lastX = x; s.startY = s.lastY = y;
  s.startSec = t; s.heldSec = 0; s.dragging = false; s.holdingFire = false; s.outerHoldSec = 0;
};

/** 创建固定槽零 GC 单主钮触屏多指纯数学手势状态机。 */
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
  const holdTargetFireSec = Math.max(0.08, finiteOr(options.holdTargetFireSec, 0.20));

  let layoutMode = options.layoutMode || resolveTouchLayoutMode(options.viewportWidth ?? 390, options.viewportHeight ?? 844);
  let mainState = 'idle';
  let clockSec = 0;
  const mainSlot = newSlot(); const stickSlot = newSlot(); const camSlot = newSlot(); const stripSlot = newSlot();
  let pendTap = false; let pendChargeRel = false; let pendDodge = false; let pendWorldTap = false; let pendCamTakeover = false;
  let pendMainTapPos = false; let pendMainTapX = 0; let pendMainTapY = 0;
  let pendDodgeX = 0; let pendDodgeY = 0; let pendWorldX = 0; let pendWorldY = 0; let pendLookDx = 0; let pendLookDy = 0;

  const out = {
    layoutMode, mainState: 'idle', moveX: 0, moveY: 0, sprintActive: false,
    lookDeltaX: 0, lookDeltaY: 0, cameraTakeover: false,
    mainPrimaryDown: false, mainTapTriggered: false, mainCharging: false, mainChargeRatio: 0, mainChargeReleased: false,
    mainThumbOffsetX: 0, mainThumbOffsetY: 0,
    mainButtonTapPosValid: false, mainButtonTapScreenPos: { x: 0, y: 0 },
    dodgeRollTriggered: false, dodgeDirX: 0, dodgeDirY: 0,
    worldTapTriggered: false, worldTapX: 0, worldTapY: 0,
    tapPickTriggered: false, tapPickX: 0, tapPickY: 0,
    holdTargetFire: false, holdTargetFireX: 0, holdTargetFireY: 0,
  };

  function triggerDodge(dx, dy) { const l = Math.hypot(dx, dy) || 1; pendDodge = true; pendDodgeX = dx / l; pendDodgeY = -dy / l; }
  function writeMove(dx, dy, writeThumb) {
    const dist = Math.hypot(dx, dy);
    const ratio = dist > 1e-6 ? Math.min(1, dist / moveRadiusPx) : 0;
    const inv = dist > 1e-6 ? ratio / dist : 0;
    out.moveX = dx * inv; out.moveY = -dy * inv;
    out.mainThumbOffsetX = writeThumb ? dx * inv * moveRadiusPx : 0;
    out.mainThumbOffsetY = writeThumb ? dy * inv * moveRadiusPx : 0;
  }
  function releaseMainSlot() {
    clearSlot(mainSlot); mainState = 'idle'; out.mainPrimaryDown = out.mainCharging = false;
    out.mainChargeRatio = out.mainThumbOffsetX = out.mainThumbOffsetY = 0;
    if (!stickSlot.active) { out.moveX = out.moveY = 0; out.sprintActive = false; }
  }

  function handlePointerDown(pointerId, zone, x, y, nowSec = clockSec) {
    const px = finiteOr(x, 0); const py = finiteOr(y, 0); const t = finiteOr(nowSec, clockSec);
    if (zone === 'main_button' && !mainSlot.active) {
      initSlot(mainSlot, pointerId, px, py, t);
      const isPortrait = layoutMode === TOUCH_LAYOUT_MODE.PORTRAIT_SINGLE_BTN;
      mainState = isPortrait ? 'pending' : 'immediate_attack';
      out.mainPrimaryDown = !isPortrait;
      if (!isPortrait) { pendMainTapPos = true; pendMainTapX = px; pendMainTapY = py; }
      return true;
    }
    const target = zone === 'left_stick' ? stickSlot
      : zone === 'camera_zone' ? camSlot
        : (zone === 'dodge_strip' || zone === 'around_main') ? stripSlot : null;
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
    if (stickSlot.active && stickSlot.id === pointerId) {
      stickSlot.lastX = px; stickSlot.lastY = py;
      writeMove(px - stickSlot.startX, py - stickSlot.startY, false); return;
    }
    if (camSlot.active && camSlot.id === pointerId) {
      const dx = px - camSlot.lastX; const dy = py - camSlot.lastY;
      camSlot.lastX = px; camSlot.lastY = py;
      if (!camSlot.dragging && !camSlot.holdingFire && Math.hypot(px - camSlot.startX, py - camSlot.startY) >= camDragPx) camSlot.dragging = true;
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
          if (elapsed < tapMaxSec) { pendTap = true; pendMainTapPos = true; pendMainTapX = px; pendMainTapY = py; }
          else pendChargeRel = true;
        } else if (mainState === 'charge') pendChargeRel = true;
      }
      releaseMainSlot(); return;
    }
    if (stickSlot.active && stickSlot.id === pointerId) { clearSlot(stickSlot); out.moveX = out.moveY = 0; out.sprintActive = false; return; }
    if (camSlot.active && camSlot.id === pointerId) {
      const elapsed = Math.max(camSlot.heldSec, Math.max(0, t - camSlot.startSec));
      if (!camSlot.dragging && !camSlot.holdingFire && Math.hypot(px - camSlot.startX, py - camSlot.startY) < camDragPx && elapsed < holdTargetFireSec) {
        pendWorldTap = true; pendWorldX = px; pendWorldY = py;
      }
      clearSlot(camSlot); out.holdTargetFire = false; return;
    }
    if (stripSlot.active && stripSlot.id === pointerId) clearSlot(stripSlot);
  }

  function handlePointerCancel(pointerId) {
    if (mainSlot.active && mainSlot.id === pointerId) releaseMainSlot();
    if (stickSlot.active && stickSlot.id === pointerId) { clearSlot(stickSlot); out.moveX = out.moveY = 0; out.sprintActive = false; }
    if (camSlot.active && camSlot.id === pointerId) { clearSlot(camSlot); out.holdTargetFire = false; }
    if (stripSlot.active && stripSlot.id === pointerId) clearSlot(stripSlot);
  }

  function resetAll() {
    clearSlot(mainSlot); clearSlot(stickSlot); clearSlot(camSlot); clearSlot(stripSlot);
    mainState = 'idle'; pendTap = pendChargeRel = pendDodge = pendWorldTap = pendCamTakeover = pendMainTapPos = false;
    pendLookDx = pendLookDy = pendDodgeX = pendDodgeY = pendWorldX = pendWorldY = pendMainTapX = pendMainTapY = 0;
    out.mainState = 'idle'; out.moveX = out.moveY = out.lookDeltaX = out.lookDeltaY = 0;
    out.sprintActive = out.cameraTakeover = out.mainPrimaryDown = out.mainTapTriggered = out.mainCharging = out.mainChargeReleased = false;
    out.mainChargeRatio = out.mainThumbOffsetX = out.mainThumbOffsetY = out.dodgeDirX = out.dodgeDirY = 0;
    out.mainButtonTapPosValid = false; out.mainButtonTapScreenPos.x = out.mainButtonTapScreenPos.y = 0;
    out.dodgeRollTriggered = out.worldTapTriggered = out.tapPickTriggered = out.holdTargetFire = false;
    out.worldTapX = out.worldTapY = out.tapPickX = out.tapPickY = out.holdTargetFireX = out.holdTargetFireY = 0;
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
    if (camSlot.active) {
      camSlot.heldSec += dt;
      if (!camSlot.dragging && camSlot.heldSec >= holdTargetFireSec && Math.hypot(camSlot.lastX - camSlot.startX, camSlot.lastY - camSlot.startY) < camDragPx) {
        camSlot.holdingFire = true;
      }
      out.holdTargetFire = camSlot.holdingFire;
      out.holdTargetFireX = camSlot.holdingFire ? camSlot.lastX : 0;
      out.holdTargetFireY = camSlot.holdingFire ? camSlot.lastY : 0;
    } else {
      out.holdTargetFire = false; out.holdTargetFireX = 0; out.holdTargetFireY = 0;
    }
    if (stripSlot.active) stripSlot.heldSec += dt;

    out.layoutMode = layoutMode; out.mainState = mainState;
    out.mainTapTriggered = pendTap; out.mainChargeReleased = pendChargeRel;
    out.mainButtonTapPosValid = pendMainTapPos;
    out.mainButtonTapScreenPos.x = pendMainTapPos ? pendMainTapX : 0;
    out.mainButtonTapScreenPos.y = pendMainTapPos ? pendMainTapY : 0;
    out.dodgeRollTriggered = pendDodge; out.dodgeDirX = pendDodge ? pendDodgeX : 0; out.dodgeDirY = pendDodge ? pendDodgeY : 0;
    out.worldTapTriggered = out.tapPickTriggered = pendWorldTap;
    out.worldTapX = out.tapPickX = pendWorldTap ? pendWorldX : 0;
    out.worldTapY = out.tapPickY = pendWorldTap ? pendWorldY : 0;
    out.lookDeltaX = pendLookDx; out.lookDeltaY = pendLookDy; out.cameraTakeover = pendCamTakeover;
    pendTap = pendChargeRel = pendDodge = pendWorldTap = pendCamTakeover = pendMainTapPos = false;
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
