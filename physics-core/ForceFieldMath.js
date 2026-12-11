// ForceFieldMath.js — L1/L2 纯数学统一力场核（正反径向爆炸 / 漩涡 / 定向风 / 浮力与阻力，零 GC、零 DOM、零跨模块 import）。

export const FORCE_FIELD_TYPES = Object.freeze({
  RADIAL_EXPLOSION: 'radial_explosion', // strength > 0 正爆炸外推；strength < 0 负爆炸内吸坍缩
  VORTEX: 'vortex',                     // 绕轴漩涡切向加速 + 可配径向内吸与上升气流
  DIRECTIONAL_WIND: 'directional_wind', // 定向风场（支持阵风正弦脉动，无缝联动 WeatherSystem）
  BUOYANCY_DRAG: 'buoyancy_drag',       // 水体/泥沼浮力与速度阻力（无缝联动 Phase F2 水体）
});

export const FORCE_FIELD_SHAPES = Object.freeze({
  SPHERE: 'sphere',
  BOX: 'box',
  GLOBAL: 'global',
});

export const FORCE_FIELD_FALLOFFS = Object.freeze({
  LINEAR: 'linear',
  INVERSE_SQUARE: 'inverse_square',
  SMOOTHSTEP: 'smoothstep',
  CONSTANT: 'constant',
});

const EPSILON = 1e-6;

