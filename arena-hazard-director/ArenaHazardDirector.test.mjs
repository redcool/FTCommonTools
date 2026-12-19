// ArenaHazardDirector.test.mjs — 全工作室 9 类敌我双伤动态场景事件导演器完整单元测试：
// 1. 9 类目录预设完整性与 [3.0, 6.0]s 强预警 / 高额对怪倍率规范校验；
// 2. 玩家碰触 3s 延时爆雷拉怪双伤轰飞 + 防玩家单次秒杀护栏（playerMaxHitRatioCap）；
// 3. 变异熊边界冲入 -> 定点翻滚碾压 3.0s 敌我双伤 -> 极速逃离退场全轨迹；
// 4. 阵营免疫（robot 免疫毒气/黑雨）与生态异化（zombie 毒雾狂暴回血）；
// 5. 其余 5 类事件（沙尘风暴/杀人机械冲刺波/天启炮击/血色藤蔓/变异鼹鼠追踪撕咬）全生命周期；
// 6. 同一种子 100% 确定性复现 + 回归平静防堆叠验证。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HAZARD_IDS,
  HAZARD_PHASE,
  WASTELAND_HAZARD_CATALOG,
  createWastelandHazardDirector,
  getHazardDefinition,
  listScheduledHazardIds,
  resolveFactionHazardModifier,
  validateHazardCatalog,
} from './index.js';

const ARENA = { minX: -20, maxX: 20, minZ: -20, maxZ: 20 };

function advanceSeconds(director, totalSeconds, dt, entities) {
  const allDamage = [];
  const allStatus = [];
  let lastFrame = null;
  const steps = Math.round(totalSeconds / dt);
  for (let i = 0; i < steps; i++) {
    lastFrame = director.step(dt, ARENA, entities);
    allDamage.push(...lastFrame.damageEvents);
    allStatus.push(...lastFrame.statusEvents);
  }
  return { lastFrame, allDamage, allStatus };
}

test('1. HazardCatalogAndPresets：全部 9 类事件均符合 3~6s 强预警、高额对怪倍率与阵营修正契约', () => {
  assert.equal(HAZARD_IDS.length, 9);
  const validation = validateHazardCatalog(WASTELAND_HAZARD_CATALOG);
  assert.equal(validation.valid, true, `目录校验失败：${validation.errors.join('；')}`);
  assert.equal(validation.count, 9);
  assert.equal(listScheduledHazardIds().length, 8, '除 delayed_mine 玩家触发外其余 8 类支持自动调度');

  assert.equal(resolveFactionHazardModifier(getHazardDefinition('toxic_gas'), 'robot').immune, true);
  assert.equal(resolveFactionHazardModifier(getHazardDefinition('black_rain'), 'robot').immune, true);
  const zombieToxic = resolveFactionHazardModifier(getHazardDefinition('toxic_gas'), 'zombie');
  assert.equal(zombieToxic.healInstead, true);
  assert.ok(zombieToxic.rageSpeedScale > 1.0);
  assert.throws(() => getHazardDefinition('unknown_hazard'), /未知废土场景事件/);
});

test('2. delayed_mine：玩家碰触 3.0s 延时爆雷诱怪双伤轰飞 + 防玩家单次秒杀护栏', () => {
  const director = createWastelandHazardDirector({ seed: 101, initialCalmSeconds: 99, playerMaxHitRatioCap: 0.35 });
  const trig = director.triggerInteractiveHazard('delayed_mine', [0, 0]);
  assert.equal(trig.triggered, true);
  assert.equal(trig.instance.phase, HAZARD_PHASE.TELEGRAPH);
  assert.equal(trig.instance.remainingSeconds, 3.0);

  const entities = [
    { id: 'player_1', isPlayer: true, faction: 'human', maxHp: 100, x: 1.2, z: 0 },
    { id: 'raider_1', team: 'enemy', faction: 'human', maxHp: 200, x: -1.5, z: 0.5 },
  ];

  // 前 2.8s 处于预警倒计时，0 伤害
  const before = advanceSeconds(director, 2.8, 0.1, entities);
  assert.equal(before.allDamage.length, 0, '3.0s 预警期内绝不可提前造成伤害');
  assert.equal(before.lastFrame.interactiveHazards.length, 1);

  // 推进 0.5s 跨过 3.0s 引爆点
  const det = advanceSeconds(director, 0.5, 0.1, entities);
  const pHit = det.allDamage.find((e) => e.entityId === 'player_1');
  const eHit = det.allDamage.find((e) => e.entityId === 'raider_1');
  assert.ok(pHit && eHit, '爆雷必须同时伤害范围内敌我双方');
  assert.equal(pHit.damage, 35, '防玩家秒杀护栏：48 原始伤须被钳制为 maxHp(100)*0.35=35');
  assert.ok(eHit.damage > pHit.damage * 3, `敌人应吃满 2.6x 诱怪高伤，实测 ${eHit.damage}`);
  assert.ok(Math.hypot(eHit.knockback[0], eHit.knockback[1]) > 10, '爆雷须产生明显向外击飞向量');
});

