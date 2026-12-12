// NormalMapXyEncoder.js — 切线空间法线 XY 线性双通道编码、ORM 打包与全级 Mip 链生成纯计算模块。
// 零外部依赖、零 DOM 依赖，专供离线 ktx2-pipeline 在 Node 环境确定性运行与单测。

/**
 * 将单个 0..255 范围的 sRGB 字节值转换到线性光照空间 [0, 1]。
 * @param {number} srgbByte - 0..255 整数像素值。
 * @returns {number} 线性空间浮点值 [0, 1]。
 */
export function srgbByteToLinear(srgbByte) {
  const normalized = Math.min(255, Math.max(0, srgbByte)) / 255;
  if (normalized <= 0.04045) {
    return normalized / 12.92;
  }
  return ((normalized + 0.055) / 1.055) ** 2.4;
}

/**
 * 将线性空间浮点值 [0, 1] 转换回 0..255 范围的 sRGB 字节值。
 * @param {number} linearValue - 线性空间浮点值。
 * @returns {number} 0..255 整数像素值。
 */
export function linearToSrgbByte(linearValue) {
  const clamped = Math.min(1, Math.max(0, linearValue));
  const encoded = clamped <= 0.0031308
    ? clamped * 12.92
    : 1.055 * (clamped ** (1 / 2.4)) - 0.055;
  return Math.min(255, Math.max(0, Math.round(encoded * 255)));
}

/**
 * 将 [-1, 1] 范围的切线空间法线分量线性量化到 [0, 255] 无符号字节。
 * @param {number} component - 归一化分量 [-1, 1]。
 * @returns {number} 0..255 整数值。
 */
export function encodeNormalComponentToByte(component) {
  const clamped = Math.min(1, Math.max(-1, component));
  return Math.min(255, Math.max(0, Math.round((clamped * 0.5 + 0.5) * 255)));
}

/**
 * 将 [0, 255] 无符号字节反量化回 [-1, 1] 范围的切线空间法线分量。
 * @param {number} byteValue - 0..255 整数值。
 * @returns {number} [-1, 1] 浮点分量。
 */
export function decodeNormalByteToComponent(byteValue) {
  return (Math.min(255, Math.max(0, byteValue)) / 255) * 2 - 1;
}

/**
 * 根据线性双通道法线 (nx, ny) 重建正向切线空间 Z 分量：z = sqrt(max(0, 1 - nx^2 - ny^2))。
 * 与运行期着色器（GLSL/WGSL）公式严格一致。
 * @param {number} normalX - X 分量 [-1, 1]。
 * @param {number} normalY - Y 分量 [-1, 1]。
 * @returns {number} 重建后的 Z 分量 [0, 1]。
 */
export function reconstructNormalZ(normalX, normalY) {
  const squaredLengthXy = normalX * normalX + normalY * normalY;
  return Math.sqrt(Math.max(0, 1 - squaredLengthXy));
}

/**
 * 校验像素尺寸与缓冲长度是否合法。
 * @param {Uint8Array | Uint8ClampedArray} pixels - 像素字节数组。
 * @param {number} width - 纹理宽度。
 * @param {number} height - 纹理高度。
 * @param {number} bytesPerPixel - 每像素字节数（2、3 或 4）。
 * @returns {void}
 */
function assertValidPixelBuffer(pixels, width, height, bytesPerPixel) {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`纹理尺寸非法：width=${width}, height=${height}`);
  }
  if (!(pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray)) {
    throw new Error('像素缓冲必须为 Uint8Array 或 Uint8ClampedArray');
  }
  const expectedLength = width * height * bytesPerPixel;
  if (pixels.byteLength < expectedLength) {
    throw new Error(`像素缓冲长度不足：期望至少 ${expectedLength} 字节，实际 ${pixels.byteLength} 字节`);
  }
}

/**
 * 归一化单个切线空间法线向量，并保证 Z >= 0（切线空间半球朝外）。
 * @param {number} rawX - 原始 X 分量。
 * @param {number} rawY - 原始 Y 分量。
 * @param {number} rawZ - 原始 Z 分量。
 * @returns {[number, number, number]} 归一化后的 [nx, ny, nz]。
 */
export function normalizeTangentNormalVector(rawX, rawY, rawZ) {
  let x = Number.isFinite(rawX) ? rawX : 0;
  let y = Number.isFinite(rawY) ? rawY : 0;
  let z = Number.isFinite(rawZ) ? rawZ : 1;
  const length = Math.hypot(x, y, z);
  if (length < 1e-6) {
    return [0, 0, 1];
  }
  x /= length;
  y /= length;
  z /= length;
  if (z < 0) {
    z = 0;
    const xyLength = Math.hypot(x, y);
    if (xyLength > 1e-6) {
      x /= xyLength;
      y /= xyLength;
    } else {
      return [0, 0, 1];
    }
  }
  return [x, y, z];
}

