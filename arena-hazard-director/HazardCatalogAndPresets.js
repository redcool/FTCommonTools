// HazardCatalogAndPresets.js — 全工作室通用 9 类「敌我双伤」废土动态场景事件预设目录与阵营倍率规则。
// 零 DOM、零 Three.js、零跨模块 import，跨 FeiTuTeamPrj / FeiTuCart / FeiTuGameWorld / FeiTuGamePrj_rpg 直接复用。

export const HAZARD_PHASE = Object.freeze({
  IDLE: 'IDLE',
  TELEGRAPH: 'TELEGRAPH',
  ACTIVE: 'ACTIVE',
  CALM_COOLDOWN: 'CALM_COOLDOWN',
});

export const HAZARD_IDS = Object.freeze([
  'delayed_mine',
  'toxic_gas',
  'dust_storm',
  'black_rain',
  'killer_mech_stampede',
  'apocalypse_artillery',
  'blood_vines',
  'mutant_bear_ambush',
  'mutant_mole_bite',
]);

function deepFreeze(target) {
  if (!target || typeof target !== 'object' || Object.isFrozen(target)) return target;
  Object.freeze(target);
  for (const value of Object.values(target)) deepFreeze(value);
  return target;
}

/**
 * 全部 9 类人类亲定废土敌我双伤场景事件完整目录。
 * - 所有事件 telegraphSeconds 严格落在 [3.0, 6.0] 秒区间，给玩家充足识别、走位与诱怪反应窗口；
 * - enemyDamageScale 默认 1.8x~3.0x，鼓励玩家主动把尸群/变异兽/机械引入危险区借刀杀人；
 * - factionModifiers 显式定义阵营免疫（如 robot 免疫毒气/黑雨）与生态异化（如 zombie 受毒气小幅狂暴回血）。
 */
