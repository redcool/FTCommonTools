// WastelandHazardDirector.js — 全工作室通用「敌我双伤」动态场景事件确定性状态机。
// 严格执行 IDLE -> TELEGRAPH(3~6s 强预警) -> ACTIVE(双伤/击飞/轨迹) -> CALM_COOLDOWN(防堆叠平静期)，
// 支持玩家碰触触发 3s 延时爆雷拉怪、防玩家单次秒杀护栏（playerMaxHitRatioCap）、零 DOM/零 Three.js/零跨模块 import。

import {
  HAZARD_PHASE,
  getHazardDefinition,
  listScheduledHazardIds,
  resolveFactionHazardModifier,
} from './HazardCatalogAndPresets.js';

function createMulberry32(seed) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp = (v, lo, hi) => (v < lo ? lo : (v > hi ? hi : v));
const lerp = (a, b, t) => a + (b - a) * t;
const round3 = (v) => Number(Number(v).toFixed(3));

function normalizeArenaBounds(bounds) {
  const b = bounds || {};
  return { minX: Number.isFinite(b.minX) ? b.minX : -18, maxX: Number.isFinite(b.maxX) ? b.maxX : 18, minZ: Number.isFinite(b.minZ) ? b.minZ : -18, maxZ: Number.isFinite(b.maxZ) ? b.maxZ : 18 };
}

function getEntityXZ(entity) {
  return Array.isArray(entity?.position)
    ? [Number(entity.position[0]) || 0, Number(entity.position[2] ?? entity.position[1]) || 0]
    : [Number(entity?.x) || 0, Number(entity?.z ?? entity?.y) || 0];
}

function resolveHitDamageAndKnockback(def, entity, ox, oz, kx, kz, playerCap) {
  const isPlayer = Boolean(entity?.isPlayer || entity?.team === 'player');
  const mod = resolveFactionHazardModifier(def, entity?.faction || (isPlayer ? 'human' : 'enemy'));
  if (mod.immune) return { skipped: true, mod };

  let dmg = def.baseDamage * (isPlayer ? def.friendlyDamageScale : def.enemyDamageScale) * mod.damageScale;
  if (isPlayer && dmg > 0 && Number(entity?.maxHp) > 0 && playerCap > 0) {
    dmg = Math.min(dmg, Number(entity.maxHp) * playerCap);
  }
  const [ex, ez] = getEntityXZ(entity);
  let dx = kx, dz = kz;
  if (Math.hypot(dx, dz) < 1e-5) {
    dx = ex - ox; dz = ez - oz;
    const d = Math.hypot(dx, dz);
    dx = d > 1e-4 ? dx / d : 1.0; dz = d > 1e-4 ? dz / d : 0.0;
  }
  const kb = def.knockbackForce * mod.knockbackScale;
  return { skipped: false, mod, damage: round3(dmg), isHeal: dmg < 0 || mod.healInstead, knockback: [round3(dx * kb), round3(dz * kb)] };
}

