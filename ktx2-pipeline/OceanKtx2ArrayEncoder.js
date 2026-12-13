// OceanKtx2ArrayEncoder.js — Blender 5.2+ 无头海面桥接与 64 帧海面 KTX2 Texture2DArray（纯 JS + 原生 ASTC）编码核心单元。
// 遵循 SPEC-ENG-KISS-001 规范：零反向导入调度器、模块内自洽、零跨模块 import。

import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  KTX2_SUPERCOMPRESSION_SCHEMES,
  KTX2_VK_FORMATS,
  calculateCompressedBlockLevelBytes,
  encodeKtx2Container,
  estimateGpuMemoryBudget,
  validateKtx2Buffer,
} from './Ktx2ContainerCodec.js';
import { computeFullMipLevelCount } from './NormalMapXyEncoder.js';
import { encodePngBuffer } from './PngPixelCodec.js';
import {
  OCEAN_CHANNEL_LAYOUT,
  OCEAN_COLOR_SPACE,
  downsampleOceanSingleLayer,
} from './JonswapOceanSpectrum.js';

const execFileAsync = promisify(execFile);
const ASTC_HEADER_BYTES = 16;
const ASTC_FILE_MAGIC = new Uint8Array([0x13, 0xab, 0xa1, 0x5c]);

/**
 * 探测本机 PATH 中是否安装 Blender CLI 及版本号。
 * @returns {{ available: boolean, version: string | null }} 探测结果。
 */
