// Ktx2TexturePacker.js — 离线 KTX2 纹理打包编排器（协调纯 JS 回退、原生 toktx/astcenc 双轨编码、增量跳过与批量打包）。
// 已按单一职责拆出同模块子文件：PngPixelCodec.js（PNG/ffmpeg 像素编解码）、NativeCliToolDiscovery.js（tools-bin 探测与原生 CLI 封装）、
// Ktx2PresetPlanner.js（ASTC/双法线契约与无盘符清单预算）；本文件完整重导出全部既有公开符号以保持 100% 向后兼容。

import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  KTX2_SUPERCOMPRESSION_SCHEMES,
  encodeKtx2Container,
  estimateGpuMemoryBudget,
  parseKtx2Container,
  validateKtx2Buffer,
} from './Ktx2ContainerCodec.js';
import {
  assertDualNormalTargetFormat,
  encodeTangentNormalRgbToXy,
  generateDualNormalMipChain,
  generateMipChain,
  packDualNormalRgBa,
  verifyNormalXyRoundTrip,
} from './NormalMapXyEncoder.js';
import {
  SUPPORTED_IMAGE_EXTENSIONS,
  decodePngBuffer,
  encodePngBuffer,
  loadTexturePixelsFromFile,
} from './PngPixelCodec.js';
import {
  detectExternalKtx2Tools,
  resolveNativeToolsBinDirectories,
  tryEncodeMipChainViaAstcenc,
  tryInvokeExternalToktx,
} from './NativeCliToolDiscovery.js';
import {
  ASTC_BLOCK_OPTIONS,
  buildKtx2Manifest,
  inferTextureTypeFromFilename,
  resolveAstcBlockSize,
  resolveChannelContract,
  resolveDualVariantTargets,
} from './Ktx2PresetPlanner.js';

export {
  ASTC_BLOCK_OPTIONS,
  buildKtx2Manifest,
  decodePngBuffer,
  detectExternalKtx2Tools,
  encodePngBuffer,
  inferTextureTypeFromFilename,
  loadTexturePixelsFromFile,
  resolveAstcBlockSize,
  resolveChannelContract,
  resolveDualVariantTargets,
  resolveNativeToolsBinDirectories,
};

const JS_FALLBACK_ENCODER_VERSION = 'js-fallback 0.0.1.33';

/**
 * 为单法线 / RG+BA 双法线 / 普通贴图构建完整 Mip 链与法线往返精度审计结果。
 * @param {object} params - 构建参数。
 * @returns {{ mipChain: object[], normalRoundTrip: object | null, dualNormalRoundTrip: object | null }} 构建结果。
 */
function buildTypedMipChain({
  rgba,
  detailRgba = null,
  width,
  height,
  textureType,
  colorSpace,
  mobileTarget,
  maxLevels = null,
}) {
  let normalRoundTrip = null;
  let dualNormalRoundTrip = null;

  if (textureType === 'dual_normal') {
    let packedDualRgba = rgba;
    if (detailRgba) {
      const packedDual = packDualNormalRgBa(rgba, detailRgba, width, height, {
        targetFormat: mobileTarget,
      });
      if (!packedDual.passedPrecisionThreshold) {
        throw new Error(
          `RG+BA 双法线往返误差超标：mainRms=${packedDual.mainRoundTrip.rmsError}, detailRms=${packedDual.detailRoundTrip.rmsError}`
        );
      }
      packedDualRgba = packedDual.dualRgba;
      dualNormalRoundTrip = {
        main: packedDual.mainRoundTrip,
        detail: packedDual.detailRoundTrip,
        passed: packedDual.passedPrecisionThreshold,
      };
    }
    const mipChain = generateDualNormalMipChain(packedDualRgba, width, height, {
      maxLevels,
      targetFormat: mobileTarget,
    });
    return { mipChain, normalRoundTrip, dualNormalRoundTrip };
  }

  if (textureType === 'normal') {
    const encodedXy = encodeTangentNormalRgbToXy(rgba, width, height);
    normalRoundTrip = verifyNormalXyRoundTrip(rgba, encodedXy.xyBytes, width, height);
    if (!normalRoundTrip.passed) {
      throw new Error(
        `法线 XY 编码往返误差超标：rmsError=${normalRoundTrip.rmsError}, interiorMaxError=${normalRoundTrip.interiorMaxError}`
      );
    }
  }

  const mipChain = generateMipChain(rgba, width, height, {
    srgb: colorSpace === 'srgb',
    isNormalXy: textureType === 'normal',
    maxLevels,
  });
  return { mipChain, normalRoundTrip, dualNormalRoundTrip };
}

