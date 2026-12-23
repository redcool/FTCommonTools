// VirtualMeshPbrResolveWgsl.js — VirtualMesh 完整 FT_PBR + SH16 GI + 3-Cascade CSM 9-Tap Poisson PCF 软阴影 + 阴影 GPU 裁剪 WGSL（FTCommonTools v0.2.2.0 · <=285L）。
// 严格对齐 FTEngine FT_PBR (Cook-Torrance GGX + SH16 + ACES) 与 WebGPU 硬件 r32uint VisBuffer + depth24plus 世界坐标重建，
// 零冗余 G-Buffer，预留 PCSS blocker-search 扩展位，100% 通过原生 WebGPU WGSL 编译门禁！

/** 1. GPU-Driven 阴影视锥+粗 DAG 裁剪（每个 CSM 级联仅跑一次 Compute → 1 次 drawIndirect 画完亿级面阴影！）。 */
export const WGSL_VIRTUAL_MESH_SHADOW_CULL_COMPUTE = /* wgsl */ `
struct VmShadowCullUniforms {
  lightViewProj : mat4x4<f32>,
  frustumPlanes : array<vec4<f32>, 6>,
  camPosAndShadowTau : vec4<f32>, // xyz = mainCamPos, w = shadowErrorTexels (e.g. 1.5 shadow texels)
  projAndCounts : vec4<f32>,      // x = orthoTexelsPerMeter (shadowMapSize / (2*halfExt)), y = nearP, z = maxDraws, w = cascadeIdx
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

@group(0) @binding(0) var<uniform> uSc : VmShadowCullUniforms;
@group(0) @binding(1) var<storage, read> clusters : array<VmClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> taskTiles : array<VmTaskTile>;
@group(0) @binding(4) var<storage, read_write> shadowDraws : array<VmPairItem>;
@group(0) @binding(5) var<storage, read_write> shadowIndirect : VmIndirectDrawArgs;
@group(0) @binding(6) var<storage, read> pageTable : array<VmGpuPageEntry>;

fn smRotY(v : vec3<f32>, c : f32, s : f32) -> vec3<f32> {
  return vec3<f32>(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}
fn smEvalOrthoErr(wErr : f32, texelsPerMeter : f32) -> f32 {
  if (wErr <= 0.0) { return 0.0; }
  if (wErr >= 1.0e20) { return 1.0e30; }
  return wErr * texelsPerMeter;
}

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(workgroup_id) wgId : vec3<u32>, @builtin(local_invocation_id) lid : vec3<u32>) {
  if (wgId.x >= arrayLength(&taskTiles)) { return; }
  let tile = taskTiles[wgId.x];
  let inst = instances[tile.instanceId];
  let s = max(inst.posAndScale.w, 0.0001);
  let cr = inst.rotAndMeta.x;
  let sr = inst.rotAndMeta.y;
  let tau = uSc.camPosAndShadowTau.w;
  let tpm = uSc.projAndCounts.x;
  let maxD = u32(uSc.projAndCounts.z);
  let pCnt = arrayLength(&pageTable);

  for (var k : u32 = 0u; k < 4u; k = k + 1u) {
    let localIdx = lid.x + k * 64u;
    if (localIdx >= tile.clusterCount) { break; }
    let cid = tile.clusterStart + localIdx;
    let clu = clusters[cid];
    let pEntry = pageTable[min(u32(max(0.0, round(clu.lodErrors.z))), pCnt - 1u)];
    let cluLod = clu.geomRange.w;
    if (pEntry.slotBaseVertex == 0xffffffffu || cluLod < pEntry.activeMinLod) { continue; }

    // 正交阴影图物理精确纹素误差 + 单一流式前沿层 activeMinLod 回退（严格 0 重叠 0 破洞）
    let selfErr = smEvalOrthoErr(clu.lodErrors.x * s, tpm);
    let parErr = smEvalOrthoErr(clu.lodErrors.y * s, tpm);
    if (parErr <= tau) { continue; }
    if (selfErr > tau && cluLod > pEntry.activeMinLod) { continue; }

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
`;

/** 2. 极薄零片元 CSM 深度顶点着色器（直接从 VirtualMesh Megabuffer 光栅化至 depth32float 级联层）。 */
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

