// VirtualMeshWgslShaders.js — VirtualMesh 真原生 WebGPU WGSL 六件套（2D Dispatch 突破 419 万对 + Two-Phase 零闪帧 GPU Hi-Z 遮挡 + 96B ClusterMeta 零裂缝 DAG + 1-DC drawIndirect VisBuffer + 全屏延迟 Resolve，FTCommonTools v0.2.1.0 · <=345L）。

const WGSL_VM_COMMON_HIZ_AND_MATH = /* wgsl */ `
struct VmCullUniforms {
  viewProj : mat4x4<f32>,
  cameraPosAndProjScale : vec4<f32>,   // xyz = camPos, w = projScale
  errorAndCounts : vec4<f32>,          // x = tau, y = nearPlane, z = totalPairs, w = maxVisDraws
  frustumPlanes : array<vec4<f32>, 6>,
  hiZParams : vec4<f32>,               // x = hiZBaseW (<=0禁用), y = hiZBaseH, z = hiZMaxMip, w = dispatchStrideX
};

struct VmClusterMeta {
  boundSphere : vec4<f32>,
  coneAndCutoff : vec4<f32>,
  lodErrors : vec4<f32>,
  geomRange : vec4<u32>,
  selfLodSphere : vec4<f32>,
  parentLodSphere : vec4<f32>,
};

struct VmInstanceTrs {
  posAndScale : vec4<f32>,
  rotAndMeta : vec4<f32>,
};

struct VmPairItem {
  instanceId : u32,
  clusterId : u32,
};

struct VmIndirectDrawArgs {
  vertexCount : u32,
  instanceCount : atomic<u32>,
  firstVertex : u32,
  firstInstance : u32,
};

struct VmOccludedDispatch {
  workgroupsX : atomic<u32>,
  workgroupsY : u32,
  workgroupsZ : u32,
  count : atomic<u32>,
};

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
  var minU : f32 = 1.0; var maxU : f32 = 0.0;
  var minV : f32 = 1.0; var maxV : f32 = 0.0;
  var minD : f32 = 1.0;
  for (var mask : u32 = 0u; mask < 8u; mask = mask + 1u) {
    let sx = select(-1.0, 1.0, (mask & 1u) != 0u);
    let sy = select(-1.0, 1.0, (mask & 2u) != 0u);
    let sz = select(-1.0, 1.0, (mask & 4u) != 0u);
    let wp = worldCenter + vec3<f32>(sx, sy, sz) * worldRadius;
    let clip = vp * vec4<f32>(wp, 1.0);
    if (clip.w <= 0.05) { return false; }
    let invW = 1.0 / clip.w;
    let u = clamp(clip.x * invW * 0.5 + 0.5, 0.0, 1.0);
    let v = clamp(0.5 - clip.y * invW * 0.5, 0.0, 1.0);
    let d01 = clamp((clip.z * 0.5 + clip.w * 0.5) * invW, 0.0, 1.0);
    minU = min(minU, u); maxU = max(maxU, u);
    minV = min(minV, v); maxV = max(maxV, v);
    minD = min(minD, d01);
  }
  let spanPx = max(1.0, max((maxU - minU) * hiZParams.x, (maxV - minV) * hiZParams.y));
  let mip = min(u32(hiZParams.z), u32(ceil(log2(spanPx))));
  let mipW = max(1u, u32(hiZParams.x) >> mip);
  let mipH = max(1u, u32(hiZParams.y) >> mip);
  let x0 = min(mipW - 1u, u32(minU * f32(mipW)));
  let x1 = min(mipW - 1u, u32(maxU * f32(mipW)));
  let y0 = min(mipH - 1u, u32(minV * f32(mipH)));
  let y1 = min(mipH - 1u, u32(maxV * f32(mipH)));
  let d00 = textureLoad(hiZTex, vec2<i32>(i32(x0), i32(y0)), i32(mip)).r;
  let d10 = textureLoad(hiZTex, vec2<i32>(i32(x1), i32(y0)), i32(mip)).r;
  let d01 = textureLoad(hiZTex, vec2<i32>(i32(x0), i32(y1)), i32(mip)).r;
  let d11 = textureLoad(hiZTex, vec2<i32>(i32(x1), i32(y1)), i32(mip)).r;
  let hiZMax = max(max(d00, d10), max(d01, d11));
  return minD > hiZMax + 0.0008;
}
`;

