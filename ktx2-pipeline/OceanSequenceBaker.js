// OceanSequenceBaker.js — 64 帧无缝循环海面（JONSWAP 谱）离线烘焙主调度器。
// 遵循 SPEC-ENG-KISS-001 规范：编排 JonswapOceanSpectrum 与 OceanKtx2ArrayEncoder 核心子单元，
// 负责单档/双档批处理调度、--skip-existing 缓存校验与零盘符 ocean-sequence-manifest.json 落盘，
// 并 100% 向后兼容重导出既有公开符号。

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  estimateGpuMemoryBudget,
  parseKtx2Container,
  validateKtx2Buffer,
} from './Ktx2ContainerCodec.js';
import { detectExternalKtx2Tools } from './NativeCliToolDiscovery.js';
import {
  OCEAN_CHANNEL_LAYOUT,
  OCEAN_COLOR_SPACE,
  OCEAN_DEFAULT_FRAME_COUNT,
  OCEAN_PRESET_TIERS,
  buildPeriodicJonswapWaveComponents,
  downsampleOceanSingleLayer,
  synthesizeJonswapOceanFrames,
} from './JonswapOceanSpectrum.js';
import {
  detectBlenderCli,
  packOceanFramesToKtx2Array,
  packOceanFramesToNativeAstcKtx2Array,
  tryBakeOceanViaBlender,
} from './OceanKtx2ArrayEncoder.js';

export {
  OCEAN_CHANNEL_LAYOUT,
  OCEAN_COLOR_SPACE,
  OCEAN_DEFAULT_FRAME_COUNT,
  OCEAN_PRESET_TIERS,
  buildPeriodicJonswapWaveComponents,
  detectBlenderCli,
  downsampleOceanSingleLayer,
  packOceanFramesToKtx2Array,
  packOceanFramesToNativeAstcKtx2Array,
  synthesizeJonswapOceanFrames,
  tryBakeOceanViaBlender,
};

/**
 * 烘焙并输出单个海面 KTX2 Texture2DArray 文件（支持 Blender 5.2+ 主路径与纯 JS JONSWAP 确定性回退 + --skip-existing）。
 * @param {object} options - 烘焙参数。
 * @returns {Promise<object>} 单档位烘焙记录。
 */
