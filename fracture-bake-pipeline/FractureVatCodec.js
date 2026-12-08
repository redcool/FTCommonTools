// FractureVatCodec.js — 离线预破碎刚体轨迹 .fvat.bin（魔数 FVAT v1）零依赖编解码、Float16 量化与任意时刻插值采样器。
// 职责：
//   1. 严格遵循 FTCommonTools 零跨模块 import 与零 npm 依赖原则。
//   2. 将离线预破碎碎片逐帧位姿 [pos.xyz, quat.xyzw] 编码为紧凑 Float16 或 Float32 二进制 .fvat.bin，
//      供运行期 InstancedMesh / GPU Shader 1 DrawCall 零物理开销播放、倒放或定格废墟残骸。
//   3. 提供严格校验函数 validateFractureVatData，确保零 NaN/Inf、四元数单位长度与首帧对齐。

export const FRACTURE_VAT_MAGIC = 0x54415646; // 'FVAT' (Little-Endian)
export const FRACTURE_VAT_VERSION = 1;
export const FRACTURE_VAT_FLOATS_PER_KEY = 7; // posX, posY, posZ, quatX, quatY, quatZ, quatW

export const FRACTURE_VAT_ENCODINGS = Object.freeze({
  FLOAT32: 0,
  FLOAT16: 1,
});

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

/**
 * 将 JS Number 编码为 IEEE-754 binary16 (uint16)。
 */
export function float32ToFloat16(val) {
  f32Scratch[0] = val;
  const x = u32Scratch[0];
  const sign = (x >> 16) & 0x8000;
  let exp = ((x >> 23) & 0xff) - 127 + 15;
  let mant = x & 0x007fffff;

  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x00800000) >> (1 - exp);
    return sign | ((mant + 0x00001000) >> 13);
  }
  if (exp >= 31) {
    return sign | 0x7c00;
  }
  return sign | (exp << 10) | ((mant + 0x00001000) >> 13);
}

/**
 * 将 IEEE-754 binary16 (uint16) 解码为 JS Number (float32)。
 */
export function float16ToFloat32(h) {
  const sign = (h & 0x8000) << 16;
  const exp = (h >> 10) & 0x1f;
  const mant = h & 0x03ff;

  if (exp === 0) {
    if (mant === 0) {
      u32Scratch[0] = sign;
      return f32Scratch[0];
    }
    let e = -1;
    let m = mant;
    while ((m & 0x0400) === 0) {
      m <<= 1;
      e -= 1;
    }
    m &= ~0x0400;
    u32Scratch[0] = sign | ((e + 127 - 14) << 23) | (m << 13);
    return f32Scratch[0];
  }
  if (exp === 31) {
    u32Scratch[0] = sign | 0x7f800000 | (mant << 13);
    return f32Scratch[0];
  }
  u32Scratch[0] = sign | ((exp - 15 + 127) << 23) | (mant << 13);
  return f32Scratch[0];
}

function alignUp4(byteLength) {
  return (byteLength + 3) & ~3;
}

/**
 * 编码预破碎轨迹为紧凑二进制 .fvat.bin（ArrayBuffer）。
 * @param {object} vatData - { pieceCount, frameCount, fps, restPivots(Float32Array), frames(Float32Array), boundsMin?, boundsMax?, flags? }
 * @param {object} [options] - { encoding: 'float16' | 'float32' }
 * @returns {ArrayBuffer}
 */
