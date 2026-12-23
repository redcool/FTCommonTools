// VirtualMeshPbrResolveWgsl.js — VirtualMesh 纯 4B/px VisBuffer 齐次解析重心坐标+解析 ddx/ddy + Albedo/ORM/Normal Texture2DArray FT_PBR + SH9 GI + Power 3/5/9-Tap CSM WGSL（FTCommonTools v0.2.5.0 · <=370L）。
// 严格遵守 WebGPU 核心底线：Resolve 片元阶段仅绑定 7 个 Storage Buffer（<= 8），零八面体法线损耗、零 2×2 边界接缝伪影！

/** 1. GPU-Driven 阴影视锥+粗 DAG 裁剪（每个 CSM 级联仅跑一次 Compute → 1 次 drawIndirect 画完亿级面阴影！）。 */
export const WGSL_VIRTUAL_MESH_SHADOW_CULL_COMPUTE = /* wgsl */ `
struct VmShadowCullUniforms {
  lightViewProj : mat4x4<f32>,
  frustumPlanes : array<vec4<f32>, 6>,
  camPosAndShadowTau : vec4<f32>, // xyz = mainCamPos, w = shadowErrorTexels
  projAndCounts : vec4<f32>,      // x = orthoTexelsPerMeter, y = nearP, z = maxDraws, w = cascadeIdx
};
struct VmClusterMeta {
  boundSphere : vec4<f32>, coneAndCutoff : vec4<f32>, lodErrors : vec4<f32>,
  geomRange : vec4<u32>, selfLodSphere : vec4<f32>, parentLodSphere : vec4<f32>,
};
struct VmGpuPageEntry { slotBaseVertex : u32, slotFirstIndex : u32, activeMinLod : u32, missingChildPage : u32, };
struct VmInstanceTrs { posAndScale : vec4<f32>, rotAndMeta : vec4<f32>, };
struct VmTaskTile { instanceId : u32, clusterStart : u32, clusterCount : u32, _pad : u32, };
struct VmPairItem { instanceId : u32, clusterId : u32, };
struct VmIndirectDrawArgs { vertexCount : u32, instanceCount : atomic<u32>, firstVertex : u32, firstInstance : u32, };

struct VmDispatchCountRead { wgX : u32, wgY : u32, wgZ : u32, count : u32, };
@group(0) @binding(0) var<uniform> uSc : VmShadowCullUniforms;
@group(0) @binding(1) var<storage, read> clusters : array<VmClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> taskTiles : array<VmTaskTile>;
@group(0) @binding(4) var<storage, read_write> shadowDraws : array<VmPairItem>;
@group(0) @binding(5) var<storage, read_write> shadowIndirect : VmIndirectDrawArgs;
@group(0) @binding(6) var<storage, read> pageTable : array<VmGpuPageEntry>;
@group(0) @binding(7) var<storage, read> tileDispRead : VmDispatchCountRead;

fn smRotY(v : vec3<f32>, c : f32, s : f32) -> vec3<f32> {
  return vec3<f32>(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}
fn smEvalOrthoErr(wErr : f32, texelsPerMeter : f32) -> f32 {
  if (wErr <= 0.0) { return 0.0; }
  if (wErr >= 1.0e20) { return 1.0e30; }
  return wErr * texelsPerMeter;
}

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(workgroup_id) wgId : vec3<u32>, @builtin(num_workgroups) numWg : vec3<u32>, @builtin(local_invocation_id) lid : vec3<u32>) {
  let totalTiles = min(tileDispRead.count, arrayLength(&taskTiles));
  let tau = uSc.camPosAndShadowTau.w;
  let tpm = uSc.projAndCounts.x;
  let maxD = u32(uSc.projAndCounts.z);
  let pCnt = arrayLength(&pageTable);

  for (var tileIdx : u32 = wgId.x; tileIdx < totalTiles; tileIdx = tileIdx + max(1u, numWg.x)) {
    let tile = taskTiles[tileIdx];
    let inst = instances[tile.instanceId];
    let s = max(inst.posAndScale.w, 0.0001);
    let cr = inst.rotAndMeta.x; let sr = inst.rotAndMeta.y;
    for (var k : u32 = 0u; k < 4u; k = k + 1u) {
      let localIdx = lid.x + k * 64u;
      if (localIdx >= tile.clusterCount) { break; }
      let cid = tile.clusterStart + localIdx;
      let clu = clusters[cid];
      let pEntry = pageTable[min(u32(max(0.0, round(clu.lodErrors.z))), pCnt - 1u)];
      let cluLod = clu.geomRange.w;
      if (pEntry.slotBaseVertex == 0xffffffffu || cluLod < pEntry.activeMinLod) { continue; }
      let selfErr = smEvalOrthoErr(clu.lodErrors.x * s, tpm);
      let parErr = smEvalOrthoErr(clu.lodErrors.y * s, tpm);
      if (parErr <= tau || (selfErr > tau && cluLod > pEntry.activeMinLod)) { continue; }
      let wc = inst.posAndScale.xyz + smRotY(clu.boundSphere.xyz, cr, sr) * s;
      let wr = clu.boundSphere.w * s;
      var culled : bool = false;
      for (var p : u32 = 0u; p < 6u; p = p + 1u) {
        let pl = uSc.frustumPlanes[p];
        if (dot(pl.xyz, wc) + pl.w < -wr) { culled = true; break; }
      }
      if (culled) { continue; }
      let slot = atomicAdd(&shadowIndirect.instanceCount, 1u);
      if (slot < maxD) { shadowDraws[slot] = VmPairItem(tile.instanceId, cid); }
    }
  }
}
`;

