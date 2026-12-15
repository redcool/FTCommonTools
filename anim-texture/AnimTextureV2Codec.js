// AnimTextureV2Codec.js — FTAT v2 双层骨骼动画压缩纯核心编解码器（<= 320L，零跨模块 import，零三方依赖）。
// 显存层：2-Texel Pos+Quat（显存与采样立降 33%）；
// 传输层：常量骨骼轨剔除 + 帧间单调整数差分 + 字节平面转置 + RFC 1950 Deflate/Zlib（0x78.. <-> DecompressionStream('deflate')）；
// 守门层：对烘焙后最终 3x4 矩阵做非均匀缩放/剪切(>1e-3)/负行列式(det<0) 校验，超限自动回退 layout=1 并输出结构化告警。

import {
  ANIM_TEXTURE_MAGIC,
  FLOATS_PER_BONE,
  TEXTURE_PRECISION,
  createBoneTextureAtlas,
  decodeBoneTextureAtlas,
  float16ToFloat32,
  float32ToFloat16,
  packFloat32ArrayToFloat16,
} from './BoneTextureCodec.js';
import {
  DEFAULT_MATRIX_GUARD_TOLERANCE,
  FLOATS_PER_BONE_V2,
  TEXELS_PER_BONE_V2,
  buildPosQuat2TexelGlslSnippet,
  buildPosQuat2TexelWgslSnippet,
  float16ToOrderedUint16,
  float32ToOrderedUint32,
  inspectAndDecomposeMatrix3x4,
  orderedUint16ToFloat16,
  orderedUint32ToFloat32,
  recomposePosQuatToMatrix3x4,
} from './AnimTextureV2Math.js';
import { probeHalfFloatTextureSupport, resolveBoneTexturePrecision } from './SharedBoneTexturePool.js';

export {
  DEFAULT_MATRIX_GUARD_TOLERANCE,
  FLOATS_PER_BONE_V2,
  TEXELS_PER_BONE_V2,
  buildPosQuat2TexelGlslSnippet,
  buildPosQuat2TexelWgslSnippet,
  inspectAndDecomposeMatrix3x4,
  recomposePosQuatToMatrix3x4,
};

export const FTAT_V2_VERSION = 2;
export const FTAT_V2_HEADER_BYTES = 32;
export const FTAT_LAYOUT = Object.freeze({ MATRIX_3X4: 1, POS_QUAT_2TEXEL: 2 });
export const FTAT_COMPRESSION = Object.freeze({ NONE: 0, ZLIB_RFC1950: 1 });

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

async function runWebDeflateStream(inputBytes, streamCtor) {
  const stream = new streamCtor('deflate');
  const writer = stream.writable.getWriter();
  writer.write(inputBytes);
  writer.close();
  const chunks = [];
  let total = 0;
  const reader = stream.readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(total);
  for (let i = 0, pos = 0; i < chunks.length; pos += chunks[i].byteLength, i += 1) merged.set(chunks[i], pos);
  return merged;
}