export function detectBlenderCli() {
  const result = spawnSync('blender', ['--version'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
  if (result.error || result.status !== 0) {
    return { available: false, version: null };
  }
  const firstLine = String(result.stdout || '').split(/\r?\n/)[0]?.trim() || 'Blender';
  return { available: true, version: firstLine };
}

/**
 * 通过无头 Blender 5.2+ CLI 运行 blender_ocean_baker.py 烘焙 64 帧海面原始帧序列。
 * @param {object} options - 烘焙配置。
 * @returns {Promise<object | null>} 成功返回帧序列与元数据；若 Blender 不可用或执行失败则返回 null 触发回退。
 */
export async function tryBakeOceanViaBlender(options) {
  const blenderInfo = options.blenderInfo || detectBlenderCli();
  if (!blenderInfo.available) {
    return null;
  }

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const scriptPath = path.join(currentDir, 'blender_ocean_baker.py');
  if (!existsSync(scriptPath)) {
    return null;
  }

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ft-ocean-bake-'));
  const rawPath = path.join(tempDir, 'ocean_frames.raw');
  const metaPath = path.join(tempDir, 'ocean_meta.json');

  try {
    const args = [
      '--background',
      '--factory-startup',
      '--python',
      scriptPath,
      '--',
      '--width',
      String(options.width),
      '--height',
      String(options.height),
      '--frames',
      String(options.frameCount),
      '--loop-period',
      String(options.loopPeriodSeconds ?? 8),
      '--spatial-size',
      String(options.spatialSizeMeters ?? 50),
      '--wind-velocity',
      String(options.windVelocity ?? 14),
      '--wave-scale',
      String(options.waveScale ?? 1.25),
      '--choppiness',
      String(options.choppiness ?? 1.15),
      '--seed',
      String(options.seed ?? 7),
      '--output-raw',
      rawPath,
      '--output-meta',
      metaPath,
    ];

    const result = spawnSync('blender', args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: options.blenderTimeoutMs ?? 180000,
    });
    if (result.error || result.status !== 0 || !existsSync(rawPath)) {
      return null;
    }

    const rawBytes = await readFile(rawPath);
    const frameByteLength = options.width * options.height * 4;
    if (rawBytes.byteLength !== frameByteLength * options.frameCount) {
      return null;
    }

    const frames = new Array(options.frameCount);
    for (let i = 0; i < options.frameCount; i += 1) {
      const start = i * frameByteLength;
      frames[i] = new Uint8Array(rawBytes.buffer, rawBytes.byteOffset + start, frameByteLength).slice();
    }

    let meta = {};
    if (existsSync(metaPath)) {
      meta = JSON.parse(await readFile(metaPath, 'utf8'));
    }

    return {
      frames,
      width: options.width,
      height: options.height,
      frameCount: options.frameCount,
      backend: 'blender-jonswap',
      blenderVersion: meta.blenderVersion || blenderInfo.version,
      heightRangeMeters: meta.heightRangeMeters || [-1, 1],
      loopClosureMaxDelta: meta.loopClosureMaxDelta ?? 0,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 为 frameCount 帧海面各自独立生成完整 2D Mip 链（逐层逐级，零跨帧 Mip 混叠），并封装为标准 KTX2 Texture2DArray（layerCount = frameCount）。
 * @param {object} params - 打包参数。
 * @param {Uint8Array[]} params.frames - 长度为 frameCount 的 RGBA8 帧数组。
 * @param {number} params.width - 单帧宽度。
 * @param {number} params.height - 单帧高度。
 * @param {'6x6' | '8x8' | '4x4'} [params.astcBlockSize='8x8'] - 移动端 ASTC 块规格声明。
 * @param {string} [params.backend='js-jonswap'] - 烘焙后端标识。
 * @param {number} [params.loopPeriodSeconds=8] - 循环周期（秒）。
 * @param {number} [params.spatialSizeMeters=50] - 空间平铺尺寸（米）。
 * @param {number} [params.loopClosureMaxDelta=0] - 帧首尾闭环误差。
 * @param {number | null} [params.maxLevels=null] - 可选最大 Mip 级数限制。
 * @param {Record<string, string>} [params.extraMetadata={}] - 附加 KVD 元数据。
 * @returns {{
 *   ktx2Buffer: Uint8Array,
 *   width: number,
 *   height: number,
 *   frameCount: number,
 *   levelCount: number,
 *   astcBlockSize: string,
 *   vkFormat: number,
 *   encoderUsed: string,
 *   encoderVersion: string,
 *   budget: object,
 *   backend: string
 * }} KTX2 Texture2DArray 打包结果。
 */
export function packOceanFramesToKtx2Array({
  frames,
  width,
  height,
  astcBlockSize = '8x8',
  backend = 'js-jonswap',
  loopPeriodSeconds = 8,
  spatialSizeMeters = 50,
  loopClosureMaxDelta = 0,
  maxLevels = null,
  extraMetadata = {},
}) {
  if (!Array.isArray(frames) || frames.length < 1) {
    throw new Error('海面帧数组不能为空');
  }
  const frameCount = frames.length;
  const expectedFrameBytes = width * height * 4;
  for (let i = 0; i < frameCount; i += 1) {
    if (!(frames[i] instanceof Uint8Array) || frames[i].byteLength !== expectedFrameBytes) {
      throw new Error(`第 ${i} 帧海面缓冲长度非法：期望 ${expectedFrameBytes}`);
    }
  }

  const normalizedBlock = ['4x4', '6x6', '8x8'].includes(astcBlockSize) ? astcBlockSize : '8x8';
  const fullLevelCount = computeFullMipLevelCount(width, height);
  const levelCount = maxLevels ? Math.max(1, Math.min(fullLevelCount, maxLevels)) : fullLevelCount;

  // 为每级 Mip 收集 frameCount 个独立 2D 切片（严禁跨帧混叠）
  const levels = Array.from({ length: levelCount }, () => ({ layers: new Array(frameCount) }));

  for (let layerIndex = 0; layerIndex < frameCount; layerIndex += 1) {
    let curRgba = frames[layerIndex];
    let curW = width;
    let curH = height;
    levels[0].layers[layerIndex] = curRgba;

    for (let lv = 1; lv < levelCount; lv += 1) {
      const next = downsampleOceanSingleLayer(curRgba, curW, curH);
      curRgba = next.rgba;
      curW = next.width;
      curH = next.height;
      levels[lv].layers[layerIndex] = curRgba;
    }
  }

  const budget = estimateGpuMemoryBudget(width, height, levelCount, {
    profile: 'uastc',
    channelLayout: OCEAN_CHANNEL_LAYOUT,
    layerCount: frameCount,
  });

  const ktx2Buffer = encodeKtx2Container({
    pixelWidth: width,
    pixelHeight: height,
    layerCount: frameCount,
    levels,
    vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_UNORM,
    typeSize: 1,
    supercompressionScheme: KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
    profile: 'uastc',
    channelLayout: OCEAN_CHANNEL_LAYOUT,
    colorSpace: OCEAN_COLOR_SPACE,
    extraMetadata: {
      ft_backend: backend,
      ft_texture_type: 'ocean_sequence',
      ft_astc_block_size: normalizedBlock,
      ft_desktop_target: 'bc7-rgba',
      ft_mobile_target: `astc-${normalizedBlock}-rgba`,
      ft_ocean_spectrum: 'JONSWAP',
      ft_ocean_loop_period_sec: String(loopPeriodSeconds),
      ft_ocean_spatial_size_m: String(spatialSizeMeters),
      ft_ocean_loop_closure_max_delta: String(loopClosureMaxDelta),
      ft_ocean_mip_mode: 'per_layer_independent_2d_normal_renorm',
      ...extraMetadata,
    },
  });

  const validation = validateKtx2Buffer(ktx2Buffer, { requireFtMetadata: true });
  if (!validation.valid) {
    throw new Error(`海面 KTX2 数组纹理校验失败：${validation.errors.join('; ')}`);
  }

  return {
    ktx2Buffer,
    width,
    height,
    frameCount,
    levelCount,
    astcBlockSize: normalizedBlock,
    vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_UNORM,
    encoderUsed: 'js-fallback',
    encoderVersion: 'js-fallback 0.0.1.40',
    budget,
    backend,
  };
}

/**
 * 使用本机原生 ARM astcenc 将 64 帧海面逐层独立 2D Mip 链（每级对 RG 执行 3D 法线重归一，零跨帧渗色）
 * 并发编码为真硬件 ASTC 6×6 / 8×8 UNORM 块并封装为原生 KTX2 Texture2DArray（layerCount = frameCount）。
 * @param {object} params - 打包参数。
 * @returns {Promise<object | null>} 成功返回真硬件 ASTC 数组 KTX2 结果，失败返回 null 透明降级纯 JS。
 */
export async function packOceanFramesToNativeAstcKtx2Array({
  frames,
  width,
  height,
  astcBlockSize = '8x8',
  astcencPath,
  astcencVersion = 'astcenc',
  backend = 'blender-jonswap',
  loopPeriodSeconds = 8,
  spatialSizeMeters = 50,
  loopClosureMaxDelta = 0,
  maxLevels = null,
  extraMetadata = {},
}) {
  if (!astcencPath || !Array.isArray(frames) || frames.length < 1) {
    return null;
  }
  const frameCount = frames.length;
  const normalizedBlock = ['4x4', '6x6', '8x8'].includes(astcBlockSize) ? astcBlockSize : '8x8';
  const vkFormat = normalizedBlock === '8x8'
    ? KTX2_VK_FORMATS.VK_FORMAT_ASTC_8x8_UNORM_BLOCK
    : (normalizedBlock === '6x6'
      ? KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_UNORM_BLOCK
      : KTX2_VK_FORMATS.VK_FORMAT_ASTC_4x4_UNORM_BLOCK);

  const fullLevelCount = computeFullMipLevelCount(width, height);
  const levelCount = maxLevels ? Math.max(1, Math.min(fullLevelCount, maxLevels)) : fullLevelCount;

  // 先生成全部逐层独立 2D Mip（保证 RG 3D 法线重归一且绝不跨帧混叠）
  const rawLevels = Array.from({ length: levelCount }, (_, lv) => ({
    width: Math.max(1, width >> lv),
    height: Math.max(1, height >> lv),
    layers: new Array(frameCount),
  }));
  for (let layerIndex = 0; layerIndex < frameCount; layerIndex += 1) {
    let curRgba = frames[layerIndex];
    let curW = width;
    let curH = height;
    rawLevels[0].layers[layerIndex] = curRgba;
    for (let lv = 1; lv < levelCount; lv += 1) {
      const next = downsampleOceanSingleLayer(curRgba, curW, curH);
      curRgba = next.rgba;
      curW = next.width;
      curH = next.height;
      rawLevels[lv].layers[layerIndex] = curRgba;
    }
  }

  const encodedLevels = Array.from({ length: levelCount }, () => ({ layers: new Array(frameCount) }));
  const tasks = [];
  for (let lv = 0; lv < levelCount; lv += 1) {
    for (let layerIndex = 0; layerIndex < frameCount; layerIndex += 1) {
      tasks.push({ lv, layerIndex, w: rawLevels[lv].width, h: rawLevels[lv].height });
    }
  }

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ft-ocean-astc-'));
  try {
    const concurrency = Math.max(2, Math.min(8, os.cpus()?.length || 4));
    let cursor = 0;
    let failed = false;

    const worker = async () => {
      while (!failed) {
        const current = cursor;
        cursor += 1;
        if (current >= tasks.length) break;
        const job = tasks[current];
        const pngPath = path.join(tempDir, `m${job.lv}_l${job.layerIndex}.png`);
        const astcPath = path.join(tempDir, `m${job.lv}_l${job.layerIndex}.astc`);
        try {
          await writeFile(pngPath, encodePngBuffer(rawLevels[job.lv].layers[job.layerIndex], job.w, job.h));
          await execFileAsync(astcencPath, ['-cl', pngPath, astcPath, normalizedBlock, '-medium', '-silent'], {
            windowsHide: true,
            timeout: 30000,
          });
          const rawAstc = await readFile(astcPath);
          if (rawAstc.byteLength <= ASTC_HEADER_BYTES) {
            failed = true;
            break;
          }
          for (let i = 0; i < ASTC_FILE_MAGIC.length; i += 1) {
            if (rawAstc[i] !== ASTC_FILE_MAGIC[i]) {
              failed = true;
              break;
            }
          }
          if (failed) break;
          const payload = new Uint8Array(
            rawAstc.buffer,
            rawAstc.byteOffset + ASTC_HEADER_BYTES,
            rawAstc.byteLength - ASTC_HEADER_BYTES
          ).slice();
          const expectedBytes = calculateCompressedBlockLevelBytes(job.w, job.h, vkFormat);
          if (expectedBytes > 0 && payload.byteLength !== expectedBytes) {
            failed = true;
            break;
          }
          encodedLevels[job.lv].layers[job.layerIndex] = payload;
        } catch {
          failed = true;
          break;
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (failed) return null;

    const budget = estimateGpuMemoryBudget(width, height, levelCount, {
      profile: 'uastc',
      channelLayout: OCEAN_CHANNEL_LAYOUT,
      layerCount: frameCount,
    });

    const ktx2Buffer = encodeKtx2Container({
      pixelWidth: width,
      pixelHeight: height,
      layerCount: frameCount,
      levels: encodedLevels,
      vkFormat,
      typeSize: 1,
      supercompressionScheme: KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
      profile: 'uastc',
      channelLayout: OCEAN_CHANNEL_LAYOUT,
      colorSpace: OCEAN_COLOR_SPACE,
      extraMetadata: {
        ft_backend: backend,
        ft_encoder_used: 'astcenc',
        ft_encoder_version: astcencVersion,
        ft_texture_type: 'ocean_sequence',
        ft_astc_block_size: normalizedBlock,
        ft_desktop_target: 'bc7-rgba',
        ft_mobile_target: `astc-${normalizedBlock}-rgba`,
        ft_ocean_spectrum: 'JONSWAP',
        ft_ocean_loop_period_sec: String(loopPeriodSeconds),
        ft_ocean_spatial_size_m: String(spatialSizeMeters),
        ft_ocean_loop_closure_max_delta: String(loopClosureMaxDelta),
        ft_ocean_mip_mode: 'per_layer_independent_2d_normal_renorm',
        ...extraMetadata,
      },
    });

    const validation = validateKtx2Buffer(ktx2Buffer, { requireFtMetadata: true });
    if (!validation.valid) {
      return null;
    }

    return {
      ktx2Buffer,
      width,
      height,
      frameCount,
      levelCount,
      astcBlockSize: normalizedBlock,
      vkFormat,
      encoderUsed: 'astcenc',
      encoderVersion: astcencVersion,
      budget,
      backend,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