/**
 * 使用确定性纯 JS 管线将内存 RGBA8 像素打包为标准 KTX2 二进制缓冲（含完整 Mip 链、线性法线 XY 重归一与 VRAM 预算元数据）。
 * @param {object} params - 打包参数。
 * @param {Uint8Array | Uint8ClampedArray} params.rgba - 源 RGBA8 像素。
 * @param {Uint8Array | Uint8ClampedArray | null} [params.detailRgba=null] - 可选细节法线 RGBA8 像素（仅 dual_normal）。
 * @param {number} params.width - 纹理宽度。
 * @param {number} params.height - 纹理高度。
 * @param {'uastc' | 'etc1s'} [params.profile='uastc'] - 编码档位。
 * @param {'albedo' | 'normal' | 'orm' | 'dual_normal'} [params.textureType='albedo'] - 纹理语义类型。
 * @param {string | null} [params.astcBlock=null] - 可选移动端 ASTC 块规格。
 * @param {number | null} [params.maxLevels=null] - 可选最大 Mip 级数。
 * @returns {object} 打包结果。
 */
export function packRgbaPixelsToKtx2Buffer({
  rgba,
  detailRgba = null,
  width,
  height,
  profile = 'uastc',
  textureType = 'albedo',
  astcBlock = null,
  maxLevels = null,
}) {
  const normalizedProfile = profile === 'etc1s' ? 'etc1s' : 'uastc';
  const normalizedType = ['albedo', 'normal', 'orm', 'dual_normal'].includes(textureType)
    ? textureType
    : 'albedo';
  if (normalizedType === 'dual_normal' && normalizedProfile === 'etc1s') {
    assertDualNormalTargetFormat('etc1s');
  }
  const resolvedAstcBlock = resolveAstcBlockSize(astcBlock, normalizedType);
  const { channelLayout, colorSpace, vkFormat } = resolveChannelContract(normalizedType);
  const { desktopTarget, mobileTarget } = resolveDualVariantTargets(
    normalizedType,
    resolvedAstcBlock,
    colorSpace
  );

  const { mipChain, normalRoundTrip, dualNormalRoundTrip } = buildTypedMipChain({
    rgba,
    detailRgba,
    width,
    height,
    textureType: normalizedType,
    colorSpace,
    mobileTarget,
    maxLevels,
  });

  const ktx2Levels = mipChain.map((mipLevel) => {
    const payload = normalizedType === 'normal' ? mipLevel.xyBytes : mipLevel.rgba;
    return {
      data: payload,
      uncompressedByteLength: payload.byteLength,
    };
  });

  const budget = estimateGpuMemoryBudget(width, height, ktx2Levels.length, {
    profile: normalizedProfile,
    channelLayout,
  });

  const extraMetadata = {
    ft_backend: 'js-fallback',
    ft_encoder_used: 'js-fallback',
    ft_encoder_version: JS_FALLBACK_ENCODER_VERSION,
    ft_texture_type: normalizedType,
    ft_astc_block_size: resolvedAstcBlock,
    ft_desktop_target: desktopTarget,
    ft_mobile_target: mobileTarget,
  };
  if (normalRoundTrip) {
    extraMetadata.ft_normal_max_error = normalRoundTrip.maxError.toFixed(6);
    extraMetadata.ft_normal_interior_max_error = normalRoundTrip.interiorMaxError.toFixed(6);
    extraMetadata.ft_normal_rms_error = normalRoundTrip.rmsError.toFixed(6);
  }
  if (dualNormalRoundTrip) {
    extraMetadata.ft_dual_normal_main_rms_error = dualNormalRoundTrip.main.rmsError.toFixed(6);
    extraMetadata.ft_dual_normal_detail_rms_error = dualNormalRoundTrip.detail.rmsError.toFixed(6);
    extraMetadata.ft_dual_normal_main_max_error = dualNormalRoundTrip.main.maxError.toFixed(6);
    extraMetadata.ft_dual_normal_detail_max_error = dualNormalRoundTrip.detail.maxError.toFixed(6);
  }

  const ktx2Buffer = encodeKtx2Container({
    pixelWidth: width,
    pixelHeight: height,
    levels: ktx2Levels,
    vkFormat,
    typeSize: 1,
    supercompressionScheme: KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
    profile: normalizedProfile,
    channelLayout,
    colorSpace,
    extraMetadata,
  });

  const validation = validateKtx2Buffer(ktx2Buffer, { requireFtMetadata: true });
  if (!validation.valid) {
    throw new Error(`生成的 KTX2 容器校验失败：${validation.errors.join('; ')}`);
  }

  return {
    ktx2Buffer,
    width,
    height,
    levelCount: ktx2Levels.length,
    profile: normalizedProfile,
    textureType: normalizedType,
    channelLayout,
    colorSpace,
    astcBlockSize: resolvedAstcBlock,
    desktopTarget,
    mobileTarget,
    backend: 'js-fallback',
    encoderUsed: 'js-fallback',
    encoderVersion: JS_FALLBACK_ENCODER_VERSION,
    budget,
    normalRoundTrip,
    dualNormalRoundTrip,
  };
}

