// UnifiedInputSystem.test.mjs — L0 input-actions 6 层上下文栈、0ms 轻攻/蓄力触发器、修饰器、触屏零 GC 注入与单向防腐全量单测（TC-INP-01 ~ TC-INP-07）。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  INPUT_CONTEXT_PRIORITY,
  applyRadialDeadzone,
  clampMouseDelta,
  normalizeMoveAxis2D,
  createDefaultWastelandInputContexts,
  validateActiveContextCollisions,
  createInputMappingContextStack,
} from './index.js';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

test('TC-INP-01: 单向数据流防腐审计（零渲染/动画/物理/编辑反向依赖、零 DOM 依赖、零跨模块 import）', () => {
  const files = ['InputModifierPipeline.js', 'InputTriggerProcessor.js', 'InputMappingContextStack.js'];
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

  // 1. 默认 6 层预设在 pointer_lock 与 drag 模式下均 0 冲突，且 C 键已完全释放给镜头回正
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

  // 0.18s 动作缓冲精确消费一次，超时自动过期
  assert.equal(snap.consumeBufferedAction('Jump'), true);
  assert.equal(snap.consumeBufferedAction('Jump'), false);
  stack.injectVirtualButton('Jump', false, 0);
  stack.step({}, 0.016);
  stack.injectVirtualButton('Jump', true, 1);
  stack.step({}, 0.016);
  stack.injectVirtualButton('Jump', false, 0);
  stack.step({}, 0.20); // 超过 0.18s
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