/** 2. 极薄零片元 CSM 深度顶点着色器（直接从 GPU Page Pool 光栅化至 depth32float 级联层）。 */
export const WGSL_VIRTUAL_MESH_SHADOW_VERT = /* wgsl */ `
struct VmShadowCam { lightViewProj : mat4x4<f32>, };
struct VmClusterMeta {
  boundSphere : vec4<f32>, coneAndCutoff : vec4<f32>, lodErrors : vec4<f32>,
  geomRange : vec4<u32>, selfLodSphere : vec4<f32>, parentLodSphere : vec4<f32>,
};
struct VmGpuPageEntry { slotBaseVertex : u32, slotFirstIndex : u32, activeMinLod : u32, missingChildPage : u32, };
struct VmInstanceTrs { posAndScale : vec4<f32>, rotAndMeta : vec4<f32>, };
struct VmPairItem { instanceId : u32, clusterId : u32, };
struct VmPackedVertex { posAndU : vec4<f32>, normAndV : vec4<f32>, };

@group(0) @binding(0) var<uniform> uCam : VmShadowCam;
@group(0) @binding(1) var<storage, read> clusters : array<VmClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> shadowDraws : array<VmPairItem>;
@group(0) @binding(4) var<storage, read> vertices : array<VmPackedVertex>;
@group(0) @binding(5) var<storage, read> indices : array<u32>;
@group(0) @binding(6) var<storage, read> pageTable : array<VmGpuPageEntry>;

fn svRotY(v : vec3<f32>, c : f32, s : f32) -> vec3<f32> {
  return vec3<f32>(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}

@vertex
fn main(@builtin(vertex_index) vid : u32, @builtin(instance_index) drawIdx : u32) -> @builtin(position) vec4<f32> {
  if (drawIdx >= arrayLength(&shadowDraws)) { return vec4<f32>(0.0, 0.0, 2.0, 1.0); }
  let draw = shadowDraws[drawIdx];
  let clu = clusters[draw.clusterId];
  let pEntry = pageTable[min(u32(max(0.0, round(clu.lodErrors.z))), arrayLength(&pageTable) - 1u)];
  if (vid >= clu.geomRange.y || pEntry.slotBaseVertex == 0xffffffffu) { return vec4<f32>(0.0, 0.0, 2.0, 1.0); }
  let v = vertices[pEntry.slotBaseVertex + clu.geomRange.z + indices[pEntry.slotFirstIndex + clu.geomRange.x + vid]];
  let inst = instances[draw.instanceId];
  let wp = inst.posAndScale.xyz + svRotY(v.posAndU.xyz, inst.rotAndMeta.x, inst.rotAndMeta.y) * inst.posAndScale.w;
  var clip = uCam.lightViewProj * vec4<f32>(wp, 1.0);
  clip.z = clip.z * 0.5 + clip.w * 0.5;
  return clip;
}
`;

