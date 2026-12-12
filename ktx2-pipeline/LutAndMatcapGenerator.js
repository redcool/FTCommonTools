// LutAndMatcapGenerator.js — 废土双舞台 ColorGrading Strip LUT（256×16 无 Mip）与低饱和废土 MatCap（64×64）离线生成器。
// 隶属 FTCommonTools/ktx2-pipeline/（零外部依赖、零 DOM、继承 OFFLINE_ONLY_MODULE_NAMES 隔离）。
// 严格遵循废土低饱和视觉规范（严禁高饱和霓虹），全部产出封装为标准 KTX2 并通过 validateKtx2Buffer 校验。

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  KTX2_SUPERCOMPRESSION_SCHEMES,
  KTX2_VK_FORMATS,
  encodeKtx2Container,
  estimateGpuMemoryBudget,
  parseKtx2Container,
  validateKtx2Buffer,
} from './Ktx2ContainerCodec.js';
import {
  generateMipChain,
  normalizeTangentNormalVector,
} from './NormalMapXyEncoder.js';
import {
  detectExternalKtx2Tools,
  encodePngBuffer,
  packTextureFileToKtx2,
} from './Ktx2TexturePacker.js';

export const LUT_CUBE_SIZE = 16;
export const LUT_STRIP_WIDTH = 256;
export const LUT_STRIP_HEIGHT = 16;
export const MATCAP_DEFAULT_SIZE = 64;

export const LUT_PRESET_NAMES = Object.freeze([
  'neutral',
  'steelbone_morning',
  'wasteland_dusk_battle',
  'baihe_acid_mist',
]);

export const MATCAP_PRESET_NAMES = Object.freeze([
  'rust_iron',
  'dark_steel',
  'weathered_concrete',
]);

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * 确定性 2D 哈希噪声，用于 MatCap 轻微表面颗粒感（绝不引入高亮噪点）。
 * @param {number} x - X 坐标。
 * @param {number} y - Y 坐标。
 * @param {number} seed - 种子。
 * @returns {number} [-1, 1] 伪随机值。
 */
function hashNoise2D(x, y, seed) {
  const n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453123;
  return (n - Math.floor(n)) * 2 - 1;
}

/**
 * 对单个 sRGB [0,1]^3 颜色应用指定废土 ColorGrading LUT 映射。
 * 所有非 neutral 预设均控制饱和度，严守低饱和废土质感（绝不出现高饱和霓虹溢出）。
 * @param {number} r - 源 R [0, 1]。
 * @param {number} g - 源 G [0, 1]。
 * @param {number} b - 源 B [0, 1]。
 * @param {string} presetName - 预设名。
 * @returns {[number, number, number]} 映射后的 [r, g, b] ∈ [0, 1]^3。
 */
export function evaluateColorGradingLutSample(r, g, b, presetName) {
  if (presetName === 'neutral') {
    return [clamp01(r), clamp01(g), clamp01(b)];
  }

  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const shadowWeight = 1 - smoothstep(0.08, 0.52, luma);
  const highlightWeight = smoothstep(0.45, 0.96, luma);
  const midWeight = clamp01(1 - shadowWeight - highlightWeight);

  if (presetName === 'steelbone_morning') {
    // 钢骨村晨光：微暖沙尘高光、轻冷青灰暗部抬升、整体略降饱和突出干燥阳光感
    const sat = 0.86;
    let nr = lerp(luma, r, sat);
    let ng = lerp(luma, g, sat);
    let nb = lerp(luma, b, sat);
    // 轻微 S 曲线对比度
    const liftR = nr * 0.96 + 0.025 * shadowWeight + 0.055 * highlightWeight;
    const liftG = ng * 0.96 + 0.030 * shadowWeight + 0.032 * highlightWeight;
    const liftB = nb * 0.93 + 0.042 * shadowWeight - 0.015 * highlightWeight;
    return [
      clamp01(liftR + 0.015 * midWeight),
      clamp01(liftG + 0.008 * midWeight),
      clamp01(liftB - 0.006 * midWeight),
    ];
  }

  if (presetName === 'wasteland_dusk_battle') {
    // 废土黄昏战斗：琥珀锈橙高光、深褐铁锈暗部、压抑沙尘中调
    const sat = 0.82;
    let nr = lerp(luma, r, sat);
    let ng = lerp(luma, g, sat);
    let nb = lerp(luma, b, sat);
    // 略强化暗部沉降
    const contrast = (v) => clamp01((v - 0.5) * 1.12 + 0.5);
    nr = contrast(nr);
    ng = contrast(ng);
    nb = contrast(nb);
    return [
      clamp01(nr * 1.05 + 0.030 * midWeight + 0.065 * highlightWeight - 0.015 * shadowWeight),
      clamp01(ng * 0.95 + 0.005 * midWeight + 0.018 * highlightWeight - 0.020 * shadowWeight),
      clamp01(nb * 0.82 - 0.018 * midWeight - 0.030 * highlightWeight + 0.008 * shadowWeight),
    ];
  }

  if (presetName === 'baihe_acid_mist') {
    // 白河酸雾：低饱和橄榄灰青雾感中调、微苍白砂黄高光、工业冷铁暗部
    const sat = 0.72;
    let nr = lerp(luma, r, sat);
    let ng = lerp(luma, g, sat);
    let nb = lerp(luma, b, sat);
    return [
      clamp01(nr * 0.90 + 0.015 * shadowWeight + 0.025 * highlightWeight - 0.010 * midWeight),
      clamp01(ng * 0.98 + 0.030 * shadowWeight + 0.028 * midWeight + 0.020 * highlightWeight),
      clamp01(nb * 0.94 + 0.035 * shadowWeight + 0.018 * midWeight - 0.015 * highlightWeight),
    ];
  }

  throw new Error(`未知 LUT 预设名称：${presetName}`);
}