/**
 * 在启用 --skip-existing 时校验已存在产物的时间戳与 KTX2 元数据契约，命中则直接返回缓存记录。
 * @param {object} params - 缓存校验参数。
 * @returns {Promise<object | null>} 命中缓存返回记录对象，否则返回 null。
 */
async function tryReuseExistingKtx2Record({
  inputPath,
  detailNormalPath,
  outputPath,
  profile,
  resolvedType,
  astcBlockOption,
  astcBlockSize,
  contract,
  desktopTarget,
  mobileTarget,
}) {
  if (!existsSync(outputPath)) return null;

  const statPromises = [stat(inputPath), stat(outputPath)];
  if (detailNormalPath && existsSync(detailNormalPath)) {
    statPromises.push(stat(detailNormalPath));
  }
  const [sourceStat, targetStat, detailStat] = await Promise.all(statPromises);
  const latestSourceMtime = detailStat
    ? Math.max(sourceStat.mtimeMs, detailStat.mtimeMs)
    : sourceStat.mtimeMs;
  if (targetStat.mtimeMs < latestSourceMtime) {
    return null;
  }

  try {
    const existingBytes = await readFile(outputPath);
    const ftValidation = validateKtx2Buffer(existingBytes, { requireFtMetadata: true });
    const rawValidation = ftValidation.valid
      ? ftValidation
      : validateKtx2Buffer(existingBytes, { requireFtMetadata: false });
    const parsed = parseKtx2Container(existingBytes);
    const isNativeToktxFile = !ftValidation.valid
      && rawValidation.valid
      && /toktx/i.test(parsed.keyValueData.KTXwriter || '')
      && resolvedType !== 'dual_normal'
      && !astcBlockOption;
    const existingAstcBlock = parsed.keyValueData.ft_astc_block_size || '4x4';
    const ftMatched = ftValidation.valid
      && ftValidation.summary.profile === profile
      && ftValidation.summary.channelLayout === contract.channelLayout
      && existingAstcBlock === astcBlockSize;
    if (!ftMatched && !isNativeToktxFile) {
      return null;
    }

    const budget = estimateGpuMemoryBudget(
      parsed.header.pixelWidth,
      parsed.header.pixelHeight,
      parsed.header.levelCount,
      { profile, channelLayout: contract.channelLayout }
    );
    const cachedBackend = parsed.keyValueData.ft_backend || (isNativeToktxFile ? 'toktx' : 'cached');
    const cachedEncoderUsed = parsed.keyValueData.ft_encoder_used || cachedBackend;
    const cachedEncoderVersion =
      parsed.keyValueData.ft_encoder_version || parsed.keyValueData.KTXwriter || cachedEncoderUsed;

    return {
      inputPath,
      outputPath,
      width: parsed.header.pixelWidth,
      height: parsed.header.pixelHeight,
      levelCount: parsed.header.levelCount,
      profile,
      textureType: resolvedType,
      channelLayout: contract.channelLayout,
      colorSpace: contract.colorSpace,
      astcBlockSize,
      desktopTarget: parsed.keyValueData.ft_desktop_target || desktopTarget,
      mobileTarget: parsed.keyValueData.ft_mobile_target || mobileTarget,
      backend: cachedBackend,
      encoderUsed: cachedEncoderUsed,
      encoderVersion: cachedEncoderVersion,
      fileByteSize: existingBytes.byteLength,
      budget,
      normalMaxReconstructionError: parsed.keyValueData.ft_normal_max_error
        ? Number(parsed.keyValueData.ft_normal_max_error)
        : null,
      normalRmsReconstructionError: parsed.keyValueData.ft_normal_rms_error
        ? Number(parsed.keyValueData.ft_normal_rms_error)
        : null,
      skipped: true,
    };
  } catch {
    return null;
  }
}

