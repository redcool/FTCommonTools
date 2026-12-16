// UnifiedInputSystem.test.mjs — L0 input-actions 7 层上下文栈、0ms 轻攻/蓄力触发器、药品 <0.35s 弹起喝/>=0.35s 长按切、6 项辅助、TouchGestureEngine 拆块与单向防腐全量单测（TC-INP-01 ~ TC-INP-14）。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  INPUT_CONTEXT_PRIORITY,
  TOUCH_LAYOUT_MODE,
  applyRadialDeadzone,
  clampMouseDelta,
  normalizeMoveAxis2D,
  resolveTouchLayoutMode,
  createInputAssistProfile,
  createTouchSingleButtonGestureEngine,
  createDefaultWastelandInputContexts,
  validateActiveContextCollisions,
  createInputMappingContextStack,
} from './index.js';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

test('TC-INP-01: 单向数据流防腐审计（零渲染/动画/物理/编辑反向依赖、零 DOM 依赖、零跨模块 import）', () => {
  const files = ['InputModifierPipeline.js', 'InputTriggerProcessor.js', 'InputAssistProfile.js', 'TouchGestureEngine.js', 'InputMappingContextStack.js'];
  const forbiddenImportRe = /(?:animation|world|physics|rendering|editor|three|\.\.\/)/i;
  const domGlobalRe = /\b(?:window|document|navigator)\b/;
  for (const fn of files) {
    const src = fs.readFileSync(path.join(CURRENT_DIR, fn), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/[^\r\n]*/g, '$1');
    for (const m of src.matchAll(/^\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm)) {
      assert.equal(forbiddenImportRe.test(m[1]), false, `${fn} 禁止反向或跨模块导入: ${m[1]}`);
    }
    assert.equal(domGlobalRe.test(src), false, `${fn} L0 纯核心禁止引用 DOM 全局对象`);
  }
});

test('TC-INP-02: Space / South 同键 Tap vs Hold 精确分离（<=0.22s 翻滚，>=0.22s 冲刺且松手不补翻滚）', () => {
  const stack = createInputMappingContextStack({ pointerLockMode: true });
  // 短按 0.14s 松手 -> DodgeRoll 触发，Sprint=false
  let snap = stack.step({ pressedKeys: ['Space'] }, 0.016);
  assert.equal(snap.dodgeRollTriggered, false);
  assert.equal(snap.sprintActive, false);
  snap = stack.step({ pressedKeys: ['Space'] }, 0.124);
  assert.equal(snap.sprintActive, false);
  snap = stack.step({ pressedKeys: [] }, 0.016);
  assert.equal(snap.dodgeRollTriggered, true);
  assert.equal(snap.sprintActive, false);
  assert.equal(snap.hasBufferedAction('DodgeRoll'), true);

  // 长按 0.30s -> Sprint=true，松手不误触 DodgeRoll
  stack.resetAll();
  stack.step({ pressedKeys: ['Space'] }, 0.016);
  snap = stack.step({ pressedKeys: ['Space'] }, 0.284);
  assert.equal(snap.sprintActive, true);
  assert.equal(snap.dodgeRollTriggered, false);
  snap = stack.step({ pressedKeys: [] }, 0.016);
  assert.equal(snap.sprintActive, false);
  assert.equal(snap.dodgeRollTriggered, false);
});

test('TC-INP-03: 主攻 PressImmediateWithChargeUpgrade（按下 0ms 立即轻攻起手，长按无缝升级蓄力，支持 allowChargeUpgrade=false）', () => {
  const stack = createInputMappingContextStack({ pointerLockMode: true });
  // Frame 0 按下瞬间（0ms）：必须立刻 lightAttackTriggered=true，绝不等松手！
  let snap = stack.step({ pressedKeys: ['MouseLeft'] }, 0.016);
  assert.equal(snap.primaryAttack.pressedThisFrame, true);
  assert.equal(snap.primaryAttack.lightAttackTriggered, true);
  assert.equal(snap.primaryAttack.charging, false);

  // 持续按住至 0.60s（> 0.22s 前摇窗）：自动无缝升入蓄力并递增 chargeRatio
  snap = stack.step({ pressedKeys: ['MouseLeft'] }, 0.25);
  assert.equal(snap.primaryAttack.charging, true);
  assert.equal(snap.primaryAttack.chargeStartedThisFrame, true);
  const ratioEarly = snap.primaryAttack.chargeRatio;
  snap = stack.step({ pressedKeys: ['MouseLeft'] }, 0.35);
  assert.ok(snap.primaryAttack.chargeRatio > ratioEarly && snap.primaryAttack.chargeRatio <= 1);
  const ratioBeforeRelease = snap.primaryAttack.chargeRatio;

  // 松手触发蓄力释放重击
  snap = stack.step({ pressedKeys: [] }, 0.016);
  assert.equal(snap.primaryAttack.chargeReleasedThisFrame, true);
  assert.ok(Math.abs(snap.primaryAttack.lastReleasedChargeRatio - ratioBeforeRelease) < 1e-6);

  // 关闭 allowChargeUpgrade=false 时长按绝不进蓄力
  stack.triggerProcessor.setAllowChargeUpgrade(false);
  stack.step({ pressedKeys: ['MouseLeft'] }, 0.016);
  snap = stack.step({ pressedKeys: ['MouseLeft'] }, 0.5);
  assert.equal(snap.primaryAttack.charging, false);
});

