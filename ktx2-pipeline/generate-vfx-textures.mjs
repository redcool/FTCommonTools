#!/usr/bin/env node
// generate-vfx-textures.mjs — 废土 PowerVFX 6 套噪点/序列/拖尾/贴花程序化生成与原生 toktx/astcenc 离线 KTX2 压缩 CLI 主调度器。
// 遵循 SPEC-ENG-KISS-001 规范：调用 VfxProceduralPatterns 纯核心子单元，零第三方 npm 依赖、零跨模块 import、零硬编码盘符、受 OFFLINE_ONLY_MODULE_NAMES 隔离。
// 产出 6 套废土 PowerVFX 专用 KTX2：
//   1. vfx_dissolve_rust_noise_256.ktx2 — 256×256 无缝 Perlin-Worley 废土锈蚀消融噪点（linear, astcenc 6×6 UNORM）
//   2. vfx_smoke_flipbook_4x4_512.ktx2  — 512×512 4×4=16 帧炮口硝烟/废土尘爆 Flipbook（srgb, toktx UASTC+ZSTD）
//   3. vfx_spark_radial_mask_128.ktx2   — 128×128 软核径向高光与 0 伤冷铁跳弹（VFX-DEFLECT-0）柔边遮罩（srgb, astcenc 4×4 SRGB）
//   4. vfx_scan_hex_ring_256.ktx2       — 256×256 奥森扫描（BoxScan）战术六边形脉冲/波纹遮罩（srgb, toktx UASTC+ZSTD）
//   5. vfx_trail_slash_256.ktx2         — 256×256 刀光/弹道拖尾渐变与噪点侵蚀 Alpha 遮罩（srgb, astcenc 4×4 SRGB）
//   6. vfx_box_decal_atlas_512.ktx2     — 512×512 2×2 弹痕/焦痕/油渍/划痕战斗贴花图集（srgb, toktx UASTC+ZSTD）
// 用法：
//   node generate-vfx-textures.mjs --output <输出目录> [--skip-existing] [--fallback-js] [--tools-bin <目录>]

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  estimateGpuMemoryBudget,
  parseKtx2Container,
  validateKtx2Buffer,
} from './Ktx2ContainerCodec.js';
import {
  detectExternalKtx2Tools,
  encodePngBuffer,
  packTextureFileToKtx2,
} from './Ktx2TexturePacker.js';
import {
  generateBoxDecalAtlas2x2Rgba,
  generateDissolveRustNoiseRgba,
  generateScanHexRingRgba,
  generateSmokeFlipbook4x4Rgba,
  generateSparkRadialMaskRgba,
  generateTrailSlashMaskRgba,
} from './VfxProceduralPatterns.js';

export {
  generateBoxDecalAtlas2x2Rgba,
  generateDissolveRustNoiseRgba,
  generateScanHexRingRgba,
  generateSmokeFlipbook4x4Rgba,
  generateSparkRadialMaskRgba,
  generateTrailSlashMaskRgba,
};

/**
 * 6 套 PowerVFX 废土套件规格真源（含原生压缩策略与 --no-commercial 程序化兜底参数契约）。
 */
