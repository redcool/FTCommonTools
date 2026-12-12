// OceanSequenceBaker.js — 64 帧无缝循环海面（JONSWAP 谱）离线烘焙与 KTX2 Texture2DArray（layerCount=64）打包模块。
// 隶属 FTCommonTools/ktx2-pipeline/（继承 OFFLINE_ONLY_MODULE_NAMES 隔离，严禁任何运行期导入）。
// 双后端架构：
//   1. 主路径：无头 Blender 5.2+ CLI（Ocean Modifier + JONSWAP 谱 + 两相时间无缝闭环）；
//   2. 确定性回退：零外部依赖纯 JS 周期 JONSWAP 频谱合成器（离散化角频率 ω_k * T = 2π * n_k，数学保证 frame[64] === frame[0]）。
// 通道契约（ft_channel_layout = 'ocean_array_rgba_linear', ft_color_space = 'linear'）：
//   R = tangent normal X（[-1, 1] -> [0, 255]）
//   G = tangent normal Y（[-1, 1] -> [0, 255]）
//   B = normalized wave height（[0, 1] -> [0, 255]）
//   A = Jacobian / wave crest foam（[0, 1] -> [0, 255]）
// Mip 规范：逐层独立 2D 降采样至 1×1（绝不跨帧混合），且每级对 RG 执行 3D 切线法线重建与单位重归一化。

import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  parseKtx2Container,
  validateKtx2Buffer,
} from './Ktx2ContainerCodec.js';
import {
  computeFullMipLevelCount,
  decodeNormalByteToComponent,
  encodeNormalComponentToByte,
  normalizeTangentNormalVector,
  reconstructNormalZ,
} from './NormalMapXyEncoder.js';
import { detectExternalKtx2Tools, encodePngBuffer } from './Ktx2TexturePacker.js';

const execFileAsync = promisify(execFile);
const ASTC_HEADER_BYTES = 16;
const ASTC_FILE_MAGIC = new Uint8Array([0x13, 0xab, 0xa1, 0x5c]);

export const OCEAN_DEFAULT_FRAME_COUNT = 64;
export const OCEAN_CHANNEL_LAYOUT = 'ocean_array_rgba_linear';
export const OCEAN_COLOR_SPACE = 'linear';

export const OCEAN_PRESET_TIERS = Object.freeze({
  mobile: Object.freeze({
    id: 'ocean_jonswap_64f_128_astc8x8',
    tier: 'mobile',
    fileName: 'ocean_jonswap_64f_128_astc8x8.ktx2',
    width: 128,
    height: 128,
    frameCount: 64,
    astcBlockSize: '8x8',
    desktopTarget: 'bc7-rgba',
    mobileTarget: 'astc-8x8-rgba',
  }),
  pc: Object.freeze({
    id: 'ocean_jonswap_64f_256_astc6x6',
    tier: 'pc',
    fileName: 'ocean_jonswap_64f_256_astc6x6.ktx2',
    width: 256,
    height: 256,
    frameCount: 64,
    astcBlockSize: '6x6',
    desktopTarget: 'bc7-rgba',
    mobileTarget: 'astc-6x6-rgba',
  }),
});

const GRAVITY = 9.81;
const TWO_PI = Math.PI * 2;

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
 * 确定性伪随机数生成器（Mulberry32），确保纯 JS JONSWAP 波列可复现。
 * @param {number} seed - 整数种子。
 * @returns {() => number} 返回 [0, 1) 浮点随机数函数。
 */