test('TC-INP-04: 6 层上下文栈、PC drag/pointer_lock 分流、Chord 肩炮消费拦截、RPG_TACTICAL_BATTLE(250) 与同键冲突静态校验', () => {
  assert.equal(INPUT_CONTEXT_PRIORITY.UI_MODAL, 300);
  assert.equal(INPUT_CONTEXT_PRIORITY.RPG_TACTICAL_BATTLE, 250);
  assert.equal(INPUT_CONTEXT_PRIORITY.OPTICS_SCOPE, 220);
  assert.equal(INPUT_CONTEXT_PRIORITY.MECH_PILOT, 200);
  assert.equal(INPUT_CONTEXT_PRIORITY.CAMERA_DRAG_OVERLAY, 150);
  assert.equal(INPUT_CONTEXT_PRIORITY.ON_FOOT_COMBAT, 100);

  // 1. 默认 7 层预设在 pointer_lock 与 drag 模式下均 0 冲突
  const stack = createInputMappingContextStack({ pointerLockMode: true });
  assert.equal(stack.validateCurrentStack().valid, true);
  stack.setPointerLockMode(false);
  assert.equal(stack.validateCurrentStack().valid, true);

  // PC drag 态：MouseRight 独占 CameraOrbitDrag（不串入 SecondaryAction），KeyL 触发 SecondaryAction
  let snap = stack.step({ pressedKeys: ['MouseRight'] }, 0.016);
  assert.equal(snap.actions.CameraOrbitDrag, true);
  assert.equal(snap.actions.SecondaryAction, false);
  snap = stack.step({ pressedKeys: ['KeyL'] }, 0.016);
  assert.equal(snap.actions.SecondaryAction, true);

  // 切回 pointer_lock 态：MouseRight 直连 SecondaryAction
  stack.setPointerLockMode(true);
  snap = stack.step({ pressedKeys: ['MouseRight'] }, 0.016);
  assert.equal(snap.actions.SecondaryAction, true);
  assert.equal(snap.actions.CameraOrbitDrag, false);

  // 2. MECH_PILOT(200) Chord：ShiftLeft + MouseLeft 仅发左肩炮，消费拦截 PrimaryAttack
  stack.setContextActive('MECH_PILOT', true);
  snap = stack.step({ pressedKeys: ['ShiftLeft', 'MouseLeft'] }, 0.016);
  assert.equal(snap.actions.ShoulderCannonLeft, true);
  assert.equal(snap.actions.PrimaryAttack, false);
  stack.setContextActive('MECH_PILOT', false);
  snap = stack.step({ pressedKeys: ['ShiftLeft', 'MouseLeft'] }, 0.016);
  assert.equal(snap.actions.ShoulderCannonLeft, false);
  assert.equal(snap.actions.HeavyAttack, true);

  // 3. RPG_TACTICAL_BATTLE(250)：屏蔽 WASD/Space/PrimaryAttack，保留 CameraOrbitDrag/AmmoSlot1/KeyV/Escape
  stack.setContextActive('RPG_TACTICAL_BATTLE', true);
  snap = stack.step({ pressedKeys: ['KeyW', 'Space', 'Digit1', 'KeyV', 'MouseRight'] }, 0.016);
  assert.equal(snap.move.x, 0);
  assert.equal(snap.move.y, 0);
  assert.equal(snap.actions.DodgeOrSprint, false);
  assert.equal(snap.actions.AmmoSlot1, true);
  assert.equal(snap.actions.ToggleTopDown, true);
  assert.equal(snap.actions.CameraOrbitDrag, true);

  // 4. 静态同键冲突校验拦截未消费的撞键
  const badContexts = createDefaultWastelandInputContexts();
  badContexts.find((c) => c.id === 'ON_FOOT_COMBAT').bindings.Jump = ['KeyQ']; // 与 LockOnOrRecenter 撞 KeyQ
  const check = validateActiveContextCollisions([badContexts.find((c) => c.id === 'ON_FOOT_COMBAT')]);
  assert.equal(check.valid, false);
  assert.equal(check.collisions[0].key, 'KeyQ');
});

