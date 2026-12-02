// BoneTextureCodec.js — 骨骼动画贴图（BoneTexture / VAT）纯计算与 FTAT v1 二进制编解码器。
// 零第三方依赖、不依赖渲染引擎，可在 Node 与浏览器中通用。
// 参考 PowerXXX/AnimTexture 的 BoneTexture 布局：
//   - 每根骨骼每帧占 3 个 RGBA 纹素（存储 3x4 仿射蒙皮矩阵的前 3 行）
//   - 贴图宽 = boneCount * 3，贴图高 = totalFrames

export const ANIM_TEXTURE_MAGIC = 'FTAT';
export const ANIM_TEXTURE_VERSION = 1;
export const TEXELS_PER_BONE = 3;
export const FLOATS_PER_TEXEL = 4;
export const FLOATS_PER_BONE = TEXELS_PER_BONE * FLOATS_PER_TEXEL; // 12

export const TEXTURE_PRECISION = Object.freeze({
  float16: 1,
  float32: 2,
});

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// 复用的 32 位浮点和整型转换缓冲，避免循环内分配对象
const scratchFloat32 = new Float32Array(1);
const scratchUint32 = new Uint32Array(scratchFloat32.buffer);

/**
 * 将单个 IEEE-754 Float32 编码为 Float16（Uint16）。
 */
export function float32ToFloat16(value) {
  scratchFloat32[0] = value;
  const bits = scratchUint32[0];
  const sign = (bits >>> 16) & 0x8000;
  let exponent = ((bits >>> 23) & 0xff) - 127;
  let mantissa = bits & 0x007fffff;

  // 处理 NaN 与 Infinity
  if (exponent === 128) {
    if (mantissa !== 0) {
      return sign | 0x7e00;
    }
    return sign | 0x7c00;
  }

  // 溢出到半精度最大值（避免产生 Infinity 破坏顶点变换）
  if (exponent > 15) {
    return sign | 0x7bff;
  }

  // 次正规数或下溢归零
  if (exponent < -14) {
    if (exponent < -24) {
      return sign;
    }
    mantissa |= 0x00800000;
    const shift = -14 - exponent;
    let halfMantissa = mantissa >>> (shift + 13);
    if ((mantissa >>> (shift + 12)) & 1) {
      halfMantissa += 1;
    }
    return sign | halfMantissa;
  }

  let halfExponent = exponent + 15;
  let halfMantissa = mantissa >>> 13;
  // 就近舍入
  if ((mantissa & 0x00001000) !== 0) {
    halfMantissa += 1;
    if ((halfMantissa & 0x0400) !== 0) {
      halfMantissa = 0;
      halfExponent += 1;
      if (halfExponent >= 31) {
        return sign | 0x7bff;
      }
    }
  }

  return sign | (halfExponent << 10) | halfMantissa;
}

/**
 * 将单个 IEEE-754 Float16（Uint16）解码为 Float32。
 */
export function float16ToFloat32(halfBits) {
  const sign = (halfBits & 0x8000) << 16;
  const exponent = (halfBits >>> 10) & 0x1f;
  const mantissa = halfBits & 0x03ff;

  if (exponent === 0) {
    if (mantissa === 0) {
      scratchUint32[0] = sign;
      return scratchFloat32[0];
    }
    // 次正规数规格化
    let shiftedMantissa = mantissa;
    let shiftedExponent = -14;
    while ((shiftedMantissa & 0x0400) === 0) {
      shiftedMantissa <<= 1;
      shiftedExponent -= 1;
    }
    shiftedMantissa &= 0x03ff;
    scratchUint32[0] = sign | ((shiftedExponent + 127) << 23) | (shiftedMantissa << 13);
    return scratchFloat32[0];
  }

  if (exponent === 31) {
    scratchUint32[0] = sign | 0x7f800000 | (mantissa << 13);
    return scratchFloat32[0];
  }

  scratchUint32[0] = sign | ((exponent + 112) << 23) | (mantissa << 13);
  return scratchFloat32[0];
}

/**
 * 将 Float32Array 打包为 Uint16Array（Float16）。
 */
