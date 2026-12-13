// index.js — FTCommonTools 离线 ktx2-pipeline 模块统一导出入口。

export {
  DUAL_NORMAL_ALLOWED_TARGETS,
  DUAL_NORMAL_FORBIDDEN_TARGETS,
  assertDualNormalTargetFormat,
  computeFullMipLevelCount,
  decodeNormalByteToComponent,
  encodeNormalComponentToByte,
  encodeTangentNormalRgbToXy,
  generateDualNormalMipChain,
  generateMipChain,
  linearToSrgbByte,
  normalizeTangentNormalVector,
  packDualNormalRgBa,
  packOrmChannels,
  reconstructNormalZ,
  srgbByteToLinear,
  verifyDualNormalRgBaRoundTrip,
  verifyNormalXyRoundTrip,
} from './NormalMapXyEncoder.js';

export {
  ASTC_BLOCK_SPECS_BY_VK_FORMAT,
  FT_REQUIRED_KVD_KEYS,
  KTX2_HEADER_BYTE_LENGTH,
  KTX2_IDENTIFIER,
  KTX2_LEVEL_INDEX_ENTRY_BYTES,
  KTX2_SUPERCOMPRESSION_SCHEMES,
  KTX2_VK_FORMATS,
  buildBasicDataFormatDescriptor,
  calculateCompressedBlockLevelBytes,
  decodeKeyValueData,
  encodeKeyValueData,
  encodeKtx2Container,
  estimateGpuMemoryBudget,
  getAstcBlockSpec,
  parseKtx2Container,
  validateKtx2Buffer,
} from './Ktx2ContainerCodec.js';

export {
  ASTC_BLOCK_OPTIONS,
  buildKtx2Manifest,
  decodePngBuffer,
  detectExternalKtx2Tools,
  encodePngBuffer,
  inferTextureTypeFromFilename,
  loadTexturePixelsFromFile,
  packRgbaPixelsToKtx2Buffer,
  packTextureFileToKtx2,
  packTexturesBatch,
  resolveAstcBlockSize,
  resolveChannelContract,
  resolveDualVariantTargets,
  resolveNativeToolsBinDirectories,
} from './Ktx2TexturePacker.js';

export {
  DEFAULT_WASTELAND_SPLAT_LAYERS,
  TERRAIN_LOW_POWER_VRAM_BUDGET_BYTES,
  TERRAIN_ORM_CHANNEL_ORDER,
  TERRAIN_SPLAT_LAYER_COUNT,
  assertTerrainOrmChannelOrder,
  assertTerrainWeightProfile,
  generateProceduralBaseAndWeightMaps,
  generateProceduralTerrainLayerTextures,
  generateSharedMicroNoiseTextures,
  normalizeAndValidateSplatWeights,
  packTerrainSplatSet,
} from './TerrainSplatPacker.js';

export {
  OCEAN_CHANNEL_LAYOUT,
  OCEAN_COLOR_SPACE,
  OCEAN_DEFAULT_FRAME_COUNT,
  OCEAN_PRESET_TIERS,
  bakeOceanSequenceSet,
  bakeOceanTierToKtx2,
  buildPeriodicJonswapWaveComponents,
  detectBlenderCli,
  packOceanFramesToKtx2Array,
  packOceanFramesToNativeAstcKtx2Array,
  synthesizeJonswapOceanFrames,
} from './OceanSequenceBaker.js';

export {
  LUT_CUBE_SIZE,
  LUT_PRESET_NAMES,
  LUT_STRIP_HEIGHT,
  LUT_STRIP_WIDTH,
  MATCAP_DEFAULT_SIZE,
  MATCAP_PRESET_NAMES,
  evaluateColorGradingLutSample,
  generateColorGradingLutRgba,
  generateLutKtx2Set,
  generateMatcapKtx2Set,
  generateWastelandMatcapRgba,
  packColorGradingLutToKtx2Buffer,
  packWastelandMatcapToKtx2Buffer,
} from './LutAndMatcapGenerator.js';

export {
  VFX_TEXTURE_SPECS,
  generateBoxDecalAtlas2x2Rgba,
  generateDissolveRustNoiseRgba,
  generateScanHexRingRgba,
  generateSmokeFlipbook4x4Rgba,
  generateSparkRadialMaskRgba,
  generateTrailSlashMaskRgba,
  generateVfxKtx2Suite,
} from './generate-vfx-textures.mjs';