/**
 * 生成 256×16（16³ 水平展开）ColorGrading Strip LUT RGBA8 像素缓冲。
 * 布局约定：slice z = floor(x / 16) ∈ [0..15]，u = x % 16（R 通道），v = y（G 通道）。
 * @param {string} presetName - 预设名称。
 * @returns {{ width: number, height: number, cubeSize: number, rgba: Uint8Array }} LUT 像素缓冲。
 */
export function generateColorGradingLutRgba(presetName) {
  if (!LUT_PRESET_NAMES.includes(presetName)) {
    throw new Error(`非法 LUT 预设：${presetName}（支持 ${LUT_PRESET_NAMES.join(', ')}）`);
  }
  const size = LUT_CUBE_SIZE;
  const width = LUT_STRIP_WIDTH;
  const height = LUT_STRIP_HEIGHT;
  const rgba = new Uint8Array(width * height * 4);

  for (let z = 0; z < size; z += 1) {
    const bIn = z / (size - 1);
    for (let y = 0; y < size; y += 1) {
      const gIn = y / (size - 1);
      for (let x = 0; x < size; x += 1) {
        const rIn = x / (size - 1);
        const [rOut, gOut, bOut] = evaluateColorGradingLutSample(rIn, gIn, bIn, presetName);
        const stripX = z * size + x;
        const offset = (y * width + stripX) * 4;
        rgba[offset] = Math.round(rOut * 255);
        rgba[offset + 1] = Math.round(gOut * 255);
        rgba[offset + 2] = Math.round(bOut * 255);
        rgba[offset + 3] = 255;
      }
    }
  }

  return { width, height, cubeSize: size, rgba };
}

/**
 * 将单个 256×16 Strip LUT 编码为无 Mip（levelCount=1）标准 KTX2 容器。
 * 强制禁用 Mip 链，避免水平 16 切片在降采样时跨 B 切片串色。
 * @param {string} presetName - LUT 预设名。
 * @returns {{ ktx2Buffer: Uint8Array, width: number, height: number, levelCount: number, budget: object }} 打包结果。
 */
export function packColorGradingLutToKtx2Buffer(presetName) {
  const { width, height, cubeSize, rgba } = generateColorGradingLutRgba(presetName);
  const budget = estimateGpuMemoryBudget(width, height, 1, {
    profile: 'uastc',
    channelLayout: 'rgba_srgb',
  });

  const ktx2Buffer = encodeKtx2Container({
    pixelWidth: width,
    pixelHeight: height,
    levels: [{ data: rgba, uncompressedByteLength: rgba.byteLength }],
    vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB,
    typeSize: 1,
    supercompressionScheme: KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
    profile: 'uastc',
    channelLayout: 'rgba_srgb',
    colorSpace: 'srgb',
    extraMetadata: {
      ft_backend: 'js-lut-generator',
      ft_texture_type: 'color_grading_lut',
      ft_lut_preset: presetName,
      ft_lut_cube_size: String(cubeSize),
      ft_lut_layout: 'strip_256x16_no_mip',
      ft_astc_block_size: '4x4',
      ft_desktop_target: 'bc7-srgb',
      ft_mobile_target: 'astc-4x4-srgb',
    },
  });

  const validation = validateKtx2Buffer(ktx2Buffer, { requireFtMetadata: true });
  if (!validation.valid) {
    throw new Error(`LUT KTX2 校验失败（${presetName}）：${validation.errors.join('; ')}`);
  }

  return { ktx2Buffer, width, height, levelCount: 1, budget };
}

