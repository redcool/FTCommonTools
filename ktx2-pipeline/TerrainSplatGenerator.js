// TerrainSplatGenerator.js — Phase F1 地形 BaseMap + 4-Splat 契约校验、权重归一化、程序化无缝地表与清单预算纯核心子单元。
// 遵循 SPEC-ENG-KISS-001 规范：零文件系统/子进程依赖、零 DOM 依赖、零反向导入调度器、无隐式全局可变状态。

import {
  encodeNormalComponentToByte,
  packOrmChannels,
} from './NormalMapXyEncoder.js';

/** 地形材质通道锁定标准（严格 ORM，禁止 ROM） */
export const TERRAIN_ORM_CHANNEL_ORDER = 'ORM';

/** 4-Splat 固定层数（1 张 RGBA8 权重图精确装满 4 通道） */
export const TERRAIN_SPLAT_LAYER_COUNT = 4;

/** 省电档压缩显存预算硬上限（3.0 MB） */
export const TERRAIN_LOW_POWER_VRAM_BUDGET_BYTES = 3 * 1024 * 1024;

/** 默认钢骨村废土 4 层语义地表配方（低饱和废土色板，对齐 ArtDirector 视觉规范） */
export const DEFAULT_WASTELAND_SPLAT_LAYERS = Object.freeze([
  Object.freeze({
    sliceIndex: 0,
    id: 'dust_road',
    displayName: '废土压实土路',
    baseRgb: [122, 108, 92],
    roughness: 0.88,
    metallic: 0.02,
    aoBase: 232,
  }),
  Object.freeze({
    sliceIndex: 1,
    id: 'ash_gravel',
    displayName: '废土灰烬沙砾',
    baseRgb: [108, 104, 98],
    roughness: 0.91,
    metallic: 0.04,
    aoBase: 224,
  }),
  Object.freeze({
    sliceIndex: 2,
    id: 'dry_grass',
    displayName: '荒原枯黄草皮',
    baseRgb: [104, 102, 74],
    roughness: 0.94,
    metallic: 0.0,
    aoBase: 218,
  }),
  Object.freeze({
    sliceIndex: 3,
    id: 'scorched_rock',
    displayName: '焦岩碎石基岩',
    baseRgb: [78, 76, 74],
    roughness: 0.82,
    metallic: 0.08,
    aoBase: 210,
  }),
]);

/**
 * 强校验通道顺序必须为 ORM（R=AO, G=Roughness, B=Metallic），立即拦截 ROM 等非法配置。
 * @param {string} [channelOrder='ORM'] - 调用方声明的通道顺序。
 * @returns {'ORM'} 合法的 ORM 标识。
 */
export function assertTerrainOrmChannelOrder(channelOrder = TERRAIN_ORM_CHANNEL_ORDER) {
  const normalized = String(channelOrder || '').trim().toUpperCase();
  if (normalized !== TERRAIN_ORM_CHANNEL_ORDER) {
    throw new Error(
      `地形材质通道顺序违规：收到 "${channelOrder}"，Phase F1 强制锁死 ORM（R=AO, G=Roughness, B=Metallic），严禁使用 ROM`
    );
  }
  return TERRAIN_ORM_CHANNEL_ORDER;
}

/**
 * 强校验 splat_weight 权重图编码档位：严禁 etc1s，必须强制使用 uastc。
 * @param {string} [weightProfile='uastc'] - 权重图档位。
 * @returns {'uastc'} 合法的 uastc 标识。
 */
export function assertTerrainWeightProfile(weightProfile = 'uastc') {
  const normalized = String(weightProfile || '').trim().toLowerCase();
  if (normalized !== 'uastc') {
    throw new Error(
      `splat_weight 权重图档位违规：收到 "${weightProfile}"，严禁对 4 通道权重图使用 etc1s 有损编码，必须强制使用 uastc`
    );
  }
  return 'uastc';
}

