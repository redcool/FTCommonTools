// PhysicsCoreContracts.js — L1/L2 纯数学物理核心契约：10 组碰撞分层矩阵、物理材质表与 60Hz 定长步进时钟。
// 严守 FTCommonTools 铁律：零 DOM、零 Three.js、零跨模块 import、零外部依赖。

export const COLLISION_LAYERS = Object.freeze({
  STATIC_WORLD: 1 << 0,
  CHARACTER: 1 << 1,
  VEHICLE: 1 << 2,
  PROJECTILE: 1 << 3,
  TRIGGER: 1 << 4,
  CAMERA_COLLISION: 1 << 5,
  CAMERA_DITHER: 1 << 6,
  RAGDOLL: 1 << 7,
  PARTICLE: 1 << 8,
  INTERACTABLE: 1 << 9,
  ALL: 0xffffffff,
});

export const COLLISION_LAYER_NAMES = Object.freeze([
  'STATIC_WORLD',
  'CHARACTER',
  'VEHICLE',
  'PROJECTILE',
  'TRIGGER',
  'CAMERA_COLLISION',
  'CAMERA_DITHER',
  'RAGDOLL',
  'PARTICLE',
  'INTERACTABLE',
]);

function layerBitToIndex(layerBit) {
  const b = (Number(layerBit) >>> 0);
  if (b === 0 || (b & (b - 1)) !== 0) return -1;
  return 31 - Math.clz32(b);
}

/**
 * 创建 10 组标准碰撞分层与过滤矩阵（对称位掩码，O(1) 查询，零 GC）。
 */
export function createCollisionLayerMatrix(options = {}) {
  const masks = new Uint32Array(32);

  function setPairEnabled(layerA, layerB, enabled = true) {
    const idxA = layerBitToIndex(layerA);
    const idxB = layerBitToIndex(layerB);
    if (idxA < 0 || idxB < 0) {
      throw new Error(`非法单层位掩码: layerA=${layerA}, layerB=${layerB}`);
    }
    if (enabled) {
      masks[idxA] = (masks[idxA] | (1 << idxB)) >>> 0;
      masks[idxB] = (masks[idxB] | (1 << idxA)) >>> 0;
    } else {
      masks[idxA] = (masks[idxA] & ~(1 << idxB)) >>> 0;
      masks[idxB] = (masks[idxB] & ~(1 << idxA)) >>> 0;
    }
  }

  function resetDefaults() {
    masks.fill(0);
    const L = COLLISION_LAYERS;

    // 静态世界与常规物理实体及相机防穿墙层碰撞
    setPairEnabled(L.STATIC_WORLD, L.CHARACTER, true);
    setPairEnabled(L.STATIC_WORLD, L.VEHICLE, true);
    setPairEnabled(L.STATIC_WORLD, L.PROJECTILE, true);
    setPairEnabled(L.STATIC_WORLD, L.CAMERA_COLLISION, true);
    setPairEnabled(L.STATIC_WORLD, L.RAGDOLL, true);
    setPairEnabled(L.STATIC_WORLD, L.PARTICLE, true);
    setPairEnabled(L.STATIC_WORLD, L.INTERACTABLE, true);

    // 实体间常规交互
    setPairEnabled(L.CHARACTER, L.CHARACTER, true);
    setPairEnabled(L.CHARACTER, L.VEHICLE, true);
    setPairEnabled(L.CHARACTER, L.PROJECTILE, true);
    setPairEnabled(L.CHARACTER, L.TRIGGER, true);
    setPairEnabled(L.CHARACTER, L.INTERACTABLE, true);
    setPairEnabled(L.CHARACTER, L.PARTICLE, true);

    setPairEnabled(L.VEHICLE, L.VEHICLE, true);
    setPairEnabled(L.VEHICLE, L.PROJECTILE, true);
    setPairEnabled(L.VEHICLE, L.TRIGGER, true);
    setPairEnabled(L.VEHICLE, L.RAGDOLL, true);
    setPairEnabled(L.VEHICLE, L.PARTICLE, true);

    setPairEnabled(L.PROJECTILE, L.RAGDOLL, true);
    setPairEnabled(L.PROJECTILE, L.INTERACTABLE, true);

    // 相机防穿墙与屏门透明层严格解耦：
    // - CAMERA_COLLISION 仅与 STATIC_WORLD / CAMERA_COLLISION 碰撞（触发弹簧臂瞬切缩臂）
    // - CAMERA_DITHER 绝不阻挡 CAMERA_COLLISION（小柱子/家具/角色只触发 Dither 透视，不撞停弹簧臂）
    setPairEnabled(L.CAMERA_COLLISION, L.CAMERA_COLLISION, true);
    setPairEnabled(L.CAMERA_DITHER, L.CAMERA_DITHER, true);
    setPairEnabled(L.CAMERA_DITHER, L.CHARACTER, true);
    setPairEnabled(L.CAMERA_DITHER, L.INTERACTABLE, true);

    setPairEnabled(L.RAGDOLL, L.RAGDOLL, true);
    setPairEnabled(L.PARTICLE, L.PARTICLE, true);
  }

  resetDefaults();

  if (Array.isArray(options.overrides)) {
    for (let i = 0; i < options.overrides.length; i += 1) {
      const ov = options.overrides[i];
      if (ov && ov.layerA !== undefined && ov.layerB !== undefined) {
        setPairEnabled(ov.layerA, ov.layerB, Boolean(ov.enabled));
      }
    }
  }

  function getMaskForLayer(layerBit) {
    const idx = layerBitToIndex(layerBit);
    if (idx < 0) return 0;
    return masks[idx];
  }

  function canLayersCollide(layerA, layerB) {
    const idxA = layerBitToIndex(layerA);
    if (idxA < 0) return false;
    return ((masks[idxA] & (layerB >>> 0)) >>> 0) !== 0;
  }

  function matchesMask(entityLayer, queryMask) {
    return (((entityLayer >>> 0) & (queryMask >>> 0)) >>> 0) !== 0;
  }

  return {
    setPairEnabled,
    resetDefaults,
    getMaskForLayer,
    canLayersCollide,
    matchesMask,
    snapshot() {
      const out = {};
      for (let i = 0; i < COLLISION_LAYER_NAMES.length; i += 1) {
        const name = COLLISION_LAYER_NAMES[i];
        out[name] = masks[i];
      }
      return out;
    },
  };
}

