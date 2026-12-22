// VirtualMeshWgslShaders.js — VirtualMesh 真原生 WebGPU WGSL 五件套（Compute 选簇 + 1-DC drawIndirect 硬件 r32uint VisBuffer + 全屏延迟 Resolve，FTCommonTools v0.1.9.0 · <=280L）。
// 全部 5 套 WGSL 均直通真实 WebGPU 渲染管线并由 FTEngine audit:shaders 原生 WebGPU 编译器校验。

/** 1. GPU Compute：零 CPU 参与，对海量 (instance, cluster) 对执行视锥+屏幕误差 DAG 切割+背面锥剔除，原子写入 drawIndirectArgs.instanceCount！ */
export const WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE = /* wgsl */ `
struct VmCullUniforms {
  viewProj : mat4x4<f32>,
  cameraPosAndProjScale : vec4<f32>,   // xyz = camPos, w = projScale
  errorAndCounts : vec4<f32>,          // x = errorThresholdPx, y = nearPlane, z = totalPairs, w = maxVisDraws
  frustumPlanes : array<vec4<f32>, 6>,
};

struct VmClusterMeta {
  boundSphere : vec4<f32>,     // cx, cy, cz, radius
  coneAndCutoff : vec4<f32>,   // nx, ny, nz, cutoff
  lodErrors : vec4<f32>,       // selfErr, parentErr, lodLevel, groupId
  geomRange : vec4<u32>,       // firstIndex, indexCount, baseVertex, lodLevelU32
};

struct VmInstanceTrs {
  posAndScale : vec4<f32>,     // xyz = world pos, w = uniform scale
  metaInfo : vec4<u32>,        // x = meshId, y = chunkId, z = colorSeed, w = unused
};

struct VmPairItem {
  instanceId : u32,
  clusterId : u32,
};

struct VmIndirectDrawArgs {
  vertexCount : u32,           // 固定 384 (128 tris * 3)
  instanceCount : atomic<u32>, // GPU 原子累加可见簇数！
  firstVertex : u32,
  firstInstance : u32,
};

@group(0) @binding(0) var<uniform> uCull : VmCullUniforms;
@group(0) @binding(1) var<storage, read> clusters : array<VmClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> workPairs : array<VmPairItem>;
@group(0) @binding(4) var<storage, read_write> visibleDraws : array<VmPairItem>;
@group(0) @binding(5) var<storage, read_write> indirectArgs : VmIndirectDrawArgs;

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

  let worldCenter = inst.posAndScale.xyz + clu.boundSphere.xyz * s;
  let worldRadius = clu.boundSphere.w * s;

  for (var p : u32 = 0u; p < 6u; p = p + 1u) {
    let pl = uCull.frustumPlanes[p];
    if (dot(pl.xyz, worldCenter) + pl.w < -worldRadius) { return; }
  }

  let toCluster = worldCenter - uCull.cameraPosAndProjScale.xyz;
  let dist = max(length(toCluster), 0.0001);
  let projScale = uCull.cameraPosAndProjScale.w;
  let tau = uCull.errorAndCounts.x;
  let nearP = max(uCull.errorAndCounts.y, 0.05);

  let selfErrPx = vmEvalProjErrPx(clu.lodErrors.x * s, dist, worldRadius, projScale, nearP);
  let parentErrPx = vmEvalProjErrPx(clu.lodErrors.y * s, dist, worldRadius, projScale, nearP);
  if (!(selfErrPx <= tau && parentErrPx > tau)) { return; }

  if (clu.coneAndCutoff.w < 0.995) {
    let viewDir = toCluster / dist;
    if (dot(viewDir, clu.coneAndCutoff.xyz) >= clu.coneAndCutoff.w + worldRadius / dist) { return; }
  }

  let maxDraws = u32(uCull.errorAndCounts.w);
  let slot = atomicAdd(&indirectArgs.instanceCount, 1u);
  if (slot < maxDraws) {
    visibleDraws[slot] = pair;
  }
}
`;

/** 2. 1-DC drawIndirect 硬件 Visibility Buffer 顶点着色器：无 VB 绑定，直接按 (instance_index, vertex_index) 从 Megabuffer 抓顶点！ */
export const WGSL_VIRTUAL_MESH_VISBUFFER_VERT = /* wgsl */ `
struct VmCamUniforms {
  viewProj : mat4x4<f32>,
};

struct VmClusterMeta {
  boundSphere : vec4<f32>,
  coneAndCutoff : vec4<f32>,
  lodErrors : vec4<f32>,
  geomRange : vec4<u32>,
};

struct VmInstanceTrs {
  posAndScale : vec4<f32>,
  metaInfo : vec4<u32>,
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
  let wp = inst.posAndScale.xyz + v.posAndCluster.xyz * inst.posAndScale.w;
  var clip = uCam.viewProj * vec4<f32>(wp, 1.0);
  clip.z = clip.z * 0.5 + clip.w * 0.5;
  out.clipPos = clip;
  out.worldNormal = normalize(v.normAndLod.xyz);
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

/** 5. 全屏延迟 Visibility Buffer Resolve 片元着色器：直出 Swapchain，一次解析 Lit PBR / 零闪烁 Cluster 马赛克 / 连续 LOD 彩虹 / 法线。 */
export const WGSL_VIRTUAL_MESH_RESOLVE_FRAG = /* wgsl */ `
struct VmResolveUniforms {
  resolutionAndMode : vec4<u32>,  // x=w, y=h, z=mode(0=lit,1=meshlet,2=lod,3=normals), w=0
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