/**
 * 打包单个图像文件到目标 .ktx2 文件，支持 --skip-existing 增量跳过与原生/JS 双后端自动切换。
 * @param {object} options - 打包配置。
 * @param {string} options.inputPath - 源图像文件路径。
 * @param {string} options.outputPath - 输出 .ktx2 文件路径。
 * @param {'uastc' | 'etc1s'} [options.profile='uastc'] - 编码档位。
 * @param {'auto' | 'albedo' | 'normal' | 'orm' | 'dual_normal'} [options.textureType='auto'] - 贴图类型。
 * @param {boolean} [options.skipExisting=false] - 目标已存在且元数据和时间戳有效时跳过。
 * @param {boolean} [options.fallbackJs=false] - 强制使用纯 JS 确定性回退打包。
 * @param {object} [options.toolStatus] - 可选外部工具探测缓存。
 * @returns {Promise<object>} 单文件打包记录。
 */
export async function packTextureFileToKtx2(options) {
  const inputPath = path.resolve(options.inputPath);
  const outputPath = path.resolve(options.outputPath);
  const detailNormalPath = options.detailNormalPath ? path.resolve(options.detailNormalPath) : null;
  const profile = options.profile === 'etc1s' ? 'etc1s' : 'uastc';
  const resolvedType = !options.textureType || options.textureType === 'auto'
    ? (detailNormalPath ? 'dual_normal' : inferTextureTypeFromFilename(inputPath))
    : options.textureType;
  if (resolvedType === 'dual_normal' && profile === 'etc1s') {
    assertDualNormalTargetFormat('etc1s');
  }
  const astcBlockSize = resolveAstcBlockSize(options.astcBlock, resolvedType);
  const contract = resolveChannelContract(resolvedType);
  const { desktopTarget, mobileTarget } = resolveDualVariantTargets(
    resolvedType,
    astcBlockSize,
    contract.colorSpace
  );

  if (options.skipExisting) {
    const reused = await tryReuseExistingKtx2Record({
      inputPath,
      detailNormalPath,
      outputPath,
      profile,
      resolvedType,
      astcBlockOption: options.astcBlock,
      astcBlockSize,
      contract,
      desktopTarget,
      mobileTarget,
    });
    if (reused) return reused;
  }

  await mkdir(path.dirname(outputPath), { recursive: true });
  const tools = options.toolStatus || detectExternalKtx2Tools({ toolsBinDir: options.toolsBinDir });
  const explicitAstcRequested = Boolean(options.astcBlock && options.astcBlock !== 'auto');

  // 路径 A：非双法线且未显式要求原生 ASTC 块编码时，优先调用原生 toktx 生成 BasisU（UASTC/ETC1S）硬件 KTX2
  if (
    !options.fallbackJs &&
    resolvedType !== 'dual_normal' &&
    !explicitAstcRequested &&
    tools.toktxAvailable &&
    path.extname(inputPath).toLowerCase() === '.png'
  ) {
    const toktxOk = tryInvokeExternalToktx(inputPath, outputPath, {
      profile,
      textureType: resolvedType,
      toktxPath: tools.toktxPath,
    });
    if (toktxOk) {
      const ktxBytes = await readFile(outputPath);
      const parsed = parseKtx2Container(ktxBytes);
      const budget = estimateGpuMemoryBudget(
        parsed.header.pixelWidth,
        parsed.header.pixelHeight,
        parsed.header.levelCount,
        { profile, channelLayout: contract.channelLayout }
      );
      return {
        inputPath,
        outputPath,
        width: parsed.header.pixelWidth,
        height: parsed.header.pixelHeight,
        levelCount: parsed.header.levelCount,
        profile,
        textureType: resolvedType,
        channelLayout: contract.channelLayout,
        colorSpace: contract.colorSpace,
        astcBlockSize,
        desktopTarget,
        mobileTarget,
        backend: 'toktx',
        encoderUsed: 'toktx',
        encoderVersion: tools.toktxVersion || parsed.keyValueData.KTXwriter || 'toktx',
        fileByteSize: ktxBytes.byteLength,
        budget,
        normalMaxReconstructionError: null,
        normalRmsReconstructionError: null,
        skipped: false,
      };
    }
  }

  const decoded = await loadTexturePixelsFromFile(inputPath);
  let detailRgba = null;
  if (resolvedType === 'dual_normal' && detailNormalPath) {
    const decodedDetail = await loadTexturePixelsFromFile(detailNormalPath);
    if (decodedDetail.width !== decoded.width || decodedDetail.height !== decoded.height) {
      throw new Error(
        `RG+BA 双法线主法线与细节法线尺寸不一致：main=${decoded.width}x${decoded.height}, detail=${decodedDetail.width}x${decodedDetail.height}`
      );
    }
    detailRgba = decodedDetail.rgba;
  }

  // 路径 B：显式 --astc-block 或 dual_normal（强锁 4x4 + 独立 3D Mip 重归一）优先走原生 ARM astcenc 真硬件 ASTC 块编码
  if (!options.fallbackJs && tools.astcencAvailable && (explicitAstcRequested || resolvedType === 'dual_normal')) {
    const { mipChain, normalRoundTrip, dualNormalRoundTrip } = buildTypedMipChain({
      rgba: decoded.rgba,
      detailRgba,
      width: decoded.width,
      height: decoded.height,
      textureType: resolvedType,
      colorSpace: contract.colorSpace,
      mobileTarget,
    });

    const astcResult = await tryEncodeMipChainViaAstcenc({
      mipChain,
      width: decoded.width,
      height: decoded.height,
      astcBlockSize,
      colorSpace: contract.colorSpace,
      channelLayout: contract.channelLayout,
      profile,
      textureType: resolvedType,
      desktopTarget,
      mobileTarget,
      astcencPath: tools.astcencPath,
      astcencVersion: tools.astcencVersion,
      normalRoundTrip,
      dualNormalRoundTrip,
    });

    if (astcResult) {
      await writeFile(outputPath, astcResult.ktx2Buffer);
      const budget = estimateGpuMemoryBudget(decoded.width, decoded.height, mipChain.length, {
        profile,
        channelLayout: contract.channelLayout,
      });
      return {
        inputPath,
        outputPath,
        width: decoded.width,
        height: decoded.height,
        levelCount: mipChain.length,
        profile,
        textureType: resolvedType,
        channelLayout: contract.channelLayout,
        colorSpace: contract.colorSpace,
        astcBlockSize,
        desktopTarget,
        mobileTarget,
        backend: 'astcenc',
        encoderUsed: 'astcenc',
        encoderVersion: tools.astcencVersion || 'astcenc',
        fileByteSize: astcResult.ktx2Buffer.byteLength,
        budget,
        normalMaxReconstructionError: normalRoundTrip
          ? normalRoundTrip.maxError
          : (dualNormalRoundTrip ? dualNormalRoundTrip.main.maxError : null),
        normalRmsReconstructionError: normalRoundTrip
          ? normalRoundTrip.rmsError
          : (dualNormalRoundTrip ? dualNormalRoundTrip.main.rmsError : null),
        dualNormalDetailRmsError: dualNormalRoundTrip ? dualNormalRoundTrip.detail.rmsError : null,
        skipped: false,
      };
    }
  }

  // 路径 C：未检测到原生工具、显式 --fallback-js 或原生调用失败时，100% 透明回退纯 JS ZLIB 确定性容器
  const packed = packRgbaPixelsToKtx2Buffer({
    rgba: decoded.rgba,
    detailRgba,
    width: decoded.width,
    height: decoded.height,
    profile,
    textureType: resolvedType,
    astcBlock: astcBlockSize,
  });
  await writeFile(outputPath, packed.ktx2Buffer);

  return {
    inputPath,
    outputPath,
    width: packed.width,
    height: packed.height,
    levelCount: packed.levelCount,
    profile: packed.profile,
    textureType: packed.textureType,
    channelLayout: packed.channelLayout,
    colorSpace: packed.colorSpace,
    astcBlockSize: packed.astcBlockSize,
    desktopTarget: packed.desktopTarget,
    mobileTarget: packed.mobileTarget,
    backend: packed.backend,
    encoderUsed: packed.encoderUsed,
    encoderVersion: packed.encoderVersion,
    fileByteSize: packed.ktx2Buffer.byteLength,
    budget: packed.budget,
    normalMaxReconstructionError: packed.normalRoundTrip
      ? packed.normalRoundTrip.maxError
      : (packed.dualNormalRoundTrip ? packed.dualNormalRoundTrip.main.maxError : null),
    normalRmsReconstructionError: packed.normalRoundTrip
      ? packed.normalRoundTrip.rmsError
      : (packed.dualNormalRoundTrip ? packed.dualNormalRoundTrip.main.rmsError : null),
    dualNormalDetailRmsError: packed.dualNormalRoundTrip ? packed.dualNormalRoundTrip.detail.rmsError : null,
    skipped: false,
  };
}