export async function bakeOceanTierToKtx2(options) {
  const outputPath = path.resolve(options.outputPath);
  const width = options.width ?? 128;
  const height = options.height ?? 128;
  const frameCount = options.frameCount ?? OCEAN_DEFAULT_FRAME_COUNT;
  const astcBlockSize = options.astcBlockSize ?? (width <= 128 ? '8x8' : '6x6');
  const loopPeriodSeconds = options.loopPeriodSeconds ?? 8;
  const spatialSizeMeters = options.spatialSizeMeters ?? 50;
  const backendMode = options.backend || 'auto'; // 'auto' | 'blender' | 'js'

  if (options.skipExisting && existsSync(outputPath)) {
    try {
      const existingBytes = await readFile(outputPath);
      const validation = validateKtx2Buffer(existingBytes, { requireFtMetadata: true });
      const parsed = parseKtx2Container(existingBytes);
      if (
        validation.valid &&
        parsed.header.pixelWidth === width &&
        parsed.header.pixelHeight === height &&
        parsed.header.layerCount === frameCount &&
        parsed.keyValueData.ft_channel_layout === OCEAN_CHANNEL_LAYOUT &&
        (parsed.keyValueData.ft_astc_block_size || astcBlockSize) === astcBlockSize
      ) {
        const budget = estimateGpuMemoryBudget(width, height, parsed.header.levelCount, {
          profile: 'uastc',
          channelLayout: OCEAN_CHANNEL_LAYOUT,
          layerCount: frameCount,
        });
        return {
          id: path.basename(outputPath, '.ktx2'),
          tier: options.tier || (width <= 128 ? 'mobile' : 'pc'),
          outputPath,
          width,
          height,
          frameCount,
          levelCount: parsed.header.levelCount,
          astcBlockSize,
          vkFormat: parsed.header.vkFormat,
          backend: parsed.keyValueData.ft_backend || 'cached',
          encoderUsed: parsed.keyValueData.ft_encoder_used || 'js-fallback',
          encoderVersion: parsed.keyValueData.ft_encoder_version || parsed.keyValueData.KTXwriter || 'js-fallback',
          blenderVersion: parsed.keyValueData.ft_blender_version || null,
          fileByteSize: existingBytes.byteLength,
          budget,
          loopPeriodSeconds,
          spatialSizeMeters,
          loopClosureMaxDelta: Number(parsed.keyValueData.ft_ocean_loop_closure_max_delta ?? 0),
          skipped: true,
        };
      }
    } catch {
      // 产物损坏或规格不匹配时重新烘焙
    }
  }

  let baked = null;
  if (backendMode === 'auto' || backendMode === 'blender') {
    baked = await tryBakeOceanViaBlender({
      width,
      height,
      frameCount,
      loopPeriodSeconds,
      spatialSizeMeters,
      windVelocity: options.windVelocity ?? 14,
      waveScale: options.waveScale ?? 1.25,
      choppiness: options.choppiness ?? 1.15,
      seed: options.seed ?? 7,
      blenderInfo: options.blenderInfo,
    });
    if (!baked && backendMode === 'blender') {
      throw new Error('显式指定 --backend blender，但未探测到可用 Blender CLI 或烘焙失败');
    }
  }

  if (!baked) {
    baked = synthesizeJonswapOceanFrames({
      width,
      height,
      frameCount,
      loopPeriodSeconds,
      spatialSizeMeters,
      windVelocity: options.windVelocity ?? 14,
      waveScale: options.waveScale ?? 1.25,
      choppiness: options.choppiness ?? 1.15,
      seed: options.seed ?? 7,
    });
  }

  const extraMetadata = {};
  if (baked.blenderVersion) {
    extraMetadata.ft_blender_version = baked.blenderVersion;
  }

  let packed = null;
  if (options.useNativeAstc && options.nativeTools?.astcencAvailable) {
    packed = await packOceanFramesToNativeAstcKtx2Array({
      frames: baked.frames,
      width,
      height,
      astcBlockSize,
      astcencPath: options.nativeTools.astcencPath,
      astcencVersion: options.nativeTools.astcencVersion,
      backend: baked.backend,
      loopPeriodSeconds,
      spatialSizeMeters,
      loopClosureMaxDelta: baked.loopClosureMaxDelta,
      extraMetadata,
    });
  }

  if (!packed) {
    packed = packOceanFramesToKtx2Array({
      frames: baked.frames,
      width,
      height,
      astcBlockSize,
      backend: baked.backend,
      loopPeriodSeconds,
      spatialSizeMeters,
      loopClosureMaxDelta: baked.loopClosureMaxDelta,
      extraMetadata,
    });
  }

  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, packed.ktx2Buffer);

  return {
    id: path.basename(outputPath, '.ktx2'),
    tier: options.tier || (width <= 128 ? 'mobile' : 'pc'),
    outputPath,
    width: packed.width,
    height: packed.height,
    frameCount: packed.frameCount,
    levelCount: packed.levelCount,
    astcBlockSize: packed.astcBlockSize,
    vkFormat: packed.vkFormat,
    backend: packed.backend,
    encoderUsed: packed.encoderUsed,
    encoderVersion: packed.encoderVersion,
    blenderVersion: baked.blenderVersion || null,
    fileByteSize: packed.ktx2Buffer.byteLength,
    budget: packed.budget,
    loopPeriodSeconds,
    spatialSizeMeters,
    loopClosureMaxDelta: baked.loopClosureMaxDelta,
    skipped: false,
  };
}

/**
 * 批量烘焙双档海面序列（mobile 128²×64 ASTC 8×8 + pc 256²×64 ASTC 6×6）并落盘零盘符 ocean-sequence-manifest.json。
 * @param {object} options - 批处理参数。
 * @returns {Promise<{ manifest: object, manifestPath: string, records: object[] }>} 烘焙清单与记录。
 */