function packTrackPayload(rawFloats, boneCount, totalFrames, floatsPerBone, isFloat16, constantTolerance) {
  const maskBytes = new Uint8Array(Math.ceil(boneCount / 8));
  const constBones = [], dynamicBones = [];
  for (let b = 0; b < boneCount; b += 1) {
    let isConst = true;
    const baseOff = b * floatsPerBone;
    for (let f = 1; f < totalFrames && isConst; f += 1) {
      const off = (f * boneCount + b) * floatsPerBone;
      for (let c = 0; c < floatsPerBone; c += 1) {
        if (Math.abs(rawFloats[off + c] - rawFloats[baseOff + c]) > constantTolerance) { isConst = false; break; }
      }
    }
    if (isConst) { maskBytes[b >> 3] |= 1 << (b & 7); constBones.push(b); } else dynamicBones.push(b);
  }
  const totalUnits = (constBones.length + dynamicBones.length * totalFrames) * floatsPerBone;
  const out = new Uint8Array(maskBytes.length + totalUnits * (isFloat16 ? 2 : 4));
  out.set(maskBytes, 0);
  const pOff = maskBytes.length;
  let uIdx = 0;
  const writeUnit = (val) => {
    out[pOff + uIdx] = val & 0xff;
    out[pOff + totalUnits + uIdx] = (val >>> 8) & 0xff;
    if (!isFloat16) {
      out[pOff + totalUnits * 2 + uIdx] = (val >>> 16) & 0xff;
      out[pOff + totalUnits * 3 + uIdx] = (val >>> 24) & 0xff;
    }
    uIdx += 1;
  };
  for (const b of constBones) {
    for (let c = 0; c < floatsPerBone; c += 1) {
      const v = rawFloats[b * floatsPerBone + c];
      writeUnit(isFloat16 ? float16ToOrderedUint16(float32ToFloat16(v)) : float32ToOrderedUint32(v));
    }
  }
  for (const b of dynamicBones) {
    for (let c = 0; c < floatsPerBone; c += 1) {
      let prevOrd = 0;
      for (let f = 0; f < totalFrames; f += 1) {
        const v = rawFloats[(f * boneCount + b) * floatsPerBone + c];
        const ord = isFloat16 ? float16ToOrderedUint16(float32ToFloat16(v)) : float32ToOrderedUint32(v);
        writeUnit(f === 0 ? ord : isFloat16 ? (ord - prevOrd) & 0xffff : (ord - prevOrd) >>> 0);
        prevOrd = ord;
      }
    }
  }
  return { payload: out, constBoneCount: constBones.length };
}

function unpackTrackPayload(payload, boneCount, totalFrames, floatsPerBone, isFloat16) {
  const maskLen = Math.ceil(boneCount / 8);
  const constBones = [], dynamicBones = [];
  for (let b = 0; b < boneCount; b += 1) {
    if ((payload[b >> 3] & (1 << (b & 7))) !== 0) constBones.push(b); else dynamicBones.push(b);
  }
  const totalUnits = (constBones.length + dynamicBones.length * totalFrames) * floatsPerBone;
  const expectedBytes = maskLen + totalUnits * (isFloat16 ? 2 : 4);
  if (payload.byteLength < expectedBytes) throw new Error(`FTAT v2 解压载荷截断：期望 ${expectedBytes}B，实得 ${payload.byteLength}B`);
  const outFloats = new Float32Array(boneCount * totalFrames * floatsPerBone);
  let uIdx = 0;
  const readUnit = () => {
    const i = uIdx++;
    if (isFloat16) return payload[maskLen + i] | (payload[maskLen + totalUnits + i] << 8);
    return (payload[maskLen + i] | (payload[maskLen + totalUnits + i] << 8) | (payload[maskLen + totalUnits * 2 + i] << 16) | (payload[maskLen + totalUnits * 3 + i] << 24)) >>> 0;
  };
  for (const b of constBones) {
    for (let c = 0; c < floatsPerBone; c += 1) {
      const ord = readUnit();
      const val = isFloat16 ? float16ToFloat32(orderedUint16ToFloat16(ord)) : orderedUint32ToFloat32(ord);
      for (let f = 0; f < totalFrames; f += 1) outFloats[(f * boneCount + b) * floatsPerBone + c] = val;
    }
  }
  for (const b of dynamicBones) {
    for (let c = 0; c < floatsPerBone; c += 1) {
      let accOrd = 0;
      for (let f = 0; f < totalFrames; f += 1) {
        const delta = readUnit();
        accOrd = f === 0 ? delta : isFloat16 ? (accOrd + delta) & 0xffff : (accOrd + delta) >>> 0;
        outFloats[(f * boneCount + b) * floatsPerBone + c] = isFloat16 ? float16ToFloat32(orderedUint16ToFloat16(accOrd)) : orderedUint32ToFloat32(accOrd);
      }
    }
  }
  return { outFloats, constBoneCount: constBones.length };
}