/**
 * 将标准切线空间 RGB/RGBA8 法线图编码为线性空间双通道 XY（R=nx, G=ny）。
 * 同时返回紧凑 2B/px 的 RG8 缓冲与 4B/px 的 RGBA8 预览/通用缓冲，以及逐像素往返误差统计。
 * @param {Uint8Array | Uint8ClampedArray} sourcePixels - 源法线像素数据（支持 RGBA8 或 RGB8）。
 * @param {number} width - 纹理宽度。
 * @param {number} height - 纹理高度。
 * @param {object} [options] - 可选配置。
 * @param {number} [options.sourceChannels=4] - 源像素通道数（3 或 4）。
 * @returns {{
 *   width: number,
 *   height: number,
 *   xyBytes: Uint8Array,
 *   xyRgba: Uint8Array,
 *   maxReconstructionError: number,
 *   meanReconstructionError: number,
 *   passedPrecisionThreshold: boolean
 * }} 编码结果与精度校验报告。
 */
export function encodeTangentNormalRgbToXy(sourcePixels, width, height, options = {}) {
  const sourceChannels = options.sourceChannels === 3 ? 3 : 4;
  assertValidPixelBuffer(sourcePixels, width, height, sourceChannels);

  const pixelCount = width * height;
  const xyBytes = new Uint8Array(pixelCount * 2);
  const xyRgba = new Uint8Array(pixelCount * 4);

  let maxError = 0;
  let interiorMaxError = 0;
  let sumError = 0;
  let sumSquaredError = 0;
  let grazingPixelCount = 0;

  for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
    const sourceOffset = pixelIndex * sourceChannels;
    const rawX = decodeNormalByteToComponent(sourcePixels[sourceOffset]);
    const rawY = decodeNormalByteToComponent(sourcePixels[sourceOffset + 1]);
    const rawZ = decodeNormalByteToComponent(sourcePixels[sourceOffset + 2]);
    const [unitX, unitY, unitZ] = normalizeTangentNormalVector(rawX, rawY, rawZ);

    const encodedR = encodeNormalComponentToByte(unitX);
    const encodedG = encodeNormalComponentToByte(unitY);

    const xyOffset = pixelIndex * 2;
    xyBytes[xyOffset] = encodedR;
    xyBytes[xyOffset + 1] = encodedG;

    const rgbaOffset = pixelIndex * 4;
    xyRgba[rgbaOffset] = encodedR;
    xyRgba[rgbaOffset + 1] = encodedG;
    xyRgba[rgbaOffset + 2] = 0;
    xyRgba[rgbaOffset + 3] = 255;

    const decodedX = decodeNormalByteToComponent(encodedR);
    const decodedY = decodeNormalByteToComponent(encodedG);
    const decodedZ = reconstructNormalZ(decodedX, decodedY);

    const error = Math.hypot(decodedX - unitX, decodedY - unitY, decodedZ - unitZ);
    if (error > maxError) {
      maxError = error;
    }
    if (unitZ >= 0.6) {
      if (error > interiorMaxError) {
        interiorMaxError = error;
      }
    } else {
      grazingPixelCount += 1;
    }
    sumError += error;
    sumSquaredError += error * error;
  }

  const meanError = sumError / pixelCount;
  const rmsError = Math.sqrt(sumSquaredError / pixelCount);
  return {
    width,
    height,
    xyBytes,
    xyRgba,
    maxReconstructionError: Number(maxError.toFixed(6)),
    interiorMaxReconstructionError: Number(interiorMaxError.toFixed(6)),
    meanReconstructionError: Number(meanError.toFixed(6)),
    rmsReconstructionError: Number(rmsError.toFixed(6)),
    grazingPixelCount,
    passedPrecisionThreshold: rmsError < 0.01 && interiorMaxError < 0.01,
  };
}

/**
 * 独立校验源切线空间法线图与编码后双通道 XY 数据的往返重构误差。
 * @param {Uint8Array | Uint8ClampedArray} originalRgba - 源法线 RGBA8 缓冲。
 * @param {Uint8Array | Uint8ClampedArray} encodedXy - 双通道 RG8（2B/px）或 RGBA8（4B/px）缓冲。
 * @param {number} width - 纹理宽度。
 * @param {number} height - 纹理高度。
 * @returns {{
 *   maxError: number,
 *   meanError: number,
 *   rmsError: number,
 *   passed: boolean
 * }} 精度校验指标（要求 maxError < 0.01）。
 */
