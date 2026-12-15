// InputMappingContextStack.js — L0 严格单向 6 层输入上下文优先级栈、同键冲突校验与零 GC 触屏注入（<= 290L）。
// 落实圆桌 M-20261215-ANIM-INPUT-DOCS 条款 #1 / #2 / #3：
//   UI_MODAL(300) > RPG_TACTICAL_BATTLE(250) > OPTICS_SCOPE(220) > MECH_PILOT(200) > CAMERA_DRAG_OVERLAY(150) > ON_FOOT_COMBAT(100)

import { createInputModifierPipeline } from './InputModifierPipeline.js';
import { createInputTriggerProcessor, evaluateChordsAndConsume } from './InputTriggerProcessor.js';

export const INPUT_CONTEXT_PRIORITY = Object.freeze({
  UI_MODAL: 300,
  RPG_TACTICAL_BATTLE: 250,
  OPTICS_SCOPE: 220,
  MECH_PILOT: 200,
  CAMERA_DRAG_OVERLAY: 150,
  ON_FOOT_COMBAT: 100,
});

/** 构建圆桌 M-20261215-ANIM-INPUT-DOCS 拍板固化的 6 层标准废土输入上下文预设。 */
export function createDefaultWastelandInputContexts() {
  return [
    {
      id: 'UI_MODAL', priority: INPUT_CONTEXT_PRIORITY.UI_MODAL, blockLowerContexts: true,
      bindings: { Confirm: ['Enter', 'GamepadSouth'], Cancel: ['Escape', 'GamepadEast'] },
      chords: [], consumeKeys: [],
    },
    {
      id: 'RPG_TACTICAL_BATTLE', priority: INPUT_CONTEXT_PRIORITY.RPG_TACTICAL_BATTLE, blockLowerContexts: true,
      bindings: {
        CameraOrbitDrag: ['MouseRight'],
        AmmoSlot1: ['Digit1'], AmmoSlot2: ['Digit2'], AmmoSlot3: ['Digit3'], AmmoSlot4: ['Digit4'], AmmoSlot5: ['Digit5'],
        ToggleTopDown: ['KeyV'], Cancel: ['Escape', 'GamepadEast'], Confirm: ['Enter', 'GamepadSouth'],
      },
      chords: [], consumeKeys: ['MouseRight'],
    },
    {
      id: 'OPTICS_SCOPE', priority: INPUT_CONTEXT_PRIORITY.OPTICS_SCOPE, blockLowerContexts: false,
      bindings: { OpticsZoomCycle: ['KeyZ'] }, chords: [], consumeKeys: ['KeyZ'],
    },
    {
      id: 'MECH_PILOT', priority: INPUT_CONTEXT_PRIORITY.MECH_PILOT, blockLowerContexts: false,
      bindings: { ShoulderCannonLeft: ['Mouse4', 'GamepadLT'], ShoulderCannonRight: ['Mouse5', 'GamepadRT'] },
      chords: [
        { actionId: 'ShoulderCannonLeft', modifier: 'ShiftLeft', key: 'MouseLeft' },
        { actionId: 'ShoulderCannonRight', modifier: 'ShiftLeft', key: 'MouseRight' },
      ],
      consumeKeys: ['GamepadRT'],
    },
    {
      id: 'CAMERA_DRAG_OVERLAY', priority: INPUT_CONTEXT_PRIORITY.CAMERA_DRAG_OVERLAY, blockLowerContexts: false,
      bindings: { CameraOrbitDrag: ['MouseRight'], SecondaryAction: ['KeyL'] },
      chords: [], consumeKeys: ['MouseRight'],
    },
    {
      id: 'ON_FOOT_COMBAT', priority: INPUT_CONTEXT_PRIORITY.ON_FOOT_COMBAT, blockLowerContexts: false,
      bindings: {
        MoveUp: ['KeyW'], MoveDown: ['KeyS'], MoveLeft: ['KeyA'], MoveRight: ['KeyD'],
        PrimaryAttack: ['KeyJ', 'MouseLeft', 'GamepadRB'],
        SecondaryAction: ['MouseRight', 'GamepadLB'],
        HeavyAttack: ['KeyK', 'GamepadRT'],
        DodgeOrSprint: ['Space', 'GamepadSouth'],
        Jump: ['KeyF', 'GamepadNorth'],
        LockOnOrRecenter: ['KeyQ', 'MouseMiddle', 'GamepadR3'],
        LockTargetNext: ['Tab'],
        Interact: ['KeyE', 'GamepadWest'],
        WeaponCyclePrev: ['Digit1', 'BracketLeft', 'GamepadDPadLeft'],
        WeaponCycleNext: ['Digit2', 'BracketRight', 'GamepadDPadRight'],
        ItemCyclePrev: ['ArrowUp', 'GamepadDPadUp'],
        ItemCycleNext: ['ArrowDown', 'GamepadDPadDown'],
        UseItem: ['KeyR', 'GamepadEast'],
      },
      chords: [{ actionId: 'HeavyAttack', modifier: 'ShiftLeft', key: 'MouseLeft' }],
      consumeKeys: [],
    },
  ];
}

