// index.js — FTCommonTools/ft-nanite 统一聚合导出入口（FT-Nanite 虚拟几何 Cluster DAG + 流式页池 + 软光栅 + WGSL 四件套，v0.1.8.0）。

export {
  FTVG_MAGIC,
  FTVG_VERSION,
  FTVG_HEADER_BYTES,
  FTVG_PAGE_ENTRY_BYTES,
  FTVG_CLUSTER_META_BYTES,
  decodeOctNormalI8,
  parseFtvgHeaderAndTables,
  decodeClusterFromPageBytes,
  encodeMultiLodMeshesToFtvg,
} from './FtvgBinaryFormat.js';

export {
  extractFrustumPlanes6Into,
  evaluateProjectedErrorPx,
  createFtNaniteDagSelector,
} from './FtNaniteDagSelector.js';

export { createFtNanitePageArena } from './FtNanitePageArena.js';

export {
  VISBUFFER_EMPTY_PIXEL,
  createFtNaniteSoftwareRasterizer,
} from './FtNaniteSoftwareRasterizer.js';

export {
  WGSL_FT_NANITE_DAG_CULL_COMPUTE,
  WGSL_FT_NANITE_VISBUFFER_VERT,
  WGSL_FT_NANITE_VISBUFFER_FRAG,
  WGSL_FT_NANITE_VISBUFFER_RESOLVE_COMPUTE,
} from './FtNaniteWgslShaders.js';

export { createThreeFtNaniteRenderer } from './ThreeFtNaniteAdapter.js';