/** 1. Phase 1 GPU Compute：2D Dispatch + 严格 selfLodSphere/parentLodSphere DAG 切割 + 视锥 + 背面锥 + 上帧 Hi-Z 遮挡分流。 */
export const WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE = /* wgsl */ `${WGSL_VM_COMMON_HIZ_AND_MATH}
@group(0) @binding(0) var<uniform> uCull : VmCullUniforms;
@group(0) @binding(1) var<storage, read> clusters : array<VmClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> workPairs : array<VmPairItem>;
@group(0) @binding(4) var<storage, read_write> visibleDraws : array<VmPairItem>;
@group(0) @binding(5) var<storage, read_write> indirectArgs : VmIndirectDrawArgs;
@group(0) @binding(6) var prevHiZTex : texture_2d<f32>;
@group(0) @binding(7) var<storage, read_write> occludedCandidates : array<VmPairItem>;
@group(0) @binding(8) var<storage, read_write> occludedDispatch : VmOccludedDispatch;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let strideX = max(1u, u32(uCull.hiZParams.w));
  let pairIdx = gid.y * strideX + gid.x;
  if (pairIdx >= u32(uCull.errorAndCounts.z)) { return; }

  let pair = workPairs[pairIdx];
  let inst = instances[pair.instanceId];
  let clu = clusters[pair.clusterId];
  let s = max(inst.posAndScale.w, 0.0001);
  let cr = inst.rotAndMeta.x;
  let sr = inst.rotAndMeta.y;
  let camPos = uCull.cameraPosAndProjScale.xyz;
  let projScale = uCull.cameraPosAndProjScale.w;
  let tau = uCull.errorAndCounts.x;
  let nearP = max(uCull.errorAndCounts.y, 0.05);

  let selfCenter = inst.posAndScale.xyz + vmRotY(clu.selfLodSphere.xyz, cr, sr) * s;
  let selfErrPx = vmEvalProjErrPx(clu.lodErrors.x * s, max(length(selfCenter - camPos), 0.0001), clu.selfLodSphere.w * s, projScale, nearP);
  if (selfErrPx > tau) { return; }

  let parentCenter = inst.posAndScale.xyz + vmRotY(clu.parentLodSphere.xyz, cr, sr) * s;
  let parentErrPx = vmEvalProjErrPx(clu.lodErrors.y * s, max(length(parentCenter - camPos), 0.0001), clu.parentLodSphere.w * s, projScale, nearP);
  if (parentErrPx <= tau) { return; }

  let worldCenter = inst.posAndScale.xyz + vmRotY(clu.boundSphere.xyz, cr, sr) * s;
  let worldRadius = clu.boundSphere.w * s;
  for (var p : u32 = 0u; p < 6u; p = p + 1u) {
    let pl = uCull.frustumPlanes[p];
    if (dot(pl.xyz, worldCenter) + pl.w < -worldRadius) { return; }
  }
  if (clu.coneAndCutoff.w < 0.995) {
    let toCluster = worldCenter - camPos;
    let dist = max(length(toCluster), 0.0001);
    if (dot(toCluster / dist, vmRotY(clu.coneAndCutoff.xyz, cr, sr)) >= clu.coneAndCutoff.w + worldRadius / dist) { return; }
  }

  let maxDraws = u32(uCull.errorAndCounts.w);
  if (vmTestSphereHiZOccluded(worldCenter, worldRadius, uCull.viewProj, prevHiZTex, uCull.hiZParams)) {
    let oSlot = atomicAdd(&occludedDispatch.count, 1u);
    if (oSlot < maxDraws) {
      occludedCandidates[oSlot] = pair;
      if ((oSlot & 63u) == 0u) { atomicAdd(&occludedDispatch.workgroupsX, 1u); }
    }
    return;
  }

  let slot = atomicAdd(&indirectArgs.instanceCount, 1u);
  if (slot < maxDraws) { visibleDraws[slot] = pair; }
}
`;