test('3. mutant_bear_ambush：边界预警 4s -> 冲入定点 -> 翻滚碾压 3.0s 敌我双伤 -> 极速逃离退场', () => {
  const director = createWastelandHazardDirector({ seed: 202, initialCalmSeconds: 99 });
  director.forceStartHazard('mutant_bear_ambush', ARENA, { x: 2, z: 2, startPos: [-22, 2], endPos: [22, 2] });
  const entities = [
    { id: 'hero', isPlayer: true, faction: 'human', maxHp: 120, x: 2.2, z: 2.0 },
    { id: 'bandit', team: 'enemy', faction: 'human', maxHp: 300, x: 1.6, z: 2.2 },
  ];

  const seenSubPhases = new Set();
  let maxRollSec = 0;
  const bearDamages = [];
  for (let i = 0; i < 100; i++) {
    const frame = director.step(0.1, ARENA, entities);
    bearDamages.push(...frame.damageEvents);
    if (frame.activeScheduled) {
      seenSubPhases.add(frame.activeScheduled.subPhase);
      maxRollSec = Math.max(maxRollSec, frame.activeScheduled.rollElapsedSeconds);
    }
    if (frame.phase === HAZARD_PHASE.CALM_COOLDOWN) break;
  }

  assert.ok(seenSubPhases.has('charge'), '须经历边界冲入 charge 阶段');
  assert.ok(seenSubPhases.has('roll'), '须经历定点翻滚 roll 阶段');
  assert.ok(seenSubPhases.has('flee'), '须经历极速逃离 flee 阶段');
  assert.ok(maxRollSec >= 2.9, `变异熊定点翻滚时长应满 3.0s，实测 ${maxRollSec}s`);
  assert.ok(bearDamages.some((e) => e.entityId === 'hero' && e.subPhase === 'roll'));
  assert.ok(bearDamages.some((e) => e.entityId === 'bandit' && e.subPhase === 'roll' && e.damage >= 90));
  assert.equal(director.getSnapshot().phase, HAZARD_PHASE.CALM_COOLDOWN, '变异熊逃离后必须回归平静期');
});

test('4. toxic_gas & black_rain：机械阵营免疫毒气/黑雨，尸群在毒气中获得回血与狂暴移速', () => {
  const entities = [
    { id: 'hero', isPlayer: true, faction: 'human', maxHp: 100, x: 0, z: 0 },
    { id: 'mech_unit', team: 'enemy', faction: 'robot', maxHp: 200, x: 0.5, z: 0 },
    { id: 'walker_z', team: 'enemy', faction: 'zombie', maxHp: 120, x: -0.5, z: 0 },
  ];

  const dirToxic = createWastelandHazardDirector({ seed: 303, initialCalmSeconds: 99 });
  dirToxic.forceStartHazard('toxic_gas', ARENA, { x: 0, z: 0 });
  const rToxic = advanceSeconds(dirToxic, 5.5, 0.1, entities);
  assert.ok(rToxic.allDamage.some((e) => e.entityId === 'hero' && e.damage > 0));
  assert.equal(rToxic.allDamage.some((e) => e.entityId === 'mech_unit'), false, 'robot 必须免疫 toxic_gas');
  assert.ok(rToxic.allStatus.some((s) => s.entityId === 'mech_unit' && s.status === 'immune_toxic'));
  assert.ok(rToxic.allDamage.some((e) => e.entityId === 'walker_z' && e.isHeal && e.damage < 0), 'zombie 在毒气中应触发小幅回血');
  assert.ok(rToxic.allStatus.some((s) => s.entityId === 'walker_z' && s.rageSpeedScale > 1.1));

  const dirRain = createWastelandHazardDirector({ seed: 304, initialCalmSeconds: 99 });
  dirRain.forceStartHazard('black_rain', ARENA, { x: 0, z: 0 });
  const rRain = advanceSeconds(dirRain, 6.5, 0.1, entities);
  assert.ok(rRain.allDamage.some((e) => e.entityId === 'hero' && e.damage > 0));
  assert.equal(rRain.allDamage.some((e) => e.entityId === 'mech_unit'), false, 'robot 必须免疫 black_rain');
  assert.ok(rRain.allStatus.some((s) => s.entityId === 'hero' && s.armorCorrosionScale > 0 && s.moveSpeedScale < 1.0));
});

