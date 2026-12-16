// InputTriggerProcessor.js — L0 零 DOM 零 GC 触发器状态机与 0.18s 动作缓冲环（<= 280L）。
// 落实圆桌 M-20261215-ANIM-INPUT-DOCS 条款 #2：
//   1. Tap / Hold 同键分离（Space / South：<=0.22s 松手触发 DodgeRoll，>=0.22s 进入 Sprint，松手不补翻滚）；
//   2. PressImmediateWithChargeUpgrade（按下 0ms 立即置位 lightAttackTriggered=true，安全前摇窗 <=0.22s
//      内持续按住无缝升级 charging=true 蓄力态并连续输出 chargeRatio，支持 allowChargeUpgrade=false）；
//   3. 并行独立重击键 HeavyAttack 与 Chord 组合键单帧消费拦截；
//   4. 固定槽 0.18s 零 GC 动作缓冲队列（consumeBufferedAction 精确消费一次，超时自动失效）。

export const DEFAULT_TAP_HOLD_THRESHOLD_SEC = 0.22;
export const DEFAULT_CHARGE_UPGRADE_SEC = 0.22;
export const DEFAULT_FULL_CHARGE_SEC = 1.1;
export const DEFAULT_INPUT_BUFFER_SEC = 0.18;
export const DEFAULT_ITEM_CYCLE_HOLD_SEC = 0.35;
export const DEFAULT_ITEM_DOUBLE_TAP_SEC = 0.28;

const DEFAULT_BUFFER_ACTIONS = Object.freeze([
  'DodgeRoll', 'PrimaryAttack', 'HeavyAttack', 'Jump', 'UseItem', 'ItemCycleNext', 'Interact', 'ShoulderCannonLeft', 'ShoulderCannonRight',
]);

const DEFAULT_EDGE_ACTIONS = Object.freeze([
  'HeavyAttack', 'SecondaryAction', 'Jump', 'UseItem', 'Interact', 'LockOnOrRecenter',
  'WeaponCycleLeft', 'WeaponCycleRight', 'WeaponCyclePrev', 'WeaponCycleNext',
  'ItemCyclePrev', 'ItemCycleNext', 'AimZoomIn', 'AimZoomOut',
  'ShoulderCannonLeft', 'ShoulderCannonRight', 'LockTargetNext', 'OpticsZoomCycle', 'Cancel', 'Confirm',
]);

/** 评估 Chord 组合键并将被高优组合键吃掉的主物理键写入 consumedKeys（复用 Set 零 GC）。 */
export function evaluateChordsAndConsume(pressedKeys, chordDefs, outTriggeredActions, outConsumedKeys) {
  outTriggeredActions.clear();
  outConsumedKeys.clear();
  if (!pressedKeys || pressedKeys.size === 0 || !Array.isArray(chordDefs)) return;
  for (let i = 0; i < chordDefs.length; i += 1) {
    const def = chordDefs[i];
    if (pressedKeys.has(def.modifier) && pressedKeys.has(def.key)) {
      outTriggeredActions.add(def.actionId);
      outConsumedKeys.add(def.key);
    }
  }
}