/** 校验同一激活上下文栈内是否存在未声明消费分流的同物理键冲突（条款 #1 静态守门）。 */
export function validateActiveContextCollisions(activeContexts) {
  const sorted = [...(activeContexts || [])].sort((a, b) => (b.priority || 0) - (a.priority || 0));
  const claimedKeys = new Map();
  const consumedByHigher = new Set();
  const collisions = [];

  for (const ctx of sorted) {
    const localClaimed = new Map();
    for (const [actionId, keys] of Object.entries(ctx.bindings || {})) {
      for (const key of keys || []) {
        if (localClaimed.has(key) && localClaimed.get(key) !== actionId) {
          collisions.push({ key, firstContext: ctx.id, firstAction: localClaimed.get(key), secondContext: ctx.id, secondAction: actionId });
          continue;
        }
        localClaimed.set(key, actionId);
        if (consumedByHigher.has(key)) continue;
        if (claimedKeys.has(key)) {
          const prev = claimedKeys.get(key);
          if (prev.actionId !== actionId) {
            collisions.push({ key, firstContext: prev.contextId, firstAction: prev.actionId, secondContext: ctx.id, secondAction: actionId });
          }
        } else {
          claimedKeys.set(key, { contextId: ctx.id, actionId });
        }
      }
    }
    for (const key of ctx.consumeKeys || []) consumedByHigher.add(key);
    if (ctx.blockLowerContexts) break;
  }
  return { valid: collisions.length === 0, collisions };
}

