#!/usr/bin/env node
// generate-vfx-textures.mjs — Phase J-1 PowerVFX 废土 4 套噪点/序列图程序化生成与原生 toktx/astcenc 离线 KTX2 压缩 CLI。
// 隶属 FTCommonTools/ktx2-pipeline/（零第三方 npm 依赖、零跨模块 import、零硬编码盘符、受 OFFLINE_ONLY_MODULE_NAMES 隔离）。
// 产出 4 套废土 PowerVFX 专用 KTX2：
//   1. vfx_dissolve_rust_noise_256.ktx2 — 256×256 无缝 Perlin-Worley 废土锈蚀消融噪点（linear, astcenc 6×6 UNORM）
//   2. vfx_smoke_flipbook_4x4_512.ktx2  — 512×512 4×4=16 帧炮口硝烟/废土尘爆 Flipbook（srgb, toktx UASTC+ZSTD）
//   3. vfx_spark_radial_mask_128.ktx2   — 128×128 软核径向高光与 0 伤冷铁跳弹（VFX-DEFLECT-0）柔边遮罩（srgb, astcenc 4×4 SRGB）
//   4. vfx_scan_hex_ring_256.ktx2       — 256×256 奥森扫描（BoxScan）战术六边形脉冲/波纹遮罩（srgb, toktx UASTC+ZSTD）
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

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function smoothstep(edge0, edge1, x) {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

/**
 * 确定性 2D 整数格点哈希（支持周期取模，保证四边严格无缝平铺）。
 */
function hashPeriodic2D(ix, iy, periodX, periodY, seed) {
  const px = ((ix % periodX) + periodX) % periodX;
  const py = ((iy % periodY) + periodY) % periodY;
  let n = Math.imul(px, 374761393) + Math.imul(py, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

/**
 * 周期无缝 2D 平滑值噪声（类 Perlin 插值）。
 */
function periodicValueNoise(u, v, freqX, freqY, seed) {
  const fx = u * freqX;
  const fy = v * freqY;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);

  const v00 = hashPeriodic2D(x0, y0, freqX, freqY, seed);
  const v10 = hashPeriodic2D(x0 + 1, y0, freqX, freqY, seed);
  const v01 = hashPeriodic2D(x0, y0 + 1, freqX, freqY, seed);
  const v11 = hashPeriodic2D(x0 + 1, y0 + 1, freqX, freqY, seed);
  return lerp(lerp(v00, v10, sx), lerp(v01, v11, sx), sy);
}

/**
 * 多倍频周期 FBM（严格四边无缝）。
 */
function periodicFbm(u, v, baseFreq, octaves, seed) {
  let sum = 0;
  let amp = 0.5;
  let ampSum = 0;
  let freq = baseFreq;
  for (let oct = 0; oct < octaves; oct += 1) {
    sum += periodicValueNoise(u, v, freq, freq, seed + oct * 31) * amp;
    ampSum += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return ampSum > 0 ? sum / ampSum : 0;
}

/**
 * 周期无缝 2D Worley 细胞噪声（返回最近特征点归一化距离 [0, 1]）。
 */
function periodicWorley(u, v, cellFreq, seed) {
  const fx = u * cellFreq;
  const fy = v * cellFreq;
  const cx = Math.floor(fx);
  const cy = Math.floor(fy);
  let minDistSq = 999;

  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const gx = cx + dx;
      const gy = cy + dy;
      const jx = hashPeriodic2D(gx, gy, cellFreq, cellFreq, seed + 17);
      const jy = hashPeriodic2D(gx, gy, cellFreq, cellFreq, seed + 53);
      const px = gx + jx;
      const py = gy + jy;
      const diffX = fx - px;
      const diffY = fy - py;
      const distSq = diffX * diffX + diffY * diffY;
      if (distSq < minDistSq) {
        minDistSq = distSq;
      }
    }
  }
  return clamp01(Math.sqrt(minDistSq));
}

/**
 * 1. 生成 256×256 无缝 Perlin-Worley 废土锈蚀消融噪点 RGBA8：
 *    - R = 主消融阈值图（Perlin FBM + 反转 Worley 蚀孔，经全量程拉伸覆盖 [0..255]）
 *    - G = 高频铁锈剥落/焦黑边缘微粒 Worley 噪点
 *    - B = 中频燃烧边缘扭曲遮罩
 *    - A = 255
 */
export function generateDissolveRustNoiseRgba(size = 256) {
  const pixelCount = size * size;
  const rRaw = new Float32Array(pixelCount);
  const gRaw = new Float32Array(pixelCount);
  const bRaw = new Float32Array(pixelCount);

  let minR = Infinity;
  let maxR = -Infinity;
  let minG = Infinity;
  let maxG = -Infinity;
  let minB = Infinity;
  let maxB = -Infinity;

  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const idx = y * size + x;

      const fbm = periodicFbm(u, v, 4, 5, 101);
      const worleyMacro = 1.0 - periodicWorley(u, v, 6, 203);
      const worleyFine = 1.0 - periodicWorley(u, v, 14, 307);
      const warp = periodicFbm(u + 0.19, v + 0.37, 6, 4, 409);

      const primary = fbm * 0.62 + worleyMacro * 0.28 + worleyFine * 0.10;
      const rustPit = worleyFine * 0.65 + periodicFbm(u, v, 12, 3, 503) * 0.35;

      rRaw[idx] = primary;
      gRaw[idx] = rustPit;
      bRaw[idx] = warp;
      if (primary < minR) minR = primary;
      if (primary > maxR) maxR = primary;
      if (rustPit < minG) minG = rustPit;
      if (rustPit > maxG) maxG = rustPit;
      if (warp < minB) minB = warp;
      if (warp > maxB) maxB = warp;
    }
  }

  const rgba = new Uint8Array(pixelCount * 4);
  const spanR = Math.max(1e-5, maxR - minR);
  const spanG = Math.max(1e-5, maxG - minG);
  const spanB = Math.max(1e-5, maxB - minB);

  for (let i = 0; i < pixelCount; i += 1) {
    const off = i * 4;
    rgba[off] = Math.round(clamp01((rRaw[i] - minR) / spanR) * 255);
    rgba[off + 1] = Math.round(clamp01((gRaw[i] - minG) / spanG) * 255);
    rgba[off + 2] = Math.round(clamp01((bRaw[i] - minB) / spanB) * 255);
    rgba[off + 3] = 255;
  }

  return { width: size, height: size, rgba };
}