/**
 * 生成 64×64 低饱和废土球形光照 MatCap RGBA8 像素缓冲（rust_iron / dark_steel / weathered_concrete）。
 * 使用单位球面法线 N = (nx, ny, nz) 在视角空间直接求值主方向太阳光、天空半球漫射、沙尘地面反弹与边缘轮廓光。
 * @param {string} presetName - MatCap 预设名。
 * @param {number} [size=64] - 边长（默认 64）。
 * @returns {{ width: number, height: number, rgba: Uint8Array, maxSaturation: number }} MatCap 像素与饱和度审计值。
 */
export function generateWastelandMatcapRgba(presetName, size = MATCAP_DEFAULT_SIZE) {
  if (!MATCAP_PRESET_NAMES.includes(presetName)) {
    throw new Error(`非法 MatCap 预设：${presetName}（支持 ${MATCAP_PRESET_NAMES.join(', ')}）`);
  }

  const presetConfigs = {
    rust_iron: {
      baseColor: [0.38, 0.23, 0.16],
      skyBounce: [0.22, 0.20, 0.18],
      groundBounce: [0.26, 0.19, 0.13],
      specColor: [0.58, 0.44, 0.34],
      specPower: 14,
      specStrength: 0.34,
      rimColor: [0.46, 0.34, 0.25],
      rimStrength: 0.18,
      grainAmp: 0.032,
      seed: 11,
    },
    dark_steel: {
      baseColor: [0.24, 0.26, 0.29],
      skyBounce: [0.28, 0.31, 0.35],
      groundBounce: [0.20, 0.18, 0.15],
      specColor: [0.68, 0.72, 0.76],
      specPower: 34,
      specStrength: 0.52,
      rimColor: [0.44, 0.48, 0.52],
      rimStrength: 0.26,
      grainAmp: 0.018,
      seed: 23,
    },
    weathered_concrete: {
      baseColor: [0.46, 0.43, 0.38],
      skyBounce: [0.34, 0.33, 0.31],
      groundBounce: [0.30, 0.26, 0.21],
      specColor: [0.56, 0.53, 0.48],
      specPower: 6,
      specStrength: 0.12,
      rimColor: [0.42, 0.40, 0.36],
      rimStrength: 0.10,
      grainAmp: 0.042,
      seed: 37,
    },
  };

  const cfg = presetConfigs[presetName];
  const [keyX, keyY, keyZ] = normalizeTangentNormalVector(-0.42, 0.58, 0.70);
  const [halfX, halfY, halfZ] = normalizeTangentNormalVector(keyX, keyY, keyZ + 1.0);

  const rgba = new Uint8Array(size * size * 4);
  let maxSaturation = 0;

  for (let y = 0; y < size; y += 1) {
    const nyRaw = 1 - ((y + 0.5) / size) * 2; // 上为 +Y
    for (let x = 0; x < size; x += 1) {
      const nxRaw = ((x + 0.5) / size) * 2 - 1; // 右为 +X
      const r2 = nxRaw * nxRaw + nyRaw * nyRaw;
      let nx = nxRaw;
      let ny = nyRaw;
      let nz;
      if (r2 > 1) {
        const invR = 1 / Math.sqrt(r2);
        nx *= invR;
        ny *= invR;
        nz = 0;
      } else {
        nz = Math.sqrt(Math.max(0, 1 - r2));
      }

      const nDotL = Math.max(0, nx * keyX + ny * keyY + nz * keyZ);
      const halfLambert = Math.pow(nDotL * 0.5 + 0.5, 1.5);
      const nDotH = Math.max(0, nx * halfX + ny * halfY + nz * halfZ);
      const spec = Math.pow(nDotH, cfg.specPower) * cfg.specStrength;
      const fresnel = Math.pow(1 - nz, 3.0) * cfg.rimStrength;
      const hemiT = clamp01(ny * 0.5 + 0.5);
      const grain = hashNoise2D(x * 0.6, y * 0.6, cfg.seed) * cfg.grainAmp;

      const outR = clamp01(
        cfg.baseColor[0] * (0.38 + 0.92 * halfLambert) +
        lerp(cfg.groundBounce[0], cfg.skyBounce[0], hemiT) * 0.42 +
        cfg.specColor[0] * spec +
        cfg.rimColor[0] * fresnel +
        grain
      );
      const outG = clamp01(
        cfg.baseColor[1] * (0.38 + 0.92 * halfLambert) +
        lerp(cfg.groundBounce[1], cfg.skyBounce[1], hemiT) * 0.42 +
        cfg.specColor[1] * spec +
        cfg.rimColor[1] * fresnel +
        grain * 0.95
      );
      const outB = clamp01(
        cfg.baseColor[2] * (0.38 + 0.92 * halfLambert) +
        lerp(cfg.groundBounce[2], cfg.skyBounce[2], hemiT) * 0.42 +
        cfg.specColor[2] * spec +
        cfg.rimColor[2] * fresnel +
        grain * 0.9
      );

      const cMax = Math.max(outR, outG, outB);
      const cMin = Math.min(outR, outG, outB);
      const sat = cMax > 1e-4 ? (cMax - cMin) / cMax : 0;
      if (r2 <= 0.92 && sat > maxSaturation) {
        maxSaturation = sat;
      }

      const offset = (y * size + x) * 4;
      rgba[offset] = Math.round(outR * 255);
      rgba[offset + 1] = Math.round(outG * 255);
      rgba[offset + 2] = Math.round(outB * 255);
      rgba[offset + 3] = 255;
    }
  }

  return { width: size, height: size, rgba, maxSaturation: Number(maxSaturation.toFixed(4)) };
}

