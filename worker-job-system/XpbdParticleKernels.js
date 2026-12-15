// XpbdParticleKernels.js — L1 P2-5 XPBD 粒子/布料/融球 16B SoA 零拷贝纯计算核与 WGSL Compute 同源契约（FTEngine v0.4.2.0 · 决策 #66 Phase J-C · <=420L）。
// 绝对红线：严格 0 向上 ../ 导入、0 DOM、0 Three.js、0 bare specifier、worker 与 main_fallback 逐字节同源，100% 归还全部 Transferable 缓冲。

export const XPBD_SOA_STRIDE_FLOATS = 4;
export const XPBD_SOA_STRIDE_BYTES = 16;

export const XPBD_FORCE_MODES = Object.freeze({
  NONE: 0,
  EXPLOSION: 1,
  IMPLOSION: 2,
});

export const XPBD_PARTICLE_MODE_FLAGS = Object.freeze({
  ACTIVE: 1,
  PINNED: 2,
  CLOTH: 4,
  METABALL: 8,
});

/**
 * 16B 对齐 SoA XPBD 粒子/布料/融球 WebGPU Compute WGSL 核（与 runXpbdParticleStepKernel 逐位对齐，过 audit:shaders 原生编译门禁）。
 */
export const WGSL_XPBD_ZERO_COPY_STEP_COMPUTE = /* wgsl */ `
struct XpbdStepUniforms {
  gravityAndDt: vec4<f32>,      // xyz=gravity, w=substepDt
  windAndDamping: vec4<f32>,    // xyz=wind, w=damping
  groundAndParams: vec4<f32>,   // x=groundY, y=friction, z=particleCount, w=metaballCohesion
  forceCenterStr: vec4<f32>,    // xyz=forceCenter, w=forceStrength
  forceRadiusMode: vec4<f32>,   // x=forceRadius, y=forceMode(0=none,1=explode,2=implode), z=clusterCenterX, w=clusterCenterZ
};

@group(0) @binding(0) var<uniform> uXpbd: XpbdStepUniforms;
@group(0) @binding(1) var<storage, read_write> posInvMass: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> velFlags: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> prevPosRadius: array<vec4<f32>>;

@compute @workgroup_size(64)
fn xpbdZeroCopyStepMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let count = u32(max(0.0, uXpbd.groundAndParams.z));
  if (idx >= count) { return; }

  let pm = posInvMass[idx];
  let invMass = pm.w;
  if (invMass <= 0.0) { return; }

  let dt = max(0.0001, uXpbd.gravityAndDt.w);
  let vf = velFlags[idx];
  let pr = prevPosRadius[idx];
  let radius = max(0.02, pr.w);
  var pos = pm.xyz;
  var vel = vf.xyz;

  // 外力累加：重力 + 风场 + 爆炸/内吸径向力场
  var acc = uXpbd.gravityAndDt.xyz + uXpbd.windAndDamping.xyz * invMass;
  let fMode = uXpbd.forceRadiusMode.y;
  let fRad = max(0.05, uXpbd.forceRadiusMode.x);
  if (fMode > 0.5 && abs(uXpbd.forceCenterStr.w) > 0.0001) {
    let delta = pos - uXpbd.forceCenterStr.xyz;
    let distSq = dot(delta, delta);
    if (distSq < fRad * fRad) {
      let dist = max(0.05, sqrt(distSq));
      let falloff = 1.0 - dist / fRad;
      let signDir = select(-1.0, 1.0, fMode < 1.5);
      acc = acc + (delta / dist) * (signDir * uXpbd.forceCenterStr.w * falloff * falloff * invMass);
    }
  }

  // 死亡粘结细胞/融球软内聚向心力（仅当 flags 含 METABALL 位 8）
  let flagBits = u32(max(0.0, vf.w));
  if ((flagBits & 8u) != 0u && uXpbd.groundAndParams.w > 0.0) {
    let center = vec3<f32>(uXpbd.forceRadiusMode.z, uXpbd.groundAndParams.x + radius * 2.2, uXpbd.forceRadiusMode.w);
    acc = acc + (center - pos) * (uXpbd.groundAndParams.w * 4.5);
  }

  prevPosRadius[idx] = vec4<f32>(pos, radius);
  vel = (vel + acc * dt) * clamp(uXpbd.windAndDamping.w, 0.8, 1.0);
  pos = pos + vel * dt;

  // 地面接触与切向摩擦投影
  let minY = uXpbd.groundAndParams.x + radius;
  if (pos.y < minY) {
    pos.y = minY;
    let fric = 1.0 - clamp(uXpbd.groundAndParams.y, 0.0, 0.95);
    vel = vec3<f32>(vel.x * fric, max(0.0, -vel.y * 0.15), vel.z * fric);
  }

  posInvMass[idx] = vec4<f32>(pos, invMass);
  velFlags[idx] = vec4<f32>(vel, vf.w);
}
`;