/**
 * 递归扫描目录中支持的源纹理文件，并按相对路径排序保证确定性输出。
 * @param {string} rootDirectory - 源目录路径。
 * @returns {Promise<string[]>} 排序后的绝对文件路径列表。
 */
async function collectTextureFilesRecursively(rootDirectory) {
  const results = [];
  async function walk(currentDirectory) {
    const entries = await readdir(currentDirectory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(currentDirectory, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && SUPPORTED_IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        results.push(fullPath);
      }
    }
  }
  await walk(rootDirectory);
  return results;
}

/**
 * 批量打包目录（或单文件）内的纹理到 KTX2，并按需落盘 ktx2-manifest.json。
 * @param {object} options - 批处理参数。
 * @param {string} options.input - 输入文件或目录路径。
 * @param {string} options.output - 输出文件或目录路径。
 * @param {'uastc' | 'etc1s'} [options.profile='uastc'] - 编码档位。
 * @param {'auto' | 'albedo' | 'normal' | 'orm' | 'dual_normal'} [options.textureType='auto'] - 纹理类型。
 * @param {boolean} [options.skipExisting=false] - 增量跳过开关。
 * @param {boolean} [options.fallbackJs=false] - 强制纯 JS 回退。
 * @param {string | null} [options.manifestPath=null] - 清单输出路径（目录模式下默认输出至 `<output>/ktx2-manifest.json`）。
 * @returns {Promise<{ manifest: object, manifestPath: string | null, records: object[] }>} 批处理结果。
 */