export function packFloat32ArrayToFloat16(float32Array) {
  const output = new Uint16Array(float32Array.length);
  for (let index = 0; index < float32Array.length; index += 1) {
    output[index] = float32ToFloat16(float32Array[index]);
  }
  return output;
}

/**
 * 将 Uint16Array（Float16）解包为 Float32Array。
 */
export function unpackFloat16ArrayToFloat32(uint16Array) {
  const output = new Float32Array(uint16Array.length);
  for (let index = 0; index < uint16Array.length; index += 1) {
    output[index] = float16ToFloat32(uint16Array[index]);
  }
  return output;
}

/**
 * 将列主序 4x4 矩阵（Three.js / OpenGL 风格 16 个数）的前 3 行写入贴图数据缓冲。
 * Row 0: (e[0], e[4], e[8],  e[12])
 * Row 1: (e[1], e[5], e[9],  e[13])
 * Row 2: (e[2], e[6], e[10], e[14])
 */
export function writeColumnMajorMatrixToAtlas(
  floatData,
  boneCount,
  frameIndex,
  boneIndex,
  matrixElements
) {
  const rowStride = boneCount * FLOATS_PER_BONE;
  const offset = frameIndex * rowStride + boneIndex * FLOATS_PER_BONE;

  // 第一行（对应 texel 0）
  floatData[offset + 0] = matrixElements[0];
  floatData[offset + 1] = matrixElements[4];
  floatData[offset + 2] = matrixElements[8];
  floatData[offset + 3] = matrixElements[12];

  // 第二行（对应 texel 1）
  floatData[offset + 4] = matrixElements[1];
  floatData[offset + 5] = matrixElements[5];
  floatData[offset + 6] = matrixElements[9];
  floatData[offset + 7] = matrixElements[13];

  // 第三行（对应 texel 2）
  floatData[offset + 8] = matrixElements[2];
  floatData[offset + 9] = matrixElements[6];
  floatData[offset + 10] = matrixElements[10];
  floatData[offset + 11] = matrixElements[14];
}

/**
 * 从贴图数据缓冲读取单帧单骨骼的列主序 4x4 矩阵（16 个数）。
 */
export function readColumnMajorMatrixFromAtlas(
  floatData,
  boneCount,
  frameIndex,
  boneIndex,
  outputMatrixElements = new Float32Array(16)
) {
  const rowStride = boneCount * FLOATS_PER_BONE;
  const offset = frameIndex * rowStride + boneIndex * FLOATS_PER_BONE;

  outputMatrixElements[0] = floatData[offset + 0];
  outputMatrixElements[1] = floatData[offset + 4];
  outputMatrixElements[2] = floatData[offset + 8];
  outputMatrixElements[3] = 0;

  outputMatrixElements[4] = floatData[offset + 1];
  outputMatrixElements[5] = floatData[offset + 5];
  outputMatrixElements[6] = floatData[offset + 9];
  outputMatrixElements[7] = 0;

  outputMatrixElements[8] = floatData[offset + 2];
  outputMatrixElements[9] = floatData[offset + 6];
  outputMatrixElements[10] = floatData[offset + 10];
  outputMatrixElements[11] = 0;

  outputMatrixElements[12] = floatData[offset + 3];
  outputMatrixElements[13] = floatData[offset + 7];
  outputMatrixElements[14] = floatData[offset + 11];
  outputMatrixElements[15] = 1;

  return outputMatrixElements;
}

/**
 * 对两个列主序 4x4 矩阵做线性插值（与顶点着色器线性混合完全一致）。
 */
export function interpolateColumnMajorMatrix(
  matrixA,
  matrixB,
  blendWeight,
  outputMatrixElements = new Float32Array(16)
) {
  const inverseWeight = 1 - blendWeight;
  for (let index = 0; index < 15; index += 1) {
    outputMatrixElements[index] = matrixA[index] * inverseWeight + matrixB[index] * blendWeight;
  }
  outputMatrixElements[3] = 0;
  outputMatrixElements[7] = 0;
  outputMatrixElements[11] = 0;
  outputMatrixElements[15] = 1;
  return outputMatrixElements;
}