export const VFX_TEXTURE_SPECS = Object.freeze([
  Object.freeze({
    id: 'vfx_dissolve_rust_noise_256',
    fileName: 'vfx_dissolve_rust_noise_256.ktx2',
    width: 256,
    height: 256,
    textureType: 'orm',
    profile: 'uastc',
    astcBlock: '6x6',
    preferredNativeEncoder: 'astcenc',
    usage: '机甲/废土怪死亡锈蚀消融与残骸焦黑边沿遮罩（Seamless Perlin-Worley）',
    channels: {
      R: 'dissolve_primary_perlin_worley_linear',
      G: 'rust_pitting_worley_linear',
      B: 'char_edge_warp_fbm_linear',
      A: 'constant_one',
    },
    vfxPolicy: { wrapMode: 'repeat', blendMode: 'normal', dissolveGlowEnabled: true },
    proceduralFallback: {
      generator: 'periodicPerlinWorleyFbm',
      size: 256,
      baseFreq: 4,
      octaves: 5,
      worleyFreqs: [6, 14],
      seed: 101,
    },
  }),
  Object.freeze({
    id: 'vfx_smoke_flipbook_4x4_512',
    fileName: 'vfx_smoke_flipbook_4x4_512.ktx2',
    width: 512,
    height: 512,
    textureType: 'albedo',
    profile: 'uastc',
    astcBlock: null,
    preferredNativeEncoder: 'toktx',
    usage: '4×4=16 帧炮口硝烟与废土尘爆 Flipbook 序列（对接 DeclarativeVfxSixCore 6 核）',
    flipbookGrid: [4, 4],
    frameCount: 16,
    channels: { RGB: 'wasteland_smoke_self_shaded_srgb', A: 'soft_eroding_cloud_alpha' },
    vfxPolicy: { wrapMode: 'clamp_to_edge', blendMode: 'normal', softParticleDepthFade: true },
    proceduralFallback: { generator: 'flipbookSmoke4x4', size: 512, cols: 4, rows: 4, seed: 601 },
  }),
  Object.freeze({
    id: 'vfx_spark_radial_mask_128',
    fileName: 'vfx_spark_radial_mask_128.ktx2',
    width: 128,
    height: 128,
    textureType: 'albedo',
    profile: 'uastc',
    astcBlock: '4x4',
    preferredNativeEncoder: 'astcenc',
    usage: '软核径向高光与 0 伤冷铁跳弹（VFX-DEFLECT-0）柔边火花遮罩，零方块硬边',
    channels: { RGB: 'soft_spark_core_srgb', A: 'radial_feathered_alpha_zero_border' },
    vfxPolicy: {
      recipeId: 'VFX-DEFLECT-0',
      wrapMode: 'clamp_to_edge',
      blendMode: 'normal',
      additiveAllowed: false,
      dissolveGlowEnabled: false,
    },
    proceduralFallback: {
      generator: 'radialGaussianSparkMask',
      size: 128,
      coreDecay: 14.0,
      haloDecay: 3.6,
      borderFadeRange: [0.78, 0.94],
    },
  }),
  Object.freeze({
    id: 'vfx_scan_hex_ring_256',
    fileName: 'vfx_scan_hex_ring_256.ktx2',
    width: 256,
    height: 256,
    textureType: 'albedo',
    profile: 'uastc',
    astcBlock: null,
    preferredNativeEncoder: 'toktx',
    usage: '奥森扫描（BoxScan）战术六边形蜂窝与同心脉冲波纹遮罩',
    channels: {
      R: 'hex_honeycomb_grid_mask',
      G: 'concentric_pulse_ring_mask',
      B: 'combined_tactical_scan_luma',
      A: 'radial_envelope_zero_border',
    },
    vfxPolicy: { wrapMode: 'clamp_to_edge', blendMode: 'normal', boxScanCompatible: true },
    proceduralFallback: {
      generator: 'tacticalHexPulseRing',
      size: 256,
      hexScale: 6.5,
      ringRadii: [0.26, 0.52, 0.78],
    },
  }),
  Object.freeze({
    id: 'vfx_trail_slash_256',
    fileName: 'vfx_trail_slash_256.ktx2',
    width: 256,
    height: 256,
    textureType: 'albedo',
    profile: 'uastc',
    astcBlock: '4x4',
    preferredNativeEncoder: 'astcenc',
    usage: '刀光/弹道拖尾渐变与条纹噪点 Alpha 遮罩（对接 FTEngine TrailRenderer uTrailMap）',
    channels: {
      RGB: 'blade_projectile_core_to_tail_srgb',
      A: 'feathered_streak_erosion_alpha_zero_v_border',
    },
    vfxPolicy: {
      wrapMode: 'clamp_to_edge',
      blendMode: 'normal',
      trailRendererCompatible: true,
    },
    proceduralFallback: {
      generator: 'trailSlashStreakMask',
      size: 256,
      streakFreq: 4,
      vBorderFadeRange: [0.76, 0.94],
      seed: 811,
    },
  }),
  Object.freeze({
    id: 'vfx_box_decal_atlas_512',
    fileName: 'vfx_box_decal_atlas_512.ktx2',
    width: 512,
    height: 512,
    textureType: 'albedo',
    profile: 'uastc',
    astcBlock: null,
    preferredNativeEncoder: 'toktx',
    usage: '2×2 废土战斗与箱庭地面贴花图集（弹痕/爆炸焦痕/机油渍/重金属划痕，四周安全留边防跨格渗色）',
    atlasGrid: [2, 2],
    decalCells: ['bullet_crater', 'blast_scorch', 'oil_spill', 'metal_slash_scratch'],
    channels: {
      RGB: 'low_saturation_wasteland_decal_srgb',
      A: 'per_cell_zero_border_decal_alpha',
    },
    vfxPolicy: {
      wrapMode: 'clamp_to_edge',
      blendMode: 'normal',
      decalAtlasCompatible: true,
    },
    proceduralFallback: {
      generator: 'boxDecalAtlas2x2',
      size: 512,
      cols: 2,
      rows: 2,
      seed: 1103,
    },
  }),
]);