/**
 * 将单个 64×64 废土 MatCap 打包为带完整 sRGB Mip 链的标准 KTX2 容器。
 * @param {string} presetName - MatCap 预设名。
 * @param {number} [size=64] - 边长。
 * @returns {{ ktx2Buffer: Uint8Array, width: number, height: number, levelCount: number, maxSaturation: number, budget: object }} 打包结果。
 */
export function packWastelandMatcapToKtx2Buffer(presetName, size = MATCAP_DEFAULT_SIZE) {
  const { width, height, rgba, maxSaturation } = generateWastelandMatcapRgba(presetName, size);
  const mipChain = generateMipChain(rgba, width, height, { srgb: true, isNormalXy: false });
  const ktx2Levels = mipChain.map((lv) => ({
    data: lv.rgba,
    uncompressedByteLength: lv.rgba.byteLength,
  }));

  const budget = estimateGpuMemoryBudget(width, height, ktx2Levels.length, {
    profile: 'uastc',
    channelLayout: 'rgba_srgb',
  });

  const ktx2Buffer = encodeKtx2Container({
    pixelWidth: width,
    pixelHeight: height,
    levels: ktx2Levels,
    vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB,
    typeSize: 1,
    supercompressionScheme: KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
    profile: 'uastc',
    channelLayout: 'rgba_srgb',
    colorSpace: 'srgb',
    extraMetadata: {
      ft_backend: 'js-matcap-generator',
      ft_texture_type: 'wasteland_matcap',
      ft_matcap_preset: presetName,
      ft_matcap_max_saturation: maxSaturation.toFixed(4),
      ft_astc_block_size: '4x4',
      ft_desktop_target: 'bc7-srgb',
      ft_mobile_target: 'astc-4x4-srgb',
    },
  });

  const validation = validateKtx2Buffer(ktx2Buffer, { requireFtMetadata: true });
  if (!validation.valid) {
    throw new Error(`MatCap KTX2 校验失败（${presetName}）：${validation.errors.join('; ')}`);
  }

  return { ktx2Buffer, width, height, levelCount: ktx2Levels.length, maxSaturation, budget };
}

/**
 * 批量生成 4 套 256×16 无 Mip Strip LUT（落盘 lut-manifest.json，严守零盘符、支持 --skip-existing）。
 * @param {object} options - 配置项。
 * @returns {Promise<{ manifest: object, manifestPath: string, records: object[] }>} 结果。
 */