test('TC-INP-05/06/07: 修饰器死区/尖峰钳制、失焦归零、JSON 改键往返、0.18s 单次消费缓冲、触屏零 GC 注入与 1000 帧复用快照', () => {
  // 修饰器
  const dz = applyRadialDeadzone(0.08, 0.05, 0.12);
  assert.deepEqual(dz, { x: 0, y: 0 });
  const diag = normalizeMoveAxis2D(1, 1);
  assert.ok(Math.hypot(diag.x, diag.y) <= 1.00001);
  const clamped = clampMouseDelta(500, -400, 120);
  assert.deepEqual(clamped, { x: 120, y: -120 });

  const stack = createInputMappingContextStack({ pointerLockMode: true });
  // 移动触屏零 GC 注入 + 失焦归零
  stack.injectVirtualAxis('Move', 0.8, 0.6);
  stack.injectVirtualButton('Jump', true, 1);
  let snap = stack.step({}, 0.016);
  assert.equal(snap.activeDevice, 'touch');
  assert.ok(Math.hypot(snap.move.x, snap.move.y) > 0.7);
  assert.equal(snap.actions.Jump, true);

  // 0.18s（键鼠 1.0x）/ 0.216s（触屏 1.20x）动作缓冲精确消费一次，超时自动过期
  assert.equal(snap.consumeBufferedAction('Jump'), true);
  assert.equal(snap.consumeBufferedAction('Jump'), false);
  stack.injectVirtualButton('Jump', false, 0);
  stack.step({}, 0.016);
  stack.injectVirtualButton('Jump', true, 1);
  stack.step({}, 0.016);
  stack.injectVirtualButton('Jump', false, 0);
  stack.step({}, 0.20); // 触屏 1.20x = 0.216s 宽容窗内仍有效，超过 0.216s 自动过期
  assert.equal(snap.hasBufferedAction('Jump'), true);
  stack.step({}, 0.03);
  assert.equal(snap.hasBufferedAction('Jump'), false);
  // 切回键鼠 1.0x：基础 0.18s 窗在 0.20s 严格过期
  stack.step({ pressedKeys: ['KeyF'], deviceHint: 'keyboard_mouse' }, 0.016);
  assert.equal(snap.hasBufferedAction('Jump'), true);
  stack.step({ pressedKeys: [] }, 0.20);
  assert.equal(snap.hasBufferedAction('Jump'), false);

  // 失焦归零
  stack.injectVirtualAxis('Move', 1, 0);
  stack.injectVirtualButton('PrimaryAttack', true, 1);
  stack.step({ pressedKeys: ['Space'] }, 0.30);
  stack.handleWindowBlur();
  assert.equal(stack.snapshot.sprintActive, false);
  assert.equal(stack.snapshot.move.x, 0);
  assert.equal(stack.snapshot.primaryAttack.charging, false);

  // JSON 改键导出/导入无损往返
  const exported = stack.exportBindingsJson();
  const parsed = JSON.parse(exported);
  parsed.ON_FOOT_COMBAT.bindings.Interact = ['KeyG'];
  const rebindRes = stack.importBindingsJson(JSON.stringify(parsed));
  assert.equal(rebindRes.valid, true);
  snap = stack.step({ pressedKeys: ['KeyG'] }, 0.016);
  assert.equal(snap.actions.Interact, true);

  // 1,000 帧稳态复用同一 InputSnapshot 对象零堆重构
  const snapRef = stack.snapshot;
  const moveRef = stack.snapshot.move;
  const lookRef = stack.snapshot.look;
  const primaryRef = stack.snapshot.primaryAttack;
  for (let i = 0; i < 1000; i += 1) {
    const out = stack.step({ pressedKeys: i % 2 === 0 ? ['KeyW'] : [], mouseDx: 5, mouseDy: -3 }, 0.016);
    assert.strictEqual(out, snapRef);
    assert.strictEqual(out.move, moveRef);
    assert.strictEqual(out.look, lookRef);
    assert.strictEqual(out.primaryAttack, primaryRef);
  }
});

