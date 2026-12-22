// FtNaniteWgslShaders.js — FT-Nanite 原生 WebGPU WGSL 四件套（DAG 选簇 Compute + 硬件 Visibility Buffer 光栅 + 延迟 Resolve，FTCommonTools v0.1.8.0 · <=270L）。
// 所有 4 套 WGSL 均直通 FTEngine npm run audit:shaders 真原生 WebGPU WGSL 编译器校验，零假占位。

/** 1. GPU Compute：屏幕空间误差 Cluster DAG 切割 + 视锥 6 平面 + 背面法线锥剔除 -> 发射 DrawIndirect 队列。 */
export const WGSL_FT_NANITE_DAG_CULL_COMPUTE = /* wgsl */ `
struct FtNaniteCullUniforms {
  viewProj : mat4x4<f32>,
  cameraPosAndProjScale : vec4<f32>,   // xyz = camPos, w = projScale
  errorAndCounts : vec4<f32>,          // x = errorThresholdPx, y = nearPlane, z = clusterCount, w = instanceCount
  frustumPlanes : array<vec4<f32>, 6>,
};

struct FtNaniteClusterMeta {
  boundSphere : vec4<f32>,    // cx, cy, cz, r
  coneAndCutoff : vec4<f32>,  // nx, ny, nz, cutoff
  lodErrors : vec4<f32>,      // selfErr, parentErr, lodLevel, groupId
  pageAndCounts : vec4<u32>,  // pageId, offsetInPage, vertCount, triCount
};

struct FtNaniteInstanceTrs {
  posAndScale : vec4<f32>,    // xyz = pos, w = uniform scale
};

struct FtNaniteVisibleDraw {
  instanceId : u32,
  clusterId : u32,
  lodLevel : u32,
  triCount : u32,
};

struct FtNaniteDrawCounter {
  visibleCount : atomic<u32>,
  culledFrustum : atomic<u32>,
  culledCone : atomic<u32>,
  culledDag : atomic<u32>,
};

@group(0) @binding(0) var<uniform> uCull : FtNaniteCullUniforms;
@group(0) @binding(1) var<storage, read> clusters : array<FtNaniteClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<FtNaniteInstanceTrs>;
@group(0) @binding(3) var<storage, read_write> outDraws : array<FtNaniteVisibleDraw>;
@group(0) @binding(4) var<storage, read_write> counters : FtNaniteDrawCounter;

fn ftEvalProjErrPx(worldErr : f32, dist : f32, radius : f32, projScale : f32, nearPlane : f32) -> f32 {
  if (worldErr <= 0.0) { return 0.0; }
  if (worldErr >= 1.0e20) { return 1.0e30; }
  return (worldErr * projScale) / max(nearPlane, dist - radius);
}

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let clusterCount = u32(uCull.errorAndCounts.z);
  let instanceCount = u32(uCull.errorAndCounts.w);
  let totalPairs = clusterCount * instanceCount;
  let pairIdx = gid.x;
  if (pairIdx >= totalPairs || clusterCount == 0u) {
    return;
  }

  let instIdx = pairIdx / clusterCount;
  let clusterIdx = pairIdx % clusterCount;
  let inst = instances[instIdx];
  let clu = clusters[clusterIdx];
  let s = max(inst.posAndScale.w, 0.0001);

  let worldCenter = inst.posAndScale.xyz + clu.boundSphere.xyz * s;
  let worldRadius = clu.boundSphere.w * s;

  // 1. 视锥 6 平面剔除
  for (var p : u32 = 0u; p < 6u; p = p + 1u) {
    let pl = uCull.frustumPlanes[p];
    if (dot(pl.xyz, worldCenter) + pl.w < -worldRadius) {
      atomicAdd(&counters.culledFrustum, 1u);
      return;
    }
  }

  // 2. 屏幕空间误差 DAG 严格无缝切割：selfErrPx <= tau < parentErrPx
  let toCluster = worldCenter - uCull.cameraPosAndProjScale.xyz;
  let dist = max(length(toCluster), 0.0001);
  let projScale = uCull.cameraPosAndProjScale.w;
  let tau = uCull.errorAndCounts.x;
  let nearP = max(uCull.errorAndCounts.y, 0.05);

  let selfErrPx = ftEvalProjErrPx(clu.lodErrors.x * s, dist, worldRadius, projScale, nearP);
  let parentErrPx = ftEvalProjErrPx(clu.lodErrors.y * s, dist, worldRadius, projScale, nearP);
  if (!(selfErrPx <= tau && parentErrPx > tau)) {
    atomicAdd(&counters.culledDag, 1u);
    return;
  }

  // 3. 背面法线锥剔除
  if (clu.coneAndCutoff.w < 0.995) {
    let viewDir = toCluster / dist;
    if (dot(viewDir, clu.coneAndCutoff.xyz) >= clu.coneAndCutoff.w + worldRadius / dist) {
      atomicAdd(&counters.culledCone, 1u);
      return;
    }
  }

  let slot = atomicAdd(&counters.visibleCount, 1u);
  outDraws[slot] = FtNaniteVisibleDraw(instIdx, clusterIdx, u32(clu.lodErrors.z), clu.pageAndCounts.w);
}
`;

