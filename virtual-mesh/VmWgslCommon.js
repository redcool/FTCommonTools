// VmWgslCommon.js — VirtualMesh 全管线 WGSL 单一真源（SSOT：共享结构体、Named 字节偏移常量、Hi-Z 遮挡查询、LOD 单调误差、Reversed-Z 与线性 Debug 配色，FTCommonTools v0.3.1.0 · <=170L）。
// 彻底消灭 6 处 WGSL 结构体/公式复制粘贴，任一数学契约修复 1 处自动同步全部 GPU Pass！

/** 统一间接参数与反馈缓冲命名偏移表（零魔数硬编码，全 Pass 共享唯一布局定义）。 */
export const CHUNK_META_STRIDE_BYTES = 32; // boundSphere(4*f32) + instStart(u32) + instCount(u32) + seed(u32) + flags(u32)
export const VM_FB_OFFSET = Object.freeze({
  PHASE1_DRAW: 0,
  PHASE2_DISPATCH: 16,
  SW_DISPATCH: 32,
  IMPOSTOR_DRAW: 48,
  TELEMETRY_BASE: 64,
  TASK_TILE_COUNT: 108,
  HEADER_BYTES: 128,
  STREAMING_FEEDBACK: 128,
});

export const WGSL_VM_CULL_UNIFORMS_STRUCT = /* wgsl */ `
struct VmCullUniforms {
  viewProj : mat4x4<f32>,
  prevViewProj : mat4x4<f32>,
  cameraPosAndProjScale : vec4<f32>,
  errorAndCounts : vec4<f32>,
  frustumPlanes : array<vec4<f32>, 6>,
  hiZParams : vec4<f32>,
  extraParams : vec4<f32>,
};
`;

export const WGSL_VM_CORE_DATA_STRUCTS = /* wgsl */ `
struct VmMeshMeta {
  rootSphere : vec4<f32>,
  clusterRange : vec4<u32>,
};
struct VmClusterMeta {
  boundSphere : vec4<f32>,
  coneAndCutoff : vec4<f32>,
  lodErrors : vec4<f32>,
  geomRange : vec4<u32>,
  selfLodSphere : vec4<f32>,
  parentLodSphere : vec4<f32>,
};
struct VmGpuPageEntry {
  slotBaseVertex : u32,
  slotFirstIndex : u32,
  activeMinLod : u32,
  missingChildPage : u32,
};
struct VmInstanceTrs {
  posAndScale : vec4<f32>,
  rotAndMeta : vec4<f32>,
};
struct VmTaskTile { instanceId : u32, clusterStart : u32, clusterCount : u32, _pad : u32, };
struct VmPairItem { instanceId : u32, clusterId : u32, };
struct VmIndirectDrawArgs { vertexCount : u32, instanceCount : atomic<u32>, firstVertex : u32, firstInstance : u32, };
struct VmDispatchCounter { workgroupsX : atomic<u32>, workgroupsY : u32, workgroupsZ : u32, count : atomic<u32>, };
struct VmDispatchRead {
  drawVertexCount : u32, drawInstanceCount : u32, drawFirstVertex : u32, drawFirstInstance : u32,
  workgroupsX : u32, workgroupsY : u32, workgroupsZ : u32, count : u32,
};
`;

export const WGSL_VM_FEEDBACK_STRUCT = /* wgsl */ `
struct VmCullFeedbackBuf {
  drawVertexCount : u32, drawInstanceCount : atomic<u32>, drawFirstVertex : u32, drawFirstInstance : u32,
  occlWgX : atomic<u32>, occlWgY : u32, occlWgZ : u32, occlCount : atomic<u32>,
  swWgX : atomic<u32>, swWgY : u32, swWgZ : u32, swCount : atomic<u32>,
  impVertexCount : u32, impInstanceCount : atomic<u32>, impFirstVertex : u32, impFirstInstance : u32,
  inFrustumInsts : atomic<u32>, renderedHwTris : atomic<u32>, renderedSwTris : atomic<u32>, visibleChunks : atomic<u32>,
  nearDynAlloc : atomic<u32>, midDynAlloc : atomic<u32>, instSurviving : atomic<u32>, instHiZCulled : atomic<u32>,
  dagTestedClusters : atomic<u32>, overflowFlags : atomic<u32>, instTileCount : atomic<u32>, taskTileCount : atomic<u32>,
  _r0 : u32, _r1 : u32, _r2 : u32, _r3 : u32,
  streamingFeedback : array<atomic<u32>>,
};
`;