export async function generateLutKtx2Set(options) {
  const outputDir = path.resolve(options.outputDir);
  const presets = options.presets && options.presets.length > 0 ? options.presets : [...LUT_PRESET_NAMES];
  await mkdir(outputDir, { recursive: true });

  const records = [];
  let packedCount = 0;
  let skippedCount = 0;
  let totalDiskBytes = 0;

  for (const presetName of presets) {
    const fileName = `lut_${presetName}_256x16.ktx2`;
    const outputPath = path.join(outputDir, fileName);
    let skipped = false;
    let fileByteSize = 0;
    let budget = null;

    if (options.skipExisting && existsSync(outputPath)) {
      try {
        const existingBytes = await readFile(outputPath);
        const validation = validateKtx2Buffer(existingBytes, { requireFtMetadata: true });
        const parsed = parseKtx2Container(existingBytes);
        if (
          validation.valid &&
          parsed.header.pixelWidth === LUT_STRIP_WIDTH &&
          parsed.header.pixelHeight === LUT_STRIP_HEIGHT &&
          parsed.header.levelCount === 1 &&
          parsed.keyValueData.ft_lut_preset === presetName
        ) {
          skipped = true;
          fileByteSize = existingBytes.byteLength;
          budget = estimateGpuMemoryBudget(LUT_STRIP_WIDTH, LUT_STRIP_HEIGHT, 1, {
            profile: 'uastc',
            channelLayout: 'rgba_srgb',
          });
        }
      } catch {
        skipped = false;
      }
    }

    if (!skipped) {
      const packed = packColorGradingLutToKtx2Buffer(presetName);
      await writeFile(outputPath, packed.ktx2Buffer);
      fileByteSize = packed.ktx2Buffer.byteLength;
      budget = packed.budget;
      packedCount += 1;
    } else {
      skippedCount += 1;
    }
    totalDiskBytes += fileByteSize;

    records.push({
      id: `lut_${presetName}`,
      preset: presetName,
      file: fileName,
      width: LUT_STRIP_WIDTH,
      height: LUT_STRIP_HEIGHT,
      cubeSize: LUT_CUBE_SIZE,
      levelCount: 1,
      mipEnabled: false,
      losslessNoMipGuaranteed: true,
      vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB,
      encoderUsed: 'js-lossless-lut',
      encoderVersion: 'js-lossless-lut 0.0.1.35',
      channelLayout: 'rgba_srgb',
      colorSpace: 'srgb',
      fileByteSize,
      estimatedGpuBytesBc7: budget.bc7Bytes,
      estimatedGpuBytesAstc4x4: budget.astc4x4Bytes,
      skipped,
    });
  }

  const manifest = {
    schemaVersion: 1,
    pipeline: 'FTCommonTools/ktx2-pipeline/LutAndMatcapGenerator',
    version: '0.0.1.35',
    losslessNoMipPolicy: 'LUT 严禁有损块压、严禁生成 Mipmaps（恒保 VK_FORMAT_R8G8B8A8_SRGB + levelCount=1）',
    generatedAt: options.generatedAt || new Date().toISOString(),
    summary: {
      totalLuts: records.length,
      packedCount,
      skippedCount,
      totalDiskBytes,
    },
    entries: records,
  };

  const manifestPath = path.join(outputDir, 'lut-manifest.json');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { manifest, manifestPath, records };
}

/**
 * 批量生成 3 套 64×64 低饱和废土 MatCap（落盘 matcap-manifest.json，严守零盘符、支持 --skip-existing）。
 * @param {object} options - 配置项。
 * @returns {Promise<{ manifest: object, manifestPath: string, records: object[] }>} 结果。
 */