export const WASTELAND_HAZARD_CATALOG = deepFreeze({
  delayed_mine: {
    id: 'delayed_mine',
    displayName: '3秒延时爆雷机关',
    triggerMode: 'player_touch',
    telegraphSeconds: 3.0,
    activeSeconds: 0.35,
    cooldownSeconds: 8.0,
    shape: 'circle',
    radius: 4.5,
    baseDamage: 48,
    friendlyDamageScale: 1.0,
    enemyDamageScale: 2.6,
    knockbackForce: 14.0,
    hitMode: 'burst',
    telegraphColor: '#FF4433',
    telegraphStyle: 'expanding_pulse_ring',
    factionModifiers: {},
  },
  toxic_gas: {
    id: 'toxic_gas',
    displayName: '废土毒气云',
    triggerMode: 'director_schedule',
    telegraphSeconds: 4.0,
    activeSeconds: 7.0,
    cooldownSeconds: 11.0,
    shape: 'circle',
    radius: 6.5,
    baseDamage: 10,
    friendlyDamageScale: 1.0,
    enemyDamageScale: 2.0,
    knockbackForce: 0.0,
    hitMode: 'periodic',
    tickIntervalSeconds: 0.5,
    telegraphColor: '#66CC44',
    telegraphStyle: 'seeping_mist_ring',
    factionModifiers: {
      robot: { damageScale: 0.0, immune: true, statusTag: 'immune_toxic' },
      zombie: { damageScale: -0.35, healInstead: true, rageSpeedScale: 1.18, statusTag: 'toxic_frenzy' },
    },
  },
  dust_storm: {
    id: 'dust_storm',
    displayName: '废土沙尘风暴',
    triggerMode: 'director_schedule',
    telegraphSeconds: 5.0,
    activeSeconds: 8.0,
    cooldownSeconds: 13.0,
    shape: 'global_weather',
    radius: 0,
    windForce: 6.8,
    projectileDriftScale: 0.35,
    baseDamage: 4,
    friendlyDamageScale: 0.75,
    enemyDamageScale: 1.8,
    knockbackForce: 6.8,
    hitMode: 'periodic',
    tickIntervalSeconds: 0.5,
    telegraphColor: '#D8A24A',
    telegraphStyle: 'wind_stream_arrows',
    factionModifiers: {
      robot: { knockbackScale: 0.5, damageScale: 0.6 },
    },
  },
  black_rain: {
    id: 'black_rain',
    displayName: '腐蚀黑雨',
    triggerMode: 'director_schedule',
    telegraphSeconds: 5.0,
    activeSeconds: 8.5,
    cooldownSeconds: 13.0,
    shape: 'global_weather',
    radius: 0,
    armorCorrosionScale: 0.25,
    moveSpeedScale: 0.85,
    baseDamage: 6,
    friendlyDamageScale: 0.9,
    enemyDamageScale: 1.9,
    knockbackForce: 0.0,
    hitMode: 'periodic',
    tickIntervalSeconds: 0.6,
    telegraphColor: '#4A5568',
    telegraphStyle: 'dark_cloud_veil',
    factionModifiers: {
      robot: { damageScale: 0.0, immune: true, armorCorrosionScale: 0.0, moveSpeedScale: 1.0, statusTag: 'immune_corrosion' },
    },
  },
  killer_mech_stampede: {
    id: 'killer_mech_stampede',
    displayName: '杀人机械群体冲刺波',
    triggerMode: 'director_schedule',
    telegraphSeconds: 4.5,
    activeSeconds: 2.4,
    cooldownSeconds: 12.0,
    shape: 'corridor_sweep',
    corridorWidth: 5.2,
    radius: 2.6,
    baseDamage: 42,
    friendlyDamageScale: 1.0,
    enemyDamageScale: 2.8,
    knockbackForce: 16.0,
    hitMode: 'sweep_once',
    telegraphColor: '#FF2E2E',
    telegraphStyle: 'charge_lane_chevrons',
    factionModifiers: {
      robot: { damageScale: 0.75, knockbackScale: 0.8 },
    },
  },
  apocalypse_artillery: {
    id: 'apocalypse_artillery',
    displayName: '天启远程炮击',
    triggerMode: 'director_schedule',
    telegraphSeconds: 3.5,
    activeSeconds: 2.6,
    cooldownSeconds: 11.5,
    shape: 'multi_circle',
    salvoCount: 5,
    staggerSeconds: 0.45,
    radius: 3.6,
    baseDamage: 46,
    friendlyDamageScale: 1.0,
    enemyDamageScale: 2.5,
    knockbackForce: 13.5,
    hitMode: 'salvo_burst',
    telegraphColor: '#FF5522',
    telegraphStyle: 'crosshair_cluster',
    factionModifiers: {},
  },
  blood_vines: {
    id: 'blood_vines',
    displayName: '血色藤蔓袭击',
    triggerMode: 'director_schedule',
    telegraphSeconds: 3.5,
    activeSeconds: 4.5,
    cooldownSeconds: 10.5,
    shape: 'circle',
    radius: 4.2,
    rootSeconds: 1.2,
    baseDamage: 16,
    friendlyDamageScale: 1.0,
    enemyDamageScale: 2.2,
    knockbackForce: 3.5,
    hitMode: 'periodic',
    tickIntervalSeconds: 0.6,
    telegraphColor: '#B81D38',
    telegraphStyle: 'cracked_crimson_pulse',
    factionModifiers: {
      mutant: { damageScale: 0.8 },
    },
  },
  mutant_bear_ambush: {
    id: 'mutant_bear_ambush',
    displayName: '变异熊定点翻滚突袭',
    triggerMode: 'director_schedule',
    telegraphSeconds: 4.0,
    activeSeconds: 4.8,
    chargeSeconds: 0.7,
    rollSeconds: 3.0,
    fleeSeconds: 1.1,
    cooldownSeconds: 13.0,
    shape: 'ambush_roller',
    radius: 3.8,
    baseDamage: 32,
    friendlyDamageScale: 1.0,
    enemyDamageScale: 3.0,
    knockbackForce: 15.0,
    hitMode: 'periodic',
    tickIntervalSeconds: 0.5,
    telegraphColor: '#FF7A22',
    telegraphStyle: 'border_roar_charge_arrow',
    factionModifiers: {},
  },
  mutant_mole_bite: {
    id: 'mutant_mole_bite',
    displayName: '变异鼹鼠地底撕咬',
    triggerMode: 'director_schedule',
    telegraphSeconds: 3.0,
    lockBeforeEruptSeconds: 0.45,
    activeSeconds: 1.1,
    cooldownSeconds: 9.5,
    shape: 'tracking_circle',
    radius: 2.6,
    trackSpeed: 4.8,
    baseDamage: 34,
    friendlyDamageScale: 1.0,
    enemyDamageScale: 2.4,
    knockbackForce: 9.5,
    hitMode: 'burst',
    telegraphColor: '#C8783C',
    telegraphStyle: 'burrow_mound_trail',
    factionModifiers: {},
  },
});