/**
 * 对 4 通道 RGBA8 权重图执行确定性逐像素归一化，确保每个像素严格满足 R+G+B+A === 255（消除黑斑与串色）。
 * @param {Uint8Array | Uint8ClampedArray} sourceRgba - 原始 4 通道权重像素。
 * @param {number} width - 纹理宽度。
 * @param {number} height - 纹理高度。
 * @returns {{
 *   normalizedRgba: Uint8Array,
 *   width: number,
 *   height: number,
 *   pixelCount: number,
 *   adjustedPixelCount: number,
 *   zeroWeightFallbackCount: number,
 *   maxPreNormalizeDeviation: number,
 *   allPixelsSumTo255: boolean
 * }} 归一化结果与统计。
 */
export function normalizeAndValidateSplatWeights(sourceRgba, width, height) {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`splat_weight 尺寸非法：${width}x${height}`);
  }
  const pixelCount = width * height;
  if (sourceRgba.byteLength < pixelCount * 4) {
    throw new Error(`splat_weight 缓冲长度不足：期望 ${pixelCount * 4}，实际 ${sourceRgba.byteLength}`);
  }

  const normalizedRgba = new Uint8Array(pixelCount * 4);
  let adjustedPixelCount = 0;
  let zeroWeightFallbackCount = 0;
  let maxPreNormalizeDeviation = 0;

  for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
    const offset = pixelIndex * 4;
    const r = sourceRgba[offset];
    const g = sourceRgba[offset + 1];
    const b = sourceRgba[offset + 2];
    const a = sourceRgba[offset + 3];
    const rawSum = r + g + b + a;
    const deviation = Math.abs(rawSum - 255);
    if (deviation > maxPreNormalizeDeviation) {
      maxPreNormalizeDeviation = deviation;
    }

    if (rawSum === 255) {
      normalizedRgba[offset] = r;
      normalizedRgba[offset + 1] = g;
      normalizedRgba[offset + 2] = b;
      normalizedRgba[offset + 3] = a;
      continue;
    }

    adjustedPixelCount += 1;
    if (rawSum === 0) {
      zeroWeightFallbackCount += 1;
      normalizedRgba[offset] = 255;
      normalizedRgba[offset + 1] = 0;
      normalizedRgba[offset + 2] = 0;
      normalizedRgba[offset + 3] = 0;
      continue;
    }

    const scale = 255 / rawSum;
    const values = [
      Math.round(r * scale),
      Math.round(g * scale),
      Math.round(b * scale),
      Math.round(a * scale),
    ];
    let dominantChannel = 0;
    for (let ch = 1; ch < 4; ch += 1) {
      if (values[ch] > values[dominantChannel]) {
        dominantChannel = ch;
      }
    }
    const currentSum = values[0] + values[1] + values[2] + values[3];
    values[dominantChannel] = Math.min(255, Math.max(0, values[dominantChannel] + (255 - currentSum)));

    // 极端边界下兜底二次微调，确保绝对满足 255
    let finalSum = values[0] + values[1] + values[2] + values[3];
    for (let ch = 0; ch < 4 && finalSum !== 255; ch += 1) {
      const diff = 255 - finalSum;
      const next = Math.min(255, Math.max(0, values[ch] + diff));
      finalSum += next - values[ch];
      values[ch] = next;
    }

    normalizedRgba[offset] = values[0];
    normalizedRgba[offset + 1] = values[1];
    normalizedRgba[offset + 2] = values[2];
    normalizedRgba[offset + 3] = values[3];
  }

  return {
    normalizedRgba,
    width,
    height,
    pixelCount,
    adjustedPixelCount,
    zeroWeightFallbackCount,
    maxPreNormalizeDeviation,
    allPixelsSumTo255: true,
  };
}

/**
 * 确定性周期无缝噪声（基于三角谐波，天然四方连续无接缝）。
 */