/**
 * 2. 生成 512×512（4×4 = 16 帧）炮口硝烟/废土尘爆 Flipbook 序列 RGBA8：
 *    - 每格 128×128，四周严格留安全黑边（r >= 0.88 处 alpha === 0）防双线性采样与 Mip 跨格串色；
 *    - 第 0~3 帧为致密爆心硝烟，第 4~10 帧为翻涌扩散尘云（带上方微暖受光与下方冷灰自阴影），第 11~15 帧自然侵蚀消散。
 */
export function generateSmokeFlipbook4x4Rgba(size = 512) {
  const cols = 4;
  const rows = 4;
  const cellSize = size / cols;
  const rgba = new Uint8Array(size * size * 4);

  for (let frame = 0; frame < cols * rows; frame += 1) {
    const col = frame % cols;
    const row = Math.floor(frame / cols);
    const life = frame / (cols * rows - 1); // 0 -> 1

    // 生命周期半径扩展与中心渐散
    const radiusScale = lerp(0.46, 0.84, Math.pow(life, 0.65));
    const overallOpacity = (1.0 - smoothstep(0.62, 1.0, life)) * smoothstep(0.0, 0.08, life + 0.05);
    const dissolveCut = smoothstep(0.42, 0.98, life) * 0.56;
    const swirlAngle = life * 0.85;
    const cosA = Math.cos(swirlAngle);
    const sinA = Math.sin(swirlAngle);

    for (let cy = 0; cy < cellSize; cy += 1) {
      const ny = ((cy + 0.5) / cellSize) * 2 - 1;
      for (let cx = 0; cx < cellSize; cx += 1) {
        const nx = ((cx + 0.5) / cellSize) * 2 - 1;
        const dist = Math.hypot(nx, ny);

        // 严守单格安全边界：外沿归零杜绝跨格渗色
        const borderGuard = 1.0 - smoothstep(0.76, 0.92, dist);
        const rx = nx * cosA - ny * sinA;
        const ry = nx * sinA + ny * cosA;

        const u = rx * 0.42 + 0.5 + frame * 0.073;
        const v = ry * 0.42 + 0.5 - life * 0.32;
        const cloudFbm = periodicFbm(u - Math.floor(u), v - Math.floor(v), 4, 4, 601);
        const billowWorley = 1.0 - periodicWorley(u - Math.floor(u), v - Math.floor(v), 5, 709);

        const radialCore = 1.0 - smoothstep(radiusScale * 0.25, radiusScale, dist);
        const rawDensity = radialCore * (0.48 + 0.52 * (cloudFbm * 0.65 + billowWorley * 0.35));
        const eroded = smoothstep(dissolveCut, dissolveCut + 0.36, rawDensity);
        const alpha = clamp01(eroded * borderGuard * overallOpacity * 1.18);

        // 废土低饱和尘烟双面光影：顶部微暖沙尘高光 + 底部暗灰硝烟阴影
        const topLight = clamp01(-ny * 0.45 + 0.52 + (billowWorley - 0.5) * 0.35);
        const shadeR = lerp(0.24, 0.62, topLight);
        const shadeG = lerp(0.23, 0.58, topLight);
        const shadeB = lerp(0.21, 0.52, topLight);

        const px = col * cellSize + cx;
        const py = row * cellSize + cy;
        const off = (py * size + px) * 4;
        rgba[off] = Math.round(shadeR * 255);
        rgba[off + 1] = Math.round(shadeG * 255);
        rgba[off + 2] = Math.round(shadeB * 255);
        rgba[off + 3] = Math.round(alpha * 255);
      }
    }
  }

  return { width: size, height: size, cols, rows, frameCount: cols * rows, rgba };
}

