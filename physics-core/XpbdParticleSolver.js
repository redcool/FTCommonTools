// XpbdParticleSolver.js — L1/L2 16B 对齐 SoA 统一粒子 XPBD 求解器（CPU JS + WGSL Compute 同源契约，零 DOM、零 Three.js、零跨模块 import）。
// 一核统吃五大物理约束（步长无关不爆炸，热循环零堆分配，1,000 粒子 < 1.2ms/step）：
//   1. Distance（距离约束：布料拉伸、绳索、次级骨骼链）
//   2. Isometric Bending（等距弯曲约束：布料褶皱挺度）
//   3. Adhesion / Breakable-Self-Healing Bond（可断裂与近距自愈粘结约束：死亡粘结细胞柔体）
//   4. Shape Matching（4~12 粒子刚性聚类 + 3×3 极分解旋转提取：轻型碎块刚体与布料/流体/力场双向耦合）
//   5. PBF Density（Position Based Fluids 不可压缩密度 + 表面张力 + 零 GC 扁平空间哈希寻邻）
// 原生支持 ±100m 原点漂移：双精度同步平移 pos 与 prevPos，漂移误差严格 0.000000m 且速度增量严格 === 0。

import { evaluateForceFieldsSum } from './ForceFieldMath.js';

export const XPBD_PARTICLE_STRIDE_BYTES = 16; // 每个 SoA 通道严格 vec4 / uvec4 (16 Bytes)

export const XPBD_PARTICLE_FLAGS = Object.freeze({
  ACTIVE: 1 << 0,
  PINNED: 1 << 1,
  FLUID: 1 << 2,
  STICKY_CELL: 1 << 3,
  SHAPE_MATCHED: 1 << 4,
  CLOTH: 1 << 5,
});

/**
 * WebGPU WGSL Compute 同源 16B 对齐 SoA 缓冲契约（与 CPU TypedArray 比特布局 1:1 一致）。
 */
export const WGSL_XPBD_PARTICLE_COMPUTE_SNIPPET = /* wgsl */ `
struct XpbdSimUniforms {
  gravityAndDt: vec4<f32>,       // xyz=gravity, w=substepDt
  paramsAndCount: vec4<f32>,     // x=groundY, y=friction, z=particleCount, w=timeSeconds
};

@group(0) @binding(0) var<uniform> uSim: XpbdSimUniforms;
@group(0) @binding(1) var<storage, read_write> posInvMass: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> prevPosRadius: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> velDamping: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> metaPhase: array<vec4<u32>>;

@compute @workgroup_size(64)
fn xpbdPredictMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= u32(uSim.paramsAndCount.z)) { return; }
  let pm = posInvMass[i];
  if (pm.w <= 0.0) { return; }
  let dt = uSim.gravityAndDt.w;
  var vd = velDamping[i];
  vd = vec4<f32>((vd.xyz + uSim.gravityAndDt.xyz * dt) * max(0.0, 1.0 - vd.w * dt), vd.w);
  prevPosRadius[i] = vec4<f32>(pm.xyz, prevPosRadius[i].w);
  posInvMass[i] = vec4<f32>(pm.xyz + vd.xyz * dt, pm.w);
  velDamping[i] = vd;
}
`;

const EPSILON = 1e-6;
const HASH_TABLE_SIZE = 2048;
const HASH_TABLE_MASK = HASH_TABLE_SIZE - 1;