/** 创建零 GC 触发器处理器实例（全常驻固定槽，1000 帧步进零堆分配）。 */
export function createInputTriggerProcessor(options = {}) {
  const tapHoldThresholdSec = Math.max(0.05, Number(options.tapHoldThresholdSec ?? DEFAULT_TAP_HOLD_THRESHOLD_SEC));
  const chargeUpgradeSec = Math.max(0.05, Number(options.chargeUpgradeSec ?? DEFAULT_CHARGE_UPGRADE_SEC));
  const fullChargeSec = Math.max(chargeUpgradeSec + 0.05, Number(options.fullChargeSec ?? DEFAULT_FULL_CHARGE_SEC));
  const itemCycleHoldSec = Math.max(0.10, Number(options.itemCycleHoldSec ?? DEFAULT_ITEM_CYCLE_HOLD_SEC));
  const itemDoubleTapSec = Math.max(0.10, Number(options.itemDoubleTapSec ?? DEFAULT_ITEM_DOUBLE_TAP_SEC));
  const enableDoubleTapItemCycle = Boolean(options.enableDoubleTapItemCycle);
  let allowChargeUpgrade = options.allowChargeUpgrade !== false;
  const baseBufferWindowSec = Math.max(0.02, Number(options.bufferWindowSec ?? DEFAULT_INPUT_BUFFER_SEC));
  let forgivenessScale = Math.max(0.5, Math.min(2.0, Number.isFinite(Number(options.inputForgivenessScale)) ? Number(options.inputForgivenessScale) : 1.0));
  let discreteDodgeWasDown = false;
  let discreteUseItemWasDown = false;
  let elapsedTimeSec = 0;

  const dodgeHold = { wasDown: false, heldSec: 0, holdTriggered: false, tapTriggered: false, holdActive: false };
  const itemHold = { wasDown: false, heldSec: 0, holdTriggered: false, useItemTriggered: false, cycleNextTriggered: false, lastTapReleaseSec: -10 };
  const primaryAttack = {
    wasDown: false, heldSec: 0, pressedThisFrame: false, lightAttackTriggered: false,
    charging: false, chargeStartedThisFrame: false, chargeReleasedThisFrame: false,
    chargeRatio: 0, lastReleasedChargeRatio: 0,
  };

  const edgeStates = new Map();
  for (let i = 0; i < DEFAULT_EDGE_ACTIONS.length; i += 1) {
    edgeStates.set(DEFAULT_EDGE_ACTIONS[i], { wasDown: false, active: false, pressedThisFrame: false, releasedThisFrame: false });
  }
  const bufferSlots = new Map();
  const initBufs = Array.isArray(options.bufferedActionIds) ? options.bufferedActionIds : DEFAULT_BUFFER_ACTIONS;
  for (let i = 0; i < initBufs.length; i += 1) {
    bufferSlots.set(initBufs[i], { active: false, expiresAtSec: -1 });
  }

  function bufferAction(actionId, customTtlSec) {
    let slot = bufferSlots.get(actionId);
    if (!slot) {
      slot = { active: false, expiresAtSec: -1 };
      bufferSlots.set(actionId, slot);
    }
    const ttl = Number.isFinite(Number(customTtlSec)) && Number(customTtlSec) > 0
      ? Number(customTtlSec)
      : baseBufferWindowSec * forgivenessScale;
    slot.active = true;
    slot.expiresAtSec = elapsedTimeSec + ttl;
  }

  function hasBufferedAction(actionId) {
    const slot = bufferSlots.get(actionId);
    if (!slot || !slot.active) return false;
    if (elapsedTimeSec > slot.expiresAtSec) { slot.active = false; return false; }
    return true;
  }

  function consumeBufferedAction(actionId) {
    const slot = bufferSlots.get(actionId);
    if (!slot || !slot.active) return false;
    if (elapsedTimeSec > slot.expiresAtSec) { slot.active = false; return false; }
    slot.active = false;
    slot.expiresAtSec = -1;
    return true;
  }

  function stepTapHold(isDown, dtSec) {
    dodgeHold.tapTriggered = false;
    if (isDown) {
      if (!dodgeHold.wasDown) { dodgeHold.heldSec = 0; dodgeHold.holdTriggered = false; }
      else dodgeHold.heldSec += dtSec;
      if (dodgeHold.heldSec >= tapHoldThresholdSec) { dodgeHold.holdTriggered = true; dodgeHold.holdActive = true; }
      else dodgeHold.holdActive = false;
    } else {
      if (dodgeHold.wasDown && !dodgeHold.holdTriggered && dodgeHold.heldSec <= tapHoldThresholdSec) {
        dodgeHold.tapTriggered = true;
        bufferAction('DodgeRoll');
      }
      dodgeHold.heldSec = 0;
      dodgeHold.holdTriggered = false;
      dodgeHold.holdActive = false;
    }
    dodgeHold.wasDown = isDown;
  }

  function stepPrimaryAttack(isDown, dtSec) {
    primaryAttack.pressedThisFrame = false;
    primaryAttack.lightAttackTriggered = false;
    primaryAttack.chargeStartedThisFrame = false;
    primaryAttack.chargeReleasedThisFrame = false;
    if (isDown) {
      if (!primaryAttack.wasDown) {
        // 条款 #2：按下 0ms 立即触发轻攻起手，彻底消除松手延迟
        primaryAttack.heldSec = 0;
        primaryAttack.pressedThisFrame = true;
        primaryAttack.lightAttackTriggered = true;
        primaryAttack.charging = false;
        primaryAttack.chargeRatio = 0;
        bufferAction('PrimaryAttack');
      } else {
        primaryAttack.heldSec += dtSec;
        if (allowChargeUpgrade && primaryAttack.heldSec >= chargeUpgradeSec) {
          if (!primaryAttack.charging) { primaryAttack.charging = true; primaryAttack.chargeStartedThisFrame = true; }
          const ratio = (primaryAttack.heldSec - chargeUpgradeSec) / Math.max(0.05, fullChargeSec - chargeUpgradeSec);
          primaryAttack.chargeRatio = ratio >= 1 ? 1 : ratio <= 0 ? 0 : ratio;
        }
      }
    } else {
      if (primaryAttack.wasDown && primaryAttack.charging) {
        primaryAttack.chargeReleasedThisFrame = true;
        primaryAttack.lastReleasedChargeRatio = primaryAttack.chargeRatio;
        bufferAction('HeavyAttack');
      }
      primaryAttack.heldSec = 0;
      primaryAttack.charging = false;
      primaryAttack.chargeRatio = 0;
    }
    primaryAttack.wasDown = isDown;
  }

  function stepUseItemOrCycle(isDown, dtSec) {
    itemHold.useItemTriggered = false;
    itemHold.cycleNextTriggered = false;
    if (isDown) {
      if (!itemHold.wasDown) { itemHold.heldSec = 0; itemHold.holdTriggered = false; }
      else itemHold.heldSec += dtSec;
      if (!itemHold.holdTriggered && itemHold.heldSec >= itemCycleHoldSec) {
        itemHold.holdTriggered = true;
        itemHold.cycleNextTriggered = true;
        bufferAction('ItemCycleNext');
      }
    } else if (itemHold.wasDown) {
      if (!itemHold.holdTriggered && itemHold.heldSec < itemCycleHoldSec) {
        if (enableDoubleTapItemCycle && (elapsedTimeSec - itemHold.lastTapReleaseSec) <= itemDoubleTapSec) {
          itemHold.cycleNextTriggered = true;
          itemHold.lastTapReleaseSec = -10;
          bufferAction('ItemCycleNext');
        } else {
          itemHold.useItemTriggered = true;
          itemHold.lastTapReleaseSec = elapsedTimeSec;
          bufferAction('UseItem');
        }
      }
      itemHold.heldSec = 0;
      itemHold.holdTriggered = false;
    }
    itemHold.wasDown = isDown;
  }

  function step(rawActions, dtSeconds) {
    const dt = Number.isFinite(Number(dtSeconds)) && Number(dtSeconds) > 0 ? Number(dtSeconds) : 0;
    elapsedTimeSec += dt;
    for (const slot of bufferSlots.values()) {
      if (slot.active && elapsedTimeSec > slot.expiresAtSec) slot.active = false;
    }
    stepTapHold(Boolean(rawActions.DodgeOrSprint), dt);
    const discreteDodgeDown = Boolean(rawActions.DodgeRoll);
    if (discreteDodgeDown && !discreteDodgeWasDown) {
      dodgeHold.tapTriggered = true;
      bufferAction('DodgeRoll');
    }
    discreteDodgeWasDown = discreteDodgeDown;
    stepUseItemOrCycle(Boolean(rawActions.UseItemOrCycle), dt);
    const discreteUseItemDown = Boolean(rawActions.UseItem);
    if (discreteUseItemDown && !discreteUseItemWasDown) {
      itemHold.useItemTriggered = true;
      bufferAction('UseItem');
    }
    discreteUseItemWasDown = discreteUseItemDown;
    stepPrimaryAttack(Boolean(rawActions.PrimaryAttack), dt);
    for (let i = 0; i < DEFAULT_EDGE_ACTIONS.length; i += 1) {
      const name = DEFAULT_EDGE_ACTIONS[i];
      const isDown = Boolean(rawActions[name]);
      const st = edgeStates.get(name);
      st.pressedThisFrame = isDown && !st.wasDown;
      st.releasedThisFrame = !isDown && st.wasDown;
      st.active = isDown;
      st.wasDown = isDown;
      if (st.pressedThisFrame && bufferSlots.has(name)) bufferAction(name);
    }
  }

  function resetAll() {
    dodgeHold.wasDown = false; dodgeHold.heldSec = 0; dodgeHold.holdTriggered = false;
    dodgeHold.tapTriggered = false; dodgeHold.holdActive = false;
    itemHold.wasDown = false; itemHold.heldSec = 0; itemHold.holdTriggered = false;
    itemHold.useItemTriggered = false; itemHold.cycleNextTriggered = false; itemHold.lastTapReleaseSec = -10;
    discreteDodgeWasDown = false;
    discreteUseItemWasDown = false;
    primaryAttack.wasDown = false; primaryAttack.heldSec = 0; primaryAttack.pressedThisFrame = false;
    primaryAttack.lightAttackTriggered = false; primaryAttack.charging = false;
    primaryAttack.chargeStartedThisFrame = false; primaryAttack.chargeReleasedThisFrame = false;
    primaryAttack.chargeRatio = 0; primaryAttack.lastReleasedChargeRatio = 0;
    for (const st of edgeStates.values()) {
      st.wasDown = false; st.active = false; st.pressedThisFrame = false; st.releasedThisFrame = false;
    }
    for (const slot of bufferSlots.values()) { slot.active = false; slot.expiresAtSec = -1; }
  }

  return {
    dodgeHold, itemHold, primaryAttack, edgeStates, step, resetAll,
    bufferAction, hasBufferedAction, consumeBufferedAction,
    setAllowChargeUpgrade(enabled) { allowChargeUpgrade = Boolean(enabled); },
    setInputForgivenessScale(scale) {
      const n = Number(scale);
      forgivenessScale = Number.isFinite(n) ? (n < 0.5 ? 0.5 : n > 2.0 ? 2.0 : n) : 1.0;
      return forgivenessScale;
    },
    getInputForgivenessScale() { return forgivenessScale; },
    getEffectiveBufferWindowSec() { return baseBufferWindowSec * forgivenessScale; },
    getEffectiveGuardCounterWindowSec(baseSec = 0.4) {
      const b = Number.isFinite(Number(baseSec)) && Number(baseSec) > 0 ? Number(baseSec) : 0.4;
      return b * forgivenessScale;
    },
    getElapsedTimeSec() { return elapsedTimeSec; },
  };
}