/**
 * 3. 生成 128×128 软核径向高光与 0 伤冷铁跳弹（VFX-DEFLECT-0）柔边遮罩 RGBA8：
 *    - 中心紧致高亮核 + 平滑高斯柔边 + 微弱十字冷铁星芒；
 *    - 边界 r >= 0.94 严格归零（杜绝方块粒子硬边），完全兼容 NormalBlending（VFX-DEFLECT-0 禁用强 Additive 火球）。
 */
export function generateSparkRadialMaskRgba(size = 128) {
  const rgba = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y += 1) {
    const ny = ((y + 0.5) / size) * 2 - 1;
    for (let x = 0; x < size; x += 1) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const r = Math.hypot(nx, ny);
      const edgeMask = 1.0 - smoothstep(0.78, 0.94, r);

      // 紧致高斯内核 + 柔和二次衰减晕圈 + 轻微冷铁火花星芒
      const hotCore = Math.exp(-r * r * 14.0);
      const softHalo = Math.exp(-r * r * 3.6) * 0.62;
      const axisFlareX = Math.exp(-Math.abs(ny) * 14.0) * Math.exp(-r * r * 5.0) * 0.24;
      const axisFlareY = Math.exp(-Math.abs(nx) * 14.0) * Math.exp(-r * r * 5.0) * 0.24;

      const intensity = clamp01((hotCore + softHalo + axisFlareX + axisFlareY) * edgeMask);
      const alpha = clamp01(Math.pow(intensity, 0.85));

      // 中心偏亮白、外圈略带微暖冷铁金白（低饱和便于着色器自由染色）
      const rCol = clamp01(lerp(0.86, 1.0, hotCore));
      const gCol = clamp01(lerp(0.82, 0.99, hotCore));
      const bCol = clamp01(lerp(0.74, 0.96, hotCore));

      const off = (y * size + x) * 4;
      rgba[off] = Math.round(rCol * 255);
      rgba[off + 1] = Math.round(gCol * 255);
      rgba[off + 2] = Math.round(bCol * 255);
      rgba[off + 3] = Math.round(alpha * 255);
    }
  }

  return { width: size, height: size, rgba };
}

/**
 * 计算点 (px, py) 到正六边形蜂窝网格边缘的精确无锯齿距离。
 */
function hexGridEdgeDistance(px, py) {
  const sX = 1.0;
  const sY = 1.7320508; // sqrt(3)
  const hX = 0.5;
  const hY = 0.8660254;

  const modPos = (v, m) => ((v % m) + m) % m;
  const ax = modPos(px, sX) - hX;
  const ay = modPos(py, sY) - hY;
  const bx = modPos(px - hX, sX) - hX;
  const by = modPos(py - hY, sY) - hY;

  const gx = (ax * ax + ay * ay) < (bx * bx + by * by) ? ax : bx;
  const gy = (ax * ax + ay * ay) < (bx * bx + by * by) ? ay : by;

  const absX = Math.abs(gx);
  const absY = Math.abs(gy);
  const edgeDist = Math.max(absX * 0.8660254 + absY * 0.5, absY);
  return 0.5 - edgeDist; // 0 = 在六边形边线上，>0 = 向格心内部
}