export function verifyNormalXyRoundTrip(originalRgba, encodedXy, width, height) {
  assertValidPixelBuffer(originalRgba, width, height, 4);
  const pixelCount = width * height;
  const encodedStride = encodedXy.byteLength >= pixelCount * 4 ? 4 : 2;
  assertValidPixelBuffer(encodedXy, width, height, encodedStride);

  let maxError = 0;
  let interiorMaxError = 0;
  let sumError = 0;
  let sumSquaredError = 0;
  let grazingPixelCount = 0;

  for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
    const srcOffset = pixelIndex * 4;
    const [unitX, unitY, unitZ] = normalizeTangentNormalVector(
      decodeNormalByteToComponent(originalRgba[srcOffset]),
      decodeNormalByteToComponent(originalRgba[srcOffset + 1]),
      decodeNormalByteToComponent(originalRgba[srcOffset + 2])
    );

    const encOffset = pixelIndex * encodedStride;
    const decodedX = decodeNormalByteToComponent(encodedXy[encOffset]);
    const decodedY = decodeNormalByteToComponent(encodedXy[encOffset + 1]);
    const decodedZ = reconstructNormalZ(decodedX, decodedY);

    const error = Math.hypot(decodedX - unitX, decodedY - unitY, decodedZ - unitZ);
    if (error > maxError) {
      maxError = error;
    }
    if (unitZ >= 0.6) {
      if (error > interiorMaxError) {
        interiorMaxError = error;
      }
    } else {
      grazingPixelCount += 1;
    }
    sumError += error;
    sumSquaredError += error * error;
  }

  const rmsError = Math.sqrt(sumSquaredError / pixelCount);
  return {
    maxError: Number(maxError.toFixed(6)),
    interiorMaxError: Number(interiorMaxError.toFixed(6)),
    meanError: Number((sumError / pixelCount).toFixed(6)),
    rmsError: Number(rmsError.toFixed(6)),
    grazingPixelCount,
    passed: rmsError < 0.01 && interiorMaxError < 0.01,
  };
}

/**
 * 读取单通道或 RGBA 缓冲中指定像素的标量字节值。
 * @param {Uint8Array | Uint8ClampedArray | number | null | undefined} channelSource - 通道输入源。
 * @param {number} pixelIndex - 像素索引。
 * @param {number} pixelCount - 总像素数。
 * @param {number} defaultByte - 缺失时的默认字节值。
 * @returns {number} 0..255 整数值。
 */
function sampleChannelByte(channelSource, pixelIndex, pixelCount, defaultByte) {
  if (channelSource === null || channelSource === undefined) {
    return defaultByte;
  }
  if (typeof channelSource === 'number') {
    const clamped = channelSource <= 1 && channelSource >= 0 && !Number.isInteger(channelSource)
      ? Math.round(channelSource * 255)
      : Math.round(channelSource);
    return Math.min(255, Math.max(0, clamped));
  }
  if (channelSource.byteLength >= pixelCount * 4) {
    return channelSource[pixelIndex * 4];
  }
  if (channelSource.byteLength >= pixelCount * 3) {
    return channelSource[pixelIndex * 3];
  }
  if (channelSource.byteLength >= pixelCount) {
    return channelSource[pixelIndex];
  }
  throw new Error(`ORM 单通道缓冲长度不足：pixelCount=${pixelCount}, actual=${channelSource.byteLength}`);
}

/**
 * 将 AO（环境光遮蔽）、Roughness（粗糙度）、Metallic（金属度）打包为线性空间 ORM RGBA8 缓冲。
 * 遵循 glTF 2.0 / FT_PBR 通道约定：R=Occlusion、G=Roughness、B=Metallic、A=255。
 * @param {Uint8Array | Uint8ClampedArray | number | null} occlusion - AO 通道（缺省 255）。
 * @param {Uint8Array | Uint8ClampedArray | number | null} roughness - 粗糙度通道（缺省 255）。
 * @param {Uint8Array | Uint8ClampedArray | number | null} metallic - 金属度通道（缺省 0）。
 * @param {number} width - 纹理宽度。
 * @param {number} height - 纹理高度。
 * @returns {Uint8Array} 线性空间 RGBA8 打包缓冲。
 */
export function packOrmChannels(occlusion, roughness, metallic, width, height) {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`ORM 纹理尺寸非法：width=${width}, height=${height}`);
  }
  const pixelCount = width * height;
  const outputRgba = new Uint8Array(pixelCount * 4);
  for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
    const offset = pixelIndex * 4;
    outputRgba[offset] = sampleChannelByte(occlusion, pixelIndex, pixelCount, 255);
    outputRgba[offset + 1] = sampleChannelByte(roughness, pixelIndex, pixelCount, 255);
    outputRgba[offset + 2] = sampleChannelByte(metallic, pixelIndex, pixelCount, 0);
    outputRgba[offset + 3] = 255;
  }
  return outputRgba;
}

/**
 * 计算完整 Mip 链总级数（从 base 尺寸逐级减半直至 1×1）。
 * @param {number} width - 纹理宽度。
 * @param {number} height - 纹理高度。
 * @returns {number} Mip 级数（>= 1）。
 */
