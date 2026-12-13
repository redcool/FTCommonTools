// JonswapOceanSpectrum.js — 纯无状态周期 JONSWAP 频谱海面合成器与单层 2D 3D法线重归一降采样核心计算单元。
// 遵循 SPEC-ENG-KISS-001 规范：零文件系统/子进程依赖、零 DOM 依赖、零反向导入调度器。
// 通道契约（ft_channel_layout = 'ocean_array_rgba_linear', ft_color_space = 'linear'）：
//   R = tangent normal X（[-1, 1] -> [0, 255]）
//   G = tangent normal Y（[-1, 1] -> [0, 255]）
//   B = normalized wave height（[0, 1] -> [0, 255]）
//   A = Jacobian / wave crest foam（[0, 1] -> [0, 255]）

import {
  decodeNormalByteToComponent,
  encodeNormalComponentToByte,
  normalizeTangentNormalVector,
  reconstructNormalZ,
} from './NormalMapXyEncoder.js';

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
 * @param {number} [gamma=3.3] - 峰升高因子（标准 JONSWAP 为 3.3）。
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
 * 对单帧海面 RGBA8（RG=normalXY, B=height, A=foam）执行 2×2 降采样：
 *   - RG 经 3D 向量重建 -> 2×2 均值 -> 单位重归一化；
 *   - B（高度）与 A（泡沫）独立做 2×2 线性均值。
 * 严格在单帧内部完成，绝不跨帧混合。
 * @param {Uint8Array} previousRgba - 上一级海面帧像素。
 * @param {number} previousWidth - 上一级宽度。
 * @param {number} previousHeight - 上一级高度。
 * @returns {{ width: number, height: number, rgba: Uint8Array }} 下一级 Mip。
 */
export function downsampleOceanSingleLayer(previousRgba, previousWidth, previousHeight) {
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