function createDeterministicRng(seed) {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 计算 JONSWAP 频谱能量密度权重 S(ω)。
 * @param {number} omega - 角频率（rad/s）。
 * @param {number} peakOmega - 谱峰角频率 ω_p。
 * @param {number} gamma - 峰升高因子（标准 JONSWAP 为 3.3）。
 * @returns {number} 相对谱能量权重。
 */
function evaluateJonswapWeight(omega, peakOmega, gamma = 3.3) {
  if (omega <= 1e-4) return 0;
  const alpha = 0.0081;
  const ratio = peakOmega / omega;
  const pmSpectrum = (alpha * GRAVITY * GRAVITY / (omega ** 5)) * Math.exp(-1.25 * (ratio ** 4));
  const sigma = omega <= peakOmega ? 0.07 : 0.09;
  const exponent = -((omega - peakOmega) ** 2) / (2 * sigma * sigma * peakOmega * peakOmega);
  const peakEnhancement = gamma ** Math.exp(exponent);
  return pmSpectrum * peakEnhancement;
}

/**
 * 生成一组空间与时间严格双周期的 JONSWAP 离散波列：
 *   - 空间波数 k = (2π * m / L, 2π * n / L)，严格保证四边无缝平铺；
 *   - 时间角频率 ω_q = (2π / T) * max(1, round(sqrt(g * |k|) * T / 2π))，严格保证 t = T 时相位回到 t = 0（frame[N] === frame[0]）。
 * @param {object} [options] - 海况参数。
 * @returns {Array<{ kx: number, ky: number, omega: number, amplitude: number, steepness: number, phase: number, dirX: number, dirY: number }>} 离散波列。
 */
export function buildPeriodicJonswapWaveComponents(options = {}) {
  const spatialSize = options.spatialSizeMeters ?? 50;
  const loopPeriod = options.loopPeriodSeconds ?? 8;
  const windVelocity = options.windVelocity ?? 14;
  const waveScale = options.waveScale ?? 1.25;
  const choppiness = options.choppiness ?? 1.15;
  const seed = options.seed ?? 7;
  const rng = createDeterministicRng(seed);

  const peakOmega = 0.855 * GRAVITY / Math.max(3, windVelocity);
  const baseOmega = TWO_PI / loopPeriod;
  const windAngle = 0.42; // 略带斜向主风向（弧度），增强视差层次
  const windDirX = Math.cos(windAngle);
  const windDirY = Math.sin(windAngle);

  // 精选跨尺度整数波数对 (m, n)，兼顾大涌浪与中高频碎浪，同时保持纯 JS 计算高速与确定性
  const harmonicPairs = [
    [1, 0], [0, 1], [1, 1], [-1, 1],
    [2, 0], [2, 1], [1, 2], [-1, 2], [-2, 1],
    [3, 1], [2, 2], [-2, 2], [3, -1], [1, 3],
    [4, 1], [3, 2], [-3, 2], [2, 3], [4, -2],
    [5, 2], [3, 4], [-4, 3], [5, -1], [1, 5],
    [6, 2], [4, 5], [-5, 4], [7, 3],
  ];

  const rawComponents = [];
  let totalEnergy = 0;

  for (const [m, n] of harmonicPairs) {
    const kx = (TWO_PI * m) / spatialSize;
    const ky = (TWO_PI * n) / spatialSize;
    const kLen = Math.hypot(kx, ky);
    const dirX = kx / kLen;
    const dirY = ky / kLen;

    const deepWaterOmega = Math.sqrt(GRAVITY * kLen);
    const harmonicCount = Math.max(1, Math.round(deepWaterOmega / baseOmega));
    const quantizedOmega = harmonicCount * baseOmega;

    // 方向展宽（Hasselmann 风格主风向偏置 + 少量交叉涌浪）
    const alignment = Math.max(0.18, (dirX * windDirX + dirY * windDirY) * 0.5 + 0.5);
    const jonswap = evaluateJonswapWeight(quantizedOmega, peakOmega, 3.3);
    const spectralEnergy = jonswap * (alignment ** 2) * (0.75 + 0.5 * rng());
    totalEnergy += spectralEnergy;

    rawComponents.push({
      kx,
      ky,
      kLen,
      dirX,
      dirY,
      omega: quantizedOmega,
      spectralEnergy,
      phase: rng() * TWO_PI,
    });
  }

  const amplitudeNorm = totalEnergy > 1e-12 ? (0.45 * waveScale) / Math.sqrt(totalEnergy) : 0.05;
  return rawComponents.map((comp) => {
    const amplitude = Math.sqrt(comp.spectralEnergy) * amplitudeNorm;
    const steepness = Math.min(0.65, choppiness * amplitude * comp.kLen);
    return {
      kx: comp.kx,
      ky: comp.ky,
      omega: comp.omega,
      amplitude,
      steepness,
      phase: comp.phase,
      dirX: comp.dirX,
      dirY: comp.dirY,
    };
  });
}

/**
 * 使用纯 JS 周期 JONSWAP 频谱在给定时刻 t 合成单帧海面原始场（高度、梯度、Jacobian 泡沫）。
 * @param {number} width - 纹理宽度。
 * @param {number} height - 纹理高度。
 * @param {number} timeSeconds - 当前采样时刻（秒）。
 * @param {number} spatialSize - 空间平铺周期（米）。
 * @param {Array<object>} waveComponents - 周期 JONSWAP 离散波列。
 * @returns {{ heights: Float32Array, dhDx: Float32Array, dhDy: Float32Array, foam: Float32Array, minHeight: number, maxHeight: number }} 物理场数据。
 */
function synthesizeJonswapFrameFields(width, height, timeSeconds, spatialSize, waveComponents) {
  const pixelCount = width * height;
  const heights = new Float32Array(pixelCount);
  const dhDx = new Float32Array(pixelCount);
  const dhDy = new Float32Array(pixelCount);
  const jxx = new Float32Array(pixelCount);
  const jyy = new Float32Array(pixelCount);
  const jxy = new Float32Array(pixelCount);
  jxx.fill(1);
  jyy.fill(1);

  const stepX = spatialSize / width;
  const stepY = spatialSize / height;

  // 预计算每个波列的逐行/逐列复相位（利用 e^{i(kx*x + ky*y + phi - w*t)} 可分离性，比逐像素 trig 快 ~10×）
  const cosX = new Float32Array(width);
  const sinX = new Float32Array(width);
  const cosY = new Float32Array(height);
  const sinY = new Float32Array(height);

  for (let c = 0; c < waveComponents.length; c += 1) {
    const wave = waveComponents[c];
    const basePhase = wave.phase - wave.omega * timeSeconds;
    const amp = wave.amplitude;
    const ampKx = amp * wave.kx;
    const ampKy = amp * wave.ky;
    const steep = wave.steepness;
    const sXX = steep * wave.dirX * wave.dirX;
    const sYY = steep * wave.dirY * wave.dirY;
    const sXY = steep * wave.dirX * wave.dirY;

    for (let x = 0; x < width; x += 1) {
      const angleX = wave.kx * x * stepX + basePhase;
      cosX[x] = Math.cos(angleX);
      sinX[x] = Math.sin(angleX);
    }
    for (let y = 0; y < height; y += 1) {
      const angleY = wave.ky * y * stepY;
      cosY[y] = Math.cos(angleY);
      sinY[y] = Math.sin(angleY);
    }

    for (let y = 0; y < height; y += 1) {
      const cy = cosY[y];
      const sy = sinY[y];
      const rowOffset = y * width;
      for (let x = 0; x < width; x += 1) {
        const cx = cosX[x];
        const sx = sinX[x];
        const cosTotal = cx * cy - sx * sy;
        const sinTotal = sx * cy + cx * sy;
        const idx = rowOffset + x;

        heights[idx] += amp * cosTotal;
        dhDx[idx] -= ampKx * sinTotal;
        dhDy[idx] -= ampKy * sinTotal;

        // Gerstner/Choppy 水平偏移导数贡献至 Jacobian 矩阵
        jxx[idx] -= sXX * cosTotal;
        jyy[idx] -= sYY * cosTotal;
        jxy[idx] -= sXY * cosTotal;
      }
    }
  }

  let minHeight = Infinity;
  let maxHeight = -Infinity;
  const foam = new Float32Array(pixelCount);
  for (let i = 0; i < pixelCount; i += 1) {
    const h = heights[i];
    if (h < minHeight) minHeight = h;
    if (h > maxHeight) maxHeight = h;
    const jacobianDet = jxx[i] * jyy[i] - jxy[i] * jxy[i];
    foam[i] = Math.min(1, Math.max(0, (0.85 - jacobianDet) * 1.45));
  }

  return { heights, dhDx, dhDy, foam, minHeight, maxHeight };
}

/**
 * 使用确定性纯 JS 周期 JONSWAP 频谱生成 frameCount 帧（默认 64 帧）无缝循环海面 RGBA8 帧序列。
 * 保证：
 *   - 空间四边无缝平铺；
 *   - 时间闭环：采样 t = loopPeriod 得到的第 64 帧与第 0 帧逐像素完全一致（closureMaxDelta === 0）。
 * @param {object} [options] - 生成参数。
 * @returns {{
 *   frames: Uint8Array[],
 *   width: number,
 *   height: number,
 *   frameCount: number,
 *   backend: 'js-jonswap',
 *   heightRangeMeters: [number, number],
 *   loopClosureMaxDelta: number
 * }} 帧序列与物理闭环校验结果。
 */
export function synthesizeJonswapOceanFrames(options = {}) {
  const width = options.width ?? 128;
  const height = options.height ?? 128;
  const frameCount = options.frameCount ?? OCEAN_DEFAULT_FRAME_COUNT;
  const loopPeriod = options.loopPeriodSeconds ?? 8;
  const spatialSize = options.spatialSizeMeters ?? 50;

  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`海面纹理尺寸非法：${width}x${height}`);
  }
  if (!Number.isInteger(frameCount) || frameCount < 1) {
    throw new Error(`海面帧数 frameCount 非法：${frameCount}`);
  }

  const waveComponents = buildPeriodicJonswapWaveComponents({
    spatialSizeMeters: spatialSize,
    loopPeriodSeconds: loopPeriod,
    windVelocity: options.windVelocity ?? 14,
    waveScale: options.waveScale ?? 1.25,
    choppiness: options.choppiness ?? 1.15,
    seed: options.seed ?? 7,
  });

  const fieldsList = new Array(frameCount);
  let globalMinH = Infinity;
  let globalMaxH = -Infinity;

  for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
    const timeSeconds = (frameIndex / frameCount) * loopPeriod;
    const fields = synthesizeJonswapFrameFields(width, height, timeSeconds, spatialSize, waveComponents);
    if (fields.minHeight < globalMinH) globalMinH = fields.minHeight;
    if (fields.maxHeight > globalMaxH) globalMaxH = fields.maxHeight;
    fieldsList[frameIndex] = fields;
  }

  const heightSpan = Math.max(1e-5, globalMaxH - globalMinH);
  const packFieldToRgba = (fields) => {
    const pixelCount = width * height;
    const rgba = new Uint8Array(pixelCount * 4);
    for (let i = 0; i < pixelCount; i += 1) {
      const [nx, ny] = normalizeTangentNormalVector(-fields.dhDx[i], -fields.dhDy[i], 1);
      const normHeight = Math.min(1, Math.max(0, (fields.heights[i] - globalMinH) / heightSpan));
      const crestBoost = Math.min(1, Math.max(0, (normHeight - 0.68) * 1.6)) * 0.35;
      const foamVal = Math.min(1, Math.max(0, fields.foam[i] * 0.85 + crestBoost));
      const offset = i * 4;
      rgba[offset] = encodeNormalComponentToByte(nx);
      rgba[offset + 1] = encodeNormalComponentToByte(ny);
      rgba[offset + 2] = Math.round(normHeight * 255);
      rgba[offset + 3] = Math.round(foamVal * 255);
    }
    return rgba;
  };

  const frames = fieldsList.map(packFieldToRgba);

  // 严格数学验证 t = loopPeriod（即理论第 frameCount 帧）与 frame[0] 的逐字节闭环误差
  const closureFields = synthesizeJonswapFrameFields(width, height, loopPeriod, spatialSize, waveComponents);
  const closureFrame = packFieldToRgba(closureFields);
  let loopClosureMaxDelta = 0;
  for (let i = 0; i < closureFrame.byteLength; i += 1) {
    const delta = Math.abs(closureFrame[i] - frames[0][i]);
    if (delta > loopClosureMaxDelta) {
      loopClosureMaxDelta = delta;
    }
  }

  return {
    frames,
    width,
    height,
    frameCount,
    backend: 'js-jonswap',
    heightRangeMeters: [Number(globalMinH.toFixed(5)), Number(globalMaxH.toFixed(5))],
    loopClosureMaxDelta,
  };
}