export const WGSL_VM_MATH_AND_HIZ_FUNCS = /* wgsl */ `
fn vmRotY(v : vec3<f32>, c : f32, s : f32) -> vec3<f32> {
  return vec3<f32>(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}
fn vmEvalProjErrPx(worldErr : f32, dist : f32, radius : f32, projScale : f32, nearPlane : f32) -> f32 {
  if (worldErr <= 0.0) { return 0.0; }
  if (worldErr >= 1.0e20) { return 1.0e30; }
  return (worldErr * projScale) / max(nearPlane, dist - radius);
}
fn vmTestSphereHiZOccluded(worldCenter : vec3<f32>, worldRadius : f32, vp : mat4x4<f32>, hiZTex : texture_2d<f32>, hiZParams : vec4<f32>) -> bool {
  if (hiZParams.x <= 0.0) { return false; }
  var minU : f32 = 1e6; var maxU : f32 = -1e6;
  var minV : f32 = 1e6; var maxV : f32 = -1e6;
  var maxD : f32 = 0.0;
  for (var mask : u32 = 0u; mask < 8u; mask = mask + 1u) {
    let sx = select(-1.0, 1.0, (mask & 1u) != 0u);
    let sy = select(-1.0, 1.0, (mask & 2u) != 0u);
    let sz = select(-1.0, 1.0, (mask & 4u) != 0u);
    let wp = worldCenter + vec3<f32>(sx, sy, sz) * worldRadius;
    let clip = vp * vec4<f32>(wp, 1.0);
    if (clip.w <= 0.05) { return false; }
    let invW = 1.0 / clip.w;
    let u = clip.x * invW * 0.5 + 0.5;
    let v = 0.5 - clip.y * invW * 0.5;
    let dRev = clamp((clip.w - clip.z) * 0.5 * invW, 0.0, 1.0);
    if (dRev >= 1.0) { return false; }
    minU = min(minU, u); maxU = max(maxU, u);
    minV = min(minV, v); maxV = max(maxV, v);
    maxD = max(maxD, dRev);
  }
  if (minU < 0.0 || maxU > 1.0 || minV < 0.0 || maxV > 1.0) { return false; }
  let spanPx = max(1.0, max((maxU - minU) * hiZParams.x, (maxV - minV) * hiZParams.y));
  let mip = min(u32(hiZParams.z), u32(ceil(log2(spanPx))));
  let mipW = max(1u, u32(hiZParams.x) >> mip); let mipH = max(1u, u32(hiZParams.y) >> mip);
  let x0 = min(mipW - 1u, u32(minU * f32(mipW))); let x1 = min(mipW - 1u, u32(maxU * f32(mipW)));
  let y0 = min(mipH - 1u, u32(minV * f32(mipH))); let y1 = min(mipH - 1u, u32(maxV * f32(mipH)));
  let d00 = textureLoad(hiZTex, vec2<i32>(i32(x0), i32(y0)), i32(mip)).r;
  let d10 = textureLoad(hiZTex, vec2<i32>(i32(x1), i32(y0)), i32(mip)).r;
  let d01 = textureLoad(hiZTex, vec2<i32>(i32(x0), i32(y1)), i32(mip)).r;
  let d11 = textureLoad(hiZTex, vec2<i32>(i32(x1), i32(y1)), i32(mip)).r;
  return maxD < min(min(d00, d10), min(d01, d11)) * 0.9985;
}
`;

export const WGSL_VM_DEBUG_PALETTES = /* wgsl */ `
fn vmLodRgb(lod : u32) -> vec3<f32> {
  if (lod == 0u) { return vec3<f32>(0.22, 0.88, 0.48); }
  if (lod == 1u) { return vec3<f32>(0.96, 0.78, 0.16); }
  if (lod == 2u) { return vec3<f32>(0.96, 0.30, 0.32); }
  if (lod == 3u) { return vec3<f32>(0.20, 0.83, 0.92); }
  if (lod == 4u) { return vec3<f32>(0.98, 0.45, 0.09); }
  return vec3<f32>(0.66, 0.33, 0.97);
}
fn vmMatIdRgb(mid : u32) -> vec3<f32> {
  let k = mid & 7u;
  if (k == 0u) { return vec3<f32>(0.045, 0.225, 0.915); }
  if (k == 1u) { return vec3<f32>(0.915, 0.340, 0.004); }
  if (k == 2u) { return vec3<f32>(0.006, 0.490, 0.220); }
  if (k == 3u) { return vec3<f32>(0.865, 0.058, 0.058); }
  if (k == 4u) { return vec3<f32>(0.390, 0.090, 0.925); }
  if (k == 5u) { return vec3<f32>(0.950, 0.170, 0.010); }
  if (k == 6u) { return vec3<f32>(0.004, 0.470, 0.660); }
  return vec3<f32>(0.840, 0.068, 0.320);
}
`;