test('TC-INP-08: MECH_PILOT 与 ON_FOOT_COMBAT 并发激活时 GamepadRT 显式消费分流（0 冲突且不泄漏触发 HeavyAttack）', () => {
  const presets = createDefaultWastelandInputContexts();
  const mechCtx = presets.find((c) => c.id === 'MECH_PILOT');
  const footCtx = presets.find((c) => c.id === 'ON_FOOT_COMBAT');
  assert.ok(mechCtx.consumeKeys.includes('GamepadRT'), 'MECH_PILOT 必须显式声明 consumeKeys 包含 GamepadRT');

  // 1. 静态同键冲突校验：同时激活 MECH_PILOT + ON_FOOT_COMBAT 返回 valid=true（0 冲突）
  const staticCheck = validateActiveContextCollisions([mechCtx, footCtx]);
  assert.equal(staticCheck.valid, true);
  assert.equal(staticCheck.collisions.length, 0);

  // 2. 运行期输入栈分流：同时激活两层时按下 GamepadRT 仅触发 ShoulderCannonRight，绝不泄漏给 HeavyAttack
  const stack = createInputMappingContextStack({ pointerLockMode: true });
  stack.setContextActive('MECH_PILOT', true);
  assert.equal(stack.validateCurrentStack().valid, true);
  let snap = stack.step({ pressedKeys: ['GamepadRT'] }, 0.016);
  assert.equal(snap.actions.ShoulderCannonRight, true);
  assert.equal(snap.actions.HeavyAttack, false);

  // 3. 退出 MECH_PILOT 后，GamepadRT 自动归还给下层 ON_FOOT_COMBAT.HeavyAttack
  stack.setContextActive('MECH_PILOT', false);
  snap = stack.step({ pressedKeys: ['GamepadRT'] }, 0.016);
  assert.equal(snap.actions.ShoulderCannonRight, false);
  assert.equal(snap.actions.HeavyAttack, true);
});

test('TC-INP-09: 设备形态与 Pad 锁定双手、PC 1280x800 防误切 touch、5 项分层 AssistProfile 与全平台可开关 autoGuardOnIdle', () => {
  // 1. 纯视口最短边布局判定：min(W,H) >= 600 无论横竖一律锁定 tablet_dual_hand
  assert.equal(resolveTouchLayoutMode(390, 844), TOUCH_LAYOUT_MODE.PORTRAIT_SINGLE_BTN);
  assert.equal(resolveTouchLayoutMode(844, 390), TOUCH_LAYOUT_MODE.LANDSCAPE_DUAL);
  assert.equal(resolveTouchLayoutMode(768, 1024), TOUCH_LAYOUT_MODE.TABLET_DUAL_HAND);
  assert.equal(resolveTouchLayoutMode(1024, 768), TOUCH_LAYOUT_MODE.TABLET_DUAL_HAND);

  // 2. 桌面 PC 1280x800 (min>=600) 绝不误判为 touch，全部 5 项辅助默认关闭且 scale=1.0
  const stack = createInputMappingContextStack({ pointerLockMode: true, viewportWidth: 1280, viewportHeight: 800 });
  stack.setViewportSize(1280, 800);
  let snap = stack.step({}, 0.016);
  assert.equal(snap.activeDevice, 'keyboard_mouse');
  assert.equal(snap.assist.layoutMode, TOUCH_LAYOUT_MODE.TABLET_DUAL_HAND);
  assert.equal(snap.assist.smartContextAction, false);
  assert.equal(snap.assist.autoGuardOnIdle, false);
  assert.equal(snap.assist.touchAutoCameraFollow, false);
  assert.equal(snap.assist.aimFrictionAndMagnetism, false);
  assert.equal(snap.assist.inputForgivenessScale, 1.0);

  // 3. PC / 手柄玩家可独立手动开启 autoGuardOnIdle 并无损 JSON 往返
  stack.setAssistOverride('autoGuardOnIdle', true);
  snap = stack.step({ deviceHint: 'gamepad' }, 0.016);
  assert.equal(snap.activeDevice, 'gamepad');
  assert.equal(snap.assist.autoGuardOnIdle, true);
  assert.equal(snap.assist.smartContextAction, false);
  const exported = stack.exportAssistJson();
  const profile2 = createInputAssistProfile();
  profile2.importAssistJson(exported);
  assert.equal(profile2.resolveForDevice('keyboard_mouse', 1280, 800).autoGuardOnIdle, true);
  stack.clearAssistOverride('autoGuardOnIdle');

  // 4. 真实触屏事件激活后自动启用触屏默认档（全开 + 1.20x），切回手柄自动回落全关
  stack.setViewportSize(390, 844);
  stack.injectVirtualAxis('Move', 0.5, 0);
  snap = stack.step({}, 0.016);
  assert.equal(snap.activeDevice, 'touch');
  assert.equal(snap.assist.layoutMode, TOUCH_LAYOUT_MODE.PORTRAIT_SINGLE_BTN);
  assert.equal(snap.assist.smartContextAction, true);
  assert.equal(snap.assist.autoGuardOnIdle, true);
  assert.equal(snap.assist.inputForgivenessScale, 1.2);
  assert.ok(Math.abs(stack.triggerProcessor.getEffectiveBufferWindowSec() - 0.216) < 1e-6);
  assert.ok(Math.abs(stack.triggerProcessor.getEffectiveGuardCounterWindowSec(0.4) - 0.48) < 1e-6);

  stack.injectVirtualAxis('Move', 0, 0);
  snap = stack.step({ deviceHint: 'gamepad' }, 0.016);
  assert.equal(snap.activeDevice, 'gamepad');
  assert.equal(snap.assist.smartContextAction, false);
  assert.equal(snap.assist.inputForgivenessScale, 1.0);
});