function sampleTileableHarmonicNoise(u, v, seed) {
  const tau = Math.PI * 2;
  const p1 = seed * 1.37;
  const p2 = seed * 2.91;
  const h1 = Math.sin(u * tau * 2 + p1) * Math.cos(v * tau * 2 - p2);
  const h2 = 0.5 * Math.sin((u * 4 + v * 3) * tau + p2);
  const h3 = 0.25 * Math.cos((u * 7 - v * 5) * tau - p1);
  const h4 = 0.125 * Math.sin((u * 13 + v * 11) * tau + p1 * 0.5);
  return Math.max(-1, Math.min(1, (h1 + h2 + h3 + h4) / 1.875));
}

/**
 * 确定性生成单层无缝废土地表 PBR 三图（Albedo + 切线法线 + 线性 ORM）。
 * @param {object} layerSpec - 层定义。
 * @param {number} [size=512] - 边长（如 512）。
 * @returns {{ albedoRgba: Uint8Array, normalRgba: Uint8Array, ormRgba: Uint8Array }} 三图 RGBA8 缓冲。
 */
export function generateProceduralTerrainLayerTextures(layerSpec, size = 512) {
  const pixelCount = size * size;
  const albedoRgba = new Uint8Array(pixelCount * 4);
  const normalRgba = new Uint8Array(pixelCount * 4);
  const aoChannel = new Uint8Array(pixelCount);
  const roughChannel = new Uint8Array(pixelCount);
  const metalChannel = new Uint8Array(pixelCount);
  const heights = new Float32Array(pixelCount);

  const seed = (layerSpec.sliceIndex + 1) * 11.7;
  const [baseR, baseG, baseB] = layerSpec.baseRgb || [112, 104, 94];
  const baseRoughByte = Math.round((layerSpec.roughness ?? 0.88) * 255);
  const baseMetalByte = Math.round((layerSpec.metallic ?? 0.02) * 255);
  const baseAoByte = layerSpec.aoBase ?? 224;

  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const idx = y * size + x;
      const n = sampleTileableHarmonicNoise(u, v, seed);
      const fine = sampleTileableHarmonicNoise(u * 2, v * 2, seed + 5.3);
      const height = 0.5 + 0.35 * n + 0.15 * fine;
      heights[idx] = height;

      const shade = 0.86 + height * 0.28;
      const offset = idx * 4;
      albedoRgba[offset] = Math.min(255, Math.max(0, Math.round(baseR * shade)));
      albedoRgba[offset + 1] = Math.min(255, Math.max(0, Math.round(baseG * shade)));
      albedoRgba[offset + 2] = Math.min(255, Math.max(0, Math.round(baseB * shade)));
      albedoRgba[offset + 3] = 255;

      aoChannel[idx] = Math.min(255, Math.max(120, Math.round(baseAoByte - (1 - height) * 42)));
      roughChannel[idx] = Math.min(255, Math.max(80, Math.round(baseRoughByte + (0.5 - height) * 34)));
      metalChannel[idx] = Math.min(255, Math.max(0, Math.round(baseMetalByte + Math.max(0, fine) * 14)));
    }
  }

  // 由无缝高度场差分生成低坡度切线空间法线（保证 z >= 0.75，8-bit XY 重构精度远优于 0.01）
  const slopeStrength = 0.45;
  for (let y = 0; y < size; y += 1) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x += 1) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (heights[y * size + xp] - heights[y * size + xm]) * slopeStrength;
      const dy = (heights[yp * size + x] - heights[ym * size + x]) * slopeStrength;
      const len = Math.hypot(-dx, -dy, 1);
      const offset = (y * size + x) * 4;
      normalRgba[offset] = encodeNormalComponentToByte(-dx / len);
      normalRgba[offset + 1] = encodeNormalComponentToByte(-dy / len);
      normalRgba[offset + 2] = encodeNormalComponentToByte(1 / len);
      normalRgba[offset + 3] = 255;
    }
  }

  const ormRgba = packOrmChannels(aoChannel, roughChannel, metalChannel, size, size);
  return { albedoRgba, normalRgba, ormRgba };
}

