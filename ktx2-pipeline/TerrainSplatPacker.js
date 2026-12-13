// TerrainSplatPacker.js — Phase F1 地形 BaseMap + 4-Splat 双档 KTX2 离线套图打包主调度器。
// 遵循 SPEC-ENG-KISS-001 规范：编排 TerrainSplatGenerator 纯计算子单元、Ktx2ContainerCodec 与 Ktx2TexturePacker，
// 零跨模块 import、100% 向后兼容重导出全部既有公开符号。

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  KTX2_SUPERCOMPRESSION_SCHEMES,
  KTX2_VK_FORMATS,
  encodeKtx2Container,
  estimateGpuMemoryBudget,
  parseKtx2Container,
  validateKtx2Buffer,
} from './Ktx2ContainerCodec.js';
import { loadTexturePixelsFromFile, packRgbaPixelsToKtx2Buffer } from './Ktx2TexturePacker.js';
import { generateMipChain } from './NormalMapXyEncoder.js';
import {
  DEFAULT_WASTELAND_SPLAT_LAYERS,
  TERRAIN_LOW_POWER_VRAM_BUDGET_BYTES,
  TERRAIN_ORM_CHANNEL_ORDER,
  TERRAIN_SPLAT_LAYER_COUNT,
  assertTerrainOrmChannelOrder,
  assertTerrainWeightProfile,
  buildTerrainSplatManifest,
  generateProceduralBaseAndWeightMaps,
  generateProceduralTerrainLayerTextures,
  generateSharedMicroNoiseTextures,
  normalizeAndValidateSplatWeights,
} from './TerrainSplatGenerator.js';

export {
  DEFAULT_WASTELAND_SPLAT_LAYERS,
  TERRAIN_LOW_POWER_VRAM_BUDGET_BYTES,
  TERRAIN_ORM_CHANNEL_ORDER,
  TERRAIN_SPLAT_LAYER_COUNT,
  assertTerrainOrmChannelOrder,
  assertTerrainWeightProfile,
  buildTerrainSplatManifest,
  generateProceduralBaseAndWeightMaps,
  generateProceduralTerrainLayerTextures,
  generateSharedMicroNoiseTextures,
  normalizeAndValidateSplatWeights,
};

/**
 * 封装并写入单张地形套图 .ktx2（支持 --skip-existing 幂等校验跳过）。
 * @param {object} params - 写入参数。
 * @returns {Promise<object>} 文件记录。
 */
