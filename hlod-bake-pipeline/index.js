// index.js — FTCommonTools 离线 hlod-bake-pipeline 模块统一导出入口。

export {
  DEFAULT_CHUNK_SIZE_METERS,
  DEFAULT_HLOD_RING_RANGE_METERS,
  GLB_CHUNK_TYPE_BIN,
  GLB_CHUNK_TYPE_JSON,
  GLB_MAGIC,
  GLB_VERSION,
  HLOD_MATERIAL_BUCKETS,
  composeTransformMatrix4,
  createSubdividedBoxMesh,
  decimateBucketMesh,
  encodeHlodToGlb,
  mergeAndDecimateChunkMeshes,
  multiplyMatrix4,
  parseGlbStaticMeshes,
  validateGlbBuffer,
} from './ChunkHlodMeshMerger.js';

export {
  bakeChunkSharedLowResKtx2,
  bakeChunksHlodBatch,
  bakeSingleChunkHlod,
  buildDeterministicChunkPaletteAtlas,
} from './ChunkHlodBaker.js';