export function encodeFractureVatBinary(vatData, options = {}) {
  const pieceCount = Number(vatData?.pieceCount || 0);
  const frameCount = Number(vatData?.frameCount || 0);
  const fps = Number(vatData?.fps || 30);
  if (pieceCount <= 0 || frameCount <= 0 || !Number.isFinite(fps) || fps <= 0) {
    throw new Error('encodeFractureVatBinary 需要有效的 pieceCount / frameCount / fps');
  }

  const expectedPivotLen = pieceCount * 3;
  const expectedFrameLen = frameCount * pieceCount * FRACTURE_VAT_FLOATS_PER_KEY;
  const restPivots = Float32Array.from(vatData.restPivots || []);
  const frames = Float32Array.from(vatData.frames || []);
  if (restPivots.length !== expectedPivotLen) {
    throw new Error(`restPivots 长度错误：期望 ${expectedPivotLen}，实测 ${restPivots.length}`);
  }
  if (frames.length !== expectedFrameLen) {
    throw new Error(`frames 长度错误：期望 ${expectedFrameLen}，实测 ${frames.length}`);
  }

  const encodingStr = String(options.encoding || 'float16').toLowerCase();
  const encoding =
    encodingStr === 'float32' || options.encoding === FRACTURE_VAT_ENCODINGS.FLOAT32
      ? FRACTURE_VAT_ENCODINGS.FLOAT32
      : FRACTURE_VAT_ENCODINGS.FLOAT16;

  // 自动计算位置包围盒
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < frames.length; i += FRACTURE_VAT_FLOATS_PER_KEY) {
    const px = frames[i];
    const py = frames[i + 1];
    const pz = frames[i + 2];
    if (px < minX) minX = px; if (px > maxX) maxX = px;
    if (py < minY) minY = py; if (py > maxY) maxY = py;
    if (pz < minZ) minZ = pz; if (pz > maxZ) maxZ = pz;
  }
  const boundsMin = vatData.boundsMin || [minX, minY, minZ];
  const boundsMax = vatData.boundsMax || [maxX, maxY, maxZ];

  const headerBytes = 32; // 8 x u32
  const pivotsBytes = expectedPivotLen * 4;
  const boundsBytes = 6 * 4;
  const payloadBytes =
    encoding === FRACTURE_VAT_ENCODINGS.FLOAT16 ? expectedFrameLen * 2 : expectedFrameLen * 4;
  const totalBytes = alignUp4(headerBytes + pivotsBytes + boundsBytes + payloadBytes);

  const buffer = new ArrayBuffer(totalBytes);
  const headerU32 = new Uint32Array(buffer, 0, 8);
  const headerF32 = new Float32Array(buffer, 0, 8);
  headerU32[0] = FRACTURE_VAT_MAGIC;
  headerU32[1] = FRACTURE_VAT_VERSION;
  headerU32[2] = pieceCount >>> 0;
  headerU32[3] = frameCount >>> 0;
  headerF32[4] = fps;
  headerU32[5] = encoding >>> 0;
  headerU32[6] = (vatData.flags || 0) >>> 0;
  headerU32[7] = 0;

  let offset = headerBytes;
  new Float32Array(buffer, offset, expectedPivotLen).set(restPivots);
  offset += pivotsBytes;

  const boundsView = new Float32Array(buffer, offset, 6);
  boundsView[0] = boundsMin[0];
  boundsView[1] = boundsMin[1];
  boundsView[2] = boundsMin[2];
  boundsView[3] = boundsMax[0];
  boundsView[4] = boundsMax[1];
  boundsView[5] = boundsMax[2];
  offset += boundsBytes;

  if (encoding === FRACTURE_VAT_ENCODINGS.FLOAT16) {
    const outU16 = new Uint16Array(buffer, offset, expectedFrameLen);
    for (let i = 0; i < expectedFrameLen; i += 1) {
      outU16[i] = float32ToFloat16(frames[i]);
    }
  } else {
    new Float32Array(buffer, offset, expectedFrameLen).set(frames);
  }

  return buffer;
}

/**
 * 解码 .fvat.bin 二进制轨迹表为标准化运行时 Float32Array 对象。
 */
