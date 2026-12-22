// index.js — FTCommonTools/gpu-hiz 统一聚合导出入口（CPU + 原生 WebGPU 保守 2×2 Max-Depth Hi-Z 遮挡金字塔，v0.2.1.0）。

export {
  projectSphereToScreenBounds,
  createHiZOcclusionPyramid,
  createTwoPhaseOcclusionTracker,
} from './HiZPyramidCore.js';

export {
  WGSL_HIZ_DEPTH_TO_R32_COMPUTE,
  WGSL_HIZ_DOWNSAMPLE_COMPUTE,
  WGSL_HIZ_CLEAR_COMPUTE,
  createWebGpuHiZPyramid,
} from './WebGpuHiZPyramid.js';
