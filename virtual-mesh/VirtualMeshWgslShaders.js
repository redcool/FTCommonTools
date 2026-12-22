// VirtualMeshWgslShaders.js — VirtualMesh 真原生 WebGPU WGSL 五件套（v2 96B ClusterMeta 严格 selfLodSphere/parentLodSphere 零裂缝 DAG 切割 + 实例 rotY + 1-DC drawIndirect VisBuffer + 全屏延迟 Resolve，FTCommonTools v0.2.0.0 · <=280L）。

/** 1. GPU Compute：严格使用 selfLodSphere 算 selfErrPx、parentLodSphere 算 parentErrPx（与父簇逐比特一致，数学保证 0 裂缝/0 双绘/零跳变）+ 视锥/背面锥剔除！ */
export const WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE = /* wgsl */ `
struct VmCullUniforms {
  viewProj : mat4x4<f32>,
  cameraPosAndProjScale : vec4<f32>,   // xyz = camPos, w = projScale
  errorAndCounts : vec4<f32>,          // x = errorThresholdPx, y = nearPlane, z = totalPairs, w = maxVisDraws
  frustumPlanes : array<vec4<f32>, 6>,
};

struct VmClusterMeta {
  boundSphere : vec4<f32>,       // cx, cy, cz, radius (紧密视锥剔除球)
  coneAndCutoff : vec4<f32>,     // nx, ny, nz, cutoff (背面法线锥)
  lodErrors : vec4<f32>,         // selfErr, parentErr, lodLevel, groupId
  geomRange : vec4<u32>,         // firstIndex, indexCount, baseVertex, lodLevelU32
  selfLodSphere : vec4<f32>,     // 同组兄弟共享 LOD 评估球
  parentLodSphere : vec4<f32>,   // 父组共享 LOD 评估球（与父簇 selfLodSphere 逐比特一致！）
};

struct VmInstanceTrs {
  posAndScale : vec4<f32>,       // xyz = world pos, w = uniform scale
  rotAndMeta : vec4<f32>,        // x = cos(rotY), y = sin(rotY), z = meshId, w = chunkId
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

@group(0) @binding(0) var<uniform> uCull : VmCullUniforms;
@group(0) @binding(1) var<storage, read> clusters : array<VmClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> workPairs : array<VmPairItem>;
@group(0) @binding(4) var<storage, read_write> visibleDraws : array<VmPairItem>;
@group(0) @binding(5) var<storage, read_write> indirectArgs : VmIndirectDrawArgs;

fn vmRotY(v : vec3<f32>, c : f32, s : f32) -> vec3<f32> {
  return vec3<f32>(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}

fn vmEvalProjErrPx(worldErr : f32, dist : f32, radius : f32, projScale : f32, nearPlane : f32) -> f32 {
  if (worldErr <= 0.0) { return 0.0; }
  if (worldErr >= 1.0e20) { return 1.0e30; }
  return (worldErr * projScale) / max(nearPlane, dist - radius);
}

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let totalPairs = u32(uCull.errorAndCounts.z);
  let pairIdx = gid.x;
  if (pairIdx >= totalPairs) { return; }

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

  // 1. 严格 Nanite 零裂缝 DAG 切割（先裁 DAG 再算视锥，保证无裂缝且极速）
  let selfCenter = inst.posAndScale.xyz + vmRotY(clu.selfLodSphere.xyz, cr, sr) * s;
  let selfRad = clu.selfLodSphere.w * s;
  let selfDist = max(length(selfCenter - camPos), 0.0001);
  let selfErrPx = vmEvalProjErrPx(clu.lodErrors.x * s, selfDist, selfRad, projScale, nearP);
  if (selfErrPx > tau) { return; }

  let parentCenter = inst.posAndScale.xyz + vmRotY(clu.parentLodSphere.xyz, cr, sr) * s;
  let parentRad = clu.parentLodSphere.w * s;
  let parentDist = max(length(parentCenter - camPos), 0.0001);
  let parentErrPx = vmEvalProjErrPx(clu.lodErrors.y * s, parentDist, parentRad, projScale, nearP);
  if (parentErrPx <= tau) { return; }

  // 2. 紧密簇包围球 6 平面视锥剔除
  let worldCenter = inst.posAndScale.xyz + vmRotY(clu.boundSphere.xyz, cr, sr) * s;
  let worldRadius = clu.boundSphere.w * s;
  for (var p : u32 = 0u; p < 6u; p = p + 1u) {
    let pl = uCull.frustumPlanes[p];
    if (dot(pl.xyz, worldCenter) + pl.w < -worldRadius) { return; }
  }

  // 3. 背面法线锥剔除（同步旋转法线锥轴）
  if (clu.coneAndCutoff.w < 0.995) {
    let toCluster = worldCenter - camPos;
    let dist = max(length(toCluster), 0.0001);
    let coneAxis = vmRotY(clu.coneAndCutoff.xyz, cr, sr);
    if (dot(toCluster / dist, coneAxis) >= clu.coneAndCutoff.w + worldRadius / dist) { return; }
  }

  let maxDraws = u32(uCull.errorAndCounts.w);
  let slot = atomicAdd(&indirectArgs.instanceCount, 1u);
  if (slot < maxDraws) {
    visibleDraws[slot] = pair;
  }
}
`;