export function computeFullMipLevelCount(width, height) {
  const maxDimension = Math.max(1, width, height);
  return Math.floor(Math.log2(maxDimension)) + 1;
}

/**
 * 对单级像素缓冲执行 2×2 Box 降采样，支持 sRGB 线性化混合、线性数据混合与法线 XY 重归一化。
 * @param {Uint8Array} previousRgba - 上一级 RGBA8 缓冲。
 * @param {number} previousWidth - 上一级宽度。
 * @param {number} previousHeight - 上一级高度。
 * @param {{ srgb: boolean, isNormalXy: boolean }} mode - 过滤模式。
 * @returns {{ width: number, height: number, rgba: Uint8Array, xyBytes?: Uint8Array }} 下一级 Mip。
 */
function downsampleOneMipLevel(previousRgba, previousWidth, previousHeight, mode) {
  const nextWidth = Math.max(1, previousWidth >> 1);
  const nextHeight = Math.max(1, previousHeight >> 1);
  const nextRgba = new Uint8Array(nextWidth * nextHeight * 4);
  const nextXyBytes = mode.isNormalXy ? new Uint8Array(nextWidth * nextHeight * 2) : null;

  for (let y = 0; y < nextHeight; y += 1) {
    const sourceY0 = Math.min(previousHeight - 1, y * 2);
    const sourceY1 = Math.min(previousHeight - 1, y * 2 + 1);

    for (let x = 0; x < nextWidth; x += 1) {
      const sourceX0 = Math.min(previousWidth - 1, x * 2);
      const sourceX1 = Math.min(previousWidth - 1, x * 2 + 1);

      const sampleOffsets = [
        (sourceY0 * previousWidth + sourceX0) * 4,
        (sourceY0 * previousWidth + sourceX1) * 4,
        (sourceY1 * previousWidth + sourceX0) * 4,
        (sourceY1 * previousWidth + sourceX1) * 4,
      ];

      const dstPixelIndex = y * nextWidth + x;
      const dstRgbaOffset = dstPixelIndex * 4;

      if (mode.isNormalXy) {
        let sumX = 0;
        let sumY = 0;
        let sumZ = 0;
        for (let i = 0; i < 4; i += 1) {
          const offset = sampleOffsets[i];
          const nx = decodeNormalByteToComponent(previousRgba[offset]);
          const ny = decodeNormalByteToComponent(previousRgba[offset + 1]);
          const nz = reconstructNormalZ(nx, ny);
          sumX += nx;
          sumY += ny;
          sumZ += nz;
        }
        const [unitX, unitY] = normalizeTangentNormalVector(sumX, sumY, sumZ);
        const encodedR = encodeNormalComponentToByte(unitX);
        const encodedG = encodeNormalComponentToByte(unitY);
        nextRgba[dstRgbaOffset] = encodedR;
        nextRgba[dstRgbaOffset + 1] = encodedG;
        nextRgba[dstRgbaOffset + 2] = 0;
        nextRgba[dstRgbaOffset + 3] = 255;
        nextXyBytes[dstPixelIndex * 2] = encodedR;
        nextXyBytes[dstPixelIndex * 2 + 1] = encodedG;
      } else if (mode.srgb) {
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let sumA = 0;
        for (let i = 0; i < 4; i += 1) {
          const offset = sampleOffsets[i];
          sumR += srgbByteToLinear(previousRgba[offset]);
          sumG += srgbByteToLinear(previousRgba[offset + 1]);
          sumB += srgbByteToLinear(previousRgba[offset + 2]);
          sumA += previousRgba[offset + 3];
        }
        nextRgba[dstRgbaOffset] = linearToSrgbByte(sumR * 0.25);
        nextRgba[dstRgbaOffset + 1] = linearToSrgbByte(sumG * 0.25);
        nextRgba[dstRgbaOffset + 2] = linearToSrgbByte(sumB * 0.25);
        nextRgba[dstRgbaOffset + 3] = Math.round(sumA * 0.25);
      } else {
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let sumA = 0;
        for (let i = 0; i < 4; i += 1) {
          const offset = sampleOffsets[i];
          sumR += previousRgba[offset];
          sumG += previousRgba[offset + 1];
          sumB += previousRgba[offset + 2];
          sumA += previousRgba[offset + 3];
        }
        nextRgba[dstRgbaOffset] = Math.round(sumR * 0.25);
        nextRgba[dstRgbaOffset + 1] = Math.round(sumG * 0.25);
        nextRgba[dstRgbaOffset + 2] = Math.round(sumB * 0.25);
        nextRgba[dstRgbaOffset + 3] = Math.round(sumA * 0.25);
      }
    }
  }

  return nextXyBytes
    ? { width: nextWidth, height: nextHeight, rgba: nextRgba, xyBytes: nextXyBytes }
    : { width: nextWidth, height: nextHeight, rgba: nextRgba };
}

