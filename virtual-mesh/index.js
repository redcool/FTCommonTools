// index.js — FTCommonTools/virtual-mesh 统一聚合导出入口（VirtualMesh 虚拟网格 Cluster DAG + 多核64m增量烘焙 + Range流式页池 + 软光栅 + 原生WebGPU VisBuffer，v0.1.9.0）。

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
  decodeOctNormalI8,
  parseFtvgHeaderAndTables,
  parseFtvgHeaderAndTables as parseFtvmHeaderAndTables,
  decodeClusterFromPageBytes,
  encodeMultiLodMeshesToFtvg,
  encodeMultiLodMeshesToFtvg as encodeMultiLodMeshesToFtvm,
} from './FtvmBinaryFormat.js';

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
  WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_VISBUFFER_VERT,
  WGSL_VIRTUAL_MESH_VISBUFFER_FRAG,
  WGSL_VIRTUAL_MESH_RESOLVE_VERT,
  WGSL_VIRTUAL_MESH_RESOLVE_FRAG,
} from './VirtualMeshWgslShaders.js';

export {
  createThreeFtNaniteRenderer,
  createThreeFtNaniteRenderer as createThreeVirtualMeshRenderer,
} from './ThreeVirtualMeshAdapter.js';

export {
  packFtvmAssetsToGpuMegabuffer,
  createWebGpuVirtualMeshRenderer,
} from './WebGpuVirtualMeshRenderer.js';