export function decodeFractureVatBinary(binaryInput) {
  const bytes =
    binaryInput instanceof ArrayBuffer
      ? new Uint8Array(binaryInput)
      : ArrayBuffer.isView(binaryInput)
      ? new Uint8Array(binaryInput.buffer, binaryInput.byteOffset, binaryInput.byteLength)
      : null;

  if (!bytes || bytes.byteLength < 32) {
    throw new Error('decodeFractureVatBinary 输入字节流无效或过短');
  }

  const aligned = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(aligned).set(bytes);

  const headerU32 = new Uint32Array(aligned, 0, 8);
  const headerF32 = new Float32Array(aligned, 0, 8);
  if (headerU32[0] !== FRACTURE_VAT_MAGIC) {
    throw new Error(`非法 .fvat.bin 魔数: 0x${headerU32[0].toString(16)}`);
  }
  if (headerU32[1] !== FRACTURE_VAT_VERSION) {
    throw new Error(`不支持的 .fvat.bin 版本号: ${headerU32[1]}`);
  }

  const pieceCount = headerU32[2];
  const frameCount = headerU32[3];
  const fps = headerF32[4];
  const encoding = headerU32[5];
  const flags = headerU32[6];

  if (
    encoding !== FRACTURE_VAT_ENCODINGS.FLOAT32 &&
    encoding !== FRACTURE_VAT_ENCODINGS.FLOAT16
  ) {
    throw new Error(`未知的 .fvat.bin 编码类型: ${encoding}`);
  }

  const pivotLen = pieceCount * 3;
  const frameLen = frameCount * pieceCount * FRACTURE_VAT_FLOATS_PER_KEY;
  const pivotsBytes = pivotLen * 4;
  const boundsBytes = 24;
  const payloadBytes = encoding === FRACTURE_VAT_ENCODINGS.FLOAT16 ? frameLen * 2 : frameLen * 4;
  const expectedMinBytes = 32 + pivotsBytes + boundsBytes + payloadBytes;
  if (aligned.byteLength < expectedMinBytes) {
    throw new Error(
      `.fvat.bin 数据截断：期望至少 ${expectedMinBytes}B，实测 ${aligned.byteLength}B`
    );
  }

  let offset = 32;
  const restPivots = new Float32Array(aligned, offset, pivotLen);
  offset += pivotsBytes;

  const boundsView = new Float32Array(aligned, offset, 6);
  const boundsMin = [boundsView[0], boundsView[1], boundsView[2]];
  const boundsMax = [boundsView[3], boundsView[4], boundsView[5]];
  offset += boundsBytes;

  const frames = new Float32Array(frameLen);
  if (encoding === FRACTURE_VAT_ENCODINGS.FLOAT16) {
    const rawU16 = new Uint16Array(aligned, offset, frameLen);
    for (let i = 0; i < frameLen; i += 1) {
      frames[i] = float16ToFloat32(rawU16[i]);
    }
  } else {
    frames.set(new Float32Array(aligned, offset, frameLen));
  }

  return {
    version: FRACTURE_VAT_VERSION,
    pieceCount,
    frameCount,
    fps,
    durationSec: frameCount > 1 ? (frameCount - 1) / fps : 0,
    encoding: encoding === FRACTURE_VAT_ENCODINGS.FLOAT16 ? 'float16' : 'float32',
    flags,
    restPivots,
    boundsMin,
    boundsMax,
    frames,
  };
}

/**
 * 在任意时间点（支持前放、倒放与超尾帧定格废墟残骸）采样单块碎片的平滑位置与单位四元数。
 */