/**
 * 在 CPU 侧按帧游标（frameIndexA, frameIndexB, frameFraction）采样单根骨骼的列主序 4x4 矩阵。
 */
export function sampleBoneMatrixAtCursor(
  atlas,
  boneIndex,
  frameIndexA,
  frameIndexB,
  frameFraction,
  outputMatrixElements = new Float32Array(16)
) {
  const floatData = atlas.floatData;
  const boneCount = atlas.boneCount;
  const clampedA = Math.max(0, Math.min(atlas.totalFrames - 1, frameIndexA | 0));
  const clampedB = Math.max(0, Math.min(atlas.totalFrames - 1, frameIndexB | 0));

  if (clampedA === clampedB || frameFraction <= 0) {
    return readColumnMajorMatrixFromAtlas(floatData, boneCount, clampedA, boneIndex, outputMatrixElements);
  }
  if (frameFraction >= 1) {
    return readColumnMajorMatrixFromAtlas(floatData, boneCount, clampedB, boneIndex, outputMatrixElements);
  }

  const rowStride = boneCount * FLOATS_PER_BONE;
  const offsetA = clampedA * rowStride + boneIndex * FLOATS_PER_BONE;
  const offsetB = clampedB * rowStride + boneIndex * FLOATS_PER_BONE;
  const inverseFraction = 1 - frameFraction;

  outputMatrixElements[0] = floatData[offsetA + 0] * inverseFraction + floatData[offsetB + 0] * frameFraction;
  outputMatrixElements[1] = floatData[offsetA + 4] * inverseFraction + floatData[offsetB + 4] * frameFraction;
  outputMatrixElements[2] = floatData[offsetA + 8] * inverseFraction + floatData[offsetB + 8] * frameFraction;
  outputMatrixElements[3] = 0;

  outputMatrixElements[4] = floatData[offsetA + 1] * inverseFraction + floatData[offsetB + 1] * frameFraction;
  outputMatrixElements[5] = floatData[offsetA + 5] * inverseFraction + floatData[offsetB + 5] * frameFraction;
  outputMatrixElements[6] = floatData[offsetA + 9] * inverseFraction + floatData[offsetB + 9] * frameFraction;
  outputMatrixElements[7] = 0;

  outputMatrixElements[8] = floatData[offsetA + 2] * inverseFraction + floatData[offsetB + 2] * frameFraction;
  outputMatrixElements[9] = floatData[offsetA + 6] * inverseFraction + floatData[offsetB + 6] * frameFraction;
  outputMatrixElements[10] = floatData[offsetA + 10] * inverseFraction + floatData[offsetB + 10] * frameFraction;
  outputMatrixElements[11] = 0;

  outputMatrixElements[12] = floatData[offsetA + 3] * inverseFraction + floatData[offsetB + 3] * frameFraction;
  outputMatrixElements[13] = floatData[offsetA + 7] * inverseFraction + floatData[offsetB + 7] * frameFraction;
  outputMatrixElements[14] = floatData[offsetA + 11] * inverseFraction + floatData[offsetB + 11] * frameFraction;
  outputMatrixElements[15] = 1;

  return outputMatrixElements;
}

/**
 * 校验并规范化骨骼动画图集对象，同时构建 clipMap 便于 O(1) 查找。
 */