export async function generateMatcapKtx2Set(options) {
  const outputDir = path.resolve(options.outputDir);
  const size = options.size ?? MATCAP_DEFAULT_SIZE;
  const presets = options.presets && options.presets.length > 0 ? options.presets : [...MATCAP_PRESET_NAMES];
  const useNativeAstc = Boolean(options.useNativeAstc);
  const nativeTools = useNativeAstc ? detectExternalKtx2Tools({ toolsBinDir: options.toolsBinDir }) : null;
  await mkdir(outputDir, { recursive: true });

  const records = [];
  let packedCount = 0;
  let skippedCount = 0;
  let totalDiskBytes = 0;
  const tempPngDir = useNativeAstc ? await mkdtemp(path.join(os.tmpdir(), 'ft-matcap-astc-')) : null;

  try {
    for (const presetName of presets) {
      const fileName = `matcap_${presetName}_${size}x${size}.ktx2`;
      const outputPath = path.join(outputDir, fileName);
      let skipped = false;
      let fileByteSize = 0;
      let levelCount = 0;
      let maxSaturation = 0;
      let vkFormat = KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB;
      let encoderUsed = 'js-matcap-generator';
      let encoderVersion = 'js-matcap-generator 0.0.1.35';
      let budget = null;

      if (options.skipExisting && existsSync(outputPath)) {
        try {
          const existingBytes = await readFile(outputPath);
          const validation = validateKtx2Buffer(existingBytes, { requireFtMetadata: true });
          const parsed = parseKtx2Container(existingBytes);
          if (
            validation.valid &&
            parsed.header.pixelWidth === size &&
            parsed.header.pixelHeight === size &&
            (parsed.keyValueData.ft_matcap_preset === presetName || parsed.keyValueData.ft_encoder_used === 'astcenc')
          ) {
            skipped = true;
            fileByteSize = existingBytes.byteLength;
            levelCount = parsed.header.levelCount;
            vkFormat = parsed.header.vkFormat;
            encoderUsed = parsed.keyValueData.ft_encoder_used || parsed.keyValueData.ft_backend || 'js-matcap-generator';
            encoderVersion = parsed.keyValueData.ft_encoder_version || parsed.keyValueData.KTXwriter || encoderUsed;
            maxSaturation = Number(parsed.keyValueData.ft_matcap_max_saturation ?? 0);
            budget = estimateGpuMemoryBudget(size, size, levelCount, {
              profile: 'uastc',
              channelLayout: 'rgba_srgb',
            });
          }
        } catch {
          skipped = false;
        }
      }

      if (!skipped) {
        if (useNativeAstc && nativeTools?.astcencAvailable && tempPngDir) {
          const generated = generateWastelandMatcapRgba(presetName, size);
          const pngPath = path.join(tempPngDir, `${presetName}.png`);
          await writeFile(pngPath, encodePngBuffer(generated.rgba, generated.width, generated.height));
          const packed = await packTextureFileToKtx2({
            inputPath: pngPath,
            outputPath,
            profile: 'uastc',
            textureType: 'albedo',
            astcBlock: '4x4',
            skipExisting: false,
            toolStatus: nativeTools,
          });
          const bytes = await readFile(outputPath);
          const parsed = parseKtx2Container(bytes);
          fileByteSize = packed.fileByteSize;
          levelCount = packed.levelCount;
          vkFormat = parsed.header.vkFormat;
          encoderUsed = packed.encoderUsed;
          encoderVersion = packed.encoderVersion;
          maxSaturation = generated.maxSaturation;
          budget = packed.budget;
        } else {
          const packed = packWastelandMatcapToKtx2Buffer(presetName, size);
          await writeFile(outputPath, packed.ktx2Buffer);
          fileByteSize = packed.ktx2Buffer.byteLength;
          levelCount = packed.levelCount;
          vkFormat = KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB;
          encoderUsed = 'js-matcap-generator';
          encoderVersion = 'js-matcap-generator 0.0.1.35';
          maxSaturation = packed.maxSaturation;
          budget = packed.budget;
        }
        packedCount += 1;
      } else {
        skippedCount += 1;
      }
      totalDiskBytes += fileByteSize;

      records.push({
        id: `matcap_${presetName}`,
        preset: presetName,
        file: fileName,
        width: size,
        height: size,
        levelCount,
        vkFormat,
        encoderUsed,
        encoderVersion,
        channelLayout: 'rgba_srgb',
        colorSpace: 'srgb',
        maxSaturation,
        fileByteSize,
        estimatedGpuBytesBc7: budget.bc7Bytes,
        estimatedGpuBytesAstc4x4: budget.astc4x4Bytes,
        skipped,
      });
    }
  } finally {
    if (tempPngDir) {
      await rm(tempPngDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const manifest = {
    schemaVersion: 1,
    pipeline: 'FTCommonTools/ktx2-pipeline/LutAndMatcapGenerator',
    version: '0.0.1.35',
    generatedAt: options.generatedAt || new Date().toISOString(),
    summary: {
      totalMatcaps: records.length,
      packedCount,
      skippedCount,
      totalDiskBytes,
    },
    entries: records,
  };

  const manifestPath = path.join(outputDir, 'matcap-manifest.json');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { manifest, manifestPath, records };
}
