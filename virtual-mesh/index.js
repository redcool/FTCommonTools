// index.js — FTCommonTools/virtual-mesh 统一聚合导出入口（VirtualMesh 真 QEM Cluster DAG + 多核64m增量烘焙 + Range流式页池 + 软光栅 + WebGPU/WebGL2 真逐簇切割，v0.2.0.0）。

export {
  FTVM_MAGIC,
  FTVG_MAGIC,
  FTVM_VERSION,
  FTVG_VERSION,
  FTVM_HEADER_BYTES,
  FTVG_HEADER_BYTES,
  FTVM_PAGE_ENTRY_BYTES,
  FTVG_PAGE_ENTRY_BYTES,
  FTVM_CLUSTER_META_BYTES,
  FTVG_CLUSTER_META_BYTES,
  FTVM_CLUSTER_META_STRIDE,
  FTVM_FLAG_HAS_UV,
  synthesizeBoxUvs,
  decodeOctNormalI8,
  encodeOctNormalI8,
  parseFtvgHeaderAndTables,
  parseFtvgHeaderAndTables as parseFtvmHeaderAndTables,
  decodeClusterFromPageBytes,
  encodeDagClustersToFtvm,
  extractLodMeshFromFtvm,
  encodeMultiLodMeshesToFtvg,
  encodeMultiLodMeshesToFtvg as encodeMultiLodMeshesToFtvm,
} from './FtvmBinaryFormat.js';

export {
  mergeBoundingSpheres,
  simplifyGroupBoundaryLocked,
  buildVirtualMeshDagToFtvm,
} from './VirtualMeshDagBuilder.js';

export {
  extractFrustumPlanes6Into,
  evaluateProjectedErrorPx,
  createFtNaniteDagSelector,
  createFtNaniteDagSelector as createVirtualMeshDagSelector,
} from './VirtualMeshDagSelector.js';

export {
  createFtNanitePageArena,
  createFtNanitePageArena as createVirtualMeshPageArena,
} from './VirtualMeshPageArena.js';

export {
  VISBUFFER_EMPTY_PIXEL,
  createFtNaniteSoftwareRasterizer,
  createFtNaniteSoftwareRasterizer as createVirtualMeshSoftwareRasterizer,
} from './VirtualMeshSoftwareRasterizer.js';

export {
  WGSL_VIRTUAL_MESH_INSTANCE_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_HIZ_PHASE2_COMPUTE,
  WGSL_VIRTUAL_MESH_VISBUFFER_VERT,
  WGSL_VIRTUAL_MESH_VISBUFFER_FRAG,
  WGSL_VIRTUAL_MESH_RESOLVE_VERT,
  WGSL_VIRTUAL_MESH_RESOLVE_FRAG,
  WGSL_VIRTUAL_MESH_FT_PBR_RESOLVE_FRAG,
  WGSL_VIRTUAL_MESH_SHADOW_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_SHADOW_VERT,
} from './VirtualMeshWgslShaders.js';

export {
  computeTexelSnappedCsmMatrices,
  createWebGpuVirtualMeshCsm,
} from './WebGpuVirtualMeshCsm.js';

export {
  buildPagedAssetMetadata,
  createWebGpuVirtualMeshPagePool,
} from './WebGpuVirtualMeshPagePool.js';

export {
  fetchFtvmHeaderAndRootRange,
  loadVirtualMeshSceneFromManifest,
} from './WebGpuVirtualMeshSceneStreamer.js';

export {
  createThreeFtNaniteRenderer,
  createThreeFtNaniteRenderer as createThreeVirtualMeshRenderer,
} from './ThreeVirtualMeshAdapter.js';

export {
  generateDefaultWastelandPbrTextureArrayData,
  createWebGpuVirtualMeshPbrTextureArrays,
} from './VirtualMeshPbrTextureArrayBuilder.js';

export {
  DEFAULT_FT_PBR_MATERIALS,
  packFtvmAssetsToGpuMegabuffer,
  createWebGpuVirtualMeshRenderer,
} from './WebGpuVirtualMeshRenderer.js';

export {
  WGSL_HDR_TO_GAMMA_PASS,
  WGSL_GAMMA_TO_BACKBUFFER_BLIT,
  createWebGpuHdrGammaBlitPass,
} from './WebGpuHdrGammaBlitPass.js';

export {
  FT_TSR_PRESETS,
  getHaltonJitterPx,
  applyClipJitterToVp,
  invertMat4,
  mulMat4,
  WGSL_FT_TSR_RECONSTRUCT_COMPUTE,
  createWebGpuFtTsrPass,
} from './WebGpuFtTsrPass.js';

export {
  WGSL_FT_FRAMEGEN_COMPUTE,
  createWebGpuFtFrameGenPass,
} from './WebGpuFtFrameGenPass.js';

export {
  CHUNK_META_STRIDE_BYTES,
  buildSpatialChunksFromInstances,
  buildHybridMegaContinentChunks,
  WGSL_VIRTUAL_MESH_CHUNK_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_CHUNK_INST_CULL_COMPUTE,
  createWebGpuChunkCullSubsystem,
} from './WebGpuVirtualMeshChunkCull.js';

export { createWebGpuTimestampProfiler } from './WebGpuTimestampProfiler.js';

export {
  WGSL_SW_RASTER_CLEAR_COMPUTE,
  WGSL_SW_RASTER_DEPTH_COMPUTE,
  WGSL_SW_RASTER_VIS_COMPUTE,
  createWebGpuVirtualMeshSwRaster,
} from './WebGpuVirtualMeshSwRaster.js';

export {
  WGSL_VIRTUAL_MESH_IMPOSTOR_PASS,
  createWebGpuVirtualMeshImpostorPass,
} from './WebGpuVirtualMeshImpostorPass.js';

export {
  VIRTUAL_MESH_MATERIAL_ID_COLORS,
  WGSL_VIRTUAL_MESH_TILE_MATERIAL_COMPUTE,
  createWebGpuTileMaterialResolve,
} from './WebGpuTileMaterialResolve.js';

export {
  BVH8_NODE_STRIDE_BYTES,
  BVH8_LEAF_CLUSTER_CAP,
  BVH8_BRANCH_FACTOR,
  buildClusterBvh8ForAssets,
  WGSL_VIRTUAL_MESH_BVH8_TRAVERSE_COMPUTE,
  createWebGpuClusterBvhSubsystem,
} from './VirtualMeshClusterBvh.js';

export {
  VM_FB_OFFSET,
  WGSL_VM_CULL_UNIFORMS_STRUCT,
  WGSL_VM_CORE_DATA_STRUCTS,
  WGSL_VM_FEEDBACK_STRUCT,
  WGSL_VM_MATH_AND_HIZ_FUNCS,
  WGSL_VM_DEBUG_PALETTES,
} from './VmWgslCommon.js';

export { createFrameBudgetGovernor } from './FrameBudgetGovernor.js';
export { createRenderTargetGenerationPool } from './RenderTargetGenerationPool.js';
export { DEFAULT_WASTELAND_MATERIAL_NAMES, createMaterialArrayRegistry } from './MaterialArrayRegistry.js';
export { WGSL_PROCEDURAL_CONTINENT_EXPAND_FN, appendProceduralContinentChunks } from './ProceduralContinentSource.js';
export { VM_GRAPH_STAGES, assertValidVirtualMeshPass, createVirtualMeshRenderGraph } from './VirtualMeshRenderGraph.js';