export function samplePieceTransformAtTime(vatData, pieceIndex, timeSec) {
  const { pieceCount, frameCount, fps, frames } = vatData;
  if (pieceIndex < 0 || pieceIndex >= pieceCount) {
    throw new Error(`pieceIndex 越界: ${pieceIndex} / ${pieceCount}`);
  }
  const maxFrame = Math.max(0, frameCount - 1);
  const rawFrame = Math.min(maxFrame, Math.max(0, (Number(timeSec) || 0) * fps));
  const f0 = Math.floor(rawFrame);
  const f1 = Math.min(maxFrame, f0 + 1);
  const alpha = rawFrame - f0;

  const base0 = (f0 * pieceCount + pieceIndex) * FRACTURE_VAT_FLOATS_PER_KEY;
  const base1 = (f1 * pieceCount + pieceIndex) * FRACTURE_VAT_FLOATS_PER_KEY;

  const px = frames[base0 + 0] + (frames[base1 + 0] - frames[base0 + 0]) * alpha;
  const py = frames[base0 + 1] + (frames[base1 + 1] - frames[base0 + 1]) * alpha;
  const pz = frames[base0 + 2] + (frames[base1 + 2] - frames[base0 + 2]) * alpha;

  let q0x = frames[base0 + 3], q0y = frames[base0 + 4], q0z = frames[base0 + 5], q0w = frames[base0 + 6];
  let q1x = frames[base1 + 3], q1y = frames[base1 + 4], q1z = frames[base1 + 5], q1w = frames[base1 + 6];

  const dot = q0x * q1x + q0y * q1y + q0z * q1z + q0w * q1w;
  if (dot < 0) {
    q1x = -q1x; q1y = -q1y; q1z = -q1z; q1w = -q1w;
  }
  let qx = q0x + (q1x - q0x) * alpha;
  let qy = q0y + (q1y - q0y) * alpha;
  let qz = q0z + (q1z - q0z) * alpha;
  let qw = q0w + (q1w - q0w) * alpha;
  const qLen = Math.hypot(qx, qy, qz, qw) || 1;

  return {
    position: [px, py, pz],
    quaternion: [qx / qLen, qy / qLen, qz / qLen, qw / qLen],
  };
}

/**
 * 强校验预破碎 VAT 数据完整性与物理合理性。
 */
export function validateFractureVatData(vatData) {
  const errors = [];
  if (!vatData) {
    return { ok: false, errors: ['vatData 为空'], maxDisplacement: 0 };
  }

  const { pieceCount, frameCount, fps, restPivots, frames } = vatData;
  if (!Number.isInteger(pieceCount) || pieceCount <= 0) errors.push(`无效 pieceCount: ${pieceCount}`);
  if (!Number.isInteger(frameCount) || frameCount < 2) errors.push(`frameCount 须 >= 2: ${frameCount}`);
  if (!Number.isFinite(fps) || fps <= 0) errors.push(`无效 fps: ${fps}`);

  const expectedFramesLen = pieceCount * frameCount * FRACTURE_VAT_FLOATS_PER_KEY;
  if (!frames || frames.length !== expectedFramesLen) {
    errors.push(`frames 长度不匹配: 期望 ${expectedFramesLen}，实测 ${frames?.length}`);
  }
  if (!restPivots || restPivots.length !== pieceCount * 3) {
    errors.push(`restPivots 长度不匹配`);
  }

  let maxDisplacement = 0;
  if (errors.length === 0) {
    for (let f = 0; f < frameCount; f += 1) {
      for (let p = 0; p < pieceCount; p += 1) {
        const b = (f * pieceCount + p) * FRACTURE_VAT_FLOATS_PER_KEY;
        for (let k = 0; k < FRACTURE_VAT_FLOATS_PER_KEY; k += 1) {
          if (!Number.isFinite(frames[b + k])) {
            errors.push(`frame=${f} piece=${p} 存在非有限值`);
            return { ok: false, errors, maxDisplacement };
          }
        }
        const qLen = Math.hypot(frames[b + 3], frames[b + 4], frames[b + 5], frames[b + 6]);
        if (Math.abs(qLen - 1) > 0.02) {
          errors.push(`frame=${f} piece=${p} 四元数未归一化 (len=${qLen.toFixed(4)})`);
          return { ok: false, errors, maxDisplacement };
        }
        const dx = frames[b + 0] - restPivots[p * 3 + 0];
        const dy = frames[b + 1] - restPivots[p * 3 + 1];
        const dz = frames[b + 2] - restPivots[p * 3 + 2];
        const disp = Math.hypot(dx, dy, dz);
        if (disp > maxDisplacement) maxDisplacement = disp;
      }
    }
    if (maxDisplacement < 0.05) {
      errors.push(`碎片轨迹最大位移过小 (${maxDisplacement.toFixed(4)}m)，疑似未触发破碎运动`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    maxDisplacement: Number(maxDisplacement.toFixed(4)),
  };
}