export async function bakeOceanSequenceSet(options) {
  const outputDir = path.resolve(options.outputDir);
  const tiers = options.tiers && options.tiers.length > 0 ? options.tiers : ['mobile', 'pc'];
  const frameCount = options.frameCount ?? OCEAN_DEFAULT_FRAME_COUNT;
  const backend = options.backend || 'auto';
  const blenderInfo = backend === 'js' ? { available: false, version: null } : detectBlenderCli();
  const nativeTools = detectExternalKtx2Tools({ toolsBinDir: options.toolsBinDir });

  await mkdir(outputDir, { recursive: true });
  const records = [];

  for (const tierName of tiers) {
    const preset = OCEAN_PRESET_TIERS[tierName];
    if (!preset) {
      throw new Error(`未知海面档位：${tierName}（支持 mobile | pc）`);
    }
    const width = options.width ?? preset.width;
    const height = options.height ?? preset.height;
    const fileName = (options.width || options.height || frameCount !== 64)
      ? `ocean_jonswap_${frameCount}f_${width}_astc${preset.astcBlockSize}.ktx2`
      : preset.fileName;

    const record = await bakeOceanTierToKtx2({
      tier: tierName,
      outputPath: path.join(outputDir, fileName),
      width,
      height,
      frameCount,
      astcBlockSize: preset.astcBlockSize,
      backend,
      blenderInfo,
      nativeTools,
      useNativeAstc: Boolean(options.useNativeAstc),
      loopPeriodSeconds: options.loopPeriodSeconds ?? 8,
      spatialSizeMeters: options.spatialSizeMeters ?? 50,
      windVelocity: options.windVelocity ?? 14,
      waveScale: options.waveScale ?? 1.25,
      choppiness: options.choppiness ?? 1.15,
      seed: options.seed ?? 7,
      skipExisting: Boolean(options.skipExisting),
    });
    records.push(record);
  }

  let totalDiskBytes = 0;
  let packedCount = 0;
  let skippedCount = 0;

  const entries = records.map((rec) => {
    totalDiskBytes += rec.fileByteSize;
    if (rec.skipped) skippedCount += 1;
    else packedCount += 1;
    const relFile = path.relative(outputDir, rec.outputPath).replace(/\\/g, '/');
    const astcEstBytes = rec.astcBlockSize === '8x8' ? rec.budget.astc8x8Bytes : rec.budget.astc6x6Bytes;
    return {
      id: rec.id,
      tier: rec.tier,
      file: relFile,
      width: rec.width,
      height: rec.height,
      layerCount: rec.frameCount,
      levelCount: rec.levelCount,
      channelLayout: OCEAN_CHANNEL_LAYOUT,
      colorSpace: OCEAN_COLOR_SPACE,
      channels: {
        R: 'normalX_tangent_linear',
        G: 'normalY_tangent_linear',
        B: 'height_normalized_linear',
        A: 'jacobian_crest_foam_linear',
      },
      astcBlockSize: rec.astcBlockSize,
      vkFormat: rec.vkFormat,
      desktopTarget: 'bc7-rgba',
      mobileTarget: `astc-${rec.astcBlockSize}-rgba`,
      backend: rec.backend,
      encoderUsed: rec.encoderUsed || 'js-fallback',
      encoderVersion: rec.encoderVersion || 'js-fallback 0.0.1.40',
      blenderVersion: rec.blenderVersion,
      loopPeriodSeconds: rec.loopPeriodSeconds,
      spatialSizeMeters: rec.spatialSizeMeters,
      loopClosureMaxDelta: rec.loopClosureMaxDelta,
      fileByteSize: rec.fileByteSize,
      estimatedGpuBytesRgba8: rec.budget.rgba8Bytes,
      estimatedGpuBytesBc7: rec.budget.bc7Bytes,
      estimatedGpuBytesAstc6x6: rec.budget.astc6x6Bytes,
      estimatedGpuBytesAstc8x8: rec.budget.astc8x8Bytes,
      estimatedMobileGpuBytes: astcEstBytes,
      estimatedMobileGpuMiB: Number((astcEstBytes / (1024 * 1024)).toFixed(3)),
      skipped: rec.skipped,
    };
  });

  const manifest = {
    schemaVersion: 1,
    pipeline: 'FTCommonTools/ktx2-pipeline/OceanSequenceBaker',
    version: '0.0.1.40',
    spectrum: 'JONSWAP',
    nativeToolsDetected: {
      toktxAvailable: nativeTools.toktxAvailable,
      toktxVersion: nativeTools.toktxVersion,
      toktxSource: nativeTools.toktxSource,
      astcencAvailable: nativeTools.astcencAvailable,
      astcencVersion: nativeTools.astcencVersion,
      astcencSource: nativeTools.astcencSource,
    },
    generatedAt: options.generatedAt || new Date().toISOString(),
    summary: {
      totalVariants: entries.length,
      packedCount,
      skippedCount,
      totalDiskBytes,
    },
    entries,
  };

  const manifestPath = options.manifestPath
    ? path.resolve(options.manifestPath)
    : path.join(outputDir, 'ocean-sequence-manifest.json');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return { manifest, manifestPath, records };
}