function generatePixelsForSpec(spec) {
  if (spec.id === 'vfx_dissolve_rust_noise_256') return generateDissolveRustNoiseRgba(spec.width);
  if (spec.id === 'vfx_smoke_flipbook_4x4_512') return generateSmokeFlipbook4x4Rgba(spec.width);
  if (spec.id === 'vfx_spark_radial_mask_128') return generateSparkRadialMaskRgba(spec.width);
  if (spec.id === 'vfx_scan_hex_ring_256') return generateScanHexRingRgba(spec.width);
  if (spec.id === 'vfx_trail_slash_256') return generateTrailSlashMaskRgba(spec.width);
  if (spec.id === 'vfx_box_decal_atlas_512') return generateBoxDecalAtlas2x2Rgba(spec.width);
  throw new Error(`未知 VFX 贴图规格：${spec.id}`);
}

/**
 * 批量生成并压缩 6 套废土 PowerVFX `.ktx2` 套件至输出目录，并落盘零盘符 `vfx-textures-manifest.json`。
 * @param {object} options - 配置项。
 * @returns {Promise<{ manifest: object, manifestPath: string, records: object[] }>} 生成结果。
 */
export async function generateVfxKtx2Suite(options) {
  const outputDir = path.resolve(options.outputDir);
  const skipExisting = Boolean(options.skipExisting);
  const fallbackJs = Boolean(options.fallbackJs);
  const toolStatus = fallbackJs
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

  await mkdir(outputDir, { recursive: true });
  const tempPngDir = await mkdtemp(path.join(os.tmpdir(), 'ft-vfx-ktx2-src-'));

  const records = [];
  let packedCount = 0;
  let skippedCount = 0;
  let totalDiskBytes = 0;
  const encodersUsed = {};

  try {
    for (const spec of VFX_TEXTURE_SPECS) {
      const outputPath = path.join(outputDir, spec.fileName);
      let skipped = false;
      let record = null;

      if (skipExisting && existsSync(outputPath)) {
        try {
          const existingBytes = await readFile(outputPath);
          const ftVal = validateKtx2Buffer(existingBytes, { requireFtMetadata: true });
          const rawVal = ftVal.valid ? ftVal : validateKtx2Buffer(existingBytes, { requireFtMetadata: false });
          const parsed = parseKtx2Container(existingBytes);
          if (
            rawVal.valid &&
            parsed.header.pixelWidth === spec.width &&
            parsed.header.pixelHeight === spec.height
          ) {
            const isToktx = !ftVal.valid && /toktx/i.test(parsed.keyValueData.KTXwriter || '');
            const encoderUsed = parsed.keyValueData.ft_encoder_used
              || parsed.keyValueData.ft_backend
              || (isToktx ? 'toktx' : 'cached');
            const encoderVersion = parsed.keyValueData.ft_encoder_version
              || parsed.keyValueData.KTXwriter
              || encoderUsed;
            const channelLayout = parsed.keyValueData.ft_channel_layout
              || (spec.textureType === 'orm' ? 'orm_linear' : 'rgba_srgb');
            const colorSpace = parsed.keyValueData.ft_color_space
              || (spec.textureType === 'orm' ? 'linear' : 'srgb');
            const budget = estimateGpuMemoryBudget(
              parsed.header.pixelWidth,
              parsed.header.pixelHeight,
              parsed.header.levelCount,
              { profile: spec.profile, channelLayout }
            );
            skipped = true;
            record = {
              spec,
              outputPath,
              width: parsed.header.pixelWidth,
              height: parsed.header.pixelHeight,
              levelCount: parsed.header.levelCount,
              vkFormat: parsed.header.vkFormat,
              channelLayout,
              colorSpace,
              astcBlockSize: parsed.keyValueData.ft_astc_block_size || spec.astcBlock || '4x4',
              encoderUsed,
              encoderVersion,
              fileByteSize: existingBytes.byteLength,
              budget,
              skipped: true,
            };
          }
        } catch {
          skipped = false;
        }
      }

      if (!skipped) {
        const generated = generatePixelsForSpec(spec);
        const pngPath = path.join(tempPngDir, `${spec.id}.png`);
        await writeFile(pngPath, encodePngBuffer(generated.rgba, generated.width, generated.height));

        const packed = await packTextureFileToKtx2({
          inputPath: pngPath,
          outputPath,
          profile: spec.profile,
          textureType: spec.textureType,
          astcBlock: spec.astcBlock,
          skipExisting: false,
          fallbackJs,
          toolStatus,
        });

        const bytes = await readFile(outputPath);
        const parsed = parseKtx2Container(bytes);
        record = {
          spec,
          outputPath,
          width: packed.width,
          height: packed.height,
          levelCount: packed.levelCount,
          vkFormat: parsed.header.vkFormat,
          channelLayout: packed.channelLayout,
          colorSpace: packed.colorSpace,
          astcBlockSize: packed.astcBlockSize,
          encoderUsed: packed.encoderUsed,
          encoderVersion: packed.encoderVersion,
          fileByteSize: packed.fileByteSize,
          budget: packed.budget,
          skipped: false,
        };
      }

      if (record.skipped) skippedCount += 1;
      else packedCount += 1;
      totalDiskBytes += record.fileByteSize;
      encodersUsed[record.encoderUsed] = (encodersUsed[record.encoderUsed] || 0) + 1;
      records.push(record);
    }
  } finally {
    await rm(tempPngDir, { recursive: true, force: true }).catch(() => {});
  }

  const entries = records.map((rec) => {
    const mobileGpuBytes = rec.astcBlockSize === '8x8'
      ? rec.budget.astc8x8Bytes
      : (rec.astcBlockSize === '6x6' ? rec.budget.astc6x6Bytes : rec.budget.astc4x4Bytes);
    return {
      id: rec.spec.id,
      file: rec.spec.fileName,
      url: `/shared-assets/textures-ktx2/vfx/${rec.spec.fileName}`,
      width: rec.width,
      height: rec.height,
      levelCount: rec.levelCount,
      vkFormat: rec.vkFormat,
      profile: rec.spec.profile,
      channelLayout: rec.channelLayout,
      colorSpace: rec.colorSpace,
      astcBlockSize: rec.astcBlockSize,
      encoderUsed: rec.encoderUsed,
      encoderVersion: rec.encoderVersion,
      fileByteSize: rec.fileByteSize,
      estimatedGpuBytesRgba8: rec.budget.rgba8Bytes,
      estimatedGpuBytesBc7: rec.budget.bc7Bytes,
      estimatedGpuBytesAstc4x4: rec.budget.astc4x4Bytes,
      estimatedGpuBytesAstc6x6: rec.budget.astc6x6Bytes,
      estimatedGpuBytesAstc8x8: rec.budget.astc8x8Bytes,
      estimatedMobileGpuBytes: mobileGpuBytes,
      estimatedMobileGpuKiB: Number((mobileGpuBytes / 1024).toFixed(2)),
      usage: rec.spec.usage,
      ...(rec.spec.flipbookGrid ? { flipbookGrid: rec.spec.flipbookGrid, frameCount: rec.spec.frameCount } : {}),
      ...(rec.spec.atlasGrid ? { atlasGrid: rec.spec.atlasGrid, decalCells: rec.spec.decalCells } : {}),
      channels: rec.spec.channels,
      vfxPolicy: rec.spec.vfxPolicy,
      proceduralFallback: rec.spec.proceduralFallback,
      skipped: rec.skipped,
    };
  });

  const manifest = {
    schemaVersion: 1,
    pipeline: 'FTCommonTools/ktx2-pipeline/generate-vfx-textures',
    version: '0.0.1.41',
    generatedAt: options.generatedAt || new Date().toISOString(),
    noCommercialFallbackSupported: true,
    nativeToolsDetected: {
      toktxAvailable: toolStatus.toktxAvailable,
      toktxVersion: toolStatus.toktxVersion,
      toktxSource: toolStatus.toktxSource,
      astcencAvailable: toolStatus.astcencAvailable,
      astcencVersion: toolStatus.astcencVersion,
      astcencSource: toolStatus.astcencSource,
    },
    summary: {
      totalTextures: entries.length,
      packedCount,
      skippedCount,
      encodersUsed,
      totalDiskBytes,
      totalMobileGpuBytes: entries.reduce((sum, e) => sum + e.estimatedMobileGpuBytes, 0),
    },
    entries,
  };

  const manifestPath = path.join(outputDir, 'vfx-textures-manifest.json');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return { manifest, manifestPath, records };
}