/**
 * 确定性生成钢骨村宏观 BaseMap 与 4 通道归一化 Splat 权重图。
 * @param {object[]} layers - 4 层地表规格。
 * @param {number} [baseMapSize=512] - BaseMap 边长（512 或 1024）。
 * @param {number} [weightSize=512] - 权重图边长（默认 512）。
 * @returns {{ baseAlbedoRgba: Uint8Array, splatWeightRgba: Uint8Array }} 宏观图与权重图。
 */
export function generateProceduralBaseAndWeightMaps(layers, baseMapSize = 512, weightSize = 512) {
  function evaluateWeightsAtUv(u, v) {
    const roadDist = Math.abs(v - 0.5 - 0.08 * Math.sin(u * Math.PI * 2));
    const roadW = Math.max(0, 1 - roadDist * 7.5);
    const rockW = Math.max(0, (v - 0.68) * 3.0) + Math.max(0, sampleTileableHarmonicNoise(u, v, 31.4) * 0.45);
    const grassW = Math.max(0, 0.45 + 0.4 * sampleTileableHarmonicNoise(u, v, 17.2)) * (1 - roadW * 0.85);
    const gravelW = Math.max(0.15, 0.55 - roadW * 0.5 + 0.25 * sampleTileableHarmonicNoise(u, v, 9.1));
    const total = roadW + gravelW + grassW + rockW;
    return [roadW / total, gravelW / total, grassW / total, rockW / total];
  }

  const weightRaw = new Uint8Array(weightSize * weightSize * 4);
  for (let y = 0; y < weightSize; y += 1) {
    const v = (y + 0.5) / weightSize;
    for (let x = 0; x < weightSize; x += 1) {
      const u = (x + 0.5) / weightSize;
      const [w0, w1, w2, w3] = evaluateWeightsAtUv(u, v);
      const offset = (y * weightSize + x) * 4;
      weightRaw[offset] = Math.round(w0 * 255);
      weightRaw[offset + 1] = Math.round(w1 * 255);
      weightRaw[offset + 2] = Math.round(w2 * 255);
      weightRaw[offset + 3] = Math.round(w3 * 255);
    }
  }
  const { normalizedRgba: splatWeightRgba } = normalizeAndValidateSplatWeights(weightRaw, weightSize, weightSize);

  const baseAlbedoRgba = new Uint8Array(baseMapSize * baseMapSize * 4);
  for (let y = 0; y < baseMapSize; y += 1) {
    const v = (y + 0.5) / baseMapSize;
    for (let x = 0; x < baseMapSize; x += 1) {
      const u = (x + 0.5) / baseMapSize;
      const weights = evaluateWeightsAtUv(u, v);
      const macroVariation = 0.92 + 0.16 * (0.5 + 0.5 * sampleTileableHarmonicNoise(u, v, 43.1));
      let r = 0;
      let g = 0;
      let b = 0;
      for (let l = 0; l < 4; l += 1) {
        const rgb = layers[l]?.baseRgb || [108, 102, 92];
        r += rgb[0] * weights[l];
        g += rgb[1] * weights[l];
        b += rgb[2] * weights[l];
      }
      const offset = (y * baseMapSize + x) * 4;
      baseAlbedoRgba[offset] = Math.min(255, Math.max(0, Math.round(r * macroVariation)));
      baseAlbedoRgba[offset + 1] = Math.min(255, Math.max(0, Math.round(g * macroVariation)));
      baseAlbedoRgba[offset + 2] = Math.min(255, Math.max(0, Math.round(b * macroVariation)));
      baseAlbedoRgba[offset + 3] = 255;
    }
  }

  return { baseAlbedoRgba, splatWeightRgba };
}