test('TC-INP-10: 竖屏无灰区三态与主钮/底缘快划翻滚、横屏Pad 0ms轻攻、虚拟按钮亚帧锁存、离散DodgeRoll缓冲、pointercancel与1000帧0GC', () => {
  // 1. 虚拟按钮同帧 true->false 亚帧锁存 0 吞键 + 离散 DodgeRoll 进缓冲（1.20x = 0.216s）
  const stack = createInputMappingContextStack({ pointerLockMode: true, viewportWidth: 390, viewportHeight: 844 });
  const assistRef = stack.snapshot.assist;
  stack.injectVirtualButton('PrimaryAttack', true, 1);
  stack.injectVirtualButton('PrimaryAttack', false, 0); // 同帧松手！
  let snap = stack.step({}, 0.016);
  assert.equal(snap.actions.PrimaryAttack, true);
  assert.equal(snap.primaryAttack.lightAttackTriggered, true);
  snap = stack.step({}, 0.016); // 次帧自动释放 0 粘键
  assert.equal(snap.actions.PrimaryAttack, false);

  // 离散 DodgeRoll 同帧快划注入：必须置位 dodgeRollTriggered=true 且进入 0.216s (1.20x) 缓冲！
  stack.injectVirtualButton('DodgeRoll', true, 1);
  stack.injectVirtualButton('DodgeRoll', false, 0);
  snap = stack.step({}, 0.016);
  assert.equal(snap.dodgeRollTriggered, true);
  assert.equal(snap.hasBufferedAction('DodgeRoll'), true);
  // 推进 0.19s（超过基础 0.18s 但仍在 1.20x = 0.216s 宽容窗内）：必须依然有效！
  snap = stack.step({}, 0.19);
  assert.equal(snap.hasBufferedAction('DodgeRoll'), true);
  assert.equal(snap.consumeBufferedAction('DodgeRoll'), true);
  assert.equal(snap.consumeBufferedAction('DodgeRoll'), false);

  // 2. 竖屏单主钮纯数学状态机：绝不 0ms 空挥 + 无 180~220ms 灰区（200ms 松手=Tap，230ms=Charge）
  const g = createTouchSingleButtonGestureEngine({ viewportWidth: 390, viewportHeight: 844 });
  const gOutRef = g.output;
  g.handlePointerDown(1, 'main_button', 195, 740, 0.0);
  let go = g.step(0.016, 0.016);
  assert.equal(go.mainPrimaryDown, false, '竖屏主钮按下 0ms 绝不可立即挥刀');
  assert.equal(go.mainState, 'pending');
  g.handlePointerUp(1, 198, 742, 0.20); // 200ms 处于原 180~220ms 灰区，现精准命中 Tap！
  go = g.step(0.016, 0.216);
  assert.equal(go.mainTapTriggered, true);
  assert.equal(go.mainChargeReleased, false);

  // 竖屏原地长按 >= 220ms 转 Charge 并递增 chargeRatio，松手释放
  g.handlePointerDown(2, 'main_button', 195, 740, 1.0);
  g.step(0.24, 1.24);
  assert.equal(g.output.mainState, 'charge');
  assert.equal(g.output.mainCharging, true);
  g.step(0.30, 1.54);
  assert.ok(g.output.mainChargeRatio > 0.25 && g.output.mainChargeRatio < 1.0);
  g.handlePointerUp(2, 196, 740, 1.56);
  go = g.step(0.016, 1.576);
  assert.equal(go.mainChargeReleased, true);

  // 竖屏 >=14px 拖推移动 + 外圈 >=85% 持续 >0.30s 冲刺
  g.handlePointerDown(3, 'main_button', 195, 740, 2.0);
  g.handlePointerMove(3, 195, 676, 2.18); // 慢拖 64px 上推（速度 <720 且 >0.14s -> move_drag）
  go = g.step(0.18, 2.18);
  assert.equal(go.mainState, 'move_drag');
  assert.ok(go.moveY > 0.9);
  assert.equal(go.sprintActive, false);
  go = g.step(0.32, 2.50);
  assert.equal(go.sprintActive, true);
  g.handlePointerCancel(3); // pointercancel 立即清零零卡死
  go = g.step(0.016, 2.516);
  assert.equal(go.mainState, 'idle');
  assert.equal(go.moveY, 0);
  assert.equal(go.sprintActive, false);

  // 竖屏主钮本体直接起手快甩翻滚（>=42px 且 <=140ms）与底缘快划翻滚（>=36px 且 >=650px/s）
  g.handlePointerDown(4, 'main_button', 195, 740, 3.0);
  g.handlePointerMove(4, 245, 740, 3.06); // dx=50px in 60ms (~833px/s)
  go = g.step(0.06, 3.06);
  assert.equal(go.mainState, 'flick_dodge');
  assert.equal(go.dodgeRollTriggered, true);
  assert.ok(go.dodgeDirX > 0.9);
  g.handlePointerUp(4, 245, 740, 3.08);
  g.step(0.016, 3.096);

  g.handlePointerDown(5, 'dodge_strip', 195, 810, 4.0);
  g.handlePointerMove(5, 150, 810, 4.05); // dx=-45px in 50ms (900px/s)
  go = g.step(0.05, 4.05);
  assert.equal(go.dodgeRollTriggered, true);
  assert.ok(go.dodgeDirX < -0.9);
  g.handlePointerUp(5, 150, 810, 4.06);

  // 相机区划动 0ms 接管 + 短按点选锁怪（多指 pointerId 零串台）
  g.handlePointerDown(6, 'camera_zone', 100, 300, 5.0);
  g.handlePointerMove(6, 130, 290, 5.03);
  go = g.step(0.03, 5.03);
  assert.equal(go.cameraTakeover, true);
  assert.equal(go.lookDeltaX, 30);
  g.handlePointerUp(6, 130, 290, 5.04);
  g.handlePointerDown(7, 'camera_zone', 220, 310, 5.10);
  g.handlePointerUp(7, 224, 312, 5.18);
  go = g.step(0.016, 5.196);
  assert.equal(go.worldTapTriggered, true);
  assert.equal(go.worldTapX, 224);

  // 3. 横屏/Pad 模式下右单主钮保持 0ms 立即轻攻起手
  g.setViewportSize(768, 1024);
  assert.equal(g.output.layoutMode, TOUCH_LAYOUT_MODE.TABLET_DUAL_HAND);
  g.handlePointerDown(8, 'main_button', 680, 860, 6.0);
  go = g.step(0.016, 6.016);
  assert.equal(go.mainState, 'immediate_attack');
  assert.equal(go.mainPrimaryDown, true);
  g.handlePointerUp(8, 680, 860, 6.05);

  // 4. 1,000 帧稳态复用 snapshot.assist 与 gestureEngine.output 严守 0 GC
  const mainTapPosRef = g.output.mainButtonTapScreenPos;
  for (let i = 0; i < 1000; i += 1) {
    const s = stack.step({}, 0.016);
    const o = g.step(0.016);
    assert.strictEqual(s.assist, assistRef);
    assert.strictEqual(o, gOutRef);
    assert.strictEqual(o.mainButtonTapScreenPos, mainTapPosRef);
  }
});