export function createBoneTextureAtlas({
  boneCount,
  totalFrames,
  sampleFrameRate = 30,
  precision = 'float16',
  boneNames = [],
  clips = [],
  floatData,
  halfData = null,
}) {
  if (!Number.isInteger(boneCount) || boneCount <= 0) {
    throw new Error(`无效的骨骼数量: ${boneCount}`);
  }
  if (!Number.isInteger(totalFrames) || totalFrames <= 0) {
    throw new Error(`无效的总帧数: ${totalFrames}`);
  }
  if (!(sampleFrameRate > 0)) {
    throw new Error(`无效的采样帧率: ${sampleFrameRate}`);
  }

  const expectedLength = boneCount * totalFrames * FLOATS_PER_BONE;
  let resolvedFloatData = floatData;
  let resolvedHalfData = halfData;

  if (!resolvedFloatData && resolvedHalfData) {
    resolvedFloatData = unpackFloat16ArrayToFloat32(resolvedHalfData);
  }
  if (!(resolvedFloatData instanceof Float32Array) || resolvedFloatData.length !== expectedLength) {
    throw new Error(`骨骼贴图浮点数据长度不匹配，期望 ${expectedLength}，实际 ${resolvedFloatData ? resolvedFloatData.length : 0}`);
  }
  if (precision === 'float16' && !resolvedHalfData) {
    resolvedHalfData = packFloat32ArrayToFloat16(resolvedFloatData);
  }

  const normalizedClips = clips.map((clip) => ({
    name: String(clip.name),
    startFrame: clip.startFrame | 0,
    endFrame: clip.endFrame | 0,
    frameCount: (clip.endFrame | 0) - (clip.startFrame | 0) + 1,
    durationSeconds: Number(clip.durationSeconds),
    sampleFrameRate: Number(clip.sampleFrameRate || sampleFrameRate),
    isLooping: clip.isLooping !== false,
  }));

  const clipMap = new Map();
  for (const clip of normalizedClips) {
    clipMap.set(clip.name, clip);
  }

  const boneNameMap = new Map();
  for (let index = 0; index < boneNames.length; index += 1) {
    boneNameMap.set(boneNames[index], index);
  }

  return {
    boneCount,
    totalFrames,
    textureWidth: boneCount * TEXELS_PER_BONE,
    textureHeight: totalFrames,
    sampleFrameRate,
    precision,
    boneNames: boneNames.slice(),
    boneNameMap,
    clips: normalizedClips,
    clipMap,
    floatData: resolvedFloatData,
    halfData: resolvedHalfData,
  };
}

/**
 * 将骨骼动画图集编码为紧凑二进制格式（FTAT v1）。
 * 头部 24 字节：
 *   0..3   magic ('FTAT')
 *   4..5   version (uint16 LE)
 *   6..7   precisionCode (uint16 LE: 1=float16, 2=float32)
 *   8..11  boneCount (uint32 LE)
 *   12..15 totalFrames (uint32 LE)
 *   16..19 sampleFrameRate (float32 LE)
 *   20..23 metadataByteLength (uint32 LE)
 * 随后为 UTF-8 元数据 JSON + 4 字节对齐填充 + 原始纹理载荷。
 */
export function encodeBoneTextureAtlas(atlas, options = {}) {
  const precisionName = options.precision || atlas.precision || 'float16';
  const precisionCode = precisionName === 'float32' ? TEXTURE_PRECISION.float32 : TEXTURE_PRECISION.float16;

  const metadata = {
    boneNames: atlas.boneNames || [],
    clips: atlas.clips.map((clip) => ({
      name: clip.name,
      startFrame: clip.startFrame,
      endFrame: clip.endFrame,
      durationSeconds: clip.durationSeconds,
      sampleFrameRate: clip.sampleFrameRate,
      isLooping: clip.isLooping,
    })),
  };
  const metadataBytes = textEncoder.encode(JSON.stringify(metadata));
  const alignedMetadataLength = (metadataBytes.length + 3) & ~3;

  const payloadSource =
    precisionCode === TEXTURE_PRECISION.float16
      ? atlas.halfData || packFloat32ArrayToFloat16(atlas.floatData)
      : atlas.floatData;
  const payloadByteLength = payloadSource.byteLength;

  const headerByteLength = 24;
  const totalByteLength = headerByteLength + alignedMetadataLength + payloadByteLength;
  const outputBuffer = new ArrayBuffer(totalByteLength);
  const outputBytes = new Uint8Array(outputBuffer);
  const view = new DataView(outputBuffer);

  // 写入魔数 FTAT
  outputBytes[0] = ANIM_TEXTURE_MAGIC.charCodeAt(0);
  outputBytes[1] = ANIM_TEXTURE_MAGIC.charCodeAt(1);
  outputBytes[2] = ANIM_TEXTURE_MAGIC.charCodeAt(2);
  outputBytes[3] = ANIM_TEXTURE_MAGIC.charCodeAt(3);

  view.setUint16(4, ANIM_TEXTURE_VERSION, true);
  view.setUint16(6, precisionCode, true);
  view.setUint32(8, atlas.boneCount, true);
  view.setUint32(12, atlas.totalFrames, true);
  view.setFloat32(16, atlas.sampleFrameRate, true);
  view.setUint32(20, metadataBytes.length, true);

  outputBytes.set(metadataBytes, headerByteLength);

  const payloadOffset = headerByteLength + alignedMetadataLength;
  if (precisionCode === TEXTURE_PRECISION.float16) {
    const payloadView = new Uint16Array(outputBuffer, payloadOffset, payloadSource.length);
    payloadView.set(payloadSource);
  } else {
    const payloadView = new Float32Array(outputBuffer, payloadOffset, payloadSource.length);
    payloadView.set(payloadSource);
  }

  return outputBytes;
}