/**
 * 按 ID 获取只读事件定义；未知 ID 抛出清晰中文错误。
 * @param {string} hazardId - 事件 ID。
 * @returns {Object} 只读事件预设对象。
 */
export function getHazardDefinition(hazardId) {
  const definition = WASTELAND_HAZARD_CATALOG[hazardId];
  if (!definition) {
    throw new Error(`未知废土场景事件 ID: "${hazardId}"（合法值：${HAZARD_IDS.join(', ')}）`);
  }
  return definition;
}

/**
 * 返回全部支持自动定时轮播调度的事件 ID（排除需玩家主动碰触触发的 delayed_mine）。
 * @returns {string[]} 可调度事件 ID 列表。
 */
export function listScheduledHazardIds() {
  return HAZARD_IDS.filter((id) => WASTELAND_HAZARD_CATALOG[id].triggerMode === 'director_schedule');
}

/**
 * 解析特定阵营（human / robot / zombie / mutant / mech 等）在指定事件下的免伤、狂暴或击退修正。
 * @param {Object} definition - 事件预设。
 * @param {string} [faction='human'] - 实体阵营标识。
 * @returns {{ immune: boolean, damageScale: number, healInstead: boolean, knockbackScale: number, rageSpeedScale: number, armorCorrosionScale: number, moveSpeedScale: number, statusTag: string }}
 */
export function resolveFactionHazardModifier(definition, faction = 'human') {
  const key = String(faction || 'human').toLowerCase();
  const raw = definition?.factionModifiers?.[key] || {};
  const immune = Boolean(raw.immune);
  return {
    immune,
    damageScale: immune ? 0.0 : (Number.isFinite(raw.damageScale) ? raw.damageScale : 1.0),
    healInstead: Boolean(raw.healInstead),
    knockbackScale: Number.isFinite(raw.knockbackScale) ? raw.knockbackScale : (immune ? 0.0 : 1.0),
    rageSpeedScale: Number.isFinite(raw.rageSpeedScale) ? raw.rageSpeedScale : 1.0,
    armorCorrosionScale: Number.isFinite(raw.armorCorrosionScale) ? raw.armorCorrosionScale : Number(definition?.armorCorrosionScale || 0),
    moveSpeedScale: Number.isFinite(raw.moveSpeedScale) ? raw.moveSpeedScale : Number(definition?.moveSpeedScale || 1),
    statusTag: typeof raw.statusTag === 'string' ? raw.statusTag : '',
  };
}

/**
 * 校验事件目录是否全部满足 3~6s 强预警与敌我双伤设计规范。
 * @param {Object} [catalog=WASTELAND_HAZARD_CATALOG] - 待校验目录。
 * @returns {{ valid: boolean, errors: string[], count: number }}
 */
export function validateHazardCatalog(catalog = WASTELAND_HAZARD_CATALOG) {
  const errors = [];
  const entries = Object.values(catalog || {});
  for (const def of entries) {
    if (!def || typeof def.id !== 'string') { errors.push('存在缺少 id 的事件条目'); continue; }
    if (def.telegraphSeconds < 3.0 || def.telegraphSeconds > 6.0) {
      errors.push(`${def.id} 预警时长 ${def.telegraphSeconds}s 超出 [3.0, 6.0]s 规范`);
    }
    if (!(def.activeSeconds > 0) || !(def.cooldownSeconds > 0)) {
      errors.push(`${def.id} activeSeconds 与 cooldownSeconds 必须为正数`);
    }
    if (def.enemyDamageScale < 1.5) {
      errors.push(`${def.id} enemyDamageScale (${def.enemyDamageScale}) 应 >= 1.5 以鼓励玩家诱怪`);
    }
  }
  return { valid: errors.length === 0, errors, count: entries.length };
}