/**
 * 4. 生成 256×256 奥森扫描（BoxScan）战术六边形脉冲/扫描波纹遮罩 RGBA8：
 *    - R = 六边形蜂窝锐利抗锯齿格网遮罩
 *    - G = 同心脉冲扫描主环与次环波纹
 *    - B = 战术综合亮度（格网 + 脉冲环 + 方位刻度）
 *    - A = 平滑径向包络（r >= 0.96 严格归零，零方块边缘）
 */
export function generateScanHexRingRgba(size = 256) {
  const rgba = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y += 1) {
    const ny = ((y + 0.5) / size) * 2 - 1;
    for (let x = 0; x < size; x += 1) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const r = Math.hypot(nx, ny);
      const angle = Math.atan2(ny, nx);

      const outerFade = 1.0 - smoothstep(0.84, 0.96, r);
      const hexDist = hexGridEdgeDistance(nx * 6.5, ny * 6.5);
      const hexLine = 1.0 - smoothstep(0.018, 0.055, Math.abs(hexDist));

      // 主脉冲外环（r=0.78）+ 中层战术环（r=0.52）+ 内核定位环（r=0.26）
      const mainRing = Math.exp(-Math.pow((r - 0.78) / 0.048, 2));
      const midRing = Math.exp(-Math.pow((r - 0.52) / 0.026, 2)) * 0.65;
      const innerRing = Math.exp(-Math.pow((r - 0.26) / 0.020, 2)) * 0.45;
      const pulseWave = clamp01(mainRing + midRing + innerRing);

      // 12 等分战术罗盘短刻度
      const sectorPhase = Math.abs(Math.sin(angle * 6.0));
      const tickMask = smoothstep(0.965, 0.995, sectorPhase)
        * smoothstep(0.64, 0.68, r)
        * (1.0 - smoothstep(0.82, 0.86, r));

      const hexMasked = clamp01(hexLine * (0.22 + 0.78 * mainRing + 0.35 * midRing) * outerFade);
      const ringMasked = clamp01((pulseWave + tickMask * 0.55) * outerFade);
      const combined = clamp01(Math.max(ringMasked, hexMasked * 0.85));
      const alpha = clamp01(Math.max(ringMasked * 0.95, hexMasked * 0.72) * outerFade);

      const off = (y * size + x) * 4;
      rgba[off] = Math.round(hexMasked * 255);
      rgba[off + 1] = Math.round(ringMasked * 255);
      rgba[off + 2] = Math.round(combined * 255);
      rgba[off + 3] = Math.round(alpha * 255);
    }
  }

  return { width: size, height: size, rgba };
}

/**
 * 4 套 PowerVFX 废土套件规格真源（含原生压缩策略与 --no-commercial 程序化兜底参数契约）。
 */