export const DEFAULT_PHYSICS_MATERIALS = Object.freeze({
  default: Object.freeze({
    id: 'default',
    staticFriction: 0.6,
    dynamicFriction: 0.45,
    restitution: 0.1,
    surfaceTag: 'concrete',
    audioTag: 'impact_concrete',
    vfxTag: 'dust_puff',
  }),
  concrete: Object.freeze({
    id: 'concrete',
    staticFriction: 0.72,
    dynamicFriction: 0.58,
    restitution: 0.08,
    surfaceTag: 'concrete',
    audioTag: 'impact_concrete',
    vfxTag: 'concrete_chips',
  }),
  metal: Object.freeze({
    id: 'metal',
    staticFriction: 0.48,
    dynamicFriction: 0.34,
    restitution: 0.28,
    surfaceTag: 'metal',
    audioTag: 'impact_metal_clang',
    vfxTag: 'ricochet_sparks',
  }),
  dirt: Object.freeze({
    id: 'dirt',
    staticFriction: 0.8,
    dynamicFriction: 0.65,
    restitution: 0.03,
    surfaceTag: 'dirt',
    audioTag: 'impact_dirt',
    vfxTag: 'dirt_spray',
  }),
  wood: Object.freeze({
    id: 'wood',
    staticFriction: 0.62,
    dynamicFriction: 0.46,
    restitution: 0.16,
    surfaceTag: 'wood',
    audioTag: 'impact_wood',
    vfxTag: 'wood_splinters',
  }),
  water: Object.freeze({
    id: 'water',
    staticFriction: 0.12,
    dynamicFriction: 0.08,
    restitution: 0.0,
    surfaceTag: 'water',
    audioTag: 'impact_water_splash',
    vfxTag: 'water_splash',
  }),
  flesh: Object.freeze({
    id: 'flesh',
    staticFriction: 0.55,
    dynamicFriction: 0.42,
    restitution: 0.05,
    surfaceTag: 'flesh',
    audioTag: 'impact_flesh',
    vfxTag: 'hit_spark',
  }),
});

function sanitizeClamp(value, minV, maxV, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(minV, Math.min(maxV, n));
}

/**
 * 创建物理材质注册表（摩擦、弹性与音效/VFX 语义标签）。
 */