/**
 * 通过无头 Blender 5.2+ CLI 运行 blender_ocean_baker.py 烘焙 64 帧海面原始帧序列。
 * @param {object} options - 烘焙配置。
 * @returns {Promise<object | null>} 成功返回帧序列与元数据；若 Blender 不可用或执行失败则返回 null 触发回退。
 */
async function tryBakeOceanViaBlender(options) {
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
 * 对单帧海面 RGBA8（RG=normalXY, B=height, A=foam）执行 2×2 降采样：
 *   - RG 经 3D 向量重建 -> 2×2 均值 -> 单位重归一化；
 *   - B（高度）与 A（泡沫）独立做 2×2 线性均值。
 * 严格在单帧内部完成，绝不跨帧混合。
 * @param {Uint8Array} previousRgba - 上一级海面帧像素。
 * @param {number} previousWidth - 上一级宽度。
 * @param {number} previousHeight - 上一级高度。
 * @returns {{ width: number, height: number, rgba: Uint8Array }} 下一级 Mip。
 */
function downsampleOceanSingleLayer(previousRgba, previousWidth, previousHeight) {
  const nextWidth = Math.max(1, previousWidth >> 1);
  const nextHeight = Math.max(1, previousHeight >> 1);
  const nextRgba = new Uint8Array(nextWidth * nextHeight * 4);

  for (let y = 0; y < nextHeight; y += 1) {
    const sy0 = Math.min(previousHeight - 1, y * 2);
    const sy1 = Math.min(previousHeight - 1, y * 2 + 1);
    for (let x = 0; x < nextWidth; x += 1) {
      const sx0 = Math.min(previousWidth - 1, x * 2);
      const sx1 = Math.min(previousWidth - 1, x * 2 + 1);
      const offsets = [
        (sy0 * previousWidth + sx0) * 4,
        (sy0 * previousWidth + sx1) * 4,
        (sy1 * previousWidth + sx0) * 4,
        (sy1 * previousWidth + sx1) * 4,
      ];

      let sumX = 0;
      let sumY = 0;
      let sumZ = 0;
      let sumH = 0;
      let sumF = 0;
      for (let i = 0; i < 4; i += 1) {
        const off = offsets[i];
        const nx = decodeNormalByteToComponent(previousRgba[off]);
        const ny = decodeNormalByteToComponent(previousRgba[off + 1]);
        const nz = reconstructNormalZ(nx, ny);
        sumX += nx;
        sumY += ny;
        sumZ += nz;
        sumH += previousRgba[off + 2];
        sumF += previousRgba[off + 3];
      }

      const [unitX, unitY] = normalizeTangentNormalVector(sumX, sumY, sumZ);
      const dstOffset = (y * nextWidth + x) * 4;
      nextRgba[dstOffset] = encodeNormalComponentToByte(unitX);
      nextRgba[dstOffset + 1] = encodeNormalComponentToByte(unitY);
      nextRgba[dstOffset + 2] = Math.round(sumH * 0.25);
      nextRgba[dstOffset + 3] = Math.round(sumF * 0.25);
    }
  }

  return { width: nextWidth, height: nextHeight, rgba: nextRgba };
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
 * @returns {{
 *   ktx2Buffer: Uint8Array,
 *   width: number,
 *   height: number,
 *   frameCount: number,
 *   levelCount: number,
 *   astcBlockSize: string,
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
    encoderVersion: 'js-fallback 0.0.1.35',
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
      encoderVersion: rec.encoderVersion || 'js-fallback 0.0.1.35',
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
    version: '0.0.1.35',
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