function buildScheduledInstance(seqId, hazardId, bounds, rng, overrides = {}) {
  const def = getHazardDefinition(hazardId);
  const pad = Math.min(4.0, (bounds.maxX - bounds.minX) * 0.2);
  const cx = Number.isFinite(overrides.x) ? overrides.x : round3(lerp(bounds.minX + pad, bounds.maxX - pad, rng()));
  const cz = Number.isFinite(overrides.z) ? overrides.z : round3(lerp(bounds.minZ + pad, bounds.maxZ - pad, rng()));
  const edgePts = [
    [bounds.minX - 2, cz, bounds.maxX + 2, cz], [bounds.maxX + 2, cz, bounds.minX - 2, cz],
    [cx, bounds.minZ - 2, cx, bounds.maxZ + 2], [cx, bounds.maxZ + 2, cx, bounds.minZ - 2],
  ][Math.floor(rng() * 4)];
  const [sx, sz, ex, ez] = overrides.startPos && overrides.endPos
    ? [overrides.startPos[0], overrides.startPos[1], overrides.endPos[0], overrides.endPos[1]] : edgePts;

  const salvoPoints = [];
  if (def.shape === 'multi_circle') {
    for (let i = 0; i < def.salvoCount; i++) {
      const ang = (i / def.salvoCount) * Math.PI * 2 + rng() * 0.8;
      const dist = i === 0 ? 0.5 : 2.2 + rng() * 5.0;
      salvoPoints.push({
        x: round3(clamp(cx + Math.cos(ang) * dist, bounds.minX + 1.5, bounds.maxX - 1.5)),
        z: round3(clamp(cz + Math.sin(ang) * dist, bounds.minZ + 1.5, bounds.maxZ - 1.5)),
        triggerAt: round3(i * def.staggerSeconds), detonated: false,
      });
    }
  }
  const windAng = rng() * Math.PI * 2;
  return {
    instanceId: `hz_${seqId}_${hazardId}`, hazardId, definition: def,
    phase: HAZARD_PHASE.TELEGRAPH, elapsedInPhase: 0,
    targetPos: [cx, cz], startPos: [round3(sx), round3(sz)], endPos: [round3(ex), round3(ez)],
    actorPos: [round3(sx), round3(sz)], windDir: [Number(Math.cos(windAng).toFixed(4)), Number(Math.sin(windAng).toFixed(4))],
    subPhase: 'telegraph', rollElapsedSeconds: 0, salvoPoints,
    tickAccum: def.tickIntervalSeconds || 0, burstFired: false, hitEntityIds: new Set(),
  };
}

/**
 * 创建全工作室通用的敌我双伤动态场景事件导演器（确定性种子、零 GC 热路径、防堆叠、防玩家单次秒杀）。
 * @param {{ seed?: number, enabledHazards?: string[], initialCalmSeconds?: number, calmScale?: number, minCalmSeconds?: number, maxInteractiveHazards?: number, playerMaxHitRatioCap?: number }} [options] - 导演器配置。
 * @returns {Object} WastelandHazardDirector 实例。
 */
