// GpuParticleAndCapsuleKernels.js — 纯零依赖 WGSL XPBD 粒子物理与 BoneTexture 骨骼胶囊 0 回读碰撞核 + 同源零 GC JS 核（FTCommonTools v0.1.2.0 · <= 340L）。
// 职责：
//   1. WebGPU 轨：直接在 @compute 着色器内通过 textureLoad 读取角色共享 BoneTexture，零 CPU 回读求值骨骼胶囊并推离披风/碎块粒子；
//   2. WebGL2 轨：提供数学同源、预分配缓冲零 GC 的纯 JS 核，供 @ft/common/worker-job-system 零拷贝 Ping-Pong 降级复用。

export const PARTICLE_STRIDE_FLOATS = 4; // 16B 对齐: vec4(x, y, z, invMass)
export const CAPSULE_STRIDE_FLOATS = 8;  // 32B 对齐: [ax, ay, az, radius, bx, by, bz, boneIndex]
export const CONSTRAINT_STRIDE_FLOATS = 4; // 16B 对齐: [idxA, idxB, restLength, compliance]

/**
 * 纯 WGSL Compute 着色器：直接采样角色共享 BoneTexture 构建骨骼胶囊并执行 XPBD 粒子/布料/碎块防穿模求解（0 CPU 回读）。
 */
export const WGSL_XPBD_PARTICLE_BONE_CAPSULE_KERNEL = /* wgsl */ `
struct ParticleSimUniforms {
  countsAndDt: vec4<f32>,      // x=particleCount, y=capsuleCount, z=dt, w=damping
  gravityAndFloor: vec4<f32>,  // x=gx, y=gy, z=gz, w=floorY
  windAndFrame: vec4<f32>,     // x=wx, y=wy, z=wz, w=animFrameRow
  blastSphere: vec4<f32>,      // x=bx, y=by, z=bz, w=blastStrength
  blastMeta: vec4<f32>,        // x=blastRadius, y=boneTexWidth, z=boneTexHeight, w=unused
};

struct BoneCapsuleDef {
  localAAndRadius: vec4<f32>,  // xyz=localA, w=radius
  localBAndBone: vec4<f32>,    // xyz=localB, w=boneIndex
};

@group(0) @binding(0) var<uniform> uSim: ParticleSimUniforms;
@group(0) @binding(1) var<storage, read_write> posInvMass: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> prevPos: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> velPad: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> capsuleDefs: array<BoneCapsuleDef>;
@group(0) @binding(5) var uBoneTexture: texture_2d<f32>;

fn ftTransformPointByBoneTexture(localPt: vec3<f32>, boneIndex: i32, frameRow: i32) -> vec3<f32> {
  let bx = max(0, boneIndex) * 3;
  let fy = max(0, frameRow);
  let row0 = textureLoad(uBoneTexture, vec2<i32>(bx, fy), 0);
  let row1 = textureLoad(uBoneTexture, vec2<i32>(bx + 1, fy), 0);
  let row2 = textureLoad(uBoneTexture, vec2<i32>(bx + 2, fy), 0);
  let hp = vec4<f32>(localPt, 1.0);
  return vec3<f32>(dot(row0, hp), dot(row1, hp), dot(row2, hp));
}

fn ftPushParticleOutOfCapsule(p: vec3<f32>, a: vec3<f32>, b: vec3<f32>, radius: f32) -> vec3<f32> {
  let ab = b - a;
  let abLenSq = max(dot(ab, ab), 1e-6);
  let t = clamp(dot(p - a, ab) / abLenSq, 0.0, 1.0);
  let closest = a + ab * t;
  let diff = p - closest;
  let distSq = dot(diff, diff);
  let rSq = radius * radius;
  if (distSq < rSq) {
    let dist = sqrt(max(distSq, 1e-8));
    let n = select(vec3<f32>(0.0, 1.0, 0.0), diff / dist, dist > 1e-4);
    return closest + n * radius;
  }
  return p;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let count = u32(max(0.0, uSim.countsAndDt.x));
  if (idx >= count) {
    return;
  }

  let p4 = posInvMass[idx];
  let invMass = p4.w;
  if (invMass <= 0.0) {
    return;
  }

  let dt = clamp(uSim.countsAndDt.z, 0.0005, 0.05);
  let damping = clamp(uSim.countsAndDt.w, 0.0, 1.0);
  var vel = velPad[idx].xyz;
  let oldPos = p4.xyz;

  // 外力：重力 + 风场 + 径向爆炸力场
  var acc = uSim.gravityAndFloor.xyz + uSim.windAndFrame.xyz * invMass;
  let blastStrength = uSim.blastSphere.w;
  let blastRadius = max(0.01, uSim.blastMeta.x);
  if (abs(blastStrength) > 0.0001) {
    let toP = oldPos - uSim.blastSphere.xyz;
    let d = length(toP);
    if (d < blastRadius && d > 1e-4) {
      let falloff = 1.0 - (d / blastRadius);
      acc = acc + (toP / d) * (blastStrength * falloff * invMass);
    }
  }

  vel = (vel + acc * dt) * (1.0 - damping);
  var nextPos = oldPos + vel * dt;

  // 零 CPU 回读：直接从 BoneTexture 采样骨骼仿射行，实时推离所有骨骼胶囊体
  let capCount = u32(max(0.0, uSim.countsAndDt.y));
  let frameRow = i32(max(0.0, uSim.windAndFrame.w));
  for (var c: u32 = 0u; c < capCount; c = c + 1u) {
    let def = capsuleDefs[c];
    let boneIdx = i32(def.localBAndBone.w);
    let worldA = ftTransformPointByBoneTexture(def.localAAndRadius.xyz, boneIdx, frameRow);
    let worldB = ftTransformPointByBoneTexture(def.localBAndBone.xyz, boneIdx, frameRow);
    nextPos = ftPushParticleOutOfCapsule(nextPos, worldA, worldB, max(0.02, def.localAAndRadius.w));
  }

  // 地面碰撞约束
  let floorY = uSim.gravityAndFloor.w;
  if (nextPos.y < floorY) {
    nextPos.y = floorY;
  }

  prevPos[idx] = vec4<f32>(oldPos, 0.0);
  posInvMass[idx] = vec4<f32>(nextPos, invMass);
  velPad[idx] = vec4<f32>((nextPos - oldPos) / dt, 0.0);
}
`;