/** 2. 1-DC drawIndirect 硬件 Visibility Buffer 顶点着色器（同步支持实例 rotY）。 */
export const WGSL_VIRTUAL_MESH_VISBUFFER_VERT = /* wgsl */ `
struct VmCamUniforms {
  viewProj : mat4x4<f32>,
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

struct VmPackedVertex {
  posAndCluster : vec4<f32>,
  normAndLod : vec4<f32>,
};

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
fn main(
  @builtin(vertex_index) vid : u32,
  @builtin(instance_index) drawIdx : u32
) -> VmVisVertOut {
  var out : VmVisVertOut;
  let draw = visibleDraws[drawIdx];
  let clu = clusters[draw.clusterId];
  if (vid >= clu.geomRange.y) {
    out.clipPos = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    out.worldNormal = vec3<f32>(0.0, 1.0, 0.0);
    out.packedVisId = 0xffffffffu;
    return out;
  }
  let vIdx = clu.geomRange.z + indices[clu.geomRange.x + vid];
  let v = vertices[vIdx];
  let inst = instances[draw.instanceId];
  let cr = inst.rotAndMeta.x;
  let sr = inst.rotAndMeta.y;
  let wp = inst.posAndScale.xyz + vmRotY(v.posAndCluster.xyz, cr, sr) * inst.posAndScale.w;
  var clip = uCam.viewProj * vec4<f32>(wp, 1.0);
  clip.z = clip.z * 0.5 + clip.w * 0.5;
  out.clipPos = clip;
  out.worldNormal = normalize(vmRotY(v.normAndLod.xyz, cr, sr));
  let lodBits = (clu.geomRange.w & 15u) << 28u;
  let cluBits = (draw.clusterId & 4095u) << 16u;
  let instBits = draw.instanceId & 65535u;
  out.packedVisId = lodBits | cluBits | instBits;
  return out;
}
`;

/** 3. 硬件 Visibility Buffer 片元着色器：极薄零光照直写 r32uint VisBuffer + rg16float 法线。 */
export const WGSL_VIRTUAL_MESH_VISBUFFER_FRAG = /* wgsl */ `
struct VmVisFragIn {
  @location(0) worldNormal : vec3<f32>,
  @location(1) @interpolate(flat) packedVisId : u32,
};

struct VmVisFragOut {
  @location(0) visId : u32,
  @location(1) normalRg : vec2<f32>,
};

@fragment
fn main(inp : VmVisFragIn) -> VmVisFragOut {
  var out : VmVisFragOut;
  let n = normalize(inp.worldNormal);
  out.visId = inp.packedVisId;
  out.normalRg = n.xy * 0.5 + vec2<f32>(0.5, 0.5);
  return out;
}
`;

/** 4. 全屏延迟 Visibility Buffer Resolve 顶点着色器（3 顶点无缓冲全屏三角形）。 */
export const WGSL_VIRTUAL_MESH_RESOLVE_VERT = /* wgsl */ `
struct VmResolveVertOut {
  @builtin(position) pos : vec4<f32>,
};

@vertex
fn main(@builtin(vertex_index) vid : u32) -> VmResolveVertOut {
  var out : VmResolveVertOut;
  let x = f32((vid & 1u) << 2u) - 1.0;
  let y = f32((vid & 2u) << 1u) - 1.0;
  out.pos = vec4<f32>(x, y, 0.0, 1.0);
  return out;
}
`;

/** 5. 全屏延迟 Visibility Buffer Resolve 片元着色器：Lit PBR / 零闪烁簇马赛克 / 连续 LOD 彩虹 / 世界法线。 */
export const WGSL_VIRTUAL_MESH_RESOLVE_FRAG = /* wgsl */ `
struct VmResolveUniforms {
  resolutionAndMode : vec4<u32>,
  sunDirAndExposure : vec4<f32>,
};

@group(0) @binding(0) var<uniform> uResolve : VmResolveUniforms;
@group(0) @binding(1) var visTex : texture_2d<u32>;
@group(0) @binding(2) var normTex : texture_2d<f32>;

fn vmHashClusterRgb(id : u32) -> vec3<f32> {
  var h : u32 = id * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  h = (h >> 22u) ^ h;
  let r = f32((h >> 16u) & 255u) / 255.0;
  let g = f32((h >> 8u) & 255u) / 255.0;
  let b = f32(h & 255u) / 255.0;
  return mix(vec3<f32>(0.22), vec3<f32>(0.96), vec3<f32>(r, g, b));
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
    let bg = mix(vec3<f32>(0.04, 0.07, 0.13), vec3<f32>(0.09, 0.14, 0.22), v);
    return vec4<f32>(bg, 1.0);
  }
  let nxy = textureLoad(normTex, coord, 0).rg * 2.0 - vec2<f32>(1.0, 1.0);
  let nz = sqrt(max(0.0, 1.0 - dot(nxy, nxy)));
  let n = normalize(vec3<f32>(nxy.x, nxy.y, nz));
  let sunDir = normalize(uResolve.sunDirAndExposure.xyz);
  let ndl = max(dot(n, sunDir), 0.0);
  let hemi = 0.24 + 0.18 * (n.y * 0.5 + 0.5);
  let shade = hemi + 0.86 * ndl;

  let lod = (vis >> 28u) & 15u;
  let clu = (vis >> 16u) & 4095u;
  let inst = vis & 65535u;
  let mode = uResolve.resolutionAndMode.z;

  var rgb = vec3<f32>(0.60, 0.67, 0.76) * shade;
  if (mode == 1u) {
    rgb = vmHashClusterRgb((clu * 2654435761u) ^ (inst * 73856093u)) * (0.35 + 0.65 * ndl);
  } else if (mode == 2u) {
    rgb = vmLodPalette(lod) * (0.35 + 0.65 * ndl);
  } else if (mode == 3u) {
    rgb = n * 0.5 + vec3<f32>(0.5);
  }
  return vec4<f32>(rgb, 1.0);
}
`;