test('5. 其余 5 类事件全覆盖（沙尘风暴 / 机械冲刺波 / 天启炮击 / 血色藤蔓 / 变异鼹鼠追踪撕咬）', () => {
  const entities = [
    { id: 'hero', isPlayer: true, faction: 'human', maxHp: 100, x: 0, z: 0 },
    { id: 'mutant_1', team: 'enemy', faction: 'mutant', maxHp: 220, x: 0.4, z: 0.2 },
  ];

  // dust_storm：强风推力与风向矢量
  const dStorm = createWastelandHazardDirector({ seed: 401, initialCalmSeconds: 99 });
  dStorm.forceStartHazard('dust_storm', ARENA);
  const rStorm = advanceSeconds(dStorm, 6.2, 0.1, entities);
  assert.ok(rStorm.allDamage.some((e) => e.entityId === 'mutant_1' && Math.hypot(e.knockback[0], e.knockback[1]) > 5));
  assert.ok(rStorm.allStatus.some((s) => Array.isArray(s.windDir)));

  // killer_mech_stampede：横贯冲锋波每单位仅碾压一次并强力击飞
  const dStamp = createWastelandHazardDirector({ seed: 402, initialCalmSeconds: 99 });
  dStamp.forceStartHazard('killer_mech_stampede', ARENA, { x: 0, z: 0, startPos: [-12, 0], endPos: [12, 0] });
  const rStamp = advanceSeconds(dStamp, 7.2, 0.1, entities);
  const mutantHits = rStamp.allDamage.filter((e) => e.entityId === 'mutant_1');
  assert.equal(mutantHits.length, 1, '冲刺波单次横扫对同一单位仅结算 1 次碾压');
  assert.ok(mutantHits[0].damage >= 100 && Math.hypot(mutantHits[0].knockback[0], mutantHits[0].knockback[1]) > 14);

  // apocalypse_artillery：连环 5 发炮击落点
  const dArt = createWastelandHazardDirector({ seed: 403, initialCalmSeconds: 99 });
  const artView = dArt.forceStartHazard('apocalypse_artillery', ARENA, { x: 0, z: 0 });
  assert.equal(artView.salvoPoints.length, 5);
  const rArt = advanceSeconds(dArt, 6.5, 0.1, entities);
  assert.ok(rArt.allDamage.some((e) => e.hazardId === 'apocalypse_artillery'));

  // blood_vines：缠绕定身状态 + 双伤
  const dVine = createWastelandHazardDirector({ seed: 404, initialCalmSeconds: 99 });
  dVine.forceStartHazard('blood_vines', ARENA, { x: 0, z: 0 });
  const rVine = advanceSeconds(dVine, 4.5, 0.1, entities);
  assert.ok(rVine.allDamage.some((e) => e.entityId === 'hero') && rVine.allStatus.some((s) => s.status === 'vine_root'));

  // mutant_mole_bite：预警追踪土包向玩家逼近后破土撕咬
  const dMole = createWastelandHazardDirector({ seed: 405, initialCalmSeconds: 99 });
  dMole.forceStartHazard('mutant_mole_bite', ARENA, { x: -4.0, z: 0 });
  const rMole = advanceSeconds(dMole, 4.3, 0.1, entities);
  assert.ok(rMole.allDamage.some((e) => e.entityId === 'hero' && e.hazardId === 'mutant_mole_bite'));
});

test('6. 同一种子 100% 确定性复现 + 回归平静防堆叠红线', () => {
  const entities = [{ id: 'p', isPlayer: true, faction: 'human', maxHp: 100, x: 0, z: 0 }];
  const runTrace = () => {
    const dir = createWastelandHazardDirector({ seed: 96004, initialCalmSeconds: 2.0, minCalmSeconds: 4.0 });
    const trace = [];
    for (let i = 0; i < 320; i++) {
      const f = dir.step(0.1, ARENA, entities);
      assert.ok(f.renderTelegraphs.length <= 1, '自动调度事件严禁同时堆叠 2 个及以上');
      if (i % 10 === 0) trace.push(`${f.phase}:${f.activeScheduled?.hazardId || 'none'}:${f.activeScheduled?.targetPos?.join(',') || ''}`);
    }
    return trace;
  };
  const traceA = runTrace();
  const traceB = runTrace();
  assert.deepEqual(traceA, traceB, '相同种子两次模拟轨迹必须 100% 逐帧一致');
  assert.ok(traceA.some((s) => s.startsWith('TELEGRAPH:')));
  assert.ok(traceA.some((s) => s.startsWith('ACTIVE:')));
  assert.ok(traceA.some((s) => s.startsWith('CALM_COOLDOWN:')));
});