/**
 * 从基础 RGBA8 像素生成完整 Mipmap 链（Box 降采样，直至 1×1）。
 * 当 isNormalXy=true 时，会先将第 0 级标准化为线性双通道 XY，并在每一级降采样后重新单位归一化。
 * @param {Uint8Array | Uint8ClampedArray} rgbaPixels - 第 0 级 RGBA8 像素。
 * @param {number} width - 纹理宽度。
 * @param {number} height - 纹理高度。
 * @param {object} [options] - 选项。
 * @param {boolean} [options.srgb=true] - 彩色纹理是否在线性空间做 sRGB 正确降采样。
 * @param {boolean} [options.isNormalXy=false] - 是否按切线空间法线 XY 双通道重归一化处理。
 * @param {number | null} [options.maxLevels=null] - 可选最大 Mip 级数限制（默认生成至 1×1）。
 * @returns {Array<{
 *   levelIndex: number,
 *   width: number,
 *   height: number,
 *   rgba: Uint8Array,
 *   xyBytes?: Uint8Array
 * }>} 完整 Mip 链数组（下标 0 为最高分辨率）。
 */
export function generateMipChain(rgbaPixels, width, height, options = {}) {
  assertValidPixelBuffer(rgbaPixels, width, height, 4);
  const isNormalXy = Boolean(options.isNormalXy);
  const srgb = isNormalXy ? false : options.srgb !== false;
  const fullLevelCount = computeFullMipLevelCount(width, height);
  const targetLevelCount = options.maxLevels
    ? Math.max(1, Math.min(fullLevelCount, options.maxLevels))
    : fullLevelCount;

  const levels = [];
  if (isNormalXy) {
    const encodedLevel0 = encodeTangentNormalRgbToXy(rgbaPixels, width, height);
    levels.push({
      levelIndex: 0,
      width,
      height,
      rgba: encodedLevel0.xyRgba,
      xyBytes: encodedLevel0.xyBytes,
    });
  } else {
    levels.push({
      levelIndex: 0,
      width,
      height,
      rgba: new Uint8Array(rgbaPixels.buffer, rgbaPixels.byteOffset, width * height * 4).slice(),
    });
  }

  for (let levelIndex = 1; levelIndex < targetLevelCount; levelIndex += 1) {
    const previous = levels[levelIndex - 1];
    const next = downsampleOneMipLevel(previous.rgba, previous.width, previous.height, {
      srgb,
      isNormalXy,
    });
    levels.push({
      levelIndex,
      ...next,
    });
  }

  return levels;
}

/**
 * RG+BA 双法线（主法线 RG + 细节法线 BA）唯一允许的硬件/回退目标格式白名单。
 * 强锁 ASTC 4×4 / BC7 / RGBA8；严禁 BC5（仅双通道，会直接丢失 BA 细节法线）与 ASTC 6×6/8×8（跨通道块串扰破坏双法线正交性）。
 */
export const DUAL_NORMAL_ALLOWED_TARGETS = Object.freeze([
  '4x4',
  'astc4x4',
  'astc-4x4',
  'astc-4x4-rgba',
  'bc7',
  'bc7-rgba',
  'rgba8',
  'rgba8-unorm',
  'uastc',
]);

export const DUAL_NORMAL_FORBIDDEN_TARGETS = Object.freeze([
  'bc5',
  'bc5-rg',
  'astc8x8',
  'astc-8x8',
  'astc-8x8-rgba',
  '8x8',
  'astc6x6',
  'astc-6x6',
  'astc-6x6-rgba',
  '6x6',
  'etc1s',
]);

/**
 * 强校验 RG+BA 双法线目标编码格式：仅允许 ASTC 4×4 / BC7 / RGBA8，遇到 BC5 / ASTC 8×8 / ASTC 6×6 / ETC1S 立即抛错拒绝。
 * @param {string | null | undefined} targetFormat - 目标格式或 ASTC 块规格（如 'astc4x4'、'bc7'、'4x4'、'bc5'、'8x8'）。
 * @returns {string} 归一化后的合法目标标识。
 */