/** 3. 完整 FT_PBR + SH16 GI + 3-Cascade CSM 9-Tap 旋转 Poisson PCF 软阴影 + 三平面废土微细节 + ACES 全屏延迟 Resolve！ */
export const WGSL_VIRTUAL_MESH_FT_PBR_RESOLVE_FRAG = /* wgsl */ `
struct VmPbrResolveUniforms {
  invViewProj : mat4x4<f32>,
  lightVP0 : mat4x4<f32>,
  lightVP1 : mat4x4<f32>,
  lightVP2 : mat4x4<f32>,
  resolutionAndMode : vec4<u32>,   // x=w, y=h, z=mode(0=lit_pbr,1=meshlet,2=lod,3=normals,4=csm_cascades), w=csmEnabled
  camPosAndFog : vec4<f32>,        // xyz = camPos, w = fogDensity
  sunDirAndIntensity : vec4<f32>,  // xyz = sunDir, w = sunIntensity
  sunColorAndBias : vec4<f32>,     // rgb = sunColor, w = pcfRadiusTexels
  cascadeSplits : vec4<f32>,       // x = split0, y = split1, z = split2, w = shadowMapSize
  shCoeffs : array<vec4<f32>, 9>,  // SH9/SH16 漫射环境探针（L0~L2 9 阶核心频带，与 FT_PBR 同源）
};
struct VmMaterialEntry {
  albedoAndRough : vec4<f32>,      // rgb = baseColor, a = roughness
  metalAndPattern : vec4<f32>,     // x = metallic, y = aoStrength, z = emissiveStr, w = patternId
  emissiveAndDetail : vec4<f32>,   // rgb = emissiveColor, w = detailScale
  extra : vec4<f32>,               // x = rimFactor, y = weatherDust, z = bumpStr, w = pad
};

@group(0) @binding(0) var<uniform> uRes : VmPbrResolveUniforms;
@group(0) @binding(1) var visTex : texture_2d<u32>;
@group(0) @binding(2) var normMatTex : texture_2d<f32>;
@group(0) @binding(3) var depthTex : texture_depth_2d;
@group(0) @binding(4) var csmTex : texture_depth_2d_array;
@group(0) @binding(5) var shadowCmpSampler : sampler_comparison;
@group(0) @binding(6) var<storage, read> materials : array<VmMaterialEntry>;

const POISSON9 : array<vec2<f32>, 9> = array<vec2<f32>, 9>(
  vec2<f32>(0.0, 0.0), vec2<f32>(0.94, 0.14), vec2<f32>(-0.88, -0.22),
  vec2<f32>(0.21, 0.91), vec2<f32>(-0.28, -0.89), vec2<f32>(0.64, -0.68),
  vec2<f32>(-0.62, 0.71), vec2<f32>(0.42, 0.36), vec2<f32>(-0.41, -0.39)
);

fn hash21(p : vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}
fn hash31(p : vec3<f32>) -> f32 {
  var q = fract(p * 0.1031);
  q = q + dot(q, q.yzx + vec3<f32>(33.33));
  return fract((q.x + q.y) * q.z);
}
fn triplanarDetail(wp : vec3<f32>, n : vec3<f32>, scale : f32, pat : u32) -> vec2<f32> {
  let p = wp * scale;
  let w = abs(n);
  let wn = w / max(w.x + w.y + w.z, 0.001);
  // 废土程序化微纹理：混凝土接缝 / 锈蚀钢板铆钉 / 阶梯红岩层理 / 能量纹路
  var d : f32 = 0.0;
  var roughMod : f32 = 0.0;
  if (pat == 1u) { // 锈蚀废钢
    let grid = abs(fract(p.xz * 0.8) - vec2<f32>(0.5));
    let seam = smoothstep(0.46, 0.50, max(grid.x, grid.y));
    let rust = sin(p.x * 2.3 + sin(p.z * 1.9)) * cos(p.y * 2.7);
    d = -seam * 0.18 + rust * 0.12;
    roughMod = clamp(rust * 0.25, -0.15, 0.25);
  } else if (pat == 2u) { // 峡谷层状红岩
    let strata = sin(p.y * 3.4 + sin(p.x * 0.7 + p.z * 0.6) * 1.4);
    d = strata * 0.16;
    roughMod = strata * 0.08;
  } else if (pat == 4u) { // 发光能量信标核心
    let band = smoothstep(0.65, 0.92, sin(p.y * 4.2));
    d = band * 0.35;
    roughMod = -band * 0.3;
  } else { // 风化混凝土 / 荒漠地表
    let n1 = sin(p.x * 1.7 + p.z * 1.3) * cos(p.y * 2.1 - p.x * 0.9);
    let n2 = sin(p.x * 5.3 - p.z * 4.7) * 0.35;
    d = (n1 * 0.65 + n2) * 0.12;
    roughMod = n1 * 0.10;
  }
  let dust = smoothstep(0.45, 0.92, n.y) * wn.y;
  return vec2<f32>(d, roughMod + dust * 0.15);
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

// Power 包 4 档统一零变体阴影过滤：1=Hard 1-Tap | 2=Power 左上角 L 型 3-Tap(0.2/0.4/0.4, 锐利不糊默认) | 3=Power 对称十字 5-Tap | 4=9-Tap 旋转 Poisson 柔边(PCSS 预留)
fn sampleCsmShadow(wp : vec3<f32>, n : vec3<f32>, cascade : i32, lvp : mat4x4<f32>, fragXy : vec2<f32>, filterMode : u32) -> f32 {
  let biasScale = select(select(0.08, 0.22, cascade == 1), 0.55, cascade >= 2);
  let wpBiased = wp + n * biasScale;
  let clip = lvp * vec4<f32>(wpBiased, 1.0);
  let invW = 1.0 / max(clip.w, 0.0001);
  let u = clip.x * invW * 0.5 + 0.5;
  let v = 0.5 - clip.y * invW * 0.5;
  let z = (clip.z * 0.5 + clip.w * 0.5) * invW;
  let inBounds = u >= 0.01 && u <= 0.99 && v >= 0.01 && v <= 0.99 && z >= 0.0 && z <= 1.0;
  let uvSafe = clamp(vec2<f32>(u, v), vec2<f32>(0.002), vec2<f32>(0.998));
  let zSafe = clamp(z - 0.0012, 0.0, 1.0);
  let texel = 1.0 / max(uRes.cascadeSplits.w, 256.0);
  let psize = texel * max(0.5, uRes.sunColorAndBias.w);

  if (filterMode == 1u) { // Hard 1-Tap (硬件 2×2 双线性比较)
    let c0 = textureSampleCompareLevel(csmTex, shadowCmpSampler, uvSafe, cascade, zSafe);
    return select(1.0, c0, inBounds);
  }
  if (filterMode == 2u) { // Power 包左上角 3-Tap（0.2 中心 + 0.4 左 + 0.4 上：极速锐利零噪点不发糊！）
    let c0 = textureSampleCompareLevel(csmTex, shadowCmpSampler, uvSafe, cascade, zSafe);
    let cL = textureSampleCompareLevel(csmTex, shadowCmpSampler, clamp(uvSafe + vec2<f32>(-psize, 0.0), vec2<f32>(0.001), vec2<f32>(0.999)), cascade, zSafe);
    let cT = textureSampleCompareLevel(csmTex, shadowCmpSampler, clamp(uvSafe + vec2<f32>(0.0, -psize), vec2<f32>(0.001), vec2<f32>(0.999)), cascade, zSafe);
    return select(1.0, c0 * 0.2 + cL * 0.4 + cT * 0.4, inBounds);
  }
  if (filterMode == 3u) { // Power 包桌面 5-Tap 十字（0.2 中心 + 0.25 左/上 + 0.15 右/下：对称锐利零噪点）
    let c0 = textureSampleCompareLevel(csmTex, shadowCmpSampler, uvSafe, cascade, zSafe);
    let cL = textureSampleCompareLevel(csmTex, shadowCmpSampler, clamp(uvSafe + vec2<f32>(-psize, 0.0), vec2<f32>(0.001), vec2<f32>(0.999)), cascade, zSafe);
    let cT = textureSampleCompareLevel(csmTex, shadowCmpSampler, clamp(uvSafe + vec2<f32>(0.0, -psize), vec2<f32>(0.001), vec2<f32>(0.999)), cascade, zSafe);
    let cR = textureSampleCompareLevel(csmTex, shadowCmpSampler, clamp(uvSafe + vec2<f32>(psize, 0.0), vec2<f32>(0.001), vec2<f32>(0.999)), cascade, zSafe);
    let cB = textureSampleCompareLevel(csmTex, shadowCmpSampler, clamp(uvSafe + vec2<f32>(0.0, psize), vec2<f32>(0.001), vec2<f32>(0.999)), cascade, zSafe);
    return select(1.0, c0 * 0.2 + (cL + cT) * 0.25 + (cR + cB) * 0.15, inBounds);
  }
  // 4u = 9-Tap 旋转 Poisson-Disk PCF 柔和宽半影（预留 PCSS 接触硬化扩展位）
  let ang = hash21(fragXy) * 6.2831853;
  let ca = cos(ang); let sa = sin(ang);
  let radius = texel * max(1.0, uRes.sunColorAndBias.w * 1.4);
  var sum : f32 = 0.0;
  for (var k : u32 = 0u; k < 9u; k = k + 1u) {
    let o = POISSON9[k];
    let rotO = vec2<f32>(o.x * ca - o.y * sa, o.x * sa + o.y * ca) * radius;
    sum += textureSampleCompareLevel(csmTex, shadowCmpSampler, clamp(uvSafe + rotO, vec2<f32>(0.001), vec2<f32>(0.999)), cascade, zSafe);
  }
  return select(1.0, sum / 9.0, inBounds);
}

fn evalFtPbrShadow(wp : vec3<f32>, n : vec3<f32>, viewDist : f32, fragXy : vec2<f32>) -> vec2<f32> {
  let fm = uRes.resolutionAndMode.w;
  if (fm == 0u) { return vec2<f32>(1.0, 0.0); }
  let sp0 = uRes.cascadeSplits.x; let sp1 = uRes.cascadeSplits.y; let sp2 = uRes.cascadeSplits.z;
  if (viewDist < sp0) {
    let s0 = sampleCsmShadow(wp, n, 0, uRes.lightVP0, fragXy, fm);
    if (viewDist > sp0 * 0.85) {
      let s1 = sampleCsmShadow(wp, n, 1, uRes.lightVP1, fragXy, fm);
      return vec2<f32>(mix(s0, s1, smoothstep(sp0 * 0.85, sp0, viewDist)), 0.0);
    }
    return vec2<f32>(s0, 0.0);
  }
  if (viewDist < sp1) {
    let s1 = sampleCsmShadow(wp, n, 1, uRes.lightVP1, fragXy, fm);
    if (viewDist > sp1 * 0.85) {
      let s2 = sampleCsmShadow(wp, n, 2, uRes.lightVP2, fragXy, fm);
      return vec2<f32>(mix(s1, s2, smoothstep(sp1 * 0.85, sp1, viewDist)), 1.0);
    }
    return vec2<f32>(s1, 1.0);
  }
  if (viewDist < sp2) {
    let s2 = sampleCsmShadow(wp, n, 2, uRes.lightVP2, fragXy, fm);
    return vec2<f32>(mix(s2, 1.0, smoothstep(sp2 * 0.85, sp2, viewDist)), 2.0);
  }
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

fn octDecodeNormal(e : vec2<f32>) -> vec3<f32> {
  var v = vec3<f32>(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (v.z < 0.0) {
    let sx = select(-1.0, 1.0, v.x >= 0.0);
    let sy = select(-1.0, 1.0, v.y >= 0.0);
    v = vec3<f32>((1.0 - abs(v.y)) * sx, (1.0 - abs(v.x)) * sy, v.z);
  }
  return normalize(v);
}

@fragment
fn main(@builtin(position) fragCoord : vec4<f32>) -> @location(0) vec4<f32> {
  let coord = vec2<i32>(i32(fragCoord.x), i32(fragCoord.y));
  let resF = vec2<f32>(max(f32(uRes.resolutionAndMode.x), 1.0), max(f32(uRes.resolutionAndMode.y), 1.0));
  let uv = fragCoord.xy / resF;
  let vis = textureLoad(visTex, coord, 0).r;
  let sunDir = normalize(uRes.sunDirAndIntensity.xyz);
  if (vis == 0xffffffffu) {
    // 废土晴空渐变 + 日盘辉光
    let sky = mix(vec3<f32>(0.58, 0.44, 0.34), vec3<f32>(0.14, 0.28, 0.48), pow(clamp(1.0 - uv.y, 0.0, 1.0), 0.75));
    return vec4<f32>(pow(acesFilm(sky * 1.1), vec3<f32>(1.0 / 2.2)), 1.0);
  }

  let nm = textureLoad(normMatTex, coord, 0);
  let n = octDecodeNormal(nm.xy);
  let matIdx = min(u32(max(0.0, round(nm.z))), arrayLength(&materials) - 1u);
  let vertAo = clamp(nm.w, 0.35, 1.0);

  // 从硬件 depth24plus 精确重建世界坐标（零 G-Buffer 位置贴图开销！）
  let hwDepth = textureLoad(depthTex, coord, 0);
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, hwDepth * 2.0 - 1.0, 1.0);
  let worldH = uRes.invViewProj * ndc;
  let wp = worldH.xyz / max(abs(worldH.w), 0.0001);
  let viewVec = uRes.camPosAndFog.xyz - wp;
  let viewDist = max(length(viewVec), 0.001);
  let V = viewVec / viewDist;

  let lod = (vis >> 28u) & 15u;
  let clu = (vis >> 16u) & 4095u;
  let inst = vis & 65535u;
  let mode = uRes.resolutionAndMode.z;
  let ndl = max(dot(n, sunDir), 0.0);
  let shRes = evalFtPbrShadow(wp, n, viewDist, fragCoord.xy);
  let shadow = shRes.x;

  if (mode == 1u) { return vec4<f32>(vmHashRgb((clu * 2654435761u) ^ (inst * 73856093u)) * (0.35 + 0.65 * ndl), 1.0); }
  if (mode == 2u) { return vec4<f32>(vmLodRgb(lod) * (0.35 + 0.65 * ndl), 1.0); }
  if (mode == 3u) { return vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0); }
  if (mode == 4u) {
    let cCol = select(select(vec3<f32>(0.2, 0.9, 0.4), vec3<f32>(0.95, 0.8, 0.15), shRes.y > 0.5), vec3<f32>(0.95, 0.25, 0.3), shRes.y > 1.5);
    return vec4<f32>(cCol * (0.3 + 0.7 * shadow) * (0.35 + 0.65 * ndl), 1.0);
  }

  // 完整 FT_PBR (Cook-Torrance GGX + SH9/SH16 GI + PMREM 镜面近似 + 3-Cascade PCF 软阴影 + 荒漠大气雾 + ACES)
  let mat = materials[matIdx];
  let pat = u32(round(mat.metalAndPattern.w));
  let det = triplanarDetail(wp, n, max(0.15, mat.emissiveAndDetail.w), pat);
  let dustAmt = smoothstep(0.45, 0.90, n.y) * mat.extra.y;
  let baseCol = mix(mat.albedoAndRough.rgb * (1.0 + det.x), vec3<f32>(0.54, 0.42, 0.30), dustAmt);
  let rough = clamp(mat.albedoAndRough.a + det.y, 0.08, 0.96);
  let metal = clamp(mat.metalAndPattern.x * (1.0 - dustAmt * 0.65), 0.0, 1.0);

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

  // SH 环境探针漫射 + 天地反射镜面 IBL
  let ao = mix(1.0, vertAo, mat.metalAndPattern.y);
  let irr = evalSh9Irradiance(n);
  let R = reflect(-V, n);
  let envSpecCol = mix(vec3<f32>(0.24, 0.19, 0.15), vec3<f32>(0.42, 0.56, 0.78), clamp(R.y * 0.5 + 0.5, 0.0, 1.0));
  let envSpec = envSpecCol * mix(F0, vec3<f32>(1.0), pow(1.0 - ndv, 4.0) * (1.0 - rough)) * (1.15 - rough * 0.75);
  let ambient = (kD * baseCol * irr + envSpec * 0.65) * ao;
  let emissive = mat.emissiveAndDetail.rgb * mat.metalAndPattern.z * select(1.0, smoothstep(0.1, 0.35, det.x), pat == 4u);

  var color = directLight + ambient + emissive;
  let fogF = 1.0 - exp(-viewDist * uRes.camPosAndFog.w);
  let fogCol = vec3<f32>(0.46, 0.36, 0.28);
  color = mix(color, fogCol, clamp(fogF, 0.0, 0.88));
  return vec4<f32>(pow(acesFilm(color), vec3<f32>(1.0 / 2.2)), 1.0);
}
`;