/** 3. 纯 4B/px r32uint VisBuffer 全屏延迟 Resolve（齐次裁剪空间解析重心坐标 + 解析 ddx/ddy + 3×Texture2DArray FT_PBR + SH9 + Power 3/5/9-Tap CSM + ACES）。 */
export const WGSL_VIRTUAL_MESH_FT_PBR_RESOLVE_FRAG = /* wgsl */ `
struct VmPbrResolveUniforms {
  viewProj : mat4x4<f32>,
  lightVP0 : mat4x4<f32>,
  lightVP1 : mat4x4<f32>,
  lightVP2 : mat4x4<f32>,
  resolutionAndMode : vec4<u32>,   // x=w, y=h, z=mode(0=lit,1=meshlet,2=lod,3=normals,4=csm,5=uv), w=shadowFilter(0..4)
  camPosAndFog : vec4<f32>,        // xyz = camPos, w = fogDensity
  sunDirAndIntensity : vec4<f32>,  // xyz = sunDir, w = sunIntensity
  sunColorAndBias : vec4<f32>,     // rgb = sunColor, w = pcfRadiusTexels
  cascadeSplits : vec4<f32>,       // x = split0, y = split1, z = split2, w = shadowMapSize
  shCoeffs : array<vec4<f32>, 9>,
};
struct VmClusterMeta {
  boundSphere : vec4<f32>, coneAndCutoff : vec4<f32>, lodErrors : vec4<f32>,
  geomRange : vec4<u32>, selfLodSphere : vec4<f32>, parentLodSphere : vec4<f32>,
};
struct VmGpuPageEntry { slotBaseVertex : u32, slotFirstIndex : u32, activeMinLod : u32, missingChildPage : u32, };
struct VmInstanceTrs { posAndScale : vec4<f32>, rotAndMeta : vec4<f32>, };
struct VmPairItem { instanceId : u32, clusterId : u32, };
struct VmPackedVertex { posAndU : vec4<f32>, normAndV : vec4<f32>, };
struct VmMaterialEntry {
  albedoAndRough : vec4<f32>,      // rgb = tintColor, a = roughnessScale
  metalAndPattern : vec4<f32>,     // x = metallicScale, y = aoStrength, z = emissiveStr, w = texLayerId
  emissiveAndDetail : vec4<f32>,   // rgb = emissiveColor, w = uvTiling
  extra : vec4<f32>,               // x = rimFactor, y = weatherDust, z = bumpStr, w = pad
};

@group(0) @binding(0) var<uniform> uRes : VmPbrResolveUniforms;
@group(0) @binding(1) var<storage, read> clusters : array<VmClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> visibleDraws : array<VmPairItem>;
@group(0) @binding(4) var<storage, read> vertices : array<VmPackedVertex>;
@group(0) @binding(5) var<storage, read> indices : array<u32>;
@group(0) @binding(6) var<storage, read> pageTable : array<VmGpuPageEntry>;
@group(0) @binding(7) var<storage, read> materials : array<VmMaterialEntry>;
@group(0) @binding(8) var visTex : texture_2d<u32>;
@group(0) @binding(9) var csmTex : texture_depth_2d_array;
@group(0) @binding(10) var shadowCmpSampler : sampler_comparison;
@group(0) @binding(11) var albedoArrayTex : texture_2d_array<f32>;
@group(0) @binding(12) var ormArrayTex : texture_2d_array<f32>;
@group(0) @binding(13) var normalArrayTex : texture_2d_array<f32>;
@group(0) @binding(14) var pbrSampler : sampler;

const POISSON9 : array<vec2<f32>, 9> = array<vec2<f32>, 9>(
  vec2<f32>(0.0, 0.0), vec2<f32>(0.94, 0.14), vec2<f32>(-0.88, -0.22),
  vec2<f32>(0.21, 0.91), vec2<f32>(-0.28, -0.89), vec2<f32>(0.64, -0.68),
  vec2<f32>(-0.62, 0.71), vec2<f32>(0.42, 0.36), vec2<f32>(-0.41, -0.39)
);

fn rvRotY(v : vec3<f32>, c : f32, s : f32) -> vec3<f32> {
  return vec3<f32>(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}
fn hash21(p : vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}

fn evalSh9Irradiance(n : vec3<f32>) -> vec3<f32> {
  var irr = uRes.shCoeffs[0].rgb * 0.282095;
  irr += uRes.shCoeffs[1].rgb * (0.488603 * n.y);
  irr += uRes.shCoeffs[2].rgb * (0.488603 * n.z);
  irr += uRes.shCoeffs[3].rgb * (0.488603 * n.x);
  irr += uRes.shCoeffs[4].rgb * (1.092548 * n.x * n.y);
  irr += uRes.shCoeffs[5].rgb * (1.092548 * n.y * n.z);
  irr += uRes.shCoeffs[6].rgb * (0.315392 * (3.0 * n.z * n.z - 1.0));
  irr += uRes.shCoeffs[7].rgb * (1.092548 * n.x * n.z);
  irr += uRes.shCoeffs[8].rgb * (0.546274 * (n.x * n.x - n.y * n.y));
  return max(irr, vec3<f32>(0.04, 0.045, 0.055));
}

// Power 包 4 档统一零变体阴影过滤：1=Hard 1-Tap | 2=Power 左上角 3-Tap(0.2/0.4/0.4 默认) | 3=Power 十字 5-Tap | 4=9-Tap 旋转 Poisson
fn sampleCsmShadow(wp : vec3<f32>, n : vec3<f32>, cascade : i32, lvp : mat4x4<f32>, fragXy : vec2<f32>, filterMode : u32) -> f32 {
  let slope = clamp(1.0 - max(dot(n, normalize(uRes.sunDirAndIntensity.xyz)), 0.0), 0.0, 1.0);
  let baseBias = select(select(0.08, 0.28, cascade == 1), 0.72, cascade >= 2);
  let wpBiased = wp + n * (baseBias * (1.0 + slope * 2.2));
  let clip = lvp * vec4<f32>(wpBiased, 1.0);
  let invW = 1.0 / max(clip.w, 0.0001);
  let u = clip.x * invW * 0.5 + 0.5; let v = 0.5 - clip.y * invW * 0.5; let z = (clip.z * 0.5 + clip.w * 0.5) * invW;
  let inBounds = u >= 0.01 && u <= 0.99 && v >= 0.01 && v <= 0.99 && z >= 0.0 && z <= 1.0;
  let uvSafe = clamp(vec2<f32>(u, v), vec2<f32>(0.002), vec2<f32>(0.998));
  let zBias = select(select(0.0008, 0.0014, cascade == 1), 0.0024, cascade >= 2) * (1.0 + slope * 1.8);
  let zSafe = clamp(z - zBias, 0.0, 1.0);
  let texel = 1.0 / max(uRes.cascadeSplits.w, 256.0); let psize = texel * max(0.5, uRes.sunColorAndBias.w);

  if (filterMode == 1u) { return select(1.0, textureSampleCompareLevel(csmTex, shadowCmpSampler, uvSafe, cascade, zSafe), inBounds); }
  if (filterMode == 2u) {
    let c0 = textureSampleCompareLevel(csmTex, shadowCmpSampler, uvSafe, cascade, zSafe);
    let cL = textureSampleCompareLevel(csmTex, shadowCmpSampler, clamp(uvSafe + vec2<f32>(-psize, 0.0), vec2<f32>(0.001), vec2<f32>(0.999)), cascade, zSafe);
    let cT = textureSampleCompareLevel(csmTex, shadowCmpSampler, clamp(uvSafe + vec2<f32>(0.0, -psize), vec2<f32>(0.001), vec2<f32>(0.999)), cascade, zSafe);
    return select(1.0, c0 * 0.2 + cL * 0.4 + cT * 0.4, inBounds);
  }
  if (filterMode == 3u) {
    let c0 = textureSampleCompareLevel(csmTex, shadowCmpSampler, uvSafe, cascade, zSafe);
    let cL = textureSampleCompareLevel(csmTex, shadowCmpSampler, clamp(uvSafe + vec2<f32>(-psize, 0.0), vec2<f32>(0.001), vec2<f32>(0.999)), cascade, zSafe);
    let cT = textureSampleCompareLevel(csmTex, shadowCmpSampler, clamp(uvSafe + vec2<f32>(0.0, -psize), vec2<f32>(0.001), vec2<f32>(0.999)), cascade, zSafe);
    let cR = textureSampleCompareLevel(csmTex, shadowCmpSampler, clamp(uvSafe + vec2<f32>(psize, 0.0), vec2<f32>(0.001), vec2<f32>(0.999)), cascade, zSafe);
    let cB = textureSampleCompareLevel(csmTex, shadowCmpSampler, clamp(uvSafe + vec2<f32>(0.0, psize), vec2<f32>(0.001), vec2<f32>(0.999)), cascade, zSafe);
    return select(1.0, c0 * 0.2 + (cL + cT) * 0.25 + (cR + cB) * 0.15, inBounds);
  }
  let ang = hash21(fragXy) * 6.2831853; let ca = cos(ang); let sa = sin(ang);
  let radius = texel * max(1.0, uRes.sunColorAndBias.w * 1.4);
  var sum : f32 = 0.0;
  for (var k : u32 = 0u; k < 9u; k = k + 1u) {
    let o = POISSON9[k];
    sum += textureSampleCompareLevel(csmTex, shadowCmpSampler, clamp(uvSafe + vec2<f32>(o.x * ca - o.y * sa, o.x * sa + o.y * ca) * radius, vec2<f32>(0.001), vec2<f32>(0.999)), cascade, zSafe);
  }
  return select(1.0, sum / 9.0, inBounds);
}

fn evalFtPbrShadow(wp : vec3<f32>, n : vec3<f32>, viewDist : f32, fragXy : vec2<f32>) -> vec2<f32> {
  let fm = uRes.resolutionAndMode.w;
  if (fm == 0u) { return vec2<f32>(1.0, 0.0); }
  let sp0 = uRes.cascadeSplits.x; let sp1 = uRes.cascadeSplits.y; let sp2 = uRes.cascadeSplits.z;
  if (viewDist < sp0) {
    let s0 = sampleCsmShadow(wp, n, 0, uRes.lightVP0, fragXy, fm);
    if (viewDist > sp0 * 0.85) { return vec2<f32>(mix(s0, sampleCsmShadow(wp, n, 1, uRes.lightVP1, fragXy, fm), smoothstep(sp0 * 0.85, sp0, viewDist)), 0.0); }
    return vec2<f32>(s0, 0.0);
  }
  if (viewDist < sp1) {
    let s1 = sampleCsmShadow(wp, n, 1, uRes.lightVP1, fragXy, fm);
    if (viewDist > sp1 * 0.85) { return vec2<f32>(mix(s1, sampleCsmShadow(wp, n, 2, uRes.lightVP2, fragXy, fm), smoothstep(sp1 * 0.85, sp1, viewDist)), 1.0); }
    return vec2<f32>(s1, 1.0);
  }
  if (viewDist < sp2) { return vec2<f32>(mix(sampleCsmShadow(wp, n, 2, uRes.lightVP2, fragXy, fm), 1.0, smoothstep(sp2 * 0.85, sp2, viewDist)), 2.0); }
  return vec2<f32>(1.0, 2.0);
}

fn acesFilm(x : vec3<f32>) -> vec3<f32> {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), vec3<f32>(0.0), vec3<f32>(1.0));
}
fn vmHashRgb(id : u32) -> vec3<f32> {
  var h : u32 = id * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  h = (h >> 22u) ^ h;
  return mix(vec3<f32>(0.22), vec3<f32>(0.96), vec3<f32>(f32((h >> 16u) & 255u) / 255.0, f32((h >> 8u) & 255u) / 255.0, f32(h & 255u) / 255.0));
}
fn vmLodRgb(lod : u32) -> vec3<f32> {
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
  let resF = vec2<f32>(max(f32(uRes.resolutionAndMode.x), 1.0), max(f32(uRes.resolutionAndMode.y), 1.0));
  let screenUv = fragCoord.xy / resF;
  let vis = textureLoad(visTex, coord, 0).r;
  let sunDir = normalize(uRes.sunDirAndIntensity.xyz);
  if (vis == 0xffffffffu) {
    let sky = mix(vec3<f32>(0.58, 0.44, 0.34), vec3<f32>(0.14, 0.28, 0.48), pow(clamp(1.0 - screenUv.y, 0.0, 1.0), 0.75));
    return vec4<f32>(sky * 1.1, 1.0);
  }

  // 1. 从 4B/px r32uint 反解 (globalDrawIdx, triId) 并直读 3 顶点（彻底告别 12B/px G-Buffer）
  let drawIdx = min(vis >> 7u, arrayLength(&visibleDraws) - 1u);
  let triId = vis & 127u;
  let draw = visibleDraws[drawIdx];
  let clu = clusters[draw.clusterId];
  let inst = instances[draw.instanceId];
  let pEntry = pageTable[min(u32(max(0.0, round(clu.lodErrors.z))), arrayLength(&pageTable) - 1u)];
  let idxBase = pEntry.slotFirstIndex + clu.geomRange.x + triId * 3u;
  let vBase = pEntry.slotBaseVertex + clu.geomRange.z;
  let v0 = vertices[vBase + indices[idxBase]];
  let v1 = vertices[vBase + indices[idxBase + 1u]];
  let v2 = vertices[vBase + indices[idxBase + 2u]];

  let s = inst.posAndScale.w; let cr = inst.rotAndMeta.x; let sr = inst.rotAndMeta.y;
  let wp0 = inst.posAndScale.xyz + rvRotY(v0.posAndU.xyz, cr, sr) * s;
  let wp1 = inst.posAndScale.xyz + rvRotY(v1.posAndU.xyz, cr, sr) * s;
  let wp2 = inst.posAndScale.xyz + rvRotY(v2.posAndU.xyz, cr, sr) * s;
  let wn0 = rvRotY(v0.normAndV.xyz, cr, sr); let wn1 = rvRotY(v1.normAndV.xyz, cr, sr); let wn2 = rvRotY(v2.normAndV.xyz, cr, sr);
  let uv0 = vec2<f32>(v0.posAndU.w, v0.normAndV.w); let uv1 = vec2<f32>(v1.posAndU.w, v1.normAndV.w); let uv2 = vec2<f32>(v2.posAndU.w, v2.normAndV.w);

  // 2. 齐次裁剪空间解析透视正确重心坐标 + 精确解析屏幕导数 ddx/ddy（近裁剪面零失真、三角形边界 0 接缝！）
  let c0 = uRes.viewProj * vec4<f32>(wp0, 1.0); let c1 = uRes.viewProj * vec4<f32>(wp1, 1.0); let c2 = uRes.viewProj * vec4<f32>(wp2, 1.0);
  let e0 = cross(vec3<f32>(c1.x, c1.y, c1.w), vec3<f32>(c2.x, c2.y, c2.w));
  let e1 = cross(vec3<f32>(c2.x, c2.y, c2.w), vec3<f32>(c0.x, c0.y, c0.w));
  let e2 = cross(vec3<f32>(c0.x, c0.y, c0.w), vec3<f32>(c1.x, c1.y, c1.w));
  let ndcP = vec3<f32>(screenUv.x * 2.0 - 1.0, 1.0 - screenUv.y * 2.0, 1.0);
  let wVec = vec3<f32>(dot(e0, ndcP), dot(e1, ndcP), dot(e2, ndcP));
  let wSum = wVec.x + wVec.y + wVec.z; let validTri = abs(wSum) > 1e-12;
  let invSum = 1.0 / select(select(-1e-12, 1e-12, wSum >= 0.0), wSum, validTri);
  let bary = select(vec3<f32>(0.333333), wVec * invSum, validTri);
  let dwDx = vec3<f32>(e0.x, e1.x, e2.x) * (2.0 / resF.x); let dwDy = vec3<f32>(e0.y, e1.y, e2.y) * (-2.0 / resF.y);
  let dBaryDx = select(vec3<f32>(0.0), (dwDx - bary * (dwDx.x + dwDx.y + dwDx.z)) * invSum, validTri);
  let dBaryDy = select(vec3<f32>(0.0), (dwDy - bary * (dwDy.x + dwDy.y + dwDy.z)) * invSum, validTri);

  let wp = wp0 * bary.x + wp1 * bary.y + wp2 * bary.z;
  let nGeom = normalize(wn0 * bary.x + wn1 * bary.y + wn2 * bary.z);
  let localY = v0.posAndU.y * bary.x + v1.posAndU.y * bary.y + v2.posAndU.y * bary.z;
  let vertAo = clamp(0.55 + 0.45 * clamp(localY * 0.25 + 0.5, 0.0, 1.0), 0.45, 1.0);

  let matIdx = min(u32(max(0.0, round(inst.rotAndMeta.w))), arrayLength(&materials) - 1u);
  let mat = materials[matIdx];
  let uvTile = max(0.25, mat.emissiveAndDetail.w * 2.0);
  let uvCoord = (uv0 * bary.x + uv1 * bary.y + uv2 * bary.z) * uvTile;
  let duvdx = clamp((uv0 * dBaryDx.x + uv1 * dBaryDx.y + uv2 * dBaryDx.z) * uvTile, vec2<f32>(-1.5), vec2<f32>(1.5));
  let duvdy = clamp((uv0 * dBaryDy.x + uv1 * dBaryDy.y + uv2 * dBaryDy.z) * uvTile, vec2<f32>(-1.5), vec2<f32>(1.5));

  // 3. 解析切线空间 (T, B, N) + 真实 Albedo / ORM / Normal texture_2d_array 硬件各向异性 Mip 采样
  let edge1 = wp1 - wp0; let edge2 = wp2 - wp0;
  let dUv1 = uv1 - uv0; let dUv2 = uv2 - uv0;
  let detUv = dUv1.x * dUv2.y - dUv2.x * dUv1.y;
  var T : vec3<f32>; var B : vec3<f32>;
  if (abs(detUv) > 1e-7) {
    let invDet = 1.0 / detUv;
    let rawT = (edge1 * dUv2.y - edge2 * dUv1.y) * invDet;
    let orthoT = rawT - nGeom * dot(nGeom, rawT);
    let tLen = length(orthoT);
    T = select(normalize(cross(select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(nGeom.y) > 0.9), nGeom)), orthoT / tLen, tLen > 1e-5);
    let rawB = (edge2 * dUv1.x - edge1 * dUv2.x) * invDet;
    B = cross(nGeom, T) * select(-1.0, 1.0, dot(cross(nGeom, T), rawB) >= 0.0);
  } else {
    let up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(nGeom.y) > 0.9);
    T = normalize(cross(up, nGeom));
    B = cross(nGeom, T);
  }

  let layerIdx = min(matIdx, max(1u, textureNumLayers(albedoArrayTex)) - 1u);
  let texAlbSrgb = textureSampleGrad(albedoArrayTex, pbrSampler, uvCoord, i32(layerIdx), duvdx, duvdy).rgb;
  let texOrm = textureSampleGrad(ormArrayTex, pbrSampler, uvCoord, i32(layerIdx), duvdx, duvdy);
  let texNrm = textureSampleGrad(normalArrayTex, pbrSampler, uvCoord, i32(layerIdx), duvdx, duvdy).xyz * 2.0 - vec3<f32>(1.0);
  let bumpStr = select(0.75, mat.extra.z, mat.extra.z > 0.01);
  let n = normalize(T * (texNrm.x * bumpStr) + B * (texNrm.y * bumpStr) + nGeom * max(0.15, texNrm.z));

  let viewVec = uRes.camPosAndFog.xyz - wp;
  let viewDist = max(length(viewVec), 0.001);
  let V = viewVec / viewDist;
  let ndl = max(dot(n, sunDir), 0.0);
  let shRes = evalFtPbrShadow(wp, nGeom, viewDist, fragCoord.xy);
  let shadow = shRes.x;
  let mode = uRes.resolutionAndMode.z;

  if (mode == 1u) { return vec4<f32>(vmHashRgb((draw.clusterId * 2654435761u) ^ (bitcast<u32>(inst.posAndScale.x) * 73856093u) ^ (bitcast<u32>(inst.posAndScale.z) * 19349663u)) * (0.35 + 0.65 * ndl), 1.0); }
  if (mode == 2u) { return vec4<f32>(vmLodRgb(clu.geomRange.w) * (0.35 + 0.65 * ndl), 1.0); }
  if (mode == 3u) { return vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0); }
  if (mode == 4u) {
    let cCol = select(select(vec3<f32>(0.2, 0.9, 0.4), vec3<f32>(0.95, 0.8, 0.15), shRes.y > 0.5), vec3<f32>(0.95, 0.25, 0.3), shRes.y > 1.5);
    return vec4<f32>(cCol * (0.3 + 0.7 * shadow) * (0.35 + 0.65 * ndl), 1.0);
  }
  if (mode == 5u) {
    let chk = (u32(floor(uvCoord.x * 4.0)) + u32(floor(uvCoord.y * 4.0))) & 1u;
    let uvVis = mix(vec3<f32>(fract(uvCoord), 0.22), vec3<f32>(0.95, 0.92, 0.85), f32(chk) * 0.35);
    return vec4<f32>(uvVis * (0.4 + 0.6 * ndl), 1.0);
  }

  // 4. 完整纹理化 FT_PBR (Cook-Torrance GGX + SH9 GI + 天地镜面 IBL + Power 3-Tap CSM + 荒漠大气雾 + ACES)
  let texAlbLin = texAlbSrgb * texAlbSrgb;
  let dustAmt = smoothstep(0.50, 0.92, n.y) * mat.extra.y;
  let tintedAlb = texAlbLin * mix(vec3<f32>(1.0), mat.albedoAndRough.rgb * 1.65, 0.45);
  let baseCol = mix(tintedAlb, vec3<f32>(0.48, 0.36, 0.25), dustAmt);
  let rough = clamp(mix(texOrm.g, mat.albedoAndRough.a, 0.25) + dustAmt * 0.18, 0.08, 0.96);
  let metal = clamp(mix(texOrm.b, mat.metalAndPattern.x, 0.20) * (1.0 - dustAmt * 0.65), 0.0, 1.0);

  let H = normalize(sunDir + V);
  let ndh = max(dot(n, H), 0.0);
  let ndv = max(dot(n, V), 0.001);
  let vdh = max(dot(V, H), 0.0);
  let a = rough * rough;
  let a2 = a * a;
  let denom = ndh * ndh * (a2 - 1.0) + 1.0;
  let D = a2 / max(3.14159265 * denom * denom, 0.0001);
  let k = ((rough + 1.0) * (rough + 1.0)) * 0.125;
  let G = (ndv / (ndv * (1.0 - k) + k)) * (ndl / (ndl * (1.0 - k) + k));
  let F0 = mix(vec3<f32>(0.04), baseCol, metal);
  let F = F0 + (vec3<f32>(1.0) - F0) * pow(1.0 - vdh, 5.0);
  let specDirect = (D * G * F) / max(4.0 * ndv * ndl, 0.001);
  let kD = (vec3<f32>(1.0) - F) * (1.0 - metal);
  let directLight = (kD * baseCol * 0.3183099 + specDirect) * (uRes.sunColorAndBias.rgb * uRes.sunDirAndIntensity.w) * ndl * shadow;

  let ao = mix(1.0, vertAo * texOrm.r, mat.metalAndPattern.y);
  let irr = evalSh9Irradiance(n);
  let R = reflect(-V, n);
  let envSpecCol = mix(vec3<f32>(0.24, 0.19, 0.15), vec3<f32>(0.42, 0.56, 0.78), clamp(R.y * 0.5 + 0.5, 0.0, 1.0));
  let envSpec = envSpecCol * mix(F0, vec3<f32>(1.0), pow(1.0 - ndv, 4.0) * (1.0 - rough)) * (1.15 - rough * 0.75);
  let ambient = (kD * baseCol * irr + envSpec * 0.65) * ao;
  let emissive = mat.emissiveAndDetail.rgb * mat.metalAndPattern.z * texOrm.a;

  var color = directLight + ambient + emissive;
  let fogF = 1.0 - exp(-viewDist * uRes.camPosAndFog.w);
  let fogCol = vec3<f32>(0.46, 0.36, 0.28);
  color = mix(color, fogCol, clamp(fogF, 0.0, 0.88));
  return vec4<f32>(color, 1.0);
}
`;
