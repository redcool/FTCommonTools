// Ktx2PresetPlanner.js — KTX2 纹理语义类型、ASTC 块规格、双变体目标映射与无盘符清单/显存预算规划器（ktx2-pipeline 子模块）。

import path from 'node:path';
import { KTX2_VK_FORMATS } from './Ktx2ContainerCodec.js';
import { assertDualNormalTargetFormat } from './NormalMapXyEncoder.js';

export const ASTC_BLOCK_OPTIONS = Object.freeze(['4x4', '6x6', '8x8']);

/**
 * 根据纹理语义类型与显式参数解析目标移动端 ASTC 块规格（4x4 / 6x6 / 8x8）。
 * - dual_normal 强锁 4x4，遇到 6x6 / 8x8 / bc5 立即抛错；
 * - single normal / orm 默认 4x4；
 * - albedo 默认 4x4（显式传 6x6 或 8x8 时遵循双变体高压缩规范）。
 * @param {string | null | undefined} astcBlock - 显式块规格（'4x4' | '6x6' | '8x8' | null）。
 * @param {'albedo' | 'normal' | 'orm' | 'dual_normal'} textureType - 纹理语义类型。
 * @returns {'4x4' | '6x6' | '8x8'} 合法块规格。
 */
export function resolveAstcBlockSize(astcBlock, textureType) {
  if (textureType === 'dual_normal') {
    assertDualNormalTargetFormat(astcBlock ?? '4x4');
    return '4x4';
  }
  if (astcBlock === null || astcBlock === undefined || astcBlock === '' || astcBlock === 'auto') {
    return '4x4';
  }
  const normalized = String(astcBlock).trim().toLowerCase().replace(/×/g, 'x');
  if (!ASTC_BLOCK_OPTIONS.includes(normalized)) {
    throw new Error(`非法 ASTC 块规格：${astcBlock}（仅支持 4x4 | 6x6 | 8x8）`);
  }
  return normalized;
}

/**
 * 计算桌面端（BasisU/BC）与移动端（ASTC）双变体运行期转码目标标识。
 * @param {'albedo' | 'normal' | 'orm' | 'dual_normal'} textureType - 纹理类型。
 * @param {'4x4' | '6x6' | '8x8'} astcBlock - 移动端 ASTC 块规格。
 * @param {'srgb' | 'linear'} colorSpace - 色彩空间。
 * @returns {{ desktopTarget: string, mobileTarget: string }} 双变体目标标识。
 */
export function resolveDualVariantTargets(textureType, astcBlock, colorSpace) {
  const isSrgb = colorSpace === 'srgb';
  const desktopTarget = textureType === 'normal'
    ? 'bc5-rg'
    : (isSrgb ? 'bc7-srgb' : 'bc7-rgba');
  const mobileTarget = `astc-${astcBlock}-${isSrgb ? 'srgb' : 'rgba'}`;
  return { desktopTarget, mobileTarget };
}

/**
 * 根据纹理文件名语义自动推断 PBR 贴图类型（albedo / normal / orm）。
 * @param {string} filePath - 输入文件名或路径。
 * @returns {'albedo' | 'normal' | 'orm'} 推断类型。
 */
export function inferTextureTypeFromFilename(filePath) {
  const lowerBase = path.basename(filePath, path.extname(filePath)).toLowerCase();
  if (/(^|[_\-.])(normal|norm|nrm|bump|normalmap)([_\-.]|$)/.test(lowerBase)) {
    return 'normal';
  }
  if (/(^|[_\-.])(orm|arm|roughness|metallic|metalrough|occlusion|ao)([_\-.]|$)/.test(lowerBase)) {
    return 'orm';
  }
  return 'albedo';
}

/**
 * 将业务纹理类型映射为标准通道布局与色彩空间契约。
 * @param {'albedo' | 'normal' | 'orm' | 'dual_normal'} textureType - 纹理类型。
 * @returns {{ channelLayout: 'rgba_srgb' | 'normal_xy_linear' | 'orm_linear' | 'dual_normal_rgba_linear', colorSpace: 'srgb' | 'linear', vkFormat: number }} 布局信息。
 */
export function resolveChannelContract(textureType) {
  if (textureType === 'dual_normal') {
    return {
      channelLayout: 'dual_normal_rgba_linear',
      colorSpace: 'linear',
      vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_UNORM,
    };
  }
  if (textureType === 'normal') {
    return {
      channelLayout: 'normal_xy_linear',
      colorSpace: 'linear',
      vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8_UNORM,
    };
  }
  if (textureType === 'orm') {
    return {
      channelLayout: 'orm_linear',
      colorSpace: 'linear',
      vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_UNORM,
    };
  }
  return {
    channelLayout: 'rgba_srgb',
    colorSpace: 'srgb',
    vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB,
  };
}

/**
 * 生成可复用的 ktx2-manifest.json 结构（全部采用相对 POSIX 路径，不含任何本机盘符）。
 * @param {object[]} records - 单文件打包记录列表。
 * @param {string} baseOutputDirectory - 清单基准目录（用于计算相对路径）。
 * @param {object} [meta] - 附加清单元信息。
 * @returns {object} 可序列化清单对象。
 */