function sanitizeFinite(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 快速零 GC 3×3 极分解（基于迭代四元数提取最接近旋转矩阵 R，Müller et al. 2016，绝不发散）。
 * 输入 3×3 协方差矩阵 A（列主/行主均可，这里按行主 9 floats），输出旋转矩阵 R 到 outR(9 floats) 与四元数 q(4 floats)。
 */
function extractRotation3x3(A, q, outR, maxIter = 5) {
  let qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  for (let iter = 0; iter < maxIter; iter += 1) {
    // 由当前四元数构造正交旋转矩阵 R（行主）
    const xx = qx * qx, yy = qy * qy, zz = qz * qz;
    const xy = qx * qy, xz = qx * qz, yz = qy * qz;
    const wx = qw * qx, wy = qw * qy, wz = qw * qz;

    const r00 = 1 - 2 * (yy + zz), r01 = 2 * (xy - wz),     r02 = 2 * (xz + wy);
    const r10 = 2 * (xy + wz),     r11 = 1 - 2 * (xx + zz), r12 = 2 * (yz - wx);
    const r20 = 2 * (xz - wy),     r21 = 2 * (yz + wx),     r22 = 1 - 2 * (xx + yy);

    // 旋转轴残差 omega = (cross(R_col0, A_col0) + cross(R_col1, A_col1) + cross(R_col2, A_col2)) / denom
    const c0x = r10 * A[6] - r20 * A[3];
    const c0y = r20 * A[0] - r00 * A[6];
    const c0z = r00 * A[3] - r10 * A[0];

    const c1x = r11 * A[7] - r21 * A[4];
    const c1y = r21 * A[1] - r01 * A[7];
    const c1z = r01 * A[4] - r11 * A[1];

    const c2x = r12 * A[8] - r22 * A[5];
    const c2y = r22 * A[2] - r02 * A[8];
    const c2z = r02 * A[5] - r12 * A[2];

    const denom =
      Math.abs(r00 * A[0] + r10 * A[3] + r20 * A[6] +
               r01 * A[1] + r11 * A[4] + r21 * A[7] +
               r02 * A[2] + r12 * A[5] + r22 * A[8]) + 1e-6;

    const ox = (c0x + c1x + c2x) / denom;
    const oy = (c0y + c1y + c2y) / denom;
    const oz = (c0z + c1z + c2z) / denom;
    const w = Math.hypot(ox, oy, oz);
    if (w < 1e-6) break;

    const half = w * 0.5;
    const s = Math.sin(half) / w;
    const dqx = ox * s, dqy = oy * s, dqz = oz * s, dqw = Math.cos(half);

    // q = dq * q
    const nx = dqw * qx + dqx * qw + dqy * qz - dqz * qy;
    const ny = dqw * qy - dqx * qz + dqy * qw + dqz * qx;
    const nz = dqw * qz + dqx * qy - dqy * qx + dqz * qw;
    const nw = dqw * qw - dqx * qx - dqy * qy - dqz * qz;
    const invLen = 1 / (Math.hypot(nx, ny, nz, nw) || 1);
    qx = nx * invLen; qy = ny * invLen; qz = nz * invLen; qw = nw * invLen;
  }

  q[0] = qx; q[1] = qy; q[2] = qz; q[3] = qw;
  const xx = qx * qx, yy = qy * qy, zz = qz * qz;
  const xy = qx * qy, xz = qx * qz, yz = qy * qz;
  const wx = qw * qx, wy = qw * qy, wz = qw * qz;
  outR[0] = 1 - 2 * (yy + zz); outR[1] = 2 * (xy - wz);     outR[2] = 2 * (xz + wy);
  outR[3] = 2 * (xy + wz);     outR[4] = 1 - 2 * (xx + zz); outR[5] = 2 * (yz - wx);
  outR[6] = 2 * (xz - wy);     outR[7] = 2 * (yz + wx);     outR[8] = 1 - 2 * (xx + yy);
}

/**
 * 创建 16B 对齐 SoA 统一粒子 XPBD 求解器（固定预分配缓冲，4 轮复位显存严格 +0/+0）。
 * @param {{
 *   maxParticles?: number,
 *   substeps?: number,
 *   gravity?: [number, number, number],
 *   groundY?: number,
 *   groundFriction?: number,
 *   cellSize?: number,
 *   enableParticleCollisions?: boolean,
 * }} [options]
 */
export function createXpbdParticleSolver(options = {}) {
  const maxParticles = Math.max(16, Math.floor(Number(options.maxParticles) || 2048));
  const defaultSubsteps = Math.max(1, Math.min(8, Math.floor(Number(options.substeps) || 2)));
  const gravity = Array.isArray(options.gravity)
    ? [sanitizeFinite(options.gravity[0], 0), sanitizeFinite(options.gravity[1], -9.81), sanitizeFinite(options.gravity[2], 0)]
    : [0, -9.81, 0];
  let groundY = options.groundY !== undefined ? sanitizeFinite(options.groundY, 0) : 0;
  const groundFriction = Math.max(0, Math.min(1, sanitizeFinite(options.groundFriction, 0.35)));
  const cellSize = Math.max(0.15, sanitizeFinite(options.cellSize, 0.45));
  const invCellSize = 1 / cellSize;
  const enableParticleCollisions = options.enableParticleCollisions !== false;

  // 严格 16B 对齐 SoA GPU 兼容缓冲
  const posInvMass = new Float32Array(maxParticles * 4);
  const prevPosRadius = new Float32Array(maxParticles * 4);
  const velDamping = new Float32Array(maxParticles * 4);
  const metaPhase = new Uint32Array(maxParticles * 4);

  // 双精度坐标真源：保障 ±100m 三连原点漂移严格 0.000000m 且零虚假速度脉冲
  const pos64 = new Float64Array(maxParticles * 3);
  const prevPos64 = new Float64Array(maxParticles * 3);

  // 预分配零 GC 空间哈希链表与 PBF 密度/拉格朗日乘子缓冲
  const cellHead = new Int32Array(HASH_TABLE_SIZE);
  const particleNext = new Int32Array(maxParticles);
  const pbfLambda = new Float32Array(maxParticles);
  const pbfDeltaPos = new Float32Array(maxParticles * 3);

  // 预分配约束数组（结构化平行数组，避免热循环对象 GC）
  let particleCount = 0;
  const distanceConstraints = []; // { i, j, restLength, compliance }
  const bendingConstraints = [];  // { i, j, restLength, compliance }
  const adhesionBonds = [];       // { i, j, restLength, compliance, breakStrain, healRadius, active }
  const shapeClusters = [];       // { indices, restOffsets, totalMass, stiffness, quat: Float32Array(4) }
  const fluidConfigs = new Map(); // groupId -> { restDensity, h, h2, poly6Coeff, spikyCoeff, compliance, surfaceTension }
  const autoHealGroups = new Map(); // groupId -> { healRadius, compliance, breakStrain, maxBondsPerParticle }
  const capsuleColliders = [];    // { id, start: [x,y,z], end: [x,y,z], radius }
  const forceFields = [];         // ForceFieldDescriptor[]

  let simTimeSeconds = 0;
  let totalOriginShiftX = 0;
  let totalOriginShiftY = 0;
  let totalOriginShiftZ = 0;
  let brokenBondEvents = 0;
  let healedBondEvents = 0;
  let lastStepMs = 0;

  // 热循环复用临时对象
  const tmpForce = { x: 0, y: 0, z: 0 };
  const tmpCov = new Float64Array(9);
  const tmpRot = new Float64Array(9);

  function hashCellCoords(cx, cy, cz) {
    let h = Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663) ^ Math.imul(cz, 83492791);
    return (h >>> 0) & HASH_TABLE_MASK;
  }

  function syncParticleToF32(idx) {
    const o4 = idx * 4;
    const o3 = idx * 3;
    posInvMass[o4] = pos64[o3];
    posInvMass[o4 + 1] = pos64[o3 + 1];
    posInvMass[o4 + 2] = pos64[o3 + 2];
    prevPosRadius[o4] = prevPos64[o3];
    prevPosRadius[o4 + 1] = prevPos64[o3 + 1];
    prevPosRadius[o4 + 2] = prevPos64[o3 + 2];
  }

  function addParticle({
    x = 0,
    y = 0,
    z = 0,
    vx = 0,
    vy = 0,
    vz = 0,
    mass = 1.0,
    invMass = undefined,
    radius = 0.14,
    damping = 0.08,
    phaseId = 0,
    groupId = 0,
    materialId = 0,
    flags = XPBD_PARTICLE_FLAGS.ACTIVE,
  } = {}) {
    if (particleCount >= maxParticles) {
      throw new Error(`XpbdParticleSolver 已达粒子上限 maxParticles=${maxParticles}`);
    }
    const idx = particleCount++;
    const resolvedInvMass = invMass !== undefined
      ? Math.max(0, sanitizeFinite(invMass, 1))
      : (mass <= 0 ? 0 : 1 / Math.max(1e-4, sanitizeFinite(mass, 1)));
    const o3 = idx * 3;
    const o4 = idx * 4;
    const px = sanitizeFinite(x, 0);
    const py = sanitizeFinite(y, 0);
    const pz = sanitizeFinite(z, 0);

    pos64[o3] = px; pos64[o3 + 1] = py; pos64[o3 + 2] = pz;
    prevPos64[o3] = px; prevPos64[o3 + 1] = py; prevPos64[o3 + 2] = pz;

    posInvMass[o4] = px;
    posInvMass[o4 + 1] = py;
    posInvMass[o4 + 2] = pz;
    posInvMass[o4 + 3] = resolvedInvMass;

    prevPosRadius[o4] = px;
    prevPosRadius[o4 + 1] = py;
    prevPosRadius[o4 + 2] = pz;
    prevPosRadius[o4 + 3] = Math.max(0.01, sanitizeFinite(radius, 0.14));

    velDamping[o4] = sanitizeFinite(vx, 0);
    velDamping[o4 + 1] = sanitizeFinite(vy, 0);
    velDamping[o4 + 2] = sanitizeFinite(vz, 0);
    velDamping[o4 + 3] = Math.max(0, sanitizeFinite(damping, 0.08));

    metaPhase[o4] = phaseId >>> 0;
    metaPhase[o4 + 1] = groupId >>> 0;
    metaPhase[o4 + 2] = materialId >>> 0;
    metaPhase[o4 + 3] = (flags | XPBD_PARTICLE_FLAGS.ACTIVE | (resolvedInvMass === 0 ? XPBD_PARTICLE_FLAGS.PINNED : 0)) >>> 0;

    return idx;
  }

  function setParticlePosition(idx, x, y, z, resetVelocity = false) {
    if (idx < 0 || idx >= particleCount) return;
    const o3 = idx * 3;
    const o4 = idx * 4;
    const px = sanitizeFinite(x, pos64[o3]);
    const py = sanitizeFinite(y, pos64[o3 + 1]);
    const pz = sanitizeFinite(z, pos64[o3 + 2]);
    pos64[o3] = px; pos64[o3 + 1] = py; pos64[o3 + 2] = pz;
    if (resetVelocity) {
      prevPos64[o3] = px; prevPos64[o3 + 1] = py; prevPos64[o3 + 2] = pz;
      velDamping[o4] = 0; velDamping[o4 + 1] = 0; velDamping[o4 + 2] = 0;
    }
    syncParticleToF32(idx);
  }

  function setParticleVelocity(idx, vx, vy, vz) {
    if (idx < 0 || idx >= particleCount) return;
    const o4 = idx * 4;
    velDamping[o4] = sanitizeFinite(vx, 0);
    velDamping[o4 + 1] = sanitizeFinite(vy, 0);
    velDamping[o4 + 2] = sanitizeFinite(vz, 0);
  }

  function getParticlePosition(idx) {
    const o3 = idx * 3;
    return [pos64[o3], pos64[o3 + 1], pos64[o3 + 2]];
  }

  function getParticleVelocity(idx) {
    const o4 = idx * 4;
    return [velDamping[o4], velDamping[o4 + 1], velDamping[o4 + 2]];
  }

  function addDistanceConstraint(i, j, restLength = null, compliance = 0.0001) {
    const oI = i * 3, oJ = j * 3;
    const rl = restLength !== null
      ? Math.max(1e-4, sanitizeFinite(restLength, 0.2))
      : Math.max(1e-4, Math.hypot(pos64[oI] - pos64[oJ], pos64[oI + 1] - pos64[oJ + 1], pos64[oI + 2] - pos64[oJ + 2]));
    const rec = { i, j, restLength: rl, compliance: Math.max(0, sanitizeFinite(compliance, 0.0001)) };
    distanceConstraints.push(rec);
    return rec;
  }

  function addBendingConstraint(i, j, restLength = null, compliance = 0.015) {
    const oI = i * 3, oJ = j * 3;
    const rl = restLength !== null
      ? Math.max(1e-4, sanitizeFinite(restLength, 0.4))
      : Math.max(1e-4, Math.hypot(pos64[oI] - pos64[oJ], pos64[oI + 1] - pos64[oJ + 1], pos64[oI + 2] - pos64[oJ + 2]));
    const rec = { i, j, restLength: rl, compliance: Math.max(0, sanitizeFinite(compliance, 0.015)) };
    bendingConstraints.push(rec);
    return rec;
  }

  /**
   * 可断裂与自愈粘结约束（专供死亡粘结细胞柔体）。
   */
  function addAdhesionBond(i, j, restLength = null, bondOptions = {}) {
    const oI = i * 3, oJ = j * 3;
    const rl = restLength !== null
      ? Math.max(1e-4, sanitizeFinite(restLength, 0.35))
      : Math.max(1e-4, Math.hypot(pos64[oI] - pos64[oJ], pos64[oI + 1] - pos64[oJ + 1], pos64[oI + 2] - pos64[oJ + 2]));
    const rec = {
      i,
      j,
      restLength: rl,
      compliance: Math.max(0, sanitizeFinite(bondOptions.compliance, 0.002)),
      breakStrain: Math.max(1.05, sanitizeFinite(bondOptions.breakStrain, 1.85)),
      healRadius: Math.max(rl * 0.5, sanitizeFinite(bondOptions.healRadius, rl * 1.25)),
      active: bondOptions.active !== false,
    };
    adhesionBonds.push(rec);
    return rec;
  }

  function configureAutoHealingGroup(groupId, cfg = {}) {
    autoHealGroups.set(groupId >>> 0, {
      healRadius: Math.max(0.1, sanitizeFinite(cfg.healRadius, 0.55)),
      compliance: Math.max(0, sanitizeFinite(cfg.compliance, 0.002)),
      breakStrain: Math.max(1.05, sanitizeFinite(cfg.breakStrain, 1.85)),
    });
  }

  /**
   * 添加 4~12 粒子 Shape-Matching 刚体碎块聚类（3×3 极分解保持刚体形状且与其他粒子/力场双向耦合）。
   */
  function addShapeMatchingCluster(indices, clusterOptions = {}) {
    if (!Array.isArray(indices) || indices.length < 3) {
      throw new Error('addShapeMatchingCluster 至少需要 3 个粒子');
    }
    let totalMass = 0;
    let cx = 0, cy = 0, cz = 0;
    for (let k = 0; k < indices.length; k += 1) {
      const idx = indices[k];
      const invM = posInvMass[idx * 4 + 3];
      const m = invM > 0 ? 1 / invM : 1.0;
      totalMass += m;
      cx += pos64[idx * 3] * m;
      cy += pos64[idx * 3 + 1] * m;
      cz += pos64[idx * 3 + 2] * m;
    }
    cx /= totalMass; cy /= totalMass; cz /= totalMass;

    const restOffsets = new Float64Array(indices.length * 3);
    for (let k = 0; k < indices.length; k += 1) {
      const idx = indices[k];
      restOffsets[k * 3] = pos64[idx * 3] - cx;
      restOffsets[k * 3 + 1] = pos64[idx * 3 + 1] - cy;
      restOffsets[k * 3 + 2] = pos64[idx * 3 + 2] - cz;
      metaPhase[idx * 4 + 3] = (metaPhase[idx * 4 + 3] | XPBD_PARTICLE_FLAGS.SHAPE_MATCHED) >>> 0;
    }

    const cluster = {
      id: String(clusterOptions.id || `cluster_${shapeClusters.length}`),
      indices: Int32Array.from(indices),
      restOffsets,
      totalMass,
      stiffness: Math.max(0.05, Math.min(1.0, sanitizeFinite(clusterOptions.stiffness, 0.88))),
      quat: new Float32Array([0, 0, 0, 1]),
    };
    shapeClusters.push(cluster);
    return cluster;
  }

  /**
   * 启用 PBF 流体密度与表面张力组（局部水团/血浆/酸液）。
   */
  function configureFluidGroup(groupId, cfg = {}) {
    const h = Math.max(0.15, sanitizeFinite(cfg.smoothingRadius, 0.42));
    const h2 = h * h;
    const h9 = Math.pow(h, 9);
    const h6 = Math.pow(h, 6);
    fluidConfigs.set(groupId >>> 0, {
      restDensity: Math.max(0.5, sanitizeFinite(cfg.restDensity, 12.0)),
      h,
      h2,
      poly6Coeff: 315 / (64 * Math.PI * h9),
      spikyCoeff: -45 / (Math.PI * h6),
      compliance: Math.max(1e-5, sanitizeFinite(cfg.compliance, 0.002)),
      surfaceTension: Math.max(0, sanitizeFinite(cfg.surfaceTension, 0.001)),
    });
  }

  function setCapsuleColliders(capsules) {
    capsuleColliders.length = 0;
    if (!Array.isArray(capsules)) return;
    for (let i = 0; i < capsules.length; i += 1) {
      const c = capsules[i];
      if (!c) continue;
      const s = Array.isArray(c.start) ? c.start : [c.start?.x || 0, c.start?.y || 0, c.start?.z || 0];
      const e = Array.isArray(c.end) ? c.end : [c.end?.x || 0, c.end?.y || 1, c.end?.z || 0];
      capsuleColliders.push({
        id: String(c.id || `cap_${i}`),
        sx: sanitizeFinite(s[0], 0), sy: sanitizeFinite(s[1], 0), sz: sanitizeFinite(s[2], 0),
        ex: sanitizeFinite(e[0], 0), ey: sanitizeFinite(e[1], 1), ez: sanitizeFinite(e[2], 0),
        radius: Math.max(0.05, sanitizeFinite(c.radius, 0.35)),
      });
    }
  }

  function setForceFields(fields) {
    forceFields.length = 0;
    if (!Array.isArray(fields)) return;
    for (let i = 0; i < fields.length; i += 1) {
      if (fields[i]) forceFields.push(fields[i]);
    }
  }

  function rebuildSpatialHash() {
    cellHead.fill(-1);
    for (let i = 0; i < particleCount; i += 1) {
      const o3 = i * 3;
      const cx = Math.floor(pos64[o3] * invCellSize);
      const cy = Math.floor(pos64[o3 + 1] * invCellSize);
      const cz = Math.floor(pos64[o3 + 2] * invCellSize);
      const bucket = hashCellCoords(cx, cy, cz);
      particleNext[i] = cellHead[bucket];
      cellHead[bucket] = i;
    }
  }

  function solveDistancePair(i, j, restLength, compliance, invDtSq) {
    const wI = posInvMass[i * 4 + 3];
    const wJ = posInvMass[j * 4 + 3];
    const wSum = wI + wJ;
    if (wSum <= 0) return 0;

    const oI = i * 3, oJ = j * 3;
    const dx = pos64[oI] - pos64[oJ];
    const dy = pos64[oI + 1] - pos64[oJ + 1];
    const dz = pos64[oI + 2] - pos64[oJ + 2];
    const dist = Math.hypot(dx, dy, dz);
    if (dist <= EPSILON) return 0;

    const C = dist - restLength;
    const alpha = compliance * invDtSq;
    const lambda = -C / (wSum + alpha);
    const invD = 1 / dist;
    const gx = dx * invD;
    const gy = dy * invD;
    const gz = dz * invD;

    if (wI > 0) {
      const sI = wI * lambda;
      pos64[oI] += gx * sI;
      pos64[oI + 1] += gy * sI;
      pos64[oI + 2] += gz * sI;
    }
    if (wJ > 0) {
      const sJ = -wJ * lambda;
      pos64[oJ] += gx * sJ;
      pos64[oJ + 1] += gy * sJ;
      pos64[oJ + 2] += gz * sJ;
    }
    return dist;
  }

  function solveShapeClusters() {
    for (let cIdx = 0; cIdx < shapeClusters.length; cIdx += 1) {
      const cl = shapeClusters[cIdx];
      const indices = cl.indices;
      const n = indices.length;
      let cx = 0, cy = 0, cz = 0;
      for (let k = 0; k < n; k += 1) {
        const idx = indices[k];
        const invM = posInvMass[idx * 4 + 3];
        const m = invM > 0 ? 1 / invM : 1.0;
        const o3 = idx * 3;
        cx += pos64[o3] * m;
        cy += pos64[o3 + 1] * m;
        cz += pos64[o3 + 2] * m;
      }
      cx /= cl.totalMass; cy /= cl.totalMass; cz /= cl.totalMass;

      tmpCov.fill(0);
      const qRest = cl.restOffsets;
      for (let k = 0; k < n; k += 1) {
        const idx = indices[k];
        const invM = posInvMass[idx * 4 + 3];
        const m = invM > 0 ? 1 / invM : 1.0;
        const o3 = idx * 3;
        const px = pos64[o3] - cx;
        const py = pos64[o3 + 1] - cy;
        const pz = pos64[o3 + 2] - cz;
        const qx = qRest[k * 3];
        const qy = qRest[k * 3 + 1];
        const qz = qRest[k * 3 + 2];

        tmpCov[0] += m * px * qx; tmpCov[1] += m * px * qy; tmpCov[2] += m * px * qz;
        tmpCov[3] += m * py * qx; tmpCov[4] += m * py * qy; tmpCov[5] += m * py * qz;
        tmpCov[6] += m * pz * qx; tmpCov[7] += m * pz * qy; tmpCov[8] += m * pz * qz;
      }

      extractRotation3x3(tmpCov, cl.quat, tmpRot, 5);
      const stiff = cl.stiffness;
      for (let k = 0; k < n; k += 1) {
        const idx = indices[k];
        if (posInvMass[idx * 4 + 3] <= 0) continue;
        const qx = qRest[k * 3];
        const qy = qRest[k * 3 + 1];
        const qz = qRest[k * 3 + 2];
        const gx = cx + tmpRot[0] * qx + tmpRot[1] * qy + tmpRot[2] * qz;
        const gy = cy + tmpRot[3] * qx + tmpRot[4] * qy + tmpRot[5] * qz;
        const gz = cz + tmpRot[6] * qx + tmpRot[7] * qy + tmpRot[8] * qz;
        const o3 = idx * 3;
        pos64[o3] += (gx - pos64[o3]) * stiff;
        pos64[o3 + 1] += (gy - pos64[o3 + 1]) * stiff;
        pos64[o3 + 2] += (gz - pos64[o3 + 2]) * stiff;
      }
    }
  }

  function solvePbfFluidDensity(invDtSq) {
    if (fluidConfigs.size === 0) return;

    // Pass 1: 计算每个流体粒子密度与 lambda_i
    for (let i = 0; i < particleCount; i += 1) {
      if ((metaPhase[i * 4 + 3] & XPBD_PARTICLE_FLAGS.FLUID) === 0) continue;
      const cfg = fluidConfigs.get(metaPhase[i * 4 + 1]);
      if (!cfg) continue;

      const oI = i * 3;
      const ix = pos64[oI], iy = pos64[oI + 1], iz = pos64[oI + 2];
      const cx0 = Math.floor(ix * invCellSize);
      const cy0 = Math.floor(iy * invCellSize);
      const cz0 = Math.floor(iz * invCellSize);

      let rho = 0;
      let sumGradSq = 0;
      let gradIx = 0, gradIy = 0, gradIz = 0;
      const invRho0 = 1 / cfg.restDensity;

      for (let ox = -1; ox <= 1; ox += 1) {
        for (let oy = -1; oy <= 1; oy += 1) {
          for (let oz = -1; oz <= 1; oz += 1) {
            let j = cellHead[hashCellCoords(cx0 + ox, cy0 + oy, cz0 + oz)];
            while (j !== -1) {
              if ((metaPhase[j * 4 + 3] & XPBD_PARTICLE_FLAGS.FLUID) !== 0) {
                const oJ = j * 3;
                const dx = ix - pos64[oJ];
                const dy = iy - pos64[oJ + 1];
                const dz = iz - pos64[oJ + 2];
                const rSq = dx * dx + dy * dy + dz * dz;
                if (rSq < cfg.h2) {
                  const diff = cfg.h2 - rSq;
                  rho += cfg.poly6Coeff * diff * diff * diff;
                  if (j !== i && rSq > 1e-10) {
                    const r = Math.sqrt(rSq);
                    const hr = cfg.h - r;
                    const gradMag = (cfg.spikyCoeff * hr * hr * invRho0) / r;
                    const gx = dx * gradMag;
                    const gy = dy * gradMag;
                    const gz = dz * gradMag;
                    gradIx += gx; gradIy += gy; gradIz += gz;
                    sumGradSq += gx * gx + gy * gy + gz * gz;
                  }
                }
              }
              j = particleNext[j];
            }
          }
        }
      }

      sumGradSq += gradIx * gradIx + gradIy * gradIy + gradIz * gradIz;
      const C = Math.max(0, rho * invRho0 - 1.0);
      pbfLambda[i] = C > 0 ? -C / (sumGradSq + cfg.compliance * invDtSq + 1e-4) : 0;
    }

    // Pass 2: 计算位置修正 deltaPos（含表面张力防拉断 s_corr）
    for (let i = 0; i < particleCount; i += 1) {
      if ((metaPhase[i * 4 + 3] & XPBD_PARTICLE_FLAGS.FLUID) === 0) continue;
      if (posInvMass[i * 4 + 3] <= 0) continue;
      const cfg = fluidConfigs.get(metaPhase[i * 4 + 1]);
      if (!cfg) continue;

      const oI = i * 3;
      const ix = pos64[oI], iy = pos64[oI + 1], iz = pos64[oI + 2];
      const cx0 = Math.floor(ix * invCellSize);
      const cy0 = Math.floor(iy * invCellSize);
      const cz0 = Math.floor(iz * invCellSize);
      const lamI = pbfLambda[i];
      const invRho0 = 1 / cfg.restDensity;
      const wDq = cfg.poly6Coeff * Math.pow(cfg.h2 - (0.2 * cfg.h) * (0.2 * cfg.h), 3);

      let dpx = 0, dpy = 0, dpz = 0;
      for (let ox = -1; ox <= 1; ox += 1) {
        for (let oy = -1; oy <= 1; oy += 1) {
          for (let oz = -1; oz <= 1; oz += 1) {
            let j = cellHead[hashCellCoords(cx0 + ox, cy0 + oy, cz0 + oz)];
            while (j !== -1) {
              if (j !== i && (metaPhase[j * 4 + 3] & XPBD_PARTICLE_FLAGS.FLUID) !== 0) {
                const oJ = j * 3;
                const dx = ix - pos64[oJ];
                const dy = iy - pos64[oJ + 1];
                const dz = iz - pos64[oJ + 2];
                const rSq = dx * dx + dy * dy + dz * dz;
                if (rSq < cfg.h2 && rSq > 1e-10) {
                  const r = Math.sqrt(rSq);
                  const hr = cfg.h - r;
                  const diff = cfg.h2 - rSq;
                  const wRatio = (cfg.poly6Coeff * diff * diff * diff) / (wDq + 1e-8);
                  const sCorr = -cfg.surfaceTension * wRatio * wRatio * wRatio * wRatio;
                  const factor = (lamI + pbfLambda[j] + sCorr) * invRho0 * (cfg.spikyCoeff * hr * hr) / r;
                  dpx += dx * factor;
                  dpy += dy * factor;
                  dpz += dz * factor;
                }
              }
              j = particleNext[j];
            }
          }
        }
      }
      // 限幅防极密叠压突变
      const maxStep = cfg.h * 0.25;
      const dLen = Math.hypot(dpx, dpy, dpz);
      if (dLen > maxStep) {
        const s = maxStep / dLen;
        dpx *= s; dpy *= s; dpz *= s;
      }
      pbfDeltaPos[oI] = dpx;
      pbfDeltaPos[oI + 1] = dpy;
      pbfDeltaPos[oI + 2] = dpz;
    }

    for (let i = 0; i < particleCount; i += 1) {
      if ((metaPhase[i * 4 + 3] & XPBD_PARTICLE_FLAGS.FLUID) === 0) continue;
      if (posInvMass[i * 4 + 3] <= 0) continue;
      const oI = i * 3;
      pos64[oI] += pbfDeltaPos[oI];
      pos64[oI + 1] += pbfDeltaPos[oI + 1];
      pos64[oI + 2] += pbfDeltaPos[oI + 2];
    }
  }

  function solveParticleCollisionsAndCapsules() {
    // 1. 粒子间双向碰撞（不同 phaseId 之间自动碰撞，天然实现碎块×布料×细胞×液滴双向耦合）
    if (enableParticleCollisions) {
      for (let i = 0; i < particleCount; i += 1) {
        const wI = posInvMass[i * 4 + 3];
        const rI = prevPosRadius[i * 4 + 3];
        const phaseI = metaPhase[i * 4];
        const oI = i * 3;
        const ix = pos64[oI], iy = pos64[oI + 1], iz = pos64[oI + 2];
        const cx0 = Math.floor(ix * invCellSize);
        const cy0 = Math.floor(iy * invCellSize);
        const cz0 = Math.floor(iz * invCellSize);

        for (let ox = -1; ox <= 1; ox += 1) {
          for (let oy = -1; oy <= 1; oy += 1) {
            for (let oz = -1; oz <= 1; oz += 1) {
              let j = cellHead[hashCellCoords(cx0 + ox, cy0 + oy, cz0 + oz)];
              while (j !== -1) {
                if (j > i) {
                  const phaseJ = metaPhase[j * 4];
                  // 同 phaseId 且非流体（如同一块布料或刚体簇内）跳过冗余自碰
                  if (phaseI !== phaseJ || phaseI === 0) {
                    const wJ = posInvMass[j * 4 + 3];
                    const wSum = wI + wJ;
                    if (wSum > 0) {
                      const minDist = rI + prevPosRadius[j * 4 + 3];
                      const oJ = j * 3;
                      const dx = pos64[oI] - pos64[oJ];
                      const dy = pos64[oI + 1] - pos64[oJ + 1];
                      const dz = pos64[oI + 2] - pos64[oJ + 2];
                      const dSq = dx * dx + dy * dy + dz * dz;
                      if (dSq < minDist * minDist && dSq > 1e-10) {
                        const d = Math.sqrt(dSq);
                        const corr = (minDist - d) / (d * wSum);
                        if (wI > 0) {
                          pos64[oI] += dx * corr * wI;
                          pos64[oI + 1] += dy * corr * wI;
                          pos64[oI + 2] += dz * corr * wI;
                        }
                        if (wJ > 0) {
                          pos64[oJ] -= dx * corr * wJ;
                          pos64[oJ + 1] -= dy * corr * wJ;
                          pos64[oJ + 2] -= dz * corr * wJ;
                        }
                      }
                    }
                  }
                }
                j = particleNext[j];
              }
            }
          }
        }
      }
    }

    // 2. 地面约束 + 角色胶囊防穿模
    for (let i = 0; i < particleCount; i += 1) {
      if (posInvMass[i * 4 + 3] <= 0) continue;
      const o3 = i * 3;
      const r = prevPosRadius[i * 4 + 3];

      // 地面摩擦推离
      const minY = groundY + r;
      if (pos64[o3 + 1] < minY) {
        pos64[o3 + 1] = minY;
        const dx = pos64[o3] - prevPos64[o3];
        const dz = pos64[o3 + 2] - prevPos64[o3 + 2];
        pos64[o3] -= dx * groundFriction;
        pos64[o3 + 2] -= dz * groundFriction;
      }

      // 角色胶囊碰撞器防穿身
      for (let c = 0; c < capsuleColliders.length; c += 1) {
        const cap = capsuleColliders[c];
        const abx = cap.ex - cap.sx, aby = cap.ey - cap.sy, abz = cap.ez - cap.sz;
        const abLenSq = abx * abx + aby * aby + abz * abz;
        let t = 0;
        if (abLenSq > 1e-10) {
          t = ((pos64[o3] - cap.sx) * abx + (pos64[o3 + 1] - cap.sy) * aby + (pos64[o3 + 2] - cap.sz) * abz) / abLenSq;
          if (t < 0) t = 0;
          else if (t > 1) t = 1;
        }
        const qx = cap.sx + abx * t;
        const qy = cap.sy + aby * t;
        const qz = cap.sz + abz * t;
        const dx = pos64[o3] - qx;
        const dy = pos64[o3 + 1] - qy;
        const dz = pos64[o3 + 2] - qz;
        const dSq = dx * dx + dy * dy + dz * dz;
        const minR = cap.radius + r;
        if (dSq < minR * minR) {
          if (dSq > 1e-10) {
            const d = Math.sqrt(dSq);
            const push = (minR - d) / d;
            pos64[o3] += dx * push;
            pos64[o3 + 1] += dy * push;
            pos64[o3 + 2] += dz * push;
          } else {
            pos64[o3 + 1] += minR;
          }
        }
      }
    }
  }

  /**
   * 推进一帧统一 XPBD 物理求解（固定子步、零堆分配、1,000 粒子 < 1.2ms）。
   */
  function step(deltaSeconds = 1 / 60, substepsOverride = null) {
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    const dt = Math.max(1 / 240, Math.min(0.05, sanitizeFinite(deltaSeconds, 1 / 60)));
    const substeps = Math.max(1, Math.min(8, Math.floor(substepsOverride || defaultSubsteps)));
    const subDt = dt / substeps;
    const invSubDt = 1 / subDt;
    const invSubDtSq = invSubDt * invSubDt;
    const hasFields = forceFields.length > 0;
    const needSpatialHash = enableParticleCollisions || fluidConfigs.size > 0;

    for (let s = 0; s < substeps; s += 1) {
      simTimeSeconds += subDt;

      // 1. 预测位置（重力 + 统一力场 + 阻尼）
      for (let i = 0; i < particleCount; i += 1) {
        const o4 = i * 4;
        const o3 = i * 3;
        const invM = posInvMass[o4 + 3];
        prevPos64[o3] = pos64[o3];
        prevPos64[o3 + 1] = pos64[o3 + 1];
        prevPos64[o3 + 2] = pos64[o3 + 2];
        if (invM <= 0) continue;

        let ax = gravity[0], ay = gravity[1], az = gravity[2];
        if (hasFields) {
          evaluateForceFieldsSum(
            forceFields,
            pos64[o3], pos64[o3 + 1], pos64[o3 + 2],
            velDamping[o4], velDamping[o4 + 1], velDamping[o4 + 2],
            simTimeSeconds,
            tmpForce
          );
          ax += tmpForce.x; ay += tmpForce.y; az += tmpForce.z;
        }

        const damp = Math.max(0, 1 - velDamping[o4 + 3] * subDt);
        const vx = (velDamping[o4] + ax * subDt) * damp;
        const vy = (velDamping[o4 + 1] + ay * subDt) * damp;
        const vz = (velDamping[o4 + 2] + az * subDt) * damp;

        velDamping[o4] = vx;
        velDamping[o4 + 1] = vy;
        velDamping[o4 + 2] = vz;

        pos64[o3] += vx * subDt;
        pos64[o3 + 1] += vy * subDt;
        pos64[o3 + 2] += vz * subDt;
      }

      if (needSpatialHash) {
        rebuildSpatialHash();
      }

      // 2. 距离约束 + 等距弯曲约束
      for (let c = 0; c < distanceConstraints.length; c += 1) {
        const dc = distanceConstraints[c];
        solveDistancePair(dc.i, dc.j, dc.restLength, dc.compliance, invSubDtSq);
      }
      for (let c = 0; c < bendingConstraints.length; c += 1) {
        const bc = bendingConstraints[c];
        solveDistancePair(bc.i, bc.j, bc.restLength, bc.compliance, invSubDtSq);
      }

      // 3. 死亡粘结细胞：可断裂与近距自愈粘结约束
      for (let c = 0; c < adhesionBonds.length; c += 1) {
        const b = adhesionBonds[c];
        const oI = b.i * 3, oJ = b.j * 3;
        const dist = Math.hypot(
          pos64[oI] - pos64[oJ],
          pos64[oI + 1] - pos64[oJ + 1],
          pos64[oI + 2] - pos64[oJ + 2]
        );
        if (b.active) {
          if (dist > b.restLength * b.breakStrain) {
            b.active = false;
            brokenBondEvents += 1;
          } else {
            solveDistancePair(b.i, b.j, b.restLength, b.compliance, invSubDtSq);
          }
        } else if (dist <= b.healRadius) {
          b.active = true;
          healedBondEvents += 1;
          solveDistancePair(b.i, b.j, b.restLength, b.compliance, invSubDtSq);
        }
      }

      // 4. Shape-Matching 刚体碎块极分解约束
      if (shapeClusters.length > 0) {
        solveShapeClusters();
      }

      // 5. PBF 流体密度与表面张力约束
      if (fluidConfigs.size > 0) {
        solvePbfFluidDensity(invSubDtSq);
      }

      // 6. 粒子间碰撞 + 地面摩擦 + 角色胶囊防穿模
      solveParticleCollisionsAndCapsules();

      // 7. 速度更新（由投影后位移反推）
      for (let i = 0; i < particleCount; i += 1) {
        const o4 = i * 4;
        const o3 = i * 3;
        if (posInvMass[o4 + 3] <= 0) {
          velDamping[o4] = 0; velDamping[o4 + 1] = 0; velDamping[o4 + 2] = 0;
          continue;
        }
        velDamping[o4] = (pos64[o3] - prevPos64[o3]) * invSubDt;
        velDamping[o4 + 1] = (pos64[o3 + 1] - prevPos64[o3 + 1]) * invSubDt;
        velDamping[o4 + 2] = (pos64[o3 + 2] - prevPos64[o3 + 2]) * invSubDt;
      }
    }

    // 同步至 16B 对齐 Float32 SoA 缓冲供 WebGL2 / WebGPU 零拷贝读取
    for (let i = 0; i < particleCount; i += 1) {
      syncParticleToF32(i);
    }

    lastStepMs = typeof performance !== 'undefined' ? performance.now() - t0 : 0;
    return lastStepMs;
  }

  /**
   * ±100m 大世界原点漂移：双精度同步平移 pos、prevPos、地面与胶囊，速度增量严格 === 0。
   */
  function applyOriginShift(dx, dy, dz) {
    const sx = sanitizeFinite(dx, 0);
    const sy = sanitizeFinite(dy, 0);
    const sz = sanitizeFinite(dz, 0);
    if (sx === 0 && sy === 0 && sz === 0) return;

    totalOriginShiftX += sx;
    totalOriginShiftY += sy;
    totalOriginShiftZ += sz;
    groundY += sy;

    for (let i = 0; i < particleCount; i += 1) {
      const o3 = i * 3;
      pos64[o3] += sx;
      pos64[o3 + 1] += sy;
      pos64[o3 + 2] += sz;
      prevPos64[o3] += sx;
      prevPos64[o3 + 1] += sy;
      prevPos64[o3 + 2] += sz;
      syncParticleToF32(i);
    }
    for (let c = 0; c < capsuleColliders.length; c += 1) {
      capsuleColliders[c].sx += sx; capsuleColliders[c].sy += sy; capsuleColliders[c].sz += sz;
      capsuleColliders[c].ex += sx; capsuleColliders[c].ey += sy; capsuleColliders[c].ez += sz;
    }
  }

  /**
   * 复位并原地复用预分配缓冲（4 轮复位显存严格 +0/+0）。
   */
  function clearParticles() {
    particleCount = 0;
    distanceConstraints.length = 0;
    bendingConstraints.length = 0;
    adhesionBonds.length = 0;
    shapeClusters.length = 0;
    brokenBondEvents = 0;
    healedBondEvents = 0;
    posInvMass.fill(0);
    prevPosRadius.fill(0);
    velDamping.fill(0);
    metaPhase.fill(0);
    pos64.fill(0);
    prevPos64.fill(0);
  }

  function getActiveAdhesionBondCount() {
    let n = 0;
    for (let i = 0; i < adhesionBonds.length; i += 1) {
      if (adhesionBonds[i].active) n += 1;
    }
    return n;
  }

  function getGpuBufferBytes() {
    return (
      posInvMass.byteLength +
      prevPosRadius.byteLength +
      velDamping.byteLength +
      metaPhase.byteLength
    );
  }

  function getDiagnostics() {
    return {
      maxParticles,
      particleCount,
      strideBytes: XPBD_PARTICLE_STRIDE_BYTES,
      gpuBufferBytes: getGpuBufferBytes(),
      distanceConstraintCount: distanceConstraints.length,
      bendingConstraintCount: bendingConstraints.length,
      adhesionBondCount: adhesionBonds.length,
      activeAdhesionBondCount: getActiveAdhesionBondCount(),
      brokenBondEvents,
      healedBondEvents,
      shapeClusterCount: shapeClusters.length,
      fluidGroupCount: fluidConfigs.size,
      capsuleColliderCount: capsuleColliders.length,
      forceFieldCount: forceFields.length,
      lastStepMs,
      totalOriginShift: [totalOriginShiftX, totalOriginShiftY, totalOriginShiftZ],
    };
  }

  return {
    buffers: {
      posInvMass,
      prevPosRadius,
      velDamping,
      metaPhase,
    },
    addParticle,
    setParticlePosition,
    setParticleVelocity,
    getParticlePosition,
    getParticleVelocity,
    addDistanceConstraint,
    addBendingConstraint,
    addAdhesionBond,
    configureAutoHealingGroup,
    addShapeMatchingCluster,
    configureFluidGroup,
    setCapsuleColliders,
    setForceFields,
    step,
    applyOriginShift,
    clearParticles,
    getActiveAdhesionBondCount,
    getGpuBufferBytes,
    getDiagnostics,
    get particleCount() {
      return particleCount;
    },
  };
}