export function parseGenerateVfxCliArgs(argv) {
  const parsed = { outputDir: '', toolsBinDir: null, skipExisting: false, fallbackJs: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') parsed.help = true;
    else if (token === '--output' || token === '-o') parsed.outputDir = argv[++i] || '';
    else if (token === '--tools-bin') parsed.toolsBinDir = argv[++i] || null;
    else if (token === '--skip-existing') parsed.skipExisting = true;
    else if (token === '--fallback-js') parsed.fallbackJs = true;
    else throw new Error(`未识别的命令行参数：${token}`);
  }
  return parsed;
}

export async function runGenerateVfxCli(argv = process.argv.slice(2)) {
  const args = parseGenerateVfxCliArgs(argv);
  if (args.help) {
    console.log('用法：node generate-vfx-textures.mjs --output <输出目录> [--skip-existing] [--fallback-js] [--tools-bin <目录>]');
    return 0;
  }
  if (!args.outputDir) throw new Error('缺少必需参数 --output');
  const result = await generateVfxKtx2Suite(args);
  console.log(
    JSON.stringify({
      ok: true,
      summary: result.manifest.summary,
      entries: result.manifest.entries.map((e) => ({
        id: e.id,
        size: `${e.width}x${e.height}`,
        levels: e.levelCount,
        vkFormat: e.vkFormat,
        encoderUsed: e.encoderUsed,
        encoderVersion: e.encoderVersion,
        fileByteSize: e.fileByteSize,
        estimatedMobileGpuKiB: e.estimatedMobileGpuKiB,
        skipped: e.skipped,
      })),
    }, null, 2)
  );
  return 0;
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
  runGenerateVfxCli().catch((error) => {
    console.error(`[generate-vfx-textures] 执行失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