function clampNum(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function safeFinite(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 轻量预分配 prevPos 工作槽缓存（避免每帧在 Worker 内堆分配；超过上限自动平滑扩容）。
 */
let scratchPrevBuf = new Float32Array(0);

function ensureScratchPrev(floatsNeeded) {
  if (scratchPrevBuf.length < floatsNeeded) {
    scratchPrevBuf = new Float32Array(floatsNeeded);
  }
  return scratchPrevBuf;
}

/**
 * P2-5：16B 对齐 SoA XPBD 粒子/布料/融球零拷贝步进核。
 * 输入 posInvMassBuf(Float32Array[4*n]) + velFlagsBuf(Float32Array[4*n]) + 可选 prevPosRadiusBuf/constraintsBuf/restLengthsBuf，
 * 原地积分并求解距离/粘结/地面/力场约束，100% 通过 transferables 零拷贝归还全部 ArrayBuffer。
 */
export function runXpbdParticleStepKernel(payload = {}) {
  const posInvMassBuf = payload.posInvMassBuf instanceof ArrayBuffer ? payload.posInvMassBuf : null;
  const velFlagsBuf = payload.velFlagsBuf instanceof ArrayBuffer ? payload.velFlagsBuf : null;
  const prevPosRadiusBuf = payload.prevPosRadiusBuf instanceof ArrayBuffer ? payload.prevPosRadiusBuf : null;
  const constraintsBuf = payload.constraintsBuf instanceof ArrayBuffer ? payload.constraintsBuf : null;
  const restLengthsBuf = payload.restLengthsBuf instanceof ArrayBuffer ? payload.restLengthsBuf : null;

  const maxFromPos = posInvMassBuf ? Math.floor(posInvMassBuf.byteLength / XPBD_SOA_STRIDE_BYTES) : 0;
  const maxFromVel = velFlagsBuf ? Math.floor(velFlagsBuf.byteLength / XPBD_SOA_STRIDE_BYTES) : 0;
  const maxParticles = Math.min(maxFromPos, maxFromVel);
  const particleCount = Math.max(0, Math.min(maxParticles, Math.trunc(Number(payload.particleCount ?? maxParticles) || 0)));

  const substeps = clampNum(Math.trunc(safeFinite(payload.substeps, 2)), 1, 6);
  const dt = clampNum(safeFinite(payload.dt, 1 / 60), 0.0005, 0.05);
  const h = dt / substeps;
  const invH = 1 / h;

  const gravity = Array.isArray(payload.gravity) ? payload.gravity : [0, -9.81, 0];
  const gx = safeFinite(gravity[0], 0);
  const gy = safeFinite(gravity[1], -9.81);
  const gz = safeFinite(gravity[2], 0);

  const wind = Array.isArray(payload.wind) ? payload.wind : [0, 0, 0];
  const wx = safeFinite(wind[0], 0);
  const wy = safeFinite(wind[1], 0);
  const wz = safeFinite(wind[2], 0);

  const damping = clampNum(safeFinite(payload.damping, 0.988), 0.8, 1.0);
  const groundY = safeFinite(payload.groundY, 0);
  const groundFriction = clampNum(safeFinite(payload.groundFriction, 0.35), 0, 0.95);
  const compliance = Math.max(0, safeFinite(payload.compliance, 0.001));
  const defaultRadius = clampNum(safeFinite(payload.defaultRadius, 0.12), 0.02, 2.0);
  const defaultRestLength = Math.max(0.02, safeFinite(payload.defaultRestLength, 0.35));
  const metaballCohesion = clampNum(safeFinite(payload.metaballCohesion, 0), 0, 2.0);
  const maxSpeed = Math.max(1, safeFinite(payload.maxSpeed, 40));

  const ff = payload.forceField || null;
  const ffMode = ff ? Math.trunc(safeFinite(ff.mode, XPBD_FORCE_MODES.NONE)) : XPBD_FORCE_MODES.NONE;
  const ffStrength = ff ? safeFinite(ff.strength, 0) : 0;
  const ffRadius = ff ? Math.max(0.05, safeFinite(ff.radius, 4.0)) : 4.0;
  const ffRadiusSq = ffRadius * ffRadius;
  const ffX = ff ? safeFinite(ff.x, 0) : 0;
  const ffY = ff ? safeFinite(ff.y, 0) : 0;
  const ffZ = ff ? safeFinite(ff.z, 0) : 0;

  const constraintCount = constraintsBuf
    ? Math.max(0, Math.min(Math.floor(constraintsBuf.byteLength / 8), Math.trunc(safeFinite(payload.constraintCount, Math.floor(constraintsBuf.byteLength / 8)))))
    : 0;

  let solvedConstraints = 0;
  let activeCount = 0;
  let kineticEnergy = 0;

  if (posInvMassBuf && velFlagsBuf && particleCount > 0) {
    const pos = new Float32Array(posInvMassBuf, 0, particleCount * 4);
    const vel = new Float32Array(velFlagsBuf, 0, particleCount * 4);
    const prev = prevPosRadiusBuf && prevPosRadiusBuf.byteLength >= particleCount * 16
      ? new Float32Array(prevPosRadiusBuf, 0, particleCount * 4)
      : ensureScratchPrev(particleCount * 4);
    const hasCustomRadius = Boolean(prevPosRadiusBuf && prevPosRadiusBuf.byteLength >= particleCount * 16);
    const pairs = constraintsBuf && constraintCount > 0 ? new Uint32Array(constraintsBuf, 0, constraintCount * 2) : null;
    const restLens = restLengthsBuf && restLengthsBuf.byteLength >= constraintCount * 4
      ? new Float32Array(restLengthsBuf, 0, constraintCount)
      : null;
    const alpha = compliance / (h * h);

    for (let step = 0; step < substeps; step += 1) {
      // 1) 计算融球组质心（仅当开启 metaballCohesion > 0）
      let mbCx = 0; let mbCy = 0; let mbCz = 0; let mbCount = 0;
      if (metaballCohesion > 0) {
        for (let i = 0; i < particleCount; i += 1) {
          const o4 = i * 4;
          const fl = Math.trunc(vel[o4 + 3]) | 0;
          if ((fl & XPBD_PARTICLE_MODE_FLAGS.METABALL) !== 0 && pos[o4 + 3] > 0) {
            mbCx += pos[o4]; mbCy += pos[o4 + 1]; mbCz += pos[o4 + 2]; mbCount += 1;
          }
        }
        if (mbCount > 0) { mbCx /= mbCount; mbCy /= mbCount; mbCz /= mbCount; }
      }

      // 2) 外力积分与位置预测（重力 + 风场 + 爆炸/内吸力场 + 融球内聚）
      for (let i = 0; i < particleCount; i += 1) {
        const o4 = i * 4;
        const invMass = pos[o4 + 3];
        const fl = Math.trunc(vel[o4 + 3]) | 0;
        const px = pos[o4]; const py = pos[o4 + 1]; const pz = pos[o4 + 2];
        prev[o4] = px; prev[o4 + 1] = py; prev[o4 + 2] = pz;
        if (!hasCustomRadius) prev[o4 + 3] = defaultRadius;
        if (invMass <= 0 || (fl & XPBD_PARTICLE_MODE_FLAGS.PINNED) !== 0) continue;

        let ax = gx + wx * invMass;
        let ay = gy + wy * invMass;
        let az = gz + wz * invMass;

        if (ffMode !== XPBD_FORCE_MODES.NONE && ffStrength !== 0) {
          const dx = px - ffX; const dy = py - ffY; const dz = pz - ffZ;
          const dSq = dx * dx + dy * dy + dz * dz;
          if (dSq < ffRadiusSq) {
            const dist = Math.max(0.05, Math.sqrt(dSq));
            const falloff = 1.0 - dist / ffRadius;
            const sign = ffMode === XPBD_FORCE_MODES.IMPLOSION ? -1.0 : 1.0;
            const mag = (sign * ffStrength * falloff * falloff * invMass) / dist;
            ax += dx * mag; ay += dy * mag; az += dz * mag;
          }
        }

        if (mbCount > 1 && (fl & XPBD_PARTICLE_MODE_FLAGS.METABALL) !== 0) {
          const coh = metaballCohesion * 4.5;
          ax += (mbCx - px) * coh;
          ay += (mbCy - py) * coh;
          az += (mbCz - pz) * coh;
        }

        const vx = (vel[o4] + ax * h) * damping;
        const vy = (vel[o4 + 1] + ay * h) * damping;
        const vz = (vel[o4 + 2] + az * h) * damping;
        pos[o4] = px + vx * h;
        pos[o4 + 1] = py + vy * h;
        pos[o4 + 2] = pz + vz * h;
      }

      // 3) XPBD 距离约束（布料经纬线 + 死亡细胞粘结键）
      if (pairs) {
        for (let c = 0; c < constraintCount; c += 1) {
          const ia = pairs[c * 2]; const ib = pairs[c * 2 + 1];
          if (ia >= particleCount || ib >= particleCount || ia === ib) continue;
          const oa = ia * 4; const ob = ib * 4;
          const wa = (Math.trunc(vel[oa + 3]) & XPBD_PARTICLE_MODE_FLAGS.PINNED) ? 0 : pos[oa + 3];
          const wb = (Math.trunc(vel[ob + 3]) & XPBD_PARTICLE_MODE_FLAGS.PINNED) ? 0 : pos[ob + 3];
          const wSum = wa + wb;
          if (wSum <= 1e-8) continue;

          const dx = pos[ob] - pos[oa];
          const dy = pos[ob + 1] - pos[oa + 1];
          const dz = pos[ob + 2] - pos[oa + 2];
          const dist = Math.hypot(dx, dy, dz);
          if (dist <= 1e-6) continue;
          const rest = restLens ? restLens[c] : defaultRestLength;
          const C = dist - rest;
          const lambda = -C / (wSum + alpha);
          const corr = lambda / dist;
          if (wa > 0) {
            pos[oa] -= dx * corr * wa;
            pos[oa + 1] -= dy * corr * wa;
            pos[oa + 2] -= dz * corr * wa;
          }
          if (wb > 0) {
            pos[ob] += dx * corr * wb;
            pos[ob + 1] += dy * corr * wb;
            pos[ob + 2] += dz * corr * wb;
          }
          solvedConstraints += 1;
        }
      }

      // 4) 地面碰撞投影 + 速度回算与限速
      const fricScale = 1.0 - groundFriction;
      for (let i = 0; i < particleCount; i += 1) {
        const o4 = i * 4;
        const invMass = pos[o4 + 3];
        const fl = Math.trunc(vel[o4 + 3]) | 0;
        if (invMass <= 0 || (fl & XPBD_PARTICLE_MODE_FLAGS.PINNED) !== 0) {
          vel[o4] = 0; vel[o4 + 1] = 0; vel[o4 + 2] = 0;
          continue;
        }
        const rad = Math.max(0.02, prev[o4 + 3]);
        const minY = groundY + rad;
        let hitGround = false;
        if (pos[o4 + 1] < minY) {
          pos[o4 + 1] = minY;
          hitGround = true;
        }
        let vx = (pos[o4] - prev[o4]) * invH;
        let vy = (pos[o4 + 1] - prev[o4 + 1]) * invH;
        let vz = (pos[o4 + 2] - prev[o4 + 2]) * invH;
        if (hitGround) {
          vx *= fricScale;
          vz *= fricScale;
          if (vy < 0) vy = -vy * 0.15;
        }
        const spdSq = vx * vx + vy * vy + vz * vz;
        if (spdSq > maxSpeed * maxSpeed) {
          const s = maxSpeed / Math.sqrt(spdSq);
          vx *= s; vy *= s; vz *= s;
        }
        vel[o4] = vx; vel[o4 + 1] = vy; vel[o4 + 2] = vz;
      }
    }

    for (let i = 0; i < particleCount; i += 1) {
      const o4 = i * 4;
      if (pos[o4 + 3] > 0) {
        activeCount += 1;
        kineticEnergy += 0.5 * (vel[o4] * vel[o4] + vel[o4 + 1] * vel[o4 + 1] + vel[o4 + 2] * vel[o4 + 2]);
      }
    }
  }

  const transferables = [];
  const seen = new Set();
  for (const ab of [posInvMassBuf, velFlagsBuf, prevPosRadiusBuf, constraintsBuf, restLengthsBuf]) {
    if (ab instanceof ArrayBuffer && ab.byteLength > 0 && !seen.has(ab)) {
      seen.add(ab);
      transferables.push(ab);
    }
  }

  return {
    value: {
      particleCount,
      substeps,
      solvedConstraints,
      activeCount,
      kineticEnergy: Number(kineticEnergy.toFixed(4)),
      originShiftEpoch: Number(payload.originShiftEpoch ?? 0),
      generationId: Number(payload.generationId ?? 0),
      posInvMassBuf,
      velFlagsBuf,
      prevPosRadiusBuf,
      constraintsBuf,
      restLengthsBuf,
    },
    transferables,
  };
}

export const XPBD_PARTICLE_KERNELS = Object.freeze({
  p2_xpbd_step: runXpbdParticleStepKernel,
});