/** 编码 FTAT v2 双层压缩二进制（矩阵级非均匀/剪切守门 + 常量轨剔除 + Delta + RFC 1950 Deflate）。 */
export async function encodeBoneTextureAtlasV2(atlas, options = {}) {
  const precisionName = options.precision || atlas.precision || 'float16';
  const isFloat16 = precisionName !== 'float32';
  const precisionCode = isFloat16 ? TEXTURE_PRECISION.float16 : TEXTURE_PRECISION.float32;
  const tol = Number.isFinite(Number(options.scaleTolerance)) ? Number(options.scaleTolerance) : DEFAULT_MATRIX_GUARD_TOLERANCE;
  const constTol = Number.isFinite(Number(options.constantTolerance)) ? Number(options.constantTolerance) : 1e-5;
  const warnings = [];

  let layout = options.layout === FTAT_LAYOUT.MATRIX_3X4 ? FTAT_LAYOUT.MATRIX_3X4 : FTAT_LAYOUT.POS_QUAT_2TEXEL;
  let workingFloats = atlas.floatData;

  if (layout === FTAT_LAYOUT.POS_QUAT_2TEXEL) {
    const pqFloats = new Float32Array(atlas.boneCount * atlas.totalFrames * FLOATS_PER_BONE_V2);
    let guardFailed = null;
    for (let f = 0; f < atlas.totalFrames && !guardFailed; f += 1) {
      for (let b = 0; b < atlas.boneCount; b += 1) {
        const srcOff = (f * atlas.boneCount + b) * FLOATS_PER_BONE;
        const dstOff = (f * atlas.boneCount + b) * FLOATS_PER_BONE_V2;
        const res = inspectAndDecomposeMatrix3x4(atlas.floatData, srcOff, pqFloats, dstOff, tol);
        if (!res.ok) {
          guardFailed = { ...res, frameIndex: f, boneIndex: b, boneName: atlas.boneNames?.[b] || `bone_${b}` };
          break;
        }
        if (f > 0) {
          const prevOff = ((f - 1) * atlas.boneCount + b) * FLOATS_PER_BONE_V2;
          const dot =
            pqFloats[prevOff] * pqFloats[dstOff] + pqFloats[prevOff + 1] * pqFloats[dstOff + 1] +
            pqFloats[prevOff + 2] * pqFloats[dstOff + 2] + pqFloats[prevOff + 3] * pqFloats[dstOff + 3];
          if (dot < 0) {
            for (let k = 0; k < 4; k += 1) pqFloats[dstOff + k] = -pqFloats[dstOff + k];
          }
        }
      }
    }
    if (guardFailed) {
      if (options.strictV2) {
        throw new Error(`FTAT v2 非均匀/剪切守门拦截: bone=${guardFailed.boneName} frame=${guardFailed.frameIndex} reason=${guardFailed.reason}`);
      }
      warnings.push({ code: 'FTAT_V2_FALLBACK_MATRIX3X4', ...guardFailed });
      layout = FTAT_LAYOUT.MATRIX_3X4;
      workingFloats = atlas.floatData;
    } else {
      workingFloats = pqFloats;
    }
  }

  const floatsPerBone = layout === FTAT_LAYOUT.POS_QUAT_2TEXEL ? FLOATS_PER_BONE_V2 : FLOATS_PER_BONE;
  const { payload: rawPayload, constBoneCount } = packTrackPayload(
    workingFloats, atlas.boneCount, atlas.totalFrames, floatsPerBone, isFloat16, constTol
  );
  let finalPayload = rawPayload;
  let compression = FTAT_COMPRESSION.NONE;
  if (options.compress !== false) {
    finalPayload = typeof options.deflateFn === 'function'
      ? new Uint8Array(await options.deflateFn(rawPayload))
      : await runWebDeflateStream(rawPayload, CompressionStream);
    if (finalPayload.byteLength < 2 || (finalPayload[0] & 0x0f) !== 8) {
      throw new Error('FTAT v2 压缩输出非标准 RFC 1950 Zlib 头（严禁混用 deflate-raw）');
    }
    compression = FTAT_COMPRESSION.ZLIB_RFC1950;
  }

  const metadataBytes = textEncoder.encode(JSON.stringify({
    boneNames: atlas.boneNames || [],
    clips: atlas.clips.map((c) => ({
      name: c.name, startFrame: c.startFrame, endFrame: c.endFrame,
      durationSeconds: c.durationSeconds, sampleFrameRate: c.sampleFrameRate, isLooping: c.isLooping,
    })),
  }));
  const alignedMeta = (metadataBytes.length + 3) & ~3;
  const outBuf = new ArrayBuffer(FTAT_V2_HEADER_BYTES + alignedMeta + finalPayload.byteLength);
  const outBytes = new Uint8Array(outBuf);
  const view = new DataView(outBuf);
  for (let i = 0; i < 4; i += 1) outBytes[i] = ANIM_TEXTURE_MAGIC.charCodeAt(i);
  view.setUint16(4, FTAT_V2_VERSION, true);
  view.setUint16(6, precisionCode, true);
  view.setUint32(8, atlas.boneCount, true);
  view.setUint32(12, atlas.totalFrames, true);
  view.setFloat32(16, atlas.sampleFrameRate, true);
  view.setUint32(20, metadataBytes.length, true);
  outBytes[24] = layout;
  outBytes[25] = compression;
  outBytes[26] = 0x03;
  outBytes[27] = 0;
  view.setUint32(28, rawPayload.byteLength, true);
  outBytes.set(metadataBytes, FTAT_V2_HEADER_BYTES);
  outBytes.set(finalPayload, FTAT_V2_HEADER_BYTES + alignedMeta);

  const rawFloat32MatrixBytes = atlas.boneCount * atlas.totalFrames * FLOATS_PER_BONE * 4;
  return {
    bytes: outBytes, layout, precision: precisionName, compression, warnings,
    stats: {
      rawFloat32MatrixBytes, uncompressedPayloadBytes: rawPayload.byteLength, encodedBytes: outBytes.byteLength,
      savingsRatio: Number((1 - outBytes.byteLength / Math.max(1, rawFloat32MatrixBytes)).toFixed(4)),
      constBoneCount, totalBones: atlas.boneCount,
    },
  };
}