/** 创建严格单向、零 GC 常驻快照的 6 层输入映射上下文栈实例。 */
export function createInputMappingContextStack(options = {}) {
  const modifierPipeline = createInputModifierPipeline(options.modifiers);
  const triggerProcessor = createInputTriggerProcessor(options.triggers);
  const contextMap = new Map();
  const activeContextIds = new Set(['ON_FOOT_COMBAT']);
  for (const ctx of options.contexts || createDefaultWastelandInputContexts()) contextMap.set(ctx.id, structuredClone(ctx));
  if (options.pointerLockMode === false) activeContextIds.add('CAMERA_DRAG_OVERLAY');

  const pressedSet = new Set();
  const chordActions = new Set();
  const chordConsumedKeys = new Set();
  const contextConsumedKeys = new Set();
  const rawActionFlags = Object.create(null);
  const virtualAxes = { Move: { x: 0, y: 0 }, Look: { x: 0, y: 0 } };
  const virtualButtons = Object.create(null);
  const moveOut = { x: 0, y: 0 };
  const lookStickOut = { x: 0, y: 0 };
  const mouseOut = { x: 0, y: 0 };
  const activeSortedScratch = [];

  const snapshot = {
    move: { x: 0, y: 0 }, look: { x: 0, y: 0 },
    activeDevice: 'keyboard_mouse', activeContextIds: [],
    dodgeRollTriggered: false, sprintActive: false,
    primaryAttack: triggerProcessor.primaryAttack,
    actions: Object.create(null),
    consumeBufferedAction: (actionId) => triggerProcessor.consumeBufferedAction(actionId),
    hasBufferedAction: (actionId) => triggerProcessor.hasBufferedAction(actionId),
  };

  for (const ctx of contextMap.values()) {
    for (const actionId of Object.keys(ctx.bindings || {})) {
      rawActionFlags[actionId] = false;
      snapshot.actions[actionId] = false;
    }
    for (const chord of ctx.chords || []) {
      rawActionFlags[chord.actionId] = false;
      snapshot.actions[chord.actionId] = false;
    }
  }

  function rebuildActiveSorted() {
    activeSortedScratch.length = 0;
    for (const id of activeContextIds) {
      const ctx = contextMap.get(id);
      if (ctx) activeSortedScratch.push(ctx);
    }
    activeSortedScratch.sort((a, b) => (b.priority || 0) - (a.priority || 0));
    snapshot.activeContextIds.length = 0;
    for (let i = 0; i < activeSortedScratch.length; i += 1) {
      snapshot.activeContextIds.push(activeSortedScratch[i].id);
      if (activeSortedScratch[i].blockLowerContexts) break;
    }
  }
  rebuildActiveSorted();

  function setContextActive(contextId, isActive) {
    if (!contextMap.has(contextId)) throw new Error(`未知的输入上下文 ID: ${contextId}`);
    if (isActive) activeContextIds.add(contextId);
    else activeContextIds.delete(contextId);
    rebuildActiveSorted();
  }

  function injectVirtualAxis(actionId, x, y) {
    const target = actionId === 'Look' ? virtualAxes.Look : virtualAxes.Move;
    target.x = Number.isFinite(Number(x)) ? Number(x) : 0;
    target.y = Number.isFinite(Number(y)) ? Number(y) : 0;
    if (target.x !== 0 || target.y !== 0) snapshot.activeDevice = 'touch';
  }

  function injectVirtualButton(actionId, pressed, value = 1) {
    const isPressed = Boolean(pressed) && (Number.isFinite(Number(value)) ? Number(value) > 0 : true);
    virtualButtons[actionId] = isPressed;
    if (isPressed) snapshot.activeDevice = 'touch';
  }

  function resetAll() {
    pressedSet.clear();
    virtualAxes.Move.x = 0; virtualAxes.Move.y = 0;
    virtualAxes.Look.x = 0; virtualAxes.Look.y = 0;
    for (const k in virtualButtons) virtualButtons[k] = false;
    for (const k in rawActionFlags) rawActionFlags[k] = false;
    for (const k in snapshot.actions) snapshot.actions[k] = false;
    snapshot.move.x = 0; snapshot.move.y = 0; snapshot.look.x = 0; snapshot.look.y = 0;
    snapshot.dodgeRollTriggered = false; snapshot.sprintActive = false;
    triggerProcessor.resetAll();
  }

  function step(rawFrameInput = {}, dtSeconds = 0) {
    pressedSet.clear();
    if (rawFrameInput.pressedKeys) for (const k of rawFrameInput.pressedKeys) pressedSet.add(k);
    if (rawFrameInput.deviceHint) snapshot.activeDevice = rawFrameInput.deviceHint;
    else if (pressedSet.size > 0) snapshot.activeDevice = 'keyboard_mouse';

    for (const k in rawActionFlags) rawActionFlags[k] = false;
    contextConsumedKeys.clear();

    for (let i = 0; i < activeSortedScratch.length; i += 1) {
      const ctx = activeSortedScratch[i];
      evaluateChordsAndConsume(pressedSet, ctx.chords, chordActions, chordConsumedKeys);
      for (const act of chordActions) rawActionFlags[act] = true;
      for (const ck of chordConsumedKeys) contextConsumedKeys.add(ck);

      const bindings = ctx.bindings || {};
      for (const actionId in bindings) {
        const keys = bindings[actionId];
        for (let kIdx = 0; kIdx < keys.length; kIdx += 1) {
          const code = keys[kIdx];
          if (!contextConsumedKeys.has(code) && pressedSet.has(code)) { rawActionFlags[actionId] = true; break; }
        }
      }
      if (ctx.consumeKeys) for (let cIdx = 0; cIdx < ctx.consumeKeys.length; cIdx += 1) contextConsumedKeys.add(ctx.consumeKeys[cIdx]);
      if (ctx.blockLowerContexts) break;
    }

    const blockedByTop = activeSortedScratch.length > 0 && Boolean(activeSortedScratch[0].blockLowerContexts);
    const topBindings = blockedByTop ? activeSortedScratch[0].bindings || {} : null;
    for (const act in virtualButtons) {
      if (virtualButtons[act] && (!topBindings || Object.prototype.hasOwnProperty.call(topBindings, act))) rawActionFlags[act] = true;
    }

    const kbMoveX = (rawActionFlags.MoveRight ? 1 : 0) - (rawActionFlags.MoveLeft ? 1 : 0);
    const kbMoveY = (rawActionFlags.MoveUp ? 1 : 0) - (rawActionFlags.MoveDown ? 1 : 0);
    modifierPipeline.processMove(
      kbMoveX + (blockedByTop ? 0 : (Number(rawFrameInput.leftStickX) || 0) + virtualAxes.Move.x),
      kbMoveY + (blockedByTop ? 0 : (Number(rawFrameInput.leftStickY) || 0) + virtualAxes.Move.y),
      moveOut
    );
    snapshot.move.x = moveOut.x; snapshot.move.y = moveOut.y;

    modifierPipeline.processMouseDelta(rawFrameInput.mouseDx || 0, rawFrameInput.mouseDy || 0, mouseOut);
    modifierPipeline.processLookStick(
      (Number(rawFrameInput.rightStickX) || 0) + virtualAxes.Look.x,
      (Number(rawFrameInput.rightStickY) || 0) + virtualAxes.Look.y,
      lookStickOut
    );
    snapshot.look.x = mouseOut.x + lookStickOut.x; snapshot.look.y = mouseOut.y + lookStickOut.y;

    triggerProcessor.step(rawActionFlags, dtSeconds);
    snapshot.dodgeRollTriggered = triggerProcessor.dodgeHold.tapTriggered;
    snapshot.sprintActive = triggerProcessor.dodgeHold.holdActive;
    for (const k in rawActionFlags) snapshot.actions[k] = Boolean(rawActionFlags[k]);
    return snapshot;
  }

  return {
    snapshot, triggerProcessor, modifierPipeline, step, resetAll, handleWindowBlur: resetAll,
    setContextActive,
    setPointerLockMode(isPointerLock) { setContextActive('CAMERA_DRAG_OVERLAY', !isPointerLock); },
    injectVirtualAxis, injectVirtualButton,
    validateCurrentStack() { return validateActiveContextCollisions(activeSortedScratch); },
    exportBindingsJson() {
      const payload = {};
      for (const [id, ctx] of contextMap.entries()) payload[id] = { bindings: ctx.bindings, chords: ctx.chords };
      return JSON.stringify(payload, null, 2);
    },
    importBindingsJson(jsonText) {
      const parsed = JSON.parse(String(jsonText || '{}'));
      for (const [id, patch] of Object.entries(parsed)) {
        const ctx = contextMap.get(id);
        if (!ctx || !patch || typeof patch !== 'object') continue;
        if (patch.bindings && typeof patch.bindings === 'object') ctx.bindings = structuredClone(patch.bindings);
        if (Array.isArray(patch.chords)) ctx.chords = structuredClone(patch.chords);
      }
      rebuildActiveSorted();
      return validateActiveContextCollisions(activeSortedScratch);
    },
  };
}