/**
 * 确定性生成全局共享无缝风浪噪声（128×128，R=波峰、G=波向扰动、B=沙粒闪烁、A=255）与蓝噪（64×64）。
 * @returns {{ windWaveRgba: Uint8Array, windWaveSize: number, blueNoiseRgba: Uint8Array, blueNoiseSize: number }} 公共微噪贴图。
 */
export function generateSharedMicroNoiseTextures() {
  const windWaveSize = 128;
  const windWaveRgba = new Uint8Array(windWaveSize * windWaveSize * 4);
  for (let y = 0; y < windWaveSize; y += 1) {
    const v = y / windWaveSize;
    for (let x = 0; x < windWaveSize; x += 1) {
      const u = x / windWaveSize;
      const wave = 0.5 + 0.5 * sampleTileableHarmonicNoise(u, v, 7.1);
      const dir = 0.5 + 0.5 * sampleTileableHarmonicNoise(u + 0.25, v, 13.7);
      const glint = 0.5 + 0.5 * sampleTileableHarmonicNoise(u * 2, v * 2, 29.3);
      const offset = (y * windWaveSize + x) * 4;
      windWaveRgba[offset] = Math.round(wave * 255);
      windWaveRgba[offset + 1] = Math.round(dir * 255);
      windWaveRgba[offset + 2] = Math.round(glint * 255);
      windWaveRgba[offset + 3] = 255;
    }
  }

  const blueNoiseSize = 64;
  const blueNoiseRgba = new Uint8Array(blueNoiseSize * blueNoiseSize * 4);
  for (let y = 0; y < blueNoiseSize; y += 1) {
    for (let x = 0; x < blueNoiseSize; x += 1) {
      const ign0 = (52.9829189 * ((0.06711056 * x + 0.00583715 * y) % 1)) % 1;
      const ign1 = (52.9829189 * ((0.06711056 * (x + 17) + 0.00583715 * (y + 31)) % 1)) % 1;
      const offset = (y * blueNoiseSize + x) * 4;
      blueNoiseRgba[offset] = Math.round(ign0 * 255);
      blueNoiseRgba[offset + 1] = Math.round(ign1 * 255);
      blueNoiseRgba[offset + 2] = Math.round(((ign0 + ign1) * 0.5) * 255);
      blueNoiseRgba[offset + 3] = 255;
    }
  }

  return { windWaveRgba, windWaveSize, blueNoiseRgba, blueNoiseSize };
}

/**
 * 汇总地形套图双档显存预算并生成零盘符 terrain-splat-manifest.json 纯对象。
 * @param {object} params - 汇总参数。
 * @returns {object} 清单对象。
 */