/** 2. Phase 2 零闪帧补画 GPU Compute：仅对 Phase 1 被上帧 Hi-Z 拒掉的候选簇用本帧最新 Hi-Z 重测，新露物体当帧补画！ */
export const WGSL_VIRTUAL_MESH_HIZ_PHASE2_COMPUTE = /* wgsl */ `${WGSL_VM_COMMON_HIZ_AND_MATH}
struct VmOccludedMetaRead {
  workgroupsX : u32,
  workgroupsY : u32,
  workgroupsZ : u32,
  count : u32,
};
@group(0) @binding(0) var<uniform> uCull : VmCullUniforms;
@group(0) @binding(1) var<storage, read> clusters : array<VmClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> occludedCandidates : array<VmPairItem>;
@group(0) @binding(4) var<storage, read> occludedDispatch : VmOccludedMetaRead;
@group(0) @binding(5) var curHiZTex : texture_2d<f32>;
@group(0) @binding(6) var<storage, read_write> phase2Draws : array<VmPairItem>;
@group(0) @binding(7) var<storage, read_write> phase2IndirectArgs : VmIndirectDrawArgs;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let idx = gid.x;
  let totalCand = occludedDispatch.count;
  if (idx >= totalCand) { return; }

  let pair = occludedCandidates[idx];
  let inst = instances[pair.instanceId];
  let clu = clusters[pair.clusterId];
  let s = max(inst.posAndScale.w, 0.0001);
  let worldCenter = inst.posAndScale.xyz + vmRotY(clu.boundSphere.xyz, inst.rotAndMeta.x, inst.rotAndMeta.y) * s;
  let worldRadius = clu.boundSphere.w * s;

  if (vmTestSphereHiZOccluded(worldCenter, worldRadius, uCull.viewProj, curHiZTex, uCull.hiZParams)) { return; }

  let maxDraws = u32(uCull.errorAndCounts.w);
  let slot = atomicAdd(&phase2IndirectArgs.instanceCount, 1u);
  if (slot < maxDraws) { phase2Draws[slot] = pair; }
}
`;

/** 3. 1-DC drawIndirect 硬件 Visibility Buffer 顶点着色器（同步支持实例 rotY）。 */
export const WGSL_VIRTUAL_MESH_VISBUFFER_VERT = /* wgsl */ `
struct VmCamUniforms { viewProj : mat4x4<f32>, };
struct VmClusterMeta {
  boundSphere : vec4<f32>, coneAndCutoff : vec4<f32>, lodErrors : vec4<f32>,
  geomRange : vec4<u32>, selfLodSphere : vec4<f32>, parentLodSphere : vec4<f32>,
};
struct VmInstanceTrs { posAndScale : vec4<f32>, rotAndMeta : vec4<f32>, };
struct VmPairItem { instanceId : u32, clusterId : u32, };
struct VmPackedVertex { posAndCluster : vec4<f32>, normAndLod : vec4<f32>, };
struct VmVisVertOut {
  @builtin(position) clipPos : vec4<f32>,
  @location(0) worldNormal : vec3<f32>,
  @location(1) @interpolate(flat) packedVisId : u32,
};

@group(0) @binding(0) var<uniform> uCam : VmCamUniforms;
@group(0) @binding(1) var<storage, read> clusters : array<VmClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> visibleDraws : array<VmPairItem>;
@group(0) @binding(4) var<storage, read> vertices : array<VmPackedVertex>;
@group(0) @binding(5) var<storage, read> indices : array<u32>;

fn vmRotY(v : vec3<f32>, c : f32, s : f32) -> vec3<f32> {
  return vec3<f32>(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}

@vertex
fn main(@builtin(vertex_index) vid : u32, @builtin(instance_index) drawIdx : u32) -> VmVisVertOut {
  var out : VmVisVertOut;
  if (drawIdx >= arrayLength(&visibleDraws)) {
    out.clipPos = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    out.worldNormal = vec3<f32>(0.0, 1.0, 0.0);
    out.packedVisId = 0xffffffffu;
    return out;
  }
  let draw = visibleDraws[drawIdx];
  let clu = clusters[draw.clusterId];
  if (vid >= clu.geomRange.y) {
    out.clipPos = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    out.worldNormal = vec3<f32>(0.0, 1.0, 0.0);
    out.packedVisId = 0xffffffffu;
    return out;
  }
  let v = vertices[clu.geomRange.z + indices[clu.geomRange.x + vid]];
  let inst = instances[draw.instanceId];
  let wp = inst.posAndScale.xyz + vmRotY(v.posAndCluster.xyz, inst.rotAndMeta.x, inst.rotAndMeta.y) * inst.posAndScale.w;
  var clip = uCam.viewProj * vec4<f32>(wp, 1.0);
  clip.z = clip.z * 0.5 + clip.w * 0.5;
  out.clipPos = clip;
  out.worldNormal = normalize(vmRotY(v.normAndLod.xyz, inst.rotAndMeta.x, inst.rotAndMeta.y));
  out.packedVisId = ((clu.geomRange.w & 15u) << 28u) | ((draw.clusterId & 4095u) << 16u) | (draw.instanceId & 65535u);
  return out;
}
`;