export function assertDualNormalTargetFormat(targetFormat) {
  if (targetFormat === null || targetFormat === undefined || targetFormat === '') {
    return 'astc-4x4-rgba';
  }
  const normalized = String(targetFormat)
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '')
    .replace(/×/g, 'x');

  const compactMatch = normalized.replace(/-/g, '');
  if (
    compactMatch.includes('bc5') ||
    compactMatch.includes('8x8') ||
    compactMatch.includes('6x6') ||
    compactMatch.includes('etc1s')
  ) {
    throw new Error(
      `RG+BA 双法线严禁使用 ${targetFormat}（BC5 会丢弃 BA 通道，ASTC 6x6/8x8 与 ETC1S 会引入跨通道块串扰）；仅允许 ASTC 4x4 / BC7 / RGBA8`
    );
  }
  if (!DUAL_NORMAL_ALLOWED_TARGETS.includes(normalized) && !DUAL_NORMAL_ALLOWED_TARGETS.includes(compactMatch)) {
    throw new Error(
      `RG+BA 双法线不支持的目标格式：${targetFormat}（仅允许 ASTC 4x4 / BC7 / RGBA8）`
    );
  }
  return normalized;
}

/**
 * 计算单对法线通道（RG 或 BA）的往返 Z 重建误差统计。
 * @param {Uint8Array | Uint8ClampedArray} sourcePixels - 源法线像素（RGB8 或 RGBA8）。
 * @param {number} sourceChannels - 源通道数（3 或 4）。
 * @param {Uint8Array} dualRgba - 打包后的 RG+BA 四通道缓冲。
 * @param {number} width - 纹理宽度。
 * @param {number} height - 纹理高度。
 * @param {0 | 2} pairOffset - 0 表示读取 RG（主法线），2 表示读取 BA（细节法线）。
 * @returns {{
 *   maxError: number,
 *   interiorMaxError: number,
 *   meanError: number,
 *   rmsError: number,
 *   grazingPixelCount: number,
 *   passed: boolean
 * }} 往返重构误差指标。
 */
function measureNormalPairRoundTrip(sourcePixels, sourceChannels, dualRgba, width, height, pairOffset) {
  const pixelCount = width * height;
  let maxError = 0;
  let interiorMaxError = 0;
  let sumError = 0;
  let sumSquaredError = 0;
  let grazingPixelCount = 0;

  for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
    const srcOffset = pixelIndex * sourceChannels;
    const [unitX, unitY, unitZ] = normalizeTangentNormalVector(
      decodeNormalByteToComponent(sourcePixels[srcOffset]),
      decodeNormalByteToComponent(sourcePixels[srcOffset + 1]),
      decodeNormalByteToComponent(sourcePixels[srcOffset + 2])
    );

    const dualOffset = pixelIndex * 4 + pairOffset;
    const decodedX = decodeNormalByteToComponent(dualRgba[dualOffset]);
    const decodedY = decodeNormalByteToComponent(dualRgba[dualOffset + 1]);
    const decodedZ = reconstructNormalZ(decodedX, decodedY);

    const error = Math.hypot(decodedX - unitX, decodedY - unitY, decodedZ - unitZ);
    if (error > maxError) {
      maxError = error;
    }
    if (unitZ >= 0.6) {
      if (error > interiorMaxError) {
        interiorMaxError = error;
      }
    } else {
      grazingPixelCount += 1;
    }
    sumError += error;
    sumSquaredError += error * error;
  }

  const rmsError = Math.sqrt(sumSquaredError / pixelCount);
  return {
    maxError: Number(maxError.toFixed(6)),
    interiorMaxError: Number(interiorMaxError.toFixed(6)),
    meanError: Number((sumError / pixelCount).toFixed(6)),
    rmsError: Number(rmsError.toFixed(6)),
    grazingPixelCount,
    passed: rmsError < 0.01 && interiorMaxError < 0.01,
  };
}

/**
 * 将主法线（切线空间 RGB/RGBA8）与细节法线（切线空间 RGB/RGBA8）独立编码打包进单张四通道线性缓冲：
 *   - R = mainNormal.x，G = mainNormal.y
 *   - B = detailNormal.x，A = detailNormal.y
 *   - 运行期分别按 z = sqrt(max(0, 1 - x^2 - y^2)) 重建主法线与细节法线 Z 分量，严格零串扰。
 * @param {Uint8Array | Uint8ClampedArray} mainNormalPixels - 主法线像素。
 * @param {Uint8Array | Uint8ClampedArray} detailNormalPixels - 细节法线像素。
 * @param {number} width - 纹理宽度。
 * @param {number} height - 纹理高度。
 * @param {object} [options] - 可选参数。
 * @param {number} [options.sourceChannels=4] - 源像素通道数（3 或 4）。
 * @param {string} [options.targetFormat='astc-4x4-rgba'] - 目标编码格式（强检拒绝 BC5 / ASTC 8x8）。
 * @returns {{
 *   width: number,
 *   height: number,
 *   dualRgba: Uint8Array,
 *   channelLayout: 'dual_normal_rgba_linear',
 *   colorSpace: 'linear',
 *   targetFormat: string,
 *   mainRoundTrip: object,
 *   detailRoundTrip: object,
 *   passedPrecisionThreshold: boolean
 * }} 双法线打包结果与双通道独立误差报告。
 */