export const VFX_TEXTURE_SPECS = Object.freeze([
  Object.freeze({
    id: 'vfx_dissolve_rust_noise_256',
    fileName: 'vfx_dissolve_rust_noise_256.ktx2',
    width: 256,
    height: 256,
    textureType: 'orm', // linear RGBA
    profile: 'uastc',
    astcBlock: '6x6', // 优先走原生 astcenc ASTC 6×6 UNORM
    preferredNativeEncoder: 'astcenc',
    usage: '机甲/废土怪死亡锈蚀消融与残骸焦黑边沿遮罩（Seamless Perlin-Worley）',
    channels: {
      R: 'dissolve_primary_perlin_worley_linear',
      G: 'rust_pitting_worley_linear',
      B: 'char_edge_warp_fbm_linear',
      A: 'constant_one',
    },
    vfxPolicy: {
      wrapMode: 'repeat',
      blendMode: 'normal',
      dissolveGlowEnabled: true,
    },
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
    astcBlock: null, // 优先走原生 toktx BasisU UASTC+ZSTD（全端硬件转码 BC7 / ASTC 4×4）
    preferredNativeEncoder: 'toktx',
    usage: '4×4=16 帧炮口硝烟与废土尘爆 Flipbook 序列（对接 DeclarativeVfxSixCore 6 核）',
    flipbookGrid: [4, 4],
    frameCount: 16,
    channels: {
      RGB: 'wasteland_smoke_self_shaded_srgb',
      A: 'soft_eroding_cloud_alpha',
    },
    vfxPolicy: {
      wrapMode: 'clamp_to_edge',
      blendMode: 'normal',
      softParticleDepthFade: true,
    },
    proceduralFallback: {
      generator: 'flipbookSmoke4x4',
      size: 512,
      cols: 4,
      rows: 4,
      seed: 601,
    },
  }),
  Object.freeze({
    id: 'vfx_spark_radial_mask_128',
    fileName: 'vfx_spark_radial_mask_128.ktx2',
    width: 128,
    height: 128,
    textureType: 'albedo',
    profile: 'uastc',
    astcBlock: '4x4', // 优先走原生 astcenc ASTC 4×4 SRGB（精细保护柔边透明衰减）
    preferredNativeEncoder: 'astcenc',
    usage: '软核径向高光与 0 伤冷铁跳弹（VFX-DEFLECT-0）柔边火花遮罩，零方块硬边',
    channels: {
      RGB: 'soft_spark_core_srgb',
      A: 'radial_feathered_alpha_zero_border',
    },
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
    astcBlock: null, // 优先走原生 toktx BasisU UASTC+ZSTD（保持六边形格网锐利无块糊）
    preferredNativeEncoder: 'toktx',
    usage: '奥森扫描（BoxScan）战术六边形蜂窝与同心脉冲波纹遮罩',
    channels: {
      R: 'hex_honeycomb_grid_mask',
      G: 'concentric_pulse_ring_mask',
      B: 'combined_tactical_scan_luma',
      A: 'radial_envelope_zero_border',
    },
    vfxPolicy: {
      wrapMode: 'clamp_to_edge',
      blendMode: 'normal',
      boxScanCompatible: true,
    },
    proceduralFallback: {
      generator: 'tacticalHexPulseRing',
      size: 256,
      hexScale: 6.5,
      ringRadii: [0.26, 0.52, 0.78],
    },
  }),
]);

function generatePixelsForSpec(spec) {
  if (spec.id === 'vfx_dissolve_rust_noise_256') return generateDissolveRustNoiseRgba(spec.width);
  if (spec.id === 'vfx_smoke_flipbook_4x4_512') return generateSmokeFlipbook4x4Rgba(spec.width);
  if (spec.id === 'vfx_spark_radial_mask_128') return generateSparkRadialMaskRgba(spec.width);
  if (spec.id === 'vfx_scan_hex_ring_256') return generateScanHexRingRgba(spec.width);
  throw new Error(`未知 VFX 贴图规格：${spec.id}`);
}

/**
 * 批量生成并压缩 4 套废土 PowerVFX `.ktx2` 套件至输出目录，并落盘零盘符 `vfx-textures-manifest.json`。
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
      channels: rec.spec.channels,
      vfxPolicy: rec.spec.vfxPolicy,
      proceduralFallback: rec.spec.proceduralFallback,
      skipped: rec.skipped,
    };
  });

  const manifest = {
    schemaVersion: 1,
    pipeline: 'FTCommonTools/ktx2-pipeline/generate-vfx-textures',
    version: '0.0.1.33',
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
  const parsed = {
    outputDir: '',
    toolsBinDir: null,
    skipExisting: false,
    fallbackJs: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      parsed.help = true;
    } else if (token === '--output' || token === '-o') {
      parsed.outputDir = argv[++i] || '';
    } else if (token === '--tools-bin') {
      parsed.toolsBinDir = argv[++i] || null;
    } else if (token === '--skip-existing') {
      parsed.skipExisting = true;
    } else if (token === '--fallback-js') {
      parsed.fallbackJs = true;
    } else {
      throw new Error(`未识别的命令行参数：${token}`);
    }
  }
  return parsed;
}

export async function runGenerateVfxCli(argv = process.argv.slice(2)) {
  const args = parseGenerateVfxCliArgs(argv);
  if (args.help) {
    console.log('用法：node generate-vfx-textures.mjs --output <输出目录> [--skip-existing] [--fallback-js] [--tools-bin <目录>]');
    return 0;
  }
  if (!args.outputDir) {
    throw new Error('缺少必需参数 --output');
  }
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