export async function packTexturesBatch(options) {
  const resolvedInput = path.resolve(options.input);
  const inputStat = await stat(resolvedInput);
  const toolStatus = options.fallbackJs
    ? {
        toktxAvailable: false,
        toktxPath: null,
        toktxVersion: null,
        toktxSource: null,
        basisuAvailable: false,
        basisuPath: null,
        astcencAvailable: false,
        astcencPath: null,
        astcencVersion: null,
        astcencSource: null,
        ffmpegAvailable: false,
        ffmpegPath: null,
      }
    : detectExternalKtx2Tools({ toolsBinDir: options.toolsBinDir });

  const records = [];
  let manifestDirectory = '';
  let targetManifestPath = options.manifestPath ? path.resolve(options.manifestPath) : null;

  if (inputStat.isFile()) {
    const resolvedOutput = options.output.toLowerCase().endsWith('.ktx2')
      ? path.resolve(options.output)
      : path.join(path.resolve(options.output), `${path.basename(resolvedInput, path.extname(resolvedInput))}.ktx2`);
    manifestDirectory = path.dirname(resolvedOutput);
    const record = await packTextureFileToKtx2({
      inputPath: resolvedInput,
      detailNormalPath: options.detailNormalPath || null,
      outputPath: resolvedOutput,
      profile: options.profile || 'uastc',
      textureType: options.textureType || 'auto',
      astcBlock: options.astcBlock || null,
      skipExisting: Boolean(options.skipExisting),
      fallbackJs: Boolean(options.fallbackJs),
      toolStatus,
    });
    records.push(record);
  } else if (inputStat.isDirectory()) {
    const resolvedOutputDir = path.resolve(options.output);
    manifestDirectory = resolvedOutputDir;
    if (!targetManifestPath) {
      targetManifestPath = path.join(resolvedOutputDir, 'ktx2-manifest.json');
    }
    const files = await collectTextureFilesRecursively(resolvedInput);
    for (const filePath of files) {
      const relativeFile = path.relative(resolvedInput, filePath);
      const parsedRel = path.parse(relativeFile);
      const outputPath = path.join(resolvedOutputDir, parsedRel.dir, `${parsedRel.name}.ktx2`);
      const record = await packTextureFileToKtx2({
        inputPath: filePath,
        outputPath,
        profile: options.profile || 'uastc',
        textureType: options.textureType || 'auto',
        astcBlock: options.astcBlock || null,
        skipExisting: Boolean(options.skipExisting),
        fallbackJs: Boolean(options.fallbackJs),
        toolStatus,
      });
      records.push(record);
    }
  } else {
    throw new Error(`输入路径既不是文件也不是目录：${resolvedInput}`);
  }

  const manifest = buildKtx2Manifest(records, manifestDirectory);
  if (targetManifestPath) {
    await mkdir(path.dirname(targetManifestPath), { recursive: true });
    await writeFile(targetManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }

  return {
    manifest,
    manifestPath: targetManifestPath,
    records,
  };
}