export function createWastelandHazardDirector(options = {}) {
  let currentSeed = Number(options.seed ?? 20261219);
  let rng = createMulberry32(currentSeed);
  const scheduledPool = Array.isArray(options.enabledHazards) && options.enabledHazards.length > 0
    ? options.enabledHazards.filter((id) => getHazardDefinition(id).triggerMode === 'director_schedule')
    : listScheduledHazardIds();
  const initialCalm = Math.max(0, Number(options.initialCalmSeconds ?? 6.0));
  const calmScale = Math.max(0.2, Number(options.calmScale ?? 0.65));
  const minCalmSeconds = Math.max(1.0, Number(options.minCalmSeconds ?? 4.0));
  const maxInteractive = Math.max(1, Number(options.maxInteractiveHazards ?? 4));
  const playerHitCap = clamp(Number(options.playerMaxHitRatioCap ?? 0.35), 0.05, 1.0);

  let directorPhase = HAZARD_PHASE.IDLE;
  let calmTimer = initialCalm;
  let activeScheduled = null;
  let lastHazardId = '';
  let seqCounter = 0;
  const interactiveList = [];

  function pickNextScheduledId() {
    if (scheduledPool.length <= 1) return scheduledPool[0] || null;
    const candidates = scheduledPool.filter((id) => id !== lastHazardId);
    return candidates[Math.floor(rng() * candidates.length)];
  }

  function applyCircleDamage(inst, cx, cz, radius, entities, outDmg, outSt, dirX = 0, dirZ = 0) {
    const def = inst.definition;
    const rSq = radius * radius;
    for (const ent of entities) {
      if (!ent || ent.alive === false) continue;
      const [ex, ez] = getEntityXZ(ent);
      if ((ex - cx) * (ex - cx) + (ez - cz) * (ez - cz) > rSq) continue;
      const res = resolveHitDamageAndKnockback(def, ent, cx, cz, dirX, dirZ, playerHitCap);
      if (res.skipped) {
        if (res.mod.statusTag) outSt.push({ hazardId: def.id, instanceId: inst.instanceId, entityId: ent.id, status: res.mod.statusTag });
        continue;
      }
      outDmg.push({
        hazardId: def.id, instanceId: inst.instanceId, entityId: ent.id, isPlayer: Boolean(ent.isPlayer || ent.team === 'player'),
        damage: res.damage, isHeal: res.isHeal, knockback: res.knockback, subPhase: inst.subPhase,
      });
      if (res.mod.statusTag || def.rootSeconds) {
        outSt.push({
          hazardId: def.id, instanceId: inst.instanceId, entityId: ent.id,
          status: res.mod.statusTag || 'vine_root', durationSeconds: def.rootSeconds || 0.8, rageSpeedScale: res.mod.rageSpeedScale,
        });
      }
    }
  }

  function stepActiveHazard(inst, dt, entities, outDmg, outSt) {
    const def = inst.definition;
    inst.elapsedInPhase += dt;
    if (def.shape === 'ambush_roller') {
      const t = inst.elapsedInPhase, cEnd = def.chargeSeconds, rEnd = cEnd + def.rollSeconds;
      if (t < cEnd) {
        const u = clamp(t / cEnd, 0, 1);
        inst.subPhase = 'charge';
        inst.actorPos = [round3(lerp(inst.startPos[0], inst.targetPos[0], u)), round3(lerp(inst.startPos[1], inst.targetPos[1], u))];
      } else if (t < rEnd) {
        inst.subPhase = 'roll';
        inst.rollElapsedSeconds = round3(Math.min(def.rollSeconds, t - cEnd));
        const swirl = (t - cEnd) * 4.5;
        inst.actorPos = [round3(inst.targetPos[0] + Math.cos(swirl) * 0.9), round3(inst.targetPos[1] + Math.sin(swirl) * 0.9)];
        inst.tickAccum += dt;
        if (inst.tickAccum >= def.tickIntervalSeconds) {
          inst.tickAccum -= def.tickIntervalSeconds;
          applyCircleDamage(inst, inst.actorPos[0], inst.actorPos[1], def.radius, entities, outDmg, outSt);
        }
      } else {
        const u = clamp((t - rEnd) / def.fleeSeconds, 0, 1);
        inst.subPhase = 'flee';
        inst.rollElapsedSeconds = def.rollSeconds;
        inst.actorPos = [round3(lerp(inst.targetPos[0], inst.endPos[0], u)), round3(lerp(inst.targetPos[1], inst.endPos[1], u))];
      }
    } else if (def.shape === 'corridor_sweep') {
      inst.subPhase = 'sweep';
      const u = clamp(inst.elapsedInPhase / def.activeSeconds, 0, 1);
      const ax = lerp(inst.startPos[0], inst.endPos[0], u), az = lerp(inst.startPos[1], inst.endPos[1], u);
      inst.actorPos = [round3(ax), round3(az)];
      const vx = inst.endPos[0] - inst.startPos[0], vz = inst.endPos[1] - inst.startPos[1], vl = Math.hypot(vx, vz) || 1;
      const cands = entities.filter((e) => e && e.alive !== false && !inst.hitEntityIds.has(e.id));
      const before = outDmg.length;
      applyCircleDamage(inst, ax, az, def.corridorWidth * 0.5, cands, outDmg, outSt, vx / vl, vz / vl);
      for (let i = before; i < outDmg.length; i++) inst.hitEntityIds.add(outDmg[i].entityId);
    } else if (def.shape === 'multi_circle') {
      inst.subPhase = 'salvo';
      for (const pt of inst.salvoPoints) {
        if (!pt.detonated && inst.elapsedInPhase >= pt.triggerAt) {
          pt.detonated = true;
          applyCircleDamage(inst, pt.x, pt.z, def.radius, entities, outDmg, outSt);
        }
      }
    } else if (def.shape === 'global_weather') {
      inst.subPhase = 'weather';
      inst.tickAccum += dt;
      if (inst.tickAccum >= def.tickIntervalSeconds) {
        inst.tickAccum -= def.tickIntervalSeconds;
        for (const ent of entities) {
          if (!ent || ent.alive === false) continue;
          const res = resolveHitDamageAndKnockback(def, ent, 0, 0, inst.windDir[0], inst.windDir[1], playerHitCap);
          if (res.skipped) { if (res.mod.statusTag) outSt.push({ hazardId: def.id, instanceId: inst.instanceId, entityId: ent.id, status: res.mod.statusTag }); continue; }
          outDmg.push({ hazardId: def.id, instanceId: inst.instanceId, entityId: ent.id, isPlayer: Boolean(ent.isPlayer || ent.team === 'player'), damage: res.damage, isHeal: res.isHeal, knockback: res.knockback, subPhase: inst.subPhase });
          outSt.push({ hazardId: def.id, instanceId: inst.instanceId, entityId: ent.id, status: def.id, windDir: def.windForce ? inst.windDir : undefined, armorCorrosionScale: res.mod.armorCorrosionScale, moveSpeedScale: res.mod.moveSpeedScale });
        }
      }
    } else if (def.hitMode === 'burst') {
      inst.subPhase = 'burst';
      if (!inst.burstFired) { inst.burstFired = true; applyCircleDamage(inst, inst.targetPos[0], inst.targetPos[1], def.radius, entities, outDmg, outSt); }
    } else {
      inst.subPhase = 'area_dot';
      inst.tickAccum += dt;
      if (inst.tickAccum >= def.tickIntervalSeconds) {
        inst.tickAccum -= def.tickIntervalSeconds;
        applyCircleDamage(inst, inst.targetPos[0], inst.targetPos[1], def.radius, entities, outDmg, outSt);
      }
    }
    return inst.elapsedInPhase >= def.activeSeconds;
  }

  function stepSingleInstance(inst, dt, entities, outDmg, outSt) {
    const def = inst.definition;
    if (inst.phase === HAZARD_PHASE.TELEGRAPH) {
      inst.elapsedInPhase += dt;
      if (def.shape === 'tracking_circle' && inst.elapsedInPhase < def.telegraphSeconds - (def.lockBeforeEruptSeconds || 0.4)) {
        const tgt = entities.find((e) => e && e.alive !== false && (e.isPlayer || e.team === 'player')) || entities.find((e) => e && e.alive !== false);
        if (tgt) {
          const [tx, tz] = getEntityXZ(tgt), dx = tx - inst.targetPos[0], dz = tz - inst.targetPos[1], d = Math.hypot(dx, dz);
          if (d > 0.05) {
            const mv = Math.min(d, def.trackSpeed * dt);
            inst.targetPos = [round3(inst.targetPos[0] + (dx / d) * mv), round3(inst.targetPos[1] + (dz / d) * mv)];
          }
        }
      }
      if (inst.elapsedInPhase >= def.telegraphSeconds) {
        inst.phase = HAZARD_PHASE.ACTIVE;
        inst.elapsedInPhase = 0;
        inst.tickAccum = def.tickIntervalSeconds || 0;
        return stepActiveHazard(inst, 0.001, entities, outDmg, outSt);
      }
      return false;
    }
    return stepActiveHazard(inst, dt, entities, outDmg, outSt);
  }

  function toRenderTelegraph(inst) {
    const def = inst.definition;
    const dur = inst.phase === HAZARD_PHASE.TELEGRAPH ? def.telegraphSeconds : def.activeSeconds;
    return {
      instanceId: inst.instanceId, hazardId: def.id, displayName: def.displayName, phase: inst.phase, subPhase: inst.subPhase,
      progress: Number(clamp(inst.elapsedInPhase / Math.max(0.01, dur), 0, 1).toFixed(4)),
      remainingSeconds: round3(Math.max(0, dur - inst.elapsedInPhase)),
      shape: def.shape, radius: def.radius || 0, corridorWidth: def.corridorWidth || 0,
      targetPos: inst.targetPos, startPos: inst.startPos, endPos: inst.endPos, actorPos: inst.actorPos,
      windDir: inst.windDir, salvoPoints: inst.salvoPoints, rollElapsedSeconds: inst.rollElapsedSeconds,
      color: def.telegraphColor, style: def.telegraphStyle,
    };
  }

  return {
    /**
     * 玩家主动碰触场景机关（如 3s 延时爆雷），开启倒计时供玩家拉怪进圈引爆敌我双伤。
     * @param {string} [hazardId='delayed_mine'] - 交互机关事件 ID。
     * @param {[number, number]} [position=[0,0]] - 机关世界 XZ 坐标。
     * @returns {{ triggered: boolean, instance: Object | null, reason?: string }}
     */
    triggerInteractiveHazard(hazardId = 'delayed_mine', position = [0, 0]) {
      const def = getHazardDefinition(hazardId);
      if (interactiveList.length >= maxInteractive) return { triggered: false, instance: null, reason: 'max_interactive_hazards_reached' };
      const inst = buildScheduledInstance(++seqCounter, def.id, normalizeArenaBounds(), rng, { x: position[0], z: position[1] });
      interactiveList.push(inst);
      return { triggered: true, instance: toRenderTelegraph(inst) };
    },

    /**
     * 按确定性配置强制启动指定事件（供波次剧本与单测直接驱动）。
     * @param {string} hazardId - 事件 ID。
     * @param {Object} [arenaBounds] - 竞技场边界。
     * @param {Object} [overrides] - 可选坐标/路径覆盖。
     * @returns {Object} 启动后的事件预警视图。
     */
    forceStartHazard(hazardId, arenaBounds, overrides = {}) {
      activeScheduled = buildScheduledInstance(++seqCounter, hazardId, normalizeArenaBounds(arenaBounds), rng, overrides);
      lastHazardId = hazardId;
      directorPhase = HAZARD_PHASE.TELEGRAPH;
      calmTimer = 0;
      return toRenderTelegraph(activeScheduled);
    },

    /**
     * 固定步长推进导演器状态机，返回当帧所有敌我双伤事件、状态效果与渲染预警几何。
     * @param {number} dtSeconds - 时间步长（秒，自动钳制 <= 0.1s）。
     * @param {Object} [arenaBounds] - 战场包围盒 { minX, maxX, minZ, maxZ }。
     * @param {Array<Object>} [entities=[]] - 场上全部敌我单位列表。
     * @returns {{ phase: string, calmRemainingSeconds: number, activeScheduled: Object | null, interactiveHazards: Object[], damageEvents: Object[], statusEvents: Object[], renderTelegraphs: Object[] }}
     */
    step(dtSeconds, arenaBounds, entities = []) {
      const dt = clamp(Number(dtSeconds) || 0, 0, 0.1);
      const bounds = normalizeArenaBounds(arenaBounds);
      const damageEvents = [], statusEvents = [];

      if (activeScheduled) {
        if (stepSingleInstance(activeScheduled, dt, entities, damageEvents, statusEvents)) {
          calmTimer = round3(Math.max(minCalmSeconds, activeScheduled.definition.cooldownSeconds * calmScale));
          activeScheduled = null;
          directorPhase = HAZARD_PHASE.CALM_COOLDOWN;
        } else {
          directorPhase = activeScheduled.phase;
        }
      } else {
        calmTimer = Math.max(0, calmTimer - dt);
        if (calmTimer <= 0) {
          const nextId = pickNextScheduledId();
          if (nextId) {
            activeScheduled = buildScheduledInstance(++seqCounter, nextId, bounds, rng);
            lastHazardId = nextId;
            directorPhase = HAZARD_PHASE.TELEGRAPH;
          } else {
            directorPhase = HAZARD_PHASE.IDLE;
          }
        } else {
          directorPhase = lastHazardId ? HAZARD_PHASE.CALM_COOLDOWN : HAZARD_PHASE.IDLE;
        }
      }

      for (let i = interactiveList.length - 1; i >= 0; i--) {
        if (stepSingleInstance(interactiveList[i], dt, entities, damageEvents, statusEvents)) interactiveList.splice(i, 1);
      }

      const activeView = activeScheduled ? toRenderTelegraph(activeScheduled) : null;
      const interactiveViews = interactiveList.map(toRenderTelegraph);
      return {
        phase: directorPhase, calmRemainingSeconds: round3(calmTimer),
        activeScheduled: activeView, interactiveHazards: interactiveViews,
        damageEvents, statusEvents, renderTelegraphs: activeView ? [activeView, ...interactiveViews] : interactiveViews,
      };
    },

    getSnapshot() {
      return { seed: currentSeed, phase: directorPhase, calmRemainingSeconds: round3(calmTimer), activeScheduled: activeScheduled ? toRenderTelegraph(activeScheduled) : null, interactiveCount: interactiveList.length };
    },

    reset(newSeed = currentSeed) {
      currentSeed = Number(newSeed); rng = createMulberry32(currentSeed);
      directorPhase = HAZARD_PHASE.IDLE; calmTimer = initialCalm;
      activeScheduled = null; lastHazardId = ''; seqCounter = 0; interactiveList.length = 0;
    },
  };
}