export function buildKtx2Manifest(records, baseOutputDirectory, meta = {}) {
  const resolvedBase = path.resolve(baseOutputDirectory);
  let totalRgba8Bytes = 0;
  let totalBc7Bytes = 0;
  let totalAstc4x4Bytes = 0;
  let totalAstc6x6Bytes = 0;
  let totalAstc8x8Bytes = 0;
  let totalEtc2RgbBytes = 0;
  let totalDiskBytes = 0;
  let packedCount = 0;
  let skippedCount = 0;
  const encodersUsed = {};

  const entries = records.map((record) => {
    totalRgba8Bytes += record.budget.rgba8Bytes;
    totalBc7Bytes += record.budget.bc7Bytes;
    totalAstc4x4Bytes += record.budget.astc4x4Bytes;
    totalAstc6x6Bytes += record.budget.astc6x6Bytes ?? record.budget.astc4x4Bytes;
    totalAstc8x8Bytes += record.budget.astc8x8Bytes ?? record.budget.astc4x4Bytes;
    totalEtc2RgbBytes += record.budget.etc2RgbBytes;
    totalDiskBytes += record.fileByteSize;
    if (record.skipped) skippedCount += 1;
    else packedCount += 1;

    const encoderUsed = record.encoderUsed || record.backend || 'js-fallback';
    const encoderVersion = record.encoderVersion || encoderUsed;
    encodersUsed[encoderUsed] = (encodersUsed[encoderUsed] || 0) + 1;

    const relativeOutput = path.relative(resolvedBase, record.outputPath).replace(/\\/g, '/');
    const astcBlockSize = record.astcBlockSize || '4x4';
    const desktopTarget = record.desktopTarget || (record.textureType === 'normal' ? 'bc5-rg' : 'bc7-rgba');
    const mobileTarget = record.mobileTarget || `astc-${astcBlockSize}-${record.colorSpace === 'srgb' ? 'srgb' : 'rgba'}`;
    return {
      id: path.basename(record.outputPath, '.ktx2'),
      file: relativeOutput,
      sourceFileName: path.basename(record.inputPath),
      width: record.width,
      height: record.height,
      levelCount: record.levelCount,
      profile: record.profile,
      textureType: record.textureType,
      channelLayout: record.channelLayout,
      colorSpace: record.colorSpace,
      astcBlockSize,
      variants: {
        desktopBasis: {
          file: relativeOutput,
          targetFormat: desktopTarget,
          estimatedGpuBytes: record.textureType === 'normal' ? record.budget.bc5Bytes : record.budget.bc7Bytes,
        },
        mobileAstc: {
          file: relativeOutput,
          blockSize: astcBlockSize,
          targetFormat: mobileTarget,
          estimatedGpuBytes: astcBlockSize === '8x8'
            ? (record.budget.astc8x8Bytes ?? record.budget.astc4x4Bytes)
            : (astcBlockSize === '6x6'
              ? (record.budget.astc6x6Bytes ?? record.budget.astc4x4Bytes)
              : record.budget.astc4x4Bytes),
        },
      },
      backend: record.backend,
      encoderUsed,
      encoderVersion,
      fileByteSize: record.fileByteSize,
      estimatedGpuBytesRgba8: record.budget.rgba8Bytes,
      estimatedGpuBytesBc7: record.budget.bc7Bytes,
      estimatedGpuBytesBc5: record.budget.bc5Bytes,
      estimatedGpuBytesAstc4x4: record.budget.astc4x4Bytes,
      estimatedGpuBytesAstc6x6: record.budget.astc6x6Bytes ?? record.budget.astc4x4Bytes,
      estimatedGpuBytesAstc8x8: record.budget.astc8x8Bytes ?? record.budget.astc4x4Bytes,
      estimatedGpuBytesEtc2Rgb: record.budget.etc2RgbBytes,
      vramSavingRatio: record.budget.vramSavingRatio,
      normalMaxReconstructionError: record.normalMaxReconstructionError,
      normalRmsReconstructionError: record.normalRmsReconstructionError ?? null,
      dualNormalDetailRmsError: record.dualNormalDetailRmsError ?? null,
      skipped: record.skipped,
    };
  });

  const conservativeCompressedBytes = Math.max(totalBc7Bytes, totalAstc4x4Bytes);
  const overallVramSavingRatio = totalRgba8Bytes > 0
    ? Number(((totalRgba8Bytes - conservativeCompressedBytes) / totalRgba8Bytes).toFixed(4))
    : 0;

  return {
    schemaVersion: 2,
    pipeline: 'FTCommonTools/ktx2-pipeline',
    version: '0.0.1.33',
    generatedAt: meta.generatedAt || new Date().toISOString(),
    summary: {
      totalTextures: entries.length,
      packedCount,
      skippedCount,
      encodersUsed,
      totalDiskBytes,
      totalRgba8Bytes,
      totalBc7Bytes,
      totalAstc4x4Bytes,
      totalAstc6x6Bytes,
      totalAstc8x8Bytes,
      totalEtc2RgbBytes,
      overallVramSavingRatio,
    },
    entries,
  };
}