/**
 * 将二进制 FTAT v1 解码回骨骼动画图集对象。
 */
export function decodeBoneTextureAtlas(binaryInput) {
  const bytes =
    binaryInput instanceof Uint8Array
      ? binaryInput
      : new Uint8Array(binaryInput instanceof ArrayBuffer ? binaryInput : binaryInput.buffer);

  if (bytes.byteLength < 24) {
    throw new Error('FTAT 二进制数据长度不足 24 字节');
  }

  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== ANIM_TEXTURE_MAGIC) {
    throw new Error(`FTAT 魔数校验失败: ${magic}`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version !== ANIM_TEXTURE_VERSION) {
    throw new Error(`不支持的 FTAT 版本: ${version}`);
  }

  const precisionCode = view.getUint16(6, true);
  const boneCount = view.getUint32(8, true);
  const totalFrames = view.getUint32(12, true);
  const sampleFrameRate = view.getFloat32(16, true);
  const metadataByteLength = view.getUint32(20, true);

  const alignedMetadataLength = (metadataByteLength + 3) & ~3;
  const headerByteLength = 24;
  const payloadOffset = headerByteLength + alignedMetadataLength;

  if (payloadOffset > bytes.byteLength) {
    throw new Error('FTAT 元数据长度越界');
  }

  const metadataText = textDecoder.decode(bytes.subarray(headerByteLength, headerByteLength + metadataByteLength));
  const metadata = JSON.parse(metadataText);

  const expectedFloats = boneCount * totalFrames * FLOATS_PER_BONE;
  const bytesPerElement = precisionCode === TEXTURE_PRECISION.float16 ? 2 : 4;
  const expectedPayloadBytes = expectedFloats * bytesPerElement;

  if (bytes.byteLength - payloadOffset < expectedPayloadBytes) {
    throw new Error(
      `FTAT 纹理载荷截断，期望 ${expectedPayloadBytes} 字节，实际 ${bytes.byteLength - payloadOffset} 字节`
    );
  }

  // 复制到 4 字节对齐的独立数组，避免输入字节偏移未对齐导致 TypedArray 构造异常
  const payloadSlice = bytes.slice(payloadOffset, payloadOffset + expectedPayloadBytes);

  if (precisionCode === TEXTURE_PRECISION.float16) {
    const halfData = new Uint16Array(payloadSlice.buffer, payloadSlice.byteOffset, expectedFloats);
    const floatData = unpackFloat16ArrayToFloat32(halfData);
    return createBoneTextureAtlas({
      boneCount,
      totalFrames,
      sampleFrameRate,
      precision: 'float16',
      boneNames: metadata.boneNames || [],
      clips: metadata.clips || [],
      floatData,
      halfData,
    });
  }

  if (precisionCode === TEXTURE_PRECISION.float32) {
    const floatData = new Float32Array(payloadSlice.buffer, payloadSlice.byteOffset, expectedFloats);
    return createBoneTextureAtlas({
      boneCount,
      totalFrames,
      sampleFrameRate,
      precision: 'float32',
      boneNames: metadata.boneNames || [],
      clips: metadata.clips || [],
      floatData,
    });
  }

  throw new Error(`不支持的 FTAT 精度标识: ${precisionCode}`);
}