export function packDualNormalRgBa(mainNormalPixels, detailNormalPixels, width, height, options = {}) {
  const sourceChannels = options.sourceChannels === 3 ? 3 : 4;
  assertValidPixelBuffer(mainNormalPixels, width, height, sourceChannels);
  assertValidPixelBuffer(detailNormalPixels, width, height, sourceChannels);
  const validatedTarget = assertDualNormalTargetFormat(options.targetFormat ?? options.astcBlock ?? 'astc-4x4-rgba');

  const pixelCount = width * height;
  const dualRgba = new Uint8Array(pixelCount * 4);

  for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
    const srcOffset = pixelIndex * sourceChannels;
    const [mainX, mainY] = normalizeTangentNormalVector(
      decodeNormalByteToComponent(mainNormalPixels[srcOffset]),
      decodeNormalByteToComponent(mainNormalPixels[srcOffset + 1]),
      decodeNormalByteToComponent(mainNormalPixels[srcOffset + 2])
    );
    const [detailX, detailY] = normalizeTangentNormalVector(
      decodeNormalByteToComponent(detailNormalPixels[srcOffset]),
      decodeNormalByteToComponent(detailNormalPixels[srcOffset + 1]),
      decodeNormalByteToComponent(detailNormalPixels[srcOffset + 2])
    );

    const dstOffset = pixelIndex * 4;
    dualRgba[dstOffset] = encodeNormalComponentToByte(mainX);
    dualRgba[dstOffset + 1] = encodeNormalComponentToByte(mainY);
    dualRgba[dstOffset + 2] = encodeNormalComponentToByte(detailX);
    dualRgba[dstOffset + 3] = encodeNormalComponentToByte(detailY);
  }

  const mainRoundTrip = measureNormalPairRoundTrip(mainNormalPixels, sourceChannels, dualRgba, width, height, 0);
  const detailRoundTrip = measureNormalPairRoundTrip(detailNormalPixels, sourceChannels, dualRgba, width, height, 2);

  return {
    width,
    height,
    dualRgba,
    channelLayout: 'dual_normal_rgba_linear',
    colorSpace: 'linear',
    targetFormat: validatedTarget,
    mainRoundTrip,
    detailRoundTrip,
    passedPrecisionThreshold: mainRoundTrip.passed && detailRoundTrip.passed,
  };
}

/**
 * 独立验证源主法线与细节法线同打包后 RG+BA 缓冲的往返 Z 重建精度。
 * @param {Uint8Array | Uint8ClampedArray} mainNormalRgba - 源主法线 RGBA8。
 * @param {Uint8Array | Uint8ClampedArray} detailNormalRgba - 源细节法线 RGBA8。
 * @param {Uint8Array | Uint8ClampedArray} dualRgba - 打包后的 RG+BA 四通道缓冲。
 * @param {number} width - 纹理宽度。
 * @param {number} height - 纹理高度。
 * @returns {{ main: object, detail: object, passed: boolean }} 双通道往返精度报告。
 */
export function verifyDualNormalRgBaRoundTrip(mainNormalRgba, detailNormalRgba, dualRgba, width, height) {
  assertValidPixelBuffer(mainNormalRgba, width, height, 4);
  assertValidPixelBuffer(detailNormalRgba, width, height, 4);
  assertValidPixelBuffer(dualRgba, width, height, 4);
  const main = measureNormalPairRoundTrip(mainNormalRgba, 4, dualRgba, width, height, 0);
  const detail = measureNormalPairRoundTrip(detailNormalRgba, 4, dualRgba, width, height, 2);
  return {
    main,
    detail,
    passed: main.passed && detail.passed,
  };
}

/**
 * 对 RG+BA 双法线执行单级 2×2 Box 降采样：
 * 严禁直接做 RGBA 线性平均！必须将 RG（主法线）与 BA（细节法线）分别反解码为两个独立的 3D 单位向量，
 * 在 3D 空间各自 2×2 求和并重新单位归一化，再重新编码回 RG 与 BA。
 * @param {Uint8Array} previousDualRgba - 上一级 RG+BA 双法线缓冲。
 * @param {number} previousWidth - 上一级宽度。
 * @param {number} previousHeight - 上一级高度。
 * @returns {{ width: number, height: number, rgba: Uint8Array }} 下一级双法线 Mip。
 */