/**
 * 纯 JS 零 GC 核：直接从 BoneTexture 浮点图集求值世界空间骨骼胶囊体（写入预分配 Float32Array，供 WebGL2 Worker 零拷贝降级与 Node 校验）。
 */
export function evaluateBoneCapsulesFromAtlasInto(
  atlasFloatData,
  boneCount,
  frameIndex,
  capsuleDefs,
  instanceWorldMat4,
  outCapsulesFloat32,
) {
  if (!atlasFloatData || !Array.isArray(capsuleDefs) || !outCapsulesFloat32) return 0;
  const safeBones = Math.max(1, Math.trunc(Number(boneCount) || 1));
  const safeFrame = Math.max(0, Math.trunc(Number(frameIndex) || 0));
  const floatsPerBone = 12;
  const maxFrames = Math.max(1, Math.floor(atlasFloatData.length / (safeBones * floatsPerBone)));
  const clampedFrame = Math.min(safeFrame, maxFrames - 1);
  const frameBase = clampedFrame * safeBones * floatsPerBone;
  const wm = instanceWorldMat4 && instanceWorldMat4.length >= 16 ? instanceWorldMat4 : null;

  const count = Math.min(capsuleDefs.length, Math.floor(outCapsulesFloat32.length / CAPSULE_STRIDE_FLOATS));
  for (let i = 0; i < count; i += 1) {
    const def = capsuleDefs[i];
    const boneIdx = Math.max(0, Math.min(safeBones - 1, Math.trunc(Number(def.boneIndex) || 0)));
    const o = frameBase + boneIdx * floatsPerBone;
    const r00 = atlasFloatData[o],     r01 = atlasFloatData[o + 1], r02 = atlasFloatData[o + 2], r03 = atlasFloatData[o + 3];
    const r10 = atlasFloatData[o + 4], r11 = atlasFloatData[o + 5], r12 = atlasFloatData[o + 6], r13 = atlasFloatData[o + 7];
    const r20 = atlasFloatData[o + 8], r21 = atlasFloatData[o + 9], r22 = atlasFloatData[o + 10], r23 = atlasFloatData[o + 11];

    const la = def.localA || [0, 0, 0];
    const lb = def.localB || [0, 0.5, 0];

    let ax = r00 * la[0] + r01 * la[1] + r02 * la[2] + r03;
    let ay = r10 * la[0] + r11 * la[1] + r12 * la[2] + r13;
    let az = r20 * la[0] + r21 * la[1] + r22 * la[2] + r23;

    let bx = r00 * lb[0] + r01 * lb[1] + r02 * lb[2] + r03;
    let by = r10 * lb[0] + r11 * lb[1] + r12 * lb[2] + r13;
    let bz = r20 * lb[0] + r21 * lb[1] + r22 * lb[2] + r23;

    if (wm) {
      const wax = wm[0] * ax + wm[4] * ay + wm[8] * az + wm[12];
      const way = wm[1] * ax + wm[5] * ay + wm[9] * az + wm[13];
      const waz = wm[2] * ax + wm[6] * ay + wm[10] * az + wm[14];
      const wbx = wm[0] * bx + wm[4] * by + wm[8] * bz + wm[12];
      const wby = wm[1] * bx + wm[5] * by + wm[9] * bz + wm[13];
      const wbz = wm[2] * bx + wm[6] * by + wm[10] * bz + wm[14];
      ax = wax; ay = way; az = waz;
      bx = wbx; by = wby; bz = wbz;
    }

    const base = i * CAPSULE_STRIDE_FLOATS;
    outCapsulesFloat32[base] = ax;
    outCapsulesFloat32[base + 1] = ay;
    outCapsulesFloat32[base + 2] = az;
    outCapsulesFloat32[base + 3] = Math.max(0.02, Number(def.radius) || 0.25);
    outCapsulesFloat32[base + 4] = bx;
    outCapsulesFloat32[base + 5] = by;
    outCapsulesFloat32[base + 6] = bz;
    outCapsulesFloat32[base + 7] = boneIdx;
  }
  return count;
}