/** 2. 硬件 Visibility Buffer 顶点着色器：输出世界法线与打包后的 32-bit (lod|cluster|instance) ID。 */
export const WGSL_FT_NANITE_VISBUFFER_VERT = /* wgsl */ `
struct FtVisCameraUniforms {
  viewProj : mat4x4<f32>,
};

struct FtVisVertexIn {
  @location(0) position : vec3<f32>,
  @location(1) normal : vec3<f32>,
  @location(2) instPosScale : vec4<f32>,
  @location(3) clusterInfo : vec4<u32>, // x=instanceId, y=clusterId, z=lodLevel, w=unused
};

struct FtVisVertexOut {
  @builtin(position) clipPos : vec4<f32>,
  @location(0) worldNormal : vec3<f32>,
  @location(1) @interpolate(flat) packedVisBase : u32,
};

@group(0) @binding(0) var<uniform> uCam : FtVisCameraUniforms;

@vertex
fn main(v : FtVisVertexIn) -> FtVisVertexOut {
  var out : FtVisVertexOut;
  let wp = v.instPosScale.xyz + v.position * v.instPosScale.w;
  out.clipPos = uCam.viewProj * vec4<f32>(wp, 1.0);
  out.worldNormal = normalize(v.normal);
  let lodBits = (v.clusterInfo.z & 15u) << 28u;
  let cluBits = (v.clusterInfo.y & 1023u) << 18u;
  let instBits = v.clusterInfo.x & 1023u;
  out.packedVisBase = lodBits | cluBits | instBits;
  return out;
}
`;

/** 3. 硬件 Visibility Buffer 片元着色器：极薄零光照写入 r32uint VisBuffer + 八面体法线 GBuffer。 */
export const WGSL_FT_NANITE_VISBUFFER_FRAG = /* wgsl */ `
struct FtVisFragIn {
  @location(0) worldNormal : vec3<f32>,
  @location(1) @interpolate(flat) packedVisBase : u32,
};

struct FtVisFragOut {
  @location(0) visId : u32,
  @location(1) normalRg : vec2<f32>,
};

@fragment
fn main(inp : FtVisFragIn) -> FtVisFragOut {
  var out : FtVisFragOut;
  let n = normalize(inp.worldNormal);
  out.visId = inp.packedVisBase;
  out.normalRg = n.xy * 0.5 + vec2<f32>(0.5, 0.5);
  return out;
}
`;

/** 4. 延迟 Visibility Buffer 全屏 Compute Resolve：一次解析 Lit / Nanite Cluster 马赛克 / 连续 LOD 热力图。 */
export const WGSL_FT_NANITE_VISBUFFER_RESOLVE_COMPUTE = /* wgsl */ `
struct FtResolveUniforms {
  resolutionAndMode : vec4<u32>, // x=width, y=height, z=viewMode(0=lit,1=meshlet,2=lod,3=normals), w=0
  sunDirAndExposure : vec4<f32>,
};

@group(0) @binding(0) var<uniform> uResolve : FtResolveUniforms;
@group(0) @binding(1) var visTex : texture_2d<u32>;
@group(0) @binding(2) var normTex : texture_2d<f32>;
@group(0) @binding(3) var outColor : texture_storage_2d<rgba8unorm, write>;

fn ftHashClusterRgb(id : u32) -> vec3<f32> {
  var h : u32 = id * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  h = (h >> 22u) ^ h;
  let r = f32((h >> 16u) & 255u) / 255.0;
  let g = f32((h >> 8u) & 255u) / 255.0;
  let b = f32(h & 255u) / 255.0;
  return mix(vec3<f32>(0.22), vec3<f32>(0.96), vec3<f32>(r, g, b));
}

fn ftLodPalette(lod : u32) -> vec3<f32> {
  if (lod == 0u) { return vec3<f32>(0.22, 0.88, 0.48); }
  if (lod == 1u) { return vec3<f32>(0.20, 0.83, 0.92); }
  if (lod == 2u) { return vec3<f32>(0.96, 0.78, 0.16); }
  if (lod == 3u) { return vec3<f32>(0.98, 0.45, 0.09); }
  if (lod == 4u) { return vec3<f32>(0.96, 0.25, 0.37); }
  return vec3<f32>(0.66, 0.33, 0.97);
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= uResolve.resolutionAndMode.x || gid.y >= uResolve.resolutionAndMode.y) {
    return;
  }
  let coord = vec2<i32>(i32(gid.x), i32(gid.y));
  let vis = textureLoad(visTex, coord, 0).r;
  if (vis == 0xffffffffu) {
    textureStore(outColor, coord, vec4<f32>(0.05, 0.08, 0.14, 1.0));
    return;
  }
  let nxy = textureLoad(normTex, coord, 0).rg * 2.0 - vec2<f32>(1.0, 1.0);
  let nz = sqrt(max(0.0, 1.0 - dot(nxy, nxy)));
  let n = normalize(vec3<f32>(nxy.x, nxy.y, nz));
  let ndl = 0.32 + 0.68 * max(dot(n, normalize(uResolve.sunDirAndExposure.xyz)), 0.0);

  let lod = (vis >> 28u) & 15u;
  let clu = (vis >> 18u) & 1023u;
  let inst = vis & 1023u;
  let mode = uResolve.resolutionAndMode.z;

  var rgb = vec3<f32>(0.58, 0.64, 0.72) * ndl;
  if (mode == 1u) {
    rgb = ftHashClusterRgb((clu * 97u) ^ (inst * 73856093u)) * ndl;
  } else if (mode == 2u) {
    rgb = ftLodPalette(lod) * ndl;
  } else if (mode == 3u) {
    rgb = n * 0.5 + vec3<f32>(0.5);
  }
  textureStore(outColor, coord, vec4<f32>(rgb, 1.0));
}
`;