export function createPhysicsMaterialRegistry() {
  const registry = new Map();
  for (const mat of Object.values(DEFAULT_PHYSICS_MATERIALS)) {
    registry.set(mat.id, { ...mat });
  }

  function registerMaterial(spec = {}) {
    if (!spec || typeof spec.id !== 'string' || !spec.id.trim()) {
      throw new Error('registerMaterial 需要非空字符串 id');
    }
    const id = spec.id.trim();
    const record = Object.freeze({
      id,
      staticFriction: sanitizeClamp(spec.staticFriction, 0, 4, 0.6),
      dynamicFriction: sanitizeClamp(spec.dynamicFriction, 0, 4, 0.45),
      restitution: sanitizeClamp(spec.restitution, 0, 1, 0.1),
      surfaceTag: String(spec.surfaceTag || id),
      audioTag: String(spec.audioTag || `impact_${id}`),
      vfxTag: String(spec.vfxTag || 'dust_puff'),
    });
    registry.set(id, record);
    return record;
  }

  function getMaterial(id = 'default') {
    return registry.get(String(id || 'default')) || registry.get('default');
  }

  function combineMaterials(idA, idB) {
    const a = typeof idA === 'object' && idA ? idA : getMaterial(idA);
    const b = typeof idB === 'object' && idB ? idB : getMaterial(idB);
    return {
      staticFriction: Math.sqrt(a.staticFriction * b.staticFriction),
      dynamicFriction: Math.sqrt(a.dynamicFriction * b.dynamicFriction),
      restitution: Math.max(a.restitution, b.restitution),
      primarySurfaceTag: b.surfaceTag,
      primaryAudioTag: b.audioTag,
      primaryVfxTag: b.vfxTag,
    };
  }

  function listMaterials() {
    return Array.from(registry.values());
  }

  return {
    registerMaterial,
    getMaterial,
    combineMaterials,
    listMaterials,
  };
}

/**
 * 创建 60Hz 定长物理步进与渲染插值时钟（防跨刷新率手感漂移与死亡螺旋）。
 * @param {{ fixedDeltaSeconds?: number, maxSubSteps?: number }} [options]
 */
export function createFixedTimestepClock(options = {}) {
  const fixedDeltaSeconds = sanitizeClamp(options.fixedDeltaSeconds, 1 / 240, 1 / 15, 1 / 60);
  const maxSubSteps = Math.max(1, Math.min(16, Math.floor(Number(options.maxSubSteps) || 4)));

  let accumulatorSeconds = 0;
  let totalSimulatedSeconds = 0;
  let totalStepCount = 0;
  let totalClampedFrames = 0;

  function step(frameDeltaSeconds, onFixedStep = null) {
    const rawDt = Math.max(0, Number.isFinite(Number(frameDeltaSeconds)) ? Number(frameDeltaSeconds) : 0);
    const maxAccum = fixedDeltaSeconds * maxSubSteps;
    let clamped = false;
    let nextAccum = accumulatorSeconds + rawDt;
    if (nextAccum > maxAccum) {
      nextAccum = maxAccum;
      clamped = true;
      totalClampedFrames += 1;
    }

    let subSteps = 0;
    while (nextAccum + 1e-9 >= fixedDeltaSeconds && subSteps < maxSubSteps) {
      nextAccum -= fixedDeltaSeconds;
      if (nextAccum < 0) nextAccum = 0;
      subSteps += 1;
      totalStepCount += 1;
      totalSimulatedSeconds += fixedDeltaSeconds;
      if (typeof onFixedStep === 'function') {
        onFixedStep(fixedDeltaSeconds, subSteps - 1, totalSimulatedSeconds);
      }
    }

    accumulatorSeconds = nextAccum;
    const alpha = Math.max(0, Math.min(1, accumulatorSeconds / fixedDeltaSeconds));
    return {
      subSteps,
      fixedDeltaSeconds,
      alpha,
      accumulatorSeconds,
      totalSimulatedSeconds,
      clamped,
    };
  }

  function reset() {
    accumulatorSeconds = 0;
    totalSimulatedSeconds = 0;
    totalStepCount = 0;
    totalClampedFrames = 0;
  }

  function getDiagnostics() {
    return {
      fixedDeltaSeconds,
      maxSubSteps,
      accumulatorSeconds,
      totalSimulatedSeconds,
      totalStepCount,
      totalClampedFrames,
    };
  }

  return {
    step,
    reset,
    getDiagnostics,
  };
}
