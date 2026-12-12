// index.js — FTCommonTools 离线 ktx2-pipeline 模块统一导出入口。

export {
  computeFullMipLevelCount,
  decodeNormalByteToComponent,
  encodeNormalComponentToByte,
  encodeTangentNormalRgbToXy,
  generateMipChain,
  linearToSrgbByte,
  normalizeTangentNormalVector,
  packOrmChannels,
  reconstructNormalZ,
  srgbByteToLinear,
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
  buildKtx2Manifest,
  decodePngBuffer,
  detectExternalKtx2Tools,
  encodePngBuffer,
  inferTextureTypeFromFilename,
  loadTexturePixelsFromFile,
  packRgbaPixelsToKtx2Buffer,
  packTextureFileToKtx2,
  packTexturesBatch,
  resolveChannelContract,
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