test('TC-INP-14: v1.2 三端终极键位、AIM_ZOOM(210)消费归还、药品<0.35s弹起喝/>=0.35s切防误喝、第6项autoJumpOnLedge与TouchGestureEngine v1.2新态', () => {
  // 1. 7 层上下文优先级与 AIM_ZOOM(210) 消费分流（激活拦截 DPad Up/Down & WheelUp/Down，退出归还 ItemCyclePrev/Next）
  assert.equal(INPUT_CONTEXT_PRIORITY.AIM_ZOOM, 210);
  const stack = createInputMappingContextStack({ pointerLockMode: true, viewportWidth: 1280, viewportHeight: 800 });
  stack.setContextActive('AIM_ZOOM', true);
  assert.equal(stack.validateCurrentStack().valid, true, 'AIM_ZOOM + ON_FOOT_COMBAT 并发必须 0 冲突');
  let snap = stack.step({ pressedKeys: ['GamepadDPadUp', 'WheelDown'] }, 0.016);
  assert.equal(snap.actions.AimZoomIn, true);
  assert.equal(snap.actions.AimZoomOut, true);
  assert.equal(snap.actions.ItemCyclePrev, false, 'AIM_ZOOM 激活时必须消费拦截 GamepadDPadUp');
  assert.equal(snap.actions.ItemCycleNext, false);

  stack.setContextActive('AIM_ZOOM', false);
  snap = stack.step({ pressedKeys: ['GamepadDPadUp'] }, 0.016);
  assert.equal(snap.actions.AimZoomIn, false);
  assert.equal(snap.actions.ItemCyclePrev, true, '退出 AIM_ZOOM 后 DPadUp 必须归还给 ItemCyclePrev');

  // 2. WeaponCycleLeft/Right（Z/C + ←/→ + DPad←/→）与 OPTICS_SCOPE(220) 并发 0 冲突且兼容 Prev/Next 别名
  snap = stack.step({ pressedKeys: ['KeyZ'] }, 0.016);
  assert.equal(snap.actions.WeaponCycleLeft, true);
  assert.equal(snap.actions.WeaponCyclePrev, true);
  snap = stack.step({ pressedKeys: ['KeyC'] }, 0.016);
  assert.equal(snap.actions.WeaponCycleRight, true);
  assert.equal(snap.actions.WeaponCycleNext, true);
  snap = stack.step({ pressedKeys: ['ArrowLeft'] }, 0.016);
  assert.equal(snap.actions.WeaponCycleLeft, true);
  snap = stack.step({ pressedKeys: ['GamepadDPadRight'] }, 0.016);
  assert.equal(snap.actions.WeaponCycleRight, true);

  stack.setContextActive('OPTICS_SCOPE', true);
  assert.equal(stack.validateCurrentStack().valid, true, 'OPTICS_SCOPE(consume KeyZ) + ON_FOOT_COMBAT 并发必须 0 冲突');
  snap = stack.step({ pressedKeys: ['KeyZ'] }, 0.016);
  assert.equal(snap.actions.OpticsZoomCycle, true);
  assert.equal(snap.actions.WeaponCycleLeft, false, 'OPTICS_SCOPE 激活时必须消费拦截 KeyZ');
  stack.setContextActive('OPTICS_SCOPE', false);

  // 3. 药品 UseItemOrCycle（R / GamepadEast）：按下松手 < 0.35s 才喝药；按住 >= 0.35s 立即切药且松手绝不误喝！
  stack.resetAll();
  snap = stack.step({ pressedKeys: ['KeyR'] }, 0.016);
  assert.equal(snap.useItemTriggered, false, '按下首帧不得立刻喝药，避免长按切药误喝');
  assert.equal(snap.itemCycleNextTriggered, false);
  snap = stack.step({ pressedKeys: ['KeyR'] }, 0.134); // 累计 0.15s < 0.35s
  assert.equal(snap.useItemTriggered, false);
  assert.equal(snap.itemCycleNextTriggered, false);
  snap = stack.step({ pressedKeys: [] }, 0.016); // <0.35s 松手 -> 弹起喝药！
  assert.equal(snap.useItemTriggered, true);
  assert.equal(snap.actions.UseItem, true);
  assert.equal(snap.itemCycleNextTriggered, false);
  assert.equal(snap.hasBufferedAction('UseItem'), true);
  assert.equal(snap.consumeBufferedAction('UseItem'), true);

  // 长按 GamepadEast >= 0.35s（0.38s）-> 触发切药，随后松手绝不喝药！
  stack.resetAll();
  snap = stack.step({ pressedKeys: ['GamepadEast'], deviceHint: 'gamepad' }, 0.016);
  assert.equal(snap.useItemTriggered, false);
  snap = stack.step({ pressedKeys: ['GamepadEast'], deviceHint: 'gamepad' }, 0.364); // 累计 0.38s >= 0.35s
  assert.equal(snap.itemCycleNextTriggered, true);
  assert.equal(snap.actions.ItemCycleNext, true);
  assert.equal(snap.useItemTriggered, false);
  assert.equal(snap.hasBufferedAction('ItemCycleNext'), true);
  snap = stack.step({ pressedKeys: [], deviceHint: 'gamepad' }, 0.016); // 松手绝不误喝！
  assert.equal(snap.useItemTriggered, false);
  assert.equal(snap.actions.UseItem, false);
  assert.equal(snap.hasBufferedAction('UseItem'), false);

  // 4. 第 6 项独立辅助 autoJumpOnLedge（触屏默认 true，键鼠/手柄默认 false，可覆盖与 JSON 往返）
  assert.equal(snap.assist.autoJumpOnLedge, false);
  stack.setAssistOverride('autoJumpOnLedge', true);
  snap = stack.step({ deviceHint: 'keyboard_mouse' }, 0.016);
  assert.equal(snap.assist.autoJumpOnLedge, true);
  const assistJson = stack.exportAssistJson();
  const clonedAssist = createInputAssistProfile();
  clonedAssist.importAssistJson(assistJson);
  assert.equal(clonedAssist.resolveForDevice('gamepad', 1280, 800).autoJumpOnLedge, true);
  stack.clearAssistOverride('autoJumpOnLedge');
  stack.injectVirtualAxis('Move', 0.4, 0);
  snap = stack.step({}, 0.016);
  assert.equal(snap.activeDevice, 'touch');
  assert.equal(snap.assist.autoJumpOnLedge, true);

  // 5. TouchGestureEngine v1.2：holdTargetFire(>=200ms 且松手不发 tapPick)、around_main 快划翻滚与主钮穿透坐标
  const g = createTouchSingleButtonGestureEngine({ viewportWidth: 390, viewportHeight: 844 });
  const posRef = g.output.mainButtonTapScreenPos;

  // 5a. 上区静止按住 >= 200ms -> holdTargetFire=true，松手绝不触发 worldTapTriggered/tapPickTriggered
  g.handlePointerDown(11, 'camera_zone', 260, 240, 0.0);
  let go = g.step(0.12, 0.12);
  assert.equal(go.holdTargetFire, false);
  go = g.step(0.10, 0.22);
  assert.equal(go.holdTargetFire, true);
  assert.equal(go.holdTargetFireX, 260);
  assert.equal(go.holdTargetFireY, 240);
  g.handlePointerUp(11, 262, 241, 0.25);
  go = g.step(0.016, 0.266);
  assert.equal(go.holdTargetFire, false);
  assert.equal(go.worldTapTriggered, false, '长按直射松手绝不可误触短按点选');
  assert.equal(go.tapPickTriggered, false);

  // 5b. 主钮周围空白区 around_main 任意方向快划 -> 离散翻滚
  g.handlePointerDown(12, 'around_main', 120, 720, 1.0);
  g.handlePointerMove(12, 120, 670, 1.05); // dy=-50px (向上快划) in 50ms
  go = g.step(0.05, 1.05);
  assert.equal(go.dodgeRollTriggered, true);
  assert.ok(go.dodgeDirY > 0.9);
  g.handlePointerUp(12, 120, 670, 1.06);

  // 5c. 竖屏单主钮点击输出零 GC mainButtonTapScreenPos 供非战斗态射线穿透交互
  g.handlePointerDown(13, 'main_button', 195, 740, 2.0);
  g.handlePointerUp(13, 197, 741, 2.12);
  go = g.step(0.016, 2.136);
  assert.equal(go.mainTapTriggered, true);
  assert.equal(go.mainButtonTapPosValid, true);
  assert.strictEqual(go.mainButtonTapScreenPos, posRef);
  assert.equal(go.mainButtonTapScreenPos.x, 197);
  assert.equal(go.mainButtonTapScreenPos.y, 741);
});