async function writeOrSkipTerrainKtx2({
  outputDirectory,
  fileName,
  tierTag,
  semanticRole,
  biomeId,
  sliceIndex = null,
  layerId = null,
  profile,
  textureType,
  expectedWidth,
  expectedHeight,
  skipExisting,
  buildRgbaPixels,
}) {
  const fullPath = path.join(outputDirectory, fileName);
  const expectedChannelLayout = textureType === 'normal'
    ? 'normal_xy_linear'
    : (textureType === 'albedo' ? 'rgba_srgb' : 'orm_linear');
  const expectedColorSpace = textureType === 'albedo' ? 'srgb' : 'linear';

  if (skipExisting && existsSync(fullPath)) {
    try {
      const existingBytes = await readFile(fullPath);
      const validation = validateKtx2Buffer(existingBytes, { requireFtMetadata: true });
      if (
        validation.valid &&
        validation.summary.profile === profile &&
        validation.summary.channelLayout === expectedChannelLayout &&
        validation.summary.pixelWidth === expectedWidth &&
        validation.summary.pixelHeight === expectedHeight
      ) {
        const parsed = parseKtx2Container(existingBytes);
        if (parsed.keyValueData.ft_biome_id === biomeId && parsed.keyValueData.ft_semantic_role === semanticRole) {
          const budget = estimateGpuMemoryBudget(
            parsed.header.pixelWidth,
            parsed.header.pixelHeight,
            parsed.header.levelCount,
            { profile, channelLayout: expectedChannelLayout }
          );
          return {
            file: fileName,
            tierTag,
            semanticRole,
            sliceIndex,
            layerId,
            width: parsed.header.pixelWidth,
            height: parsed.header.pixelHeight,
            levelCount: parsed.header.levelCount,
            profile,
            channelLayout: expectedChannelLayout,
            colorSpace: expectedColorSpace,
            fileByteSize: existingBytes.byteLength,
            budget,
            normalRmsError: parsed.keyValueData.ft_normal_rms_error
              ? Number(parsed.keyValueData.ft_normal_rms_error)
              : null,
            skipped: true,
          };
        }
      }
    } catch {
      // 损坏或元数据不匹配时重新生成
    }
  }

  const pixelPayload = await buildRgbaPixels();
  let ktx2Buffer;
  let normalRmsError = null;
  let levelCount = 1;
  let budget;

  if (textureType === 'normal') {
    const packed = packRgbaPixelsToKtx2Buffer({
      rgba: pixelPayload.rgba,
      width: pixelPayload.width,
      height: pixelPayload.height,
      profile,
      textureType: 'normal',
    });
    const parsedPacked = parseKtx2Container(packed.ktx2Buffer, { decompressLevels: true });
    normalRmsError = packed.normalRoundTrip ? packed.normalRoundTrip.rmsError : null;
    ktx2Buffer = encodeKtx2Container({
      pixelWidth: packed.width,
      pixelHeight: packed.height,
      levels: parsedPacked.levels.map((lv) => ({ data: lv.uncompressedData })),
      vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8_UNORM,
      supercompressionScheme: KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
      profile,
      channelLayout: 'normal_xy_linear',
      colorSpace: 'linear',
      writer: 'FTCommonTools/ktx2-pipeline TerrainSplatPacker 0.0.1.24',
      extraMetadata: {
        ft_backend: 'js-fallback',
        ft_texture_type: 'normal',
        ft_biome_id: biomeId,
        ft_semantic_role: semanticRole,
        ft_orm_channel_order: TERRAIN_ORM_CHANNEL_ORDER,
        ...(sliceIndex !== null ? { ft_splat_layer_index: String(sliceIndex) } : {}),
        ...(layerId ? { ft_splat_layer_id: layerId } : {}),
        ...(normalRmsError !== null ? { ft_normal_rms_error: normalRmsError.toFixed(6) } : {}),
      },
    });
    levelCount = packed.levelCount;
    budget = packed.budget;
  } else {
    const mipChain = generateMipChain(pixelPayload.rgba, pixelPayload.width, pixelPayload.height, {
      srgb: expectedColorSpace === 'srgb',
      isNormalXy: false,
    });
    levelCount = mipChain.length;
    budget = estimateGpuMemoryBudget(pixelPayload.width, pixelPayload.height, levelCount, {
      profile,
      channelLayout: expectedChannelLayout,
    });
    ktx2Buffer = encodeKtx2Container({
      pixelWidth: pixelPayload.width,
      pixelHeight: pixelPayload.height,
      levels: mipChain.map((lv) => ({ data: lv.rgba })),
      vkFormat: expectedColorSpace === 'srgb'
        ? KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB
        : KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_UNORM,
      supercompressionScheme: KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
      profile,
      channelLayout: expectedChannelLayout,
      colorSpace: expectedColorSpace,
      writer: 'FTCommonTools/ktx2-pipeline TerrainSplatPacker 0.0.1.24',
      extraMetadata: {
        ft_backend: 'js-fallback',
        ft_texture_type: textureType,
        ft_biome_id: biomeId,
        ft_semantic_role: semanticRole,
        ft_orm_channel_order: TERRAIN_ORM_CHANNEL_ORDER,
        ...(semanticRole === 'splat_weight' ? { ft_weight_sum_normalized: '255' } : {}),
        ...(sliceIndex !== null ? { ft_splat_layer_index: String(sliceIndex) } : {}),
        ...(layerId ? { ft_splat_layer_id: layerId } : {}),
      },
    });
  }

  const check = validateKtx2Buffer(ktx2Buffer, { requireFtMetadata: true });
  if (!check.valid) {
    throw new Error(`地形 KTX2 (${fileName}) 校验失败：${check.errors.join('; ')}`);
  }

  await mkdir(outputDirectory, { recursive: true });
  await writeFile(fullPath, ktx2Buffer);

  return {
    file: fileName,
    tierTag,
    semanticRole,
    sliceIndex,
    layerId,
    width: pixelPayload.width,
    height: pixelPayload.height,
    levelCount,
    profile,
    channelLayout: expectedChannelLayout,
    colorSpace: expectedColorSpace,
    fileByteSize: ktx2Buffer.byteLength,
    budget,
    normalRmsError,
    skipped: false,
  };
}

/**
 * 打包完整地形 BaseMap + 4-Splat 双档 KTX2 套图（支持 low_power / full_pbr / both），并输出零盘符 terrain-splat-manifest.json。
 * @param {object} options - 打包选项。
 * @returns {Promise<{ manifest: object, manifestPath: string, files: object[] }>} 打包结果。
 */