/** 解码 FTAT v1 / v2 二进制（v1 100% 向下兼容；v2 默认原生 DecompressionStream('deflate') 并同时产出 2-Texel 与 3x4 视图）。 */
export async function decodeBoneTextureAtlasV2(binaryInput, options = {}) {
  const bytes = binaryInput instanceof Uint8Array
    ? binaryInput
    : new Uint8Array(binaryInput instanceof ArrayBuffer ? binaryInput : binaryInput.buffer);
  if (bytes.byteLength < 24) throw new Error('FTAT 二进制数据长度不足 24 字节');
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== ANIM_TEXTURE_MAGIC) throw new Error(`FTAT 魔数校验失败: ${magic}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version === 1) return { ...decodeBoneTextureAtlas(bytes), version: 1, layout: FTAT_LAYOUT.MATRIX_3X4, texelsPerBone: 3 };
  if (version !== FTAT_V2_VERSION || bytes.byteLength < FTAT_V2_HEADER_BYTES) throw new Error(`不支持或截断的 FTAT 版本: ${version}`);
  const isFloat16 = view.getUint16(6, true) === TEXTURE_PRECISION.float16;
  const precision = isFloat16 ? 'float16' : 'float32';
  const boneCount = view.getUint32(8, true), totalFrames = view.getUint32(12, true);
  const sampleFrameRate = view.getFloat32(16, true), metadataByteLength = view.getUint32(20, true);
  const layout = bytes[24], compression = bytes[25];
  const payloadOffset = FTAT_V2_HEADER_BYTES + ((metadataByteLength + 3) & ~3);
  const metadata = JSON.parse(textDecoder.decode(bytes.subarray(FTAT_V2_HEADER_BYTES, FTAT_V2_HEADER_BYTES + metadataByteLength)));
  const encodedPayload = bytes.subarray(payloadOffset);
  let unpackedBytes = encodedPayload;
  if (compression === FTAT_COMPRESSION.ZLIB_RFC1950) {
    if (encodedPayload.byteLength < 2 || (encodedPayload[0] & 0x0f) !== 8) throw new Error('FTAT v2 压缩载荷缺少有效 RFC 1950 Zlib 头');
    unpackedBytes = typeof options.inflateFn === 'function'
      ? new Uint8Array(await options.inflateFn(encodedPayload))
      : await runWebDeflateStream(encodedPayload, DecompressionStream);
  }
  const isV2PosQuat = layout === FTAT_LAYOUT.POS_QUAT_2TEXEL;
  const { outFloats, constBoneCount } = unpackTrackPayload(
    unpackedBytes, boneCount, totalFrames, isV2PosQuat ? FLOATS_PER_BONE_V2 : FLOATS_PER_BONE, isFloat16
  );

  let matrixFloatData = outFloats;
  let v2FloatData = null;
  let v2HalfData = null;
  if (isV2PosQuat) {
    v2FloatData = outFloats;
    if (isFloat16) v2HalfData = packFloat32ArrayToFloat16(v2FloatData);
    matrixFloatData = new Float32Array(boneCount * totalFrames * FLOATS_PER_BONE);
    for (let i = 0; i < boneCount * totalFrames; i += 1) {
      recomposePosQuatToMatrix3x4(v2FloatData, i * FLOATS_PER_BONE_V2, matrixFloatData, i * FLOATS_PER_BONE);
    }
  }
  const baseAtlas = createBoneTextureAtlas({
    boneCount, totalFrames, sampleFrameRate, precision,
    boneNames: metadata.boneNames || [], clips: metadata.clips || [], floatData: matrixFloatData,
  });
  return {
    ...baseAtlas,
    version: FTAT_V2_VERSION, layout,
    texelsPerBone: isV2PosQuat ? TEXELS_PER_BONE_V2 : 3,
    textureWidth: boneCount * (isV2PosQuat ? TEXELS_PER_BONE_V2 : 3),
    constBoneCount, v2FloatData, v2HalfData,
  };
}

/** 创建 FTAT v2 2-Texel GPU DataTexture（与 SharedBoneTexturePool 100% 兼容）。 */
export function createV2BoneDataTexture(threeNamespace, atlas, options = {}) {
  const probe = probeHalfFloatTextureSupport(options);
  const decision = resolveBoneTexturePrecision({
    precision: options.precision || atlas.precision || 'auto',
    boneCount: atlas.boneCount,
    maxSpanMeters: Number(options.maxSpanMeters || 0),
    halfFloatProbe: probe,
  });
  const useHalf = decision.precision === 'float16';
  const isV2 = atlas.layout === FTAT_LAYOUT.POS_QUAT_2TEXEL && atlas.v2FloatData instanceof Float32Array;
  const srcFloat = isV2 ? atlas.v2FloatData : atlas.floatData;
  const data = useHalf
    ? (isV2 ? atlas.v2HalfData || packFloat32ArrayToFloat16(srcFloat) : atlas.halfData || packFloat32ArrayToFloat16(srcFloat))
    : srcFloat;
  const tex = new threeNamespace.DataTexture(
    data, atlas.boneCount * (isV2 ? TEXELS_PER_BONE_V2 : 3), atlas.totalFrames,
    threeNamespace.RGBAFormat, useHalf ? threeNamespace.HalfFloatType : threeNamespace.FloatType
  );
  tex.minFilter = threeNamespace.NearestFilter;
  tex.magFilter = threeNamespace.NearestFilter;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.userData = { ...(tex.userData || {}), ftLayout: isV2 ? 'v2_pq2' : 'v1_m34', ftPrecision: decision.precision };
  tex.needsUpdate = true;
  return tex;
}