export function buildTerrainSplatManifest({
  biomeId,
  layers,
  includeFullPbr,
  weightNormalizationStats,
  fileRecords,
}) {
  const lowPowerFiles = fileRecords.filter((rec) => rec.tierTag === 'low_power');
  const fullPbrFiles = fileRecords;

  const sumBudget = (records) => {
    let totalRgba8Bytes = 0;
    let totalBc7AstcBytes = 0;
    let totalTargetBytes = 0;
    let totalDiskBytes = 0;
    for (const rec of records) {
      totalRgba8Bytes += rec.budget.rgba8Bytes;
      totalBc7AstcBytes += Math.max(rec.budget.bc7Bytes, rec.budget.astc4x4Bytes);
      totalTargetBytes += rec.budget.targetMobileBytes;
      totalDiskBytes += rec.fileByteSize;
    }
    const vramSavingRatio = totalRgba8Bytes > 0
      ? Number(((totalRgba8Bytes - totalBc7AstcBytes) / totalRgba8Bytes).toFixed(4))
      : 0;
    return { totalRgba8Bytes, totalBc7AstcBytes, totalTargetBytes, totalDiskBytes, vramSavingRatio };
  };

  const lowPowerSummary = sumBudget(lowPowerFiles);
  const fullPbrSummary = sumBudget(fullPbrFiles);
  const packedCount = fileRecords.filter((rec) => !rec.skipped).length;
  const skippedCount = fileRecords.filter((rec) => rec.skipped).length;

  return {
    schemaVersion: 1,
    pipeline: 'FTCommonTools/ktx2-pipeline/TerrainSplatPacker',
    version: '0.0.1.24',
    generatedAt: new Date().toISOString(),
    biomeId,
    ormChannelOrder: TERRAIN_ORM_CHANNEL_ORDER,
    weightProfileLocked: 'uastc',
    weightSumGuaranteed: 255,
    weightNormalizationStats,
    layers: layers.map((layer) => ({
      sliceIndex: layer.sliceIndex,
      id: layer.id,
      displayName: layer.displayName,
      lowPowerConstant: { roughness: layer.roughness, metallic: layer.metallic },
    })),
    texture2DArraySlices: {
      albedo: [0, 1, 2, 3].map((i) => `splat_${i}_albedo.uastc.ktx2`),
      normalXy: includeFullPbr ? [0, 1, 2, 3].map((i) => `splat_${i}_normal.uastc.ktx2`) : [],
      orm: includeFullPbr ? [0, 1, 2, 3].map((i) => `splat_${i}_orm.uastc.ktx2`) : [],
    },
    tiers: {
      low_power: {
        fileCount: lowPowerFiles.length,
        files: lowPowerFiles.map((rec) => rec.file),
        totalRgba8Bytes: lowPowerSummary.totalRgba8Bytes,
        totalCompressedGpuBytesBc7Astc: lowPowerSummary.totalBc7AstcBytes,
        totalCompressedGpuBytesTarget: lowPowerSummary.totalTargetBytes,
        totalDiskBytes: lowPowerSummary.totalDiskBytes,
        vramSavingRatio: lowPowerSummary.vramSavingRatio,
        within3MbBudget: lowPowerSummary.totalBc7AstcBytes <= TERRAIN_LOW_POWER_VRAM_BUDGET_BYTES,
      },
      full_pbr: {
        enabled: includeFullPbr,
        fileCount: fullPbrFiles.length,
        files: fullPbrFiles.map((rec) => rec.file),
        totalRgba8Bytes: fullPbrSummary.totalRgba8Bytes,
        totalCompressedGpuBytesBc7Astc: fullPbrSummary.totalBc7AstcBytes,
        totalCompressedGpuBytesTarget: fullPbrSummary.totalTargetBytes,
        totalDiskBytes: fullPbrSummary.totalDiskBytes,
        vramSavingRatio: fullPbrSummary.vramSavingRatio,
      },
    },
    summary: {
      totalTextures: fileRecords.length,
      packedCount,
      skippedCount,
      lowPowerVramBytes: lowPowerSummary.totalBc7AstcBytes,
      fullPbrVramBytes: fullPbrSummary.totalBc7AstcBytes,
      fullPbrVramSavingRatio: fullPbrSummary.vramSavingRatio,
    },
    files: fileRecords.map((rec) => ({
      file: rec.file,
      tierTag: rec.tierTag,
      semanticRole: rec.semanticRole,
      sliceIndex: rec.sliceIndex,
      layerId: rec.layerId,
      width: rec.width,
      height: rec.height,
      levelCount: rec.levelCount,
      profile: rec.profile,
      channelLayout: rec.channelLayout,
      colorSpace: rec.colorSpace,
      fileByteSize: rec.fileByteSize,
      estimatedGpuBytesRgba8: rec.budget.rgba8Bytes,
      estimatedGpuBytesBc7: rec.budget.bc7Bytes,
      estimatedGpuBytesBc5: rec.budget.bc5Bytes,
      estimatedGpuBytesAstc4x4: rec.budget.astc4x4Bytes,
      vramSavingRatio: rec.budget.vramSavingRatio,
      normalRmsError: rec.normalRmsError,
      skipped: rec.skipped,
    })),
  };
}