function sanitizeFinite(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * 构造并校验统一力场纯数据描述符。
 */
export function createForceFieldDescriptor(spec = {}) {
  const id = String(spec.id || `field_${Math.floor(Math.random() * 1e6)}`);
  const type = Object.values(FORCE_FIELD_TYPES).includes(spec.type)
    ? spec.type
    : FORCE_FIELD_TYPES.RADIAL_EXPLOSION;
  const shape = Object.values(FORCE_FIELD_SHAPES).includes(spec.shape)
    ? spec.shape
    : (type === FORCE_FIELD_TYPES.DIRECTIONAL_WIND ? FORCE_FIELD_SHAPES.GLOBAL : FORCE_FIELD_SHAPES.SPHERE);
  const falloff = Object.values(FORCE_FIELD_FALLOFFS).includes(spec.falloff)
    ? spec.falloff
    : FORCE_FIELD_FALLOFFS.LINEAR;

  const pos = Array.isArray(spec.position)
    ? [sanitizeFinite(spec.position[0], 0), sanitizeFinite(spec.position[1], 0), sanitizeFinite(spec.position[2], 0)]
    : [sanitizeFinite(spec.position?.x, 0), sanitizeFinite(spec.position?.y, 0), sanitizeFinite(spec.position?.z, 0)];

  const rawDir = Array.isArray(spec.direction)
    ? [sanitizeFinite(spec.direction[0], 1), sanitizeFinite(spec.direction[1], 0), sanitizeFinite(spec.direction[2], 0)]
    : [sanitizeFinite(spec.direction?.x, 1), sanitizeFinite(spec.direction?.y, 0), sanitizeFinite(spec.direction?.z, 0)];
  const dirLen = Math.hypot(rawDir[0], rawDir[1], rawDir[2]);
  const dir = dirLen > EPSILON ? [rawDir[0] / dirLen, rawDir[1] / dirLen, rawDir[2] / dirLen] : [1, 0, 0];

  const halfExtents = Array.isArray(spec.halfExtents)
    ? [Math.max(0.1, Math.abs(sanitizeFinite(spec.halfExtents[0], 4))), Math.max(0.1, Math.abs(sanitizeFinite(spec.halfExtents[1], 4))), Math.max(0.1, Math.abs(sanitizeFinite(spec.halfExtents[2], 4)))]
    : [Math.max(0.1, Math.abs(sanitizeFinite(spec.halfExtents?.x, 4))), Math.max(0.1, Math.abs(sanitizeFinite(spec.halfExtents?.y, 4))), Math.max(0.1, Math.abs(sanitizeFinite(spec.halfExtents?.z, 4)))];

  return {
    id,
    type,
    shape,
    falloff,
    position: pos,
    direction: dir,
    radius: Math.max(0.1, sanitizeFinite(spec.radius, 8.0)),
    halfExtents,
    strength: sanitizeFinite(spec.strength, 25.0),
    tangentialStrength: sanitizeFinite(spec.tangentialStrength, 18.0),
    inwardPullStrength: sanitizeFinite(spec.inwardPullStrength, 8.0),
    updraftStrength: sanitizeFinite(spec.updraftStrength, 4.0),
    gustAmplitude: sanitizeFinite(spec.gustAmplitude, 0.0),
    gustFrequency: sanitizeFinite(spec.gustFrequency, 1.5),
    fluidLevelY: sanitizeFinite(spec.fluidLevelY, 0.0),
    buoyancyStrength: sanitizeFinite(spec.buoyancyStrength, 16.0),
    linearDrag: Math.max(0, sanitizeFinite(spec.linearDrag, 2.5)),
    active: spec.active !== false,
    layerMask: (spec.layerMask ?? 0xffffffff) >>> 0,
  };
}

function computeFalloffFactor(normalizedDist, falloffMode) {
  if (normalizedDist >= 1) return 0;
  if (falloffMode === FORCE_FIELD_FALLOFFS.CONSTANT) return 1;
  if (falloffMode === FORCE_FIELD_FALLOFFS.SMOOTHSTEP) {
    const t = 1 - clamp01(normalizedDist);
    return t * t * (3 - 2 * t);
  }
  if (falloffMode === FORCE_FIELD_FALLOFFS.INVERSE_SQUARE) {
    const d = normalizedDist * 3.0;
    return 1 / (1 + d * d);
  }
  return 1 - clamp01(normalizedDist);
}

/**
 * 零 GC 求值单个力场在指定空间点产生的加速度/合力（直接累加写入 outForce）。
 */
export function evaluateForceFieldAtPoint(field, px, py, pz, vx, vy, vz, timeSeconds, outForce) {
  if (!field || !field.active) return false;

  const fx = field.position[0];
  const fy = field.position[1];
  const fz = field.position[2];
  const dx = px - fx;
  const dy = py - fy;
  const dz = pz - fz;

  let weight = 1.0;
  let dist = Math.hypot(dx, dy, dz);

  if (field.shape === FORCE_FIELD_SHAPES.SPHERE) {
    if (dist >= field.radius) return false;
    weight = computeFalloffFactor(dist / field.radius, field.falloff);
  } else if (field.shape === FORCE_FIELD_SHAPES.BOX) {
    const nx = Math.abs(dx) / field.halfExtents[0];
    const ny = Math.abs(dy) / field.halfExtents[1];
    const nz = Math.abs(dz) / field.halfExtents[2];
    const maxN = Math.max(nx, ny, nz);
    if (maxN >= 1.0) return false;
    weight = computeFalloffFactor(maxN, field.falloff);
  }

  if (weight <= 1e-6) return false;

  if (field.type === FORCE_FIELD_TYPES.RADIAL_EXPLOSION) {
    // 正 strength 向外爆推，负 strength 向中心内吸坍缩
    if (dist <= EPSILON) {
      outForce.y += field.strength * weight * 0.5;
      return true;
    }
    const invD = 1 / dist;
    const mag = field.strength * weight;
    outForce.x += dx * invD * mag;
    outForce.y += dy * invD * mag;
    outForce.z += dz * invD * mag;
    return true;
  }

  if (field.type === FORCE_FIELD_TYPES.VORTEX) {
    // 绕 field.direction（默认 Y 轴）切向旋转 + 径向内吸 + 垂直上升气流
    const ax = field.direction[0];
    const ay = field.direction[1];
    const az = field.direction[2];
    const proj = dx * ax + dy * ay + dz * az;
    const rx = dx - ax * proj;
    const ry = dy - ay * proj;
    const rz = dz - az * proj;
    const rLen = Math.hypot(rx, ry, rz);
    if (rLen > EPSILON) {
      const invR = 1 / rLen;
      const nrx = rx * invR;
      const nry = ry * invR;
      const nrz = rz * invR;
      // tangent = cross(axis, radial)
      const tx = ay * nrz - az * nry;
      const ty = az * nrx - ax * nrz;
      const tz = ax * nry - ay * nrx;
      const tang = field.tangentialStrength * weight;
      const pull = field.inwardPullStrength * weight;
      outForce.x += tx * tang - nrx * pull;
      outForce.y += ty * tang - nry * pull;
      outForce.z += tz * tang - nrz * pull;
    }
    const up = field.updraftStrength * weight;
    outForce.x += ax * up;
    outForce.y += ay * up;
    outForce.z += az * up;
    return true;
  }

  if (field.type === FORCE_FIELD_TYPES.DIRECTIONAL_WIND) {
    const gust = field.gustAmplitude !== 0
      ? Math.sin(timeSeconds * field.gustFrequency + px * 0.35 + pz * 0.25) * field.gustAmplitude
      : 0;
    const mag = (field.strength + gust) * weight;
    outForce.x += field.direction[0] * mag;
    outForce.y += field.direction[1] * mag;
    outForce.z += field.direction[2] * mag;
    return true;
  }

  if (field.type === FORCE_FIELD_TYPES.BUOYANCY_DRAG) {
    const depth = field.fluidLevelY - py;
    if (depth <= 0) return false;
    const submerge = clamp01(depth * 0.85);
    outForce.y += field.buoyancyStrength * submerge * weight;
    const drag = field.linearDrag * submerge * weight;
    outForce.x -= vx * drag;
    outForce.y -= vy * drag;
    outForce.z -= vz * drag;
    return true;
  }

  return false;
}

/**
 * 零 GC 累加多个活跃力场在目标点的合加速度。
 */
export function evaluateForceFieldsSum(fields, px, py, pz, vx, vy, vz, timeSeconds, outForce) {
  outForce.x = 0;
  outForce.y = 0;
  outForce.z = 0;
  let activeHits = 0;
  for (let i = 0; i < fields.length; i += 1) {
    if (evaluateForceFieldAtPoint(fields[i], px, py, pz, vx, vy, vz, timeSeconds, outForce)) {
      activeHits += 1;
    }
  }
  return activeHits;
}

/**
 * 大世界 ±100m 原点漂移同步力场中心与水面高度。
 */
export function shiftForceFieldDescriptor(field, dx, dy, dz) {
  if (!field) return;
  field.position[0] += Number(dx) || 0;
  field.position[1] += Number(dy) || 0;
  field.position[2] += Number(dz) || 0;
  if (field.type === FORCE_FIELD_TYPES.BUOYANCY_DRAG) {
    field.fluidLevelY += Number(dy) || 0;
  }
}