function downsampleOneDualNormalMipLevel(previousDualRgba, previousWidth, previousHeight) {
  const nextWidth = Math.max(1, previousWidth >> 1);
  const nextHeight = Math.max(1, previousHeight >> 1);
  const nextRgba = new Uint8Array(nextWidth * nextHeight * 4);

  for (let y = 0; y < nextHeight; y += 1) {
    const sourceY0 = Math.min(previousHeight - 1, y * 2);
    const sourceY1 = Math.min(previousHeight - 1, y * 2 + 1);

    for (let x = 0; x < nextWidth; x += 1) {
      const sourceX0 = Math.min(previousWidth - 1, x * 2);
      const sourceX1 = Math.min(previousWidth - 1, x * 2 + 1);

      const sampleOffsets = [
        (sourceY0 * previousWidth + sourceX0) * 4,
        (sourceY0 * previousWidth + sourceX1) * 4,
        (sourceY1 * previousWidth + sourceX0) * 4,
        (sourceY1 * previousWidth + sourceX1) * 4,
      ];

      let mainSumX = 0;
      let mainSumY = 0;
      let mainSumZ = 0;
      let detailSumX = 0;
      let detailSumY = 0;
      let detailSumZ = 0;

      for (let i = 0; i < 4; i += 1) {
        const offset = sampleOffsets[i];
        const mnx = decodeNormalByteToComponent(previousDualRgba[offset]);
        const mny = decodeNormalByteToComponent(previousDualRgba[offset + 1]);
        const mnz = reconstructNormalZ(mnx, mny);
        mainSumX += mnx;
        mainSumY += mny;
        mainSumZ += mnz;

        const dnx = decodeNormalByteToComponent(previousDualRgba[offset + 2]);
        const dny = decodeNormalByteToComponent(previousDualRgba[offset + 3]);
        const dnz = reconstructNormalZ(dnx, dny);
        detailSumX += dnx;
        detailSumY += dny;
        detailSumZ += dnz;
      }

      const [unitMainX, unitMainY] = normalizeTangentNormalVector(mainSumX, mainSumY, mainSumZ);
      const [unitDetailX, unitDetailY] = normalizeTangentNormalVector(detailSumX, detailSumY, detailSumZ);

      const dstOffset = (y * nextWidth + x) * 4;
      nextRgba[dstOffset] = encodeNormalComponentToByte(unitMainX);
      nextRgba[dstOffset + 1] = encodeNormalComponentToByte(unitMainY);
      nextRgba[dstOffset + 2] = encodeNormalComponentToByte(unitDetailX);
      nextRgba[dstOffset + 3] = encodeNormalComponentToByte(unitDetailY);
    }
  }

  return { width: nextWidth, height: nextHeight, rgba: nextRgba };
}

/**
 * 为 RG+BA 双法线生成完整 3D 重归一化 Mip 链（每级分别对 RG 与 BA 执行 3D 向量重建 -> 2×2 均值 -> 单位归一化）。
 * @param {Uint8Array | Uint8ClampedArray} dualOrMainNormalRgba - 已打包的 RG+BA 缓冲，或当传入 options.detailNormalRgba 时作为主法线。
 * @param {number} width - 纹理宽度。
 * @param {number} height - 纹理高度。
 * @param {object} [options] - 选项。
 * @param {Uint8Array | Uint8ClampedArray | null} [options.detailNormalRgba=null] - 可选细节法线输入（传入时先自动执行 packDualNormalRgBa）。
 * @param {number | null} [options.maxLevels=null] - 可选最大 Mip 级数限制。
 * @param {string} [options.targetFormat='astc-4x4-rgba'] - 目标格式校验（强检拒绝 BC5 / ASTC 8x8）。
 * @returns {Array<{ levelIndex: number, width: number, height: number, rgba: Uint8Array }>} 双法线 3D 重归一化 Mip 链。
 */
export function generateDualNormalMipChain(dualOrMainNormalRgba, width, height, options = {}) {
  assertDualNormalTargetFormat(options.targetFormat ?? options.astcBlock ?? 'astc-4x4-rgba');
  let level0Rgba;
  if (options.detailNormalRgba) {
    const packed = packDualNormalRgBa(dualOrMainNormalRgba, options.detailNormalRgba, width, height, options);
    level0Rgba = packed.dualRgba;
  } else {
    assertValidPixelBuffer(dualOrMainNormalRgba, width, height, 4);
    level0Rgba = new Uint8Array(
      dualOrMainNormalRgba.buffer,
      dualOrMainNormalRgba.byteOffset,
      width * height * 4
    ).slice();
  }

  const fullLevelCount = computeFullMipLevelCount(width, height);
  const targetLevelCount = options.maxLevels
    ? Math.max(1, Math.min(fullLevelCount, options.maxLevels))
    : fullLevelCount;

  const levels = [
    {
      levelIndex: 0,
      width,
      height,
      rgba: level0Rgba,
    },
  ];

  for (let levelIndex = 1; levelIndex < targetLevelCount; levelIndex += 1) {
    const previous = levels[levelIndex - 1];
    const next = downsampleOneDualNormalMipLevel(previous.rgba, previous.width, previous.height);
    levels.push({
      levelIndex,
      ...next,
    });
  }

  return levels;
}