export async function packTerrainSplatSet(options) {
  const biomeId = options.biomeId || 'wasteland_steelbone';
  const outputDirectory = path.resolve(options.outputDirectory);
  const tier = ['low_power', 'full_pbr', 'both'].includes(options.tier) ? options.tier : 'both';

  // 圆桌硬门禁：锁死 ORM，严禁 splat_weight 走 etc1s
  assertTerrainOrmChannelOrder(options.ormChannelOrder ?? TERRAIN_ORM_CHANNEL_ORDER);
  assertTerrainWeightProfile(options.weightProfile ?? 'uastc');

  if (options.layers && options.layers.length !== TERRAIN_SPLAT_LAYER_COUNT) {
    throw new Error(`4-Splat 地形套图必须恰好包含 4 层，实际收到 ${options.layers.length} 层`);
  }
  const layers = Array.isArray(options.layers) && options.layers.length === TERRAIN_SPLAT_LAYER_COUNT
    ? options.layers.map((layer, index) => ({
      ...DEFAULT_WASTELAND_SPLAT_LAYERS[index],
      ...layer,
      sliceIndex: index,
    }))
    : DEFAULT_WASTELAND_SPLAT_LAYERS.map((layer) => ({ ...layer }));

  const baseMapSize = options.baseMapSize ?? 512;
  const splatSize = options.splatSize ?? 512;
  const weightSize = options.weightSize ?? 512;
  const skipExisting = Boolean(options.skipExisting);
  const includeFullPbr = tier === 'full_pbr' || tier === 'both';

  let cachedBaseAndWeight = null;
  const getBaseAndWeight = () => {
    if (!cachedBaseAndWeight) {
      cachedBaseAndWeight = generateProceduralBaseAndWeightMaps(layers, baseMapSize, weightSize);
    }
    return cachedBaseAndWeight;
  };

  let cachedMicroNoise = null;
  const getMicroNoise = () => {
    if (!cachedMicroNoise) {
      cachedMicroNoise = generateSharedMicroNoiseTextures();
    }
    return cachedMicroNoise;
  };

  const layerPixelCache = new Map();
  const getProceduralLayer = (sliceIndex) => {
    if (!layerPixelCache.has(sliceIndex)) {
      layerPixelCache.set(sliceIndex, generateProceduralTerrainLayerTextures(layers[sliceIndex], splatSize));
    }
    return layerPixelCache.get(sliceIndex);
  };

  const fileRecords = [];
  let weightNormalizationStats = null;

  // 1. BaseMap (etc1s)
  fileRecords.push(
    await writeOrSkipTerrainKtx2({
      outputDirectory,
      fileName: 'base_albedo.etc1s.ktx2',
      tierTag: 'low_power',
      semanticRole: 'base_albedo',
      biomeId,
      profile: 'etc1s',
      textureType: 'albedo',
      expectedWidth: baseMapSize,
      expectedHeight: baseMapSize,
      skipExisting,
      buildRgbaPixels: async () => {
        if (options.baseAlbedoPath && existsSync(options.baseAlbedoPath)) {
          return loadTexturePixelsFromFile(options.baseAlbedoPath);
        }
        return { rgba: getBaseAndWeight().baseAlbedoRgba, width: baseMapSize, height: baseMapSize };
      },
    })
  );

  // 2. 4 层 Albedo (uastc)
  for (let i = 0; i < TERRAIN_SPLAT_LAYER_COUNT; i += 1) {
    const layer = layers[i];
    fileRecords.push(
      await writeOrSkipTerrainKtx2({
        outputDirectory,
        fileName: `splat_${i}_albedo.uastc.ktx2`,
        tierTag: 'low_power',
        semanticRole: 'splat_albedo',
        biomeId,
        sliceIndex: i,
        layerId: layer.id,
        profile: 'uastc',
        textureType: 'albedo',
        expectedWidth: splatSize,
        expectedHeight: splatSize,
        skipExisting,
        buildRgbaPixels: async () => {
          if (layer.albedoPath && existsSync(layer.albedoPath)) {
            return loadTexturePixelsFromFile(layer.albedoPath);
          }
          return { rgba: getProceduralLayer(i).albedoRgba, width: splatSize, height: splatSize };
        },
      })
    );
  }

  // 3. 4 通道权重图 (强制 uastc + 严格归一化 R+G+B+A === 255)
  fileRecords.push(
    await writeOrSkipTerrainKtx2({
      outputDirectory,
      fileName: 'splat_weight.uastc.ktx2',
      tierTag: 'low_power',
      semanticRole: 'splat_weight',
      biomeId,
      profile: 'uastc',
      textureType: 'orm',
      expectedWidth: weightSize,
      expectedHeight: weightSize,
      skipExisting,
      buildRgbaPixels: async () => {
        let raw;
        if (options.splatWeightPath && existsSync(options.splatWeightPath)) {
          raw = await loadTexturePixelsFromFile(options.splatWeightPath);
        } else if (options.splatWeightRgba) {
          raw = { rgba: options.splatWeightRgba, width: weightSize, height: weightSize };
        } else {
          raw = { rgba: getBaseAndWeight().splatWeightRgba, width: weightSize, height: weightSize };
        }
        const normalized = normalizeAndValidateSplatWeights(raw.rgba, raw.width, raw.height);
        weightNormalizationStats = {
          adjustedPixelCount: normalized.adjustedPixelCount,
          zeroWeightFallbackCount: normalized.zeroWeightFallbackCount,
          maxPreNormalizeDeviation: normalized.maxPreNormalizeDeviation,
          allPixelsSumTo255: normalized.allPixelsSumTo255,
        };
        return { rgba: normalized.normalizedRgba, width: normalized.width, height: normalized.height };
      },
    })
  );

  // 4. 共享微噪贴图（128² 风浪噪声 + 64² 蓝噪）
  fileRecords.push(
    await writeOrSkipTerrainKtx2({
      outputDirectory,
      fileName: 'wind_wave_noise.uastc.ktx2',
      tierTag: 'low_power',
      semanticRole: 'wind_wave_noise',
      biomeId,
      profile: 'uastc',
      textureType: 'orm',
      expectedWidth: 128,
      expectedHeight: 128,
      skipExisting,
      buildRgbaPixels: async () => ({ rgba: getMicroNoise().windWaveRgba, width: 128, height: 128 }),
    })
  );
  fileRecords.push(
    await writeOrSkipTerrainKtx2({
      outputDirectory,
      fileName: 'blue_noise.uastc.ktx2',
      tierTag: 'low_power',
      semanticRole: 'blue_noise',
      biomeId,
      profile: 'uastc',
      textureType: 'orm',
      expectedWidth: 64,
      expectedHeight: 64,
      skipExisting,
      buildRgbaPixels: async () => ({ rgba: getMicroNoise().blueNoiseRgba, width: 64, height: 64 }),
    })
  );

  // 5. 高配档增量追加：4 层 Normal_XY + 4 层 ORM
  if (includeFullPbr) {
    for (let i = 0; i < TERRAIN_SPLAT_LAYER_COUNT; i += 1) {
      const layer = layers[i];
      fileRecords.push(
        await writeOrSkipTerrainKtx2({
          outputDirectory,
          fileName: `splat_${i}_normal.uastc.ktx2`,
          tierTag: 'full_pbr_extra',
          semanticRole: 'splat_normal',
          biomeId,
          sliceIndex: i,
          layerId: layer.id,
          profile: 'uastc',
          textureType: 'normal',
          expectedWidth: splatSize,
          expectedHeight: splatSize,
          skipExisting,
          buildRgbaPixels: async () => {
            if (layer.normalPath && existsSync(layer.normalPath)) {
              return loadTexturePixelsFromFile(layer.normalPath);
            }
            return { rgba: getProceduralLayer(i).normalRgba, width: splatSize, height: splatSize };
          },
        })
      );
      fileRecords.push(
        await writeOrSkipTerrainKtx2({
          outputDirectory,
          fileName: `splat_${i}_orm.uastc.ktx2`,
          tierTag: 'full_pbr_extra',
          semanticRole: 'splat_orm',
          biomeId,
          sliceIndex: i,
          layerId: layer.id,
          profile: 'uastc',
          textureType: 'orm',
          expectedWidth: splatSize,
          expectedHeight: splatSize,
          skipExisting,
          buildRgbaPixels: async () => {
            if (layer.ormPath && existsSync(layer.ormPath)) {
              return loadTexturePixelsFromFile(layer.ormPath);
            }
            return { rgba: getProceduralLayer(i).ormRgba, width: splatSize, height: splatSize };
          },
        })
      );
    }
  }

  const manifest = buildTerrainSplatManifest({
    biomeId,
    layers,
    includeFullPbr,
    weightNormalizationStats,
    fileRecords,
  });

  const manifestPath = path.join(outputDirectory, 'terrain-splat-manifest.json');
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return { manifest, manifestPath, files: fileRecords };
}