/** 4. 硬件 Visibility Buffer 片元着色器：极薄零光照直写 r32uint VisBuffer + rg16float 法线。 */
export const WGSL_VIRTUAL_MESH_VISBUFFER_FRAG = /* wgsl */ `
struct VmVisFragIn { @location(0) worldNormal : vec3<f32>, @location(1) @interpolate(flat) packedVisId : u32, };
struct VmVisFragOut { @location(0) visId : u32, @location(1) normalRg : vec2<f32>, };
@fragment
fn main(inp : VmVisFragIn) -> VmVisFragOut {
  var out : VmVisFragOut;
  out.visId = inp.packedVisId;
  out.normalRg = normalize(inp.worldNormal).xy * 0.5 + vec2<f32>(0.5, 0.5);
  return out;
}
`;

/** 5. 全屏延迟 Visibility Buffer Resolve 顶点着色器（3 顶点无缓冲全屏三角形）。 */
export const WGSL_VIRTUAL_MESH_RESOLVE_VERT = /* wgsl */ `
struct VmResolveVertOut { @builtin(position) pos : vec4<f32>, };
@vertex
fn main(@builtin(vertex_index) vid : u32) -> VmResolveVertOut {
  var out : VmResolveVertOut;
  out.pos = vec4<f32>(f32((vid & 1u) << 2u) - 1.0, f32((vid & 2u) << 1u) - 1.0, 0.0, 1.0);
  return out;
}
`;

/** 6. 全屏延迟 Visibility Buffer Resolve 片元着色器：Lit PBR / 零闪烁簇马赛克 / 连续 LOD 彩虹 / 世界法线。 */
export const WGSL_VIRTUAL_MESH_RESOLVE_FRAG = /* wgsl */ `
struct VmResolveUniforms { resolutionAndMode : vec4<u32>, sunDirAndExposure : vec4<f32>, };
@group(0) @binding(0) var<uniform> uResolve : VmResolveUniforms;
@group(0) @binding(1) var visTex : texture_2d<u32>;
@group(0) @binding(2) var normTex : texture_2d<f32>;

fn vmHashClusterRgb(id : u32) -> vec3<f32> {
  var h : u32 = id * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  h = (h >> 22u) ^ h;
  return mix(vec3<f32>(0.22), vec3<f32>(0.96), vec3<f32>(f32((h >> 16u) & 255u) / 255.0, f32((h >> 8u) & 255u) / 255.0, f32(h & 255u) / 255.0));
}

fn vmLodPalette(lod : u32) -> vec3<f32> {
  if (lod == 0u) { return vec3<f32>(0.22, 0.88, 0.48); }
  if (lod == 1u) { return vec3<f32>(0.96, 0.78, 0.16); }
  if (lod == 2u) { return vec3<f32>(0.96, 0.30, 0.32); }
  if (lod == 3u) { return vec3<f32>(0.20, 0.83, 0.92); }
  if (lod == 4u) { return vec3<f32>(0.98, 0.45, 0.09); }
  return vec3<f32>(0.66, 0.33, 0.97);
}

@fragment
fn main(@builtin(position) fragCoord : vec4<f32>) -> @location(0) vec4<f32> {
  let coord = vec2<i32>(i32(fragCoord.x), i32(fragCoord.y));
  let vis = textureLoad(visTex, coord, 0).r;
  if (vis == 0xffffffffu) {
    let v = clamp(fragCoord.y / max(f32(uResolve.resolutionAndMode.y), 1.0), 0.0, 1.0);
    return vec4<f32>(mix(vec3<f32>(0.04, 0.07, 0.13), vec3<f32>(0.09, 0.14, 0.22), v), 1.0);
  }
  let nxy = textureLoad(normTex, coord, 0).rg * 2.0 - vec2<f32>(1.0, 1.0);
  let n = normalize(vec3<f32>(nxy.x, nxy.y, sqrt(max(0.0, 1.0 - dot(nxy, nxy)))));
  let ndl = max(dot(n, normalize(uResolve.sunDirAndExposure.xyz)), 0.0);
  let shade = 0.24 + 0.18 * (n.y * 0.5 + 0.5) + 0.86 * ndl;
  let lod = (vis >> 28u) & 15u;
  let clu = (vis >> 16u) & 4095u;
  let inst = vis & 65535u;
  let mode = uResolve.resolutionAndMode.z;
  var rgb = vec3<f32>(0.60, 0.67, 0.76) * shade;
  if (mode == 1u) { rgb = vmHashClusterRgb((clu * 2654435761u) ^ (inst * 73856093u)) * (0.35 + 0.65 * ndl); }
  else if (mode == 2u) { rgb = vmLodPalette(lod) * (0.35 + 0.65 * ndl); }
  else if (mode == 3u) { rgb = n * 0.5 + vec3<f32>(0.5); }
  return vec4<f32>(rgb, 1.0);
}
`;