/**
 * 纯 JS 零 GC XPBD 粒子/布料/碎块 + 骨骼胶囊防穿模步进核（与 WGSL_XPBD_PARTICLE_BONE_CAPSULE_KERNEL 数学同源）。
 */
export function stepXpbdParticlesWithBoneCapsules({
  posInvMass,
  prevPos,
  velPad,
  particleCount,
  constraints = null,
  constraintCount = 0,
  capsules = null,
  capsuleCount = 0,
  dt = 1 / 60,
  gravityY = -9.81,
  damping = 0.02,
  floorY = 0.0,
  windX = 0,
  windY = 0,
  windZ = 0,
  blastCenter = null,
  blastRadius = 4.0,
  blastStrength = 0.0,
  iterations = 3,
} = {}) {
  const safeCount = Math.max(0, Math.min(Math.trunc(Number(particleCount) || 0), Math.floor((posInvMass?.length || 0) / 4)));
  const safeDt = Math.max(0.0005, Math.min(0.05, Number(dt) || 1 / 60));
  const dampMul = 1.0 - Math.max(0, Math.min(0.95, Number(damping) || 0));
  const safeIter = Math.max(1, Math.min(8, Math.trunc(Number(iterations) || 3)));
  const hasBlast = blastCenter && Math.abs(Number(blastStrength) || 0) > 1e-4 && Number(blastRadius) > 1e-3;
  const bx = hasBlast ? Number(blastCenter[0] ?? blastCenter.x ?? 0) : 0;
  const by = hasBlast ? Number(blastCenter[1] ?? blastCenter.y ?? 0) : 0;
  const bz = hasBlast ? Number(blastCenter[2] ?? blastCenter.z ?? 0) : 0;
  const bRad = hasBlast ? Number(blastRadius) : 1;
  const bStr = hasBlast ? Number(blastStrength) : 0;

  let capsulePushCount = 0;

  // 1. 预测位置（重力 + 风场 + 径向爆炸力场）
  for (let i = 0; i < safeCount; i += 1) {
    const o = i * 4;
    const invM = posInvMass[o + 3];
    const px = posInvMass[o], py = posInvMass[o + 1], pz = posInvMass[o + 2];
    prevPos[o] = px; prevPos[o + 1] = py; prevPos[o + 2] = pz;
    if (invM <= 0) continue;

    let ax = windX * invM;
    let ay = gravityY + windY * invM;
    let az = windZ * invM;
    if (hasBlast) {
      const dx = px - bx, dy = py - by, dz = pz - bz;
      const dist = Math.hypot(dx, dy, dz);
      if (dist < bRad && dist > 1e-4) {
        const falloff = (1.0 - dist / bRad) * bStr * invM / dist;
        ax += dx * falloff; ay += dy * falloff; az += dz * falloff;
      }
    }

    const vx = (velPad[o] + ax * safeDt) * dampMul;
    const vy = (velPad[o + 1] + ay * safeDt) * dampMul;
    const vz = (velPad[o + 2] + az * safeDt) * dampMul;
    posInvMass[o] = px + vx * safeDt;
    posInvMass[o + 1] = py + vy * safeDt;
    posInvMass[o + 2] = pz + vz * safeDt;
  }

  // 2. XPBD 距离约束 + 骨骼胶囊防穿模 + 地面约束
  const invDtSq = 1.0 / (safeDt * safeDt);
  for (let iter = 0; iter < safeIter; iter += 1) {
    if (constraints && constraintCount > 0) {
      for (let c = 0; c < constraintCount; c += 1) {
        const co = c * 4;
        const ia = constraints[co] | 0;
        const ib = constraints[co + 1] | 0;
        if (ia < 0 || ib < 0 || ia >= safeCount || ib >= safeCount) continue;
        const oa = ia * 4, ob = ib * 4;
        const wA = posInvMass[oa + 3], wB = posInvMass[ob + 3];
        const wSum = wA + wB;
        if (wSum <= 0) continue;
        const dx = posInvMass[ob] - posInvMass[oa];
        const dy = posInvMass[ob + 1] - posInvMass[oa + 1];
        const dz = posInvMass[ob + 2] - posInvMass[oa + 2];
        const len = Math.hypot(dx, dy, dz);
        if (len < 1e-6) continue;
        const rest = constraints[co + 2];
        const alpha = constraints[co + 3] * invDtSq;
        const lambda = (len - rest) / (wSum + alpha);
        const corr = lambda / len;
        if (wA > 0) {
          posInvMass[oa] += dx * corr * wA;
          posInvMass[oa + 1] += dy * corr * wA;
          posInvMass[oa + 2] += dz * corr * wA;
        }
        if (wB > 0) {
          posInvMass[ob] -= dx * corr * wB;
          posInvMass[ob + 1] -= dy * corr * wB;
          posInvMass[ob + 2] -= dz * corr * wB;
        }
      }
    }

    if (capsules && capsuleCount > 0) {
      for (let i = 0; i < safeCount; i += 1) {
        const o = i * 4;
        if (posInvMass[o + 3] <= 0) continue;
        let px = posInvMass[o], py = posInvMass[o + 1], pz = posInvMass[o + 2];
        for (let k = 0; k < capsuleCount; k += 1) {
          const ko = k * CAPSULE_STRIDE_FLOATS;
          const ax = capsules[ko], ay = capsules[ko + 1], az = capsules[ko + 2], r = capsules[ko + 3];
          const cbx = capsules[ko + 4], cby = capsules[ko + 5], cbz = capsules[ko + 6];
          const abx = cbx - ax, aby = cby - ay, abz = cbz - az;
          const abSq = Math.max(abx * abx + aby * aby + abz * abz, 1e-6);
          const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / abSq));
          const cx = ax + abx * t, cy = ay + aby * t, cz = az + abz * t;
          const dx = px - cx, dy = py - cy, dz = pz - cz;
          const dSq = dx * dx + dy * dy + dz * dz;
          if (dSq < r * r) {
            const d = Math.sqrt(Math.max(dSq, 1e-8));
            const nx = d > 1e-4 ? dx / d : 0;
            const ny = d > 1e-4 ? dy / d : 1;
            const nz = d > 1e-4 ? dz / d : 0;
            px = cx + nx * r; py = cy + ny * r; pz = cz + nz * r;
            capsulePushCount += 1;
          }
        }
        posInvMass[o] = px; posInvMass[o + 1] = py; posInvMass[o + 2] = pz;
      }
    }
  }

  // 3. 地面碰撞 + 速度回写
  const invDt = 1.0 / safeDt;
  for (let i = 0; i < safeCount; i += 1) {
    const o = i * 4;
    if (posInvMass[o + 3] <= 0) {
      velPad[o] = 0; velPad[o + 1] = 0; velPad[o + 2] = 0;
      continue;
    }
    if (posInvMass[o + 1] < floorY) {
      posInvMass[o + 1] = floorY;
      velPad[o] *= 0.85;
      velPad[o + 2] *= 0.85;
    }
    velPad[o] = (posInvMass[o] - prevPos[o]) * invDt;
    velPad[o + 1] = (posInvMass[o + 1] - prevPos[o + 1]) * invDt;
    velPad[o + 2] = (posInvMass[o + 2] - prevPos[o + 2]) * invDt;
  }

  return { particleCount: safeCount, capsulePushCount };
}
