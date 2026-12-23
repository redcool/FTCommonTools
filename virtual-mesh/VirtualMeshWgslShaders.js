// VirtualMeshWgslShaders.js — VirtualMesh 两级 GPU-Driven 调度 WGSL（Pass 0 实例视锥+整栋 Hi-Z → 256 簇 TaskTile → Pass 1 GPU Demand-Paged 流式页表+亚像素剔除+簇 DAG+Two-Phase Hi-Z → Pass 2 整栋/单簇统一零闪帧补画 → VisBuffer 八面体法线，FTCommonTools v0.2.3.0 · <=345L）。

const WGSL_VM_COMMON_HIZ_AND_MATH = /* wgsl */ `
struct VmCullUniforms {
  viewProj : mat4x4<f32>,
  cameraPosAndProjScale : vec4<f32>,   // xyz = camPos, w = projScale
  errorAndCounts : vec4<f32>,          // x = tau, y = nearPlane, z = instanceCount, w = maxVisDraws
  frustumPlanes : array<vec4<f32>, 6>,
  hiZParams : vec4<f32>,               // x = hiZBaseW (<=0禁用), y = hiZBaseH, z = hiZMaxMip, w = maxTaskTiles
};
struct VmMeshMeta {
  rootSphere : vec4<f32>,              // cx, cy, cz, radius
  clusterRange : vec4<u32>,            // x = clusterStart, y = clusterCount, z = defaultMaterialId, w = lod0Tris
};
struct VmClusterMeta {
  boundSphere : vec4<f32>, coneAndCutoff : vec4<f32>, lodErrors : vec4<f32>, // z = globalPageId
  geomRange : vec4<u32>, selfLodSphere : vec4<f32>, parentLodSphere : vec4<f32>,
};
struct VmGpuPageEntry {
  slotBaseVertex : u32,                // 0xffffffffu = 未驻留
  slotFirstIndex : u32,
  activeMinLod : u32,                  // 该资产当前完整驻留的最细 LOD 层（杜绝多层同时回退导致 Z-fighting！）
  missingChildPage : u32,              // 缺失的下一层细页全局 pageId
};
struct VmInstanceTrs {
  posAndScale : vec4<f32>,             // xyz = worldPos, w = uniformScale
  rotAndMeta : vec4<f32>,              // x = cosY, y = sinY, z = meshId, w = materialId
};
struct VmTaskTile { instanceId : u32, clusterStart : u32, clusterCount : u32, _pad : u32, };
struct VmPairItem { instanceId : u32, clusterId : u32, }; // clusterId == 0xffffffffu 表示 Pass 0 整栋被挡实例
struct VmIndirectDrawArgs { vertexCount : u32, instanceCount : atomic<u32>, firstVertex : u32, firstInstance : u32, };
struct VmDispatchCounter { workgroupsX : atomic<u32>, workgroupsY : u32, workgroupsZ : u32, count : atomic<u32>, };
struct VmDispatchRead {
  drawVertexCount : u32, drawInstanceCount : u32, drawFirstVertex : u32, drawFirstInstance : u32,
  workgroupsX : u32, workgroupsY : u32, workgroupsZ : u32, count : u32,
};
// 合并 Phase1 Indirect(0..15B) + Phase2 OccludedDispatch(16..31B) + GPU 流式缺页反馈(32B..)，确保 Pass 1 仅用 7 个 Storage Buffer（严格 <= WebGPU 核心底线 8！）
struct VmCullFeedbackBuf {
  drawVertexCount : u32,
  drawInstanceCount : atomic<u32>,
  drawFirstVertex : u32,
  drawFirstInstance : u32,
  occlWgX : atomic<u32>,
  occlWgY : u32,
  occlWgZ : u32,
  occlCount : atomic<u32>,
  streamingFeedback : array<atomic<u32>>,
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
  return minD > max(max(d00, d10), max(d01, d11)) + 0.0008;
}
`;

/** 0. Pass 0 GPU 实例级视锥 + 整栋 Prev-Hi-Z 粗剔除：墙后整栋 1 线程秒剔并入 Phase 2 候选，可见实例拆 256 簇 TaskTile。 */
export const WGSL_VIRTUAL_MESH_INSTANCE_CULL_COMPUTE = /* wgsl */ `${WGSL_VM_COMMON_HIZ_AND_MATH}
@group(0) @binding(0) var<uniform> uCull : VmCullUniforms;
@group(0) @binding(1) var<storage, read> meshes : array<VmMeshMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read_write> taskTiles : array<VmTaskTile>;
@group(0) @binding(4) var<storage, read_write> tileDispatch : VmDispatchCounter;
@group(0) @binding(5) var prevHiZTex : texture_2d<f32>;
@group(0) @binding(6) var<storage, read_write> occludedCandidates : array<VmPairItem>;
@group(0) @binding(7) var<storage, read_write> cullFb : VmCullFeedbackBuf;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let instId = gid.x;
  if (instId >= u32(uCull.errorAndCounts.z)) { return; }
  let inst = instances[instId];
  let s = max(inst.posAndScale.w, 0.0001);
  let meshId = min(u32(max(0.0, round(inst.rotAndMeta.z))), arrayLength(&meshes) - 1u);
  let m = meshes[meshId];

  let wc = inst.posAndScale.xyz + vmRotY(m.rootSphere.xyz, inst.rotAndMeta.x, inst.rotAndMeta.y) * s;
  let wr = m.rootSphere.w * s;
  for (var p : u32 = 0u; p < 6u; p = p + 1u) {
    let pl = uCull.frustumPlanes[p];
    if (dot(pl.xyz, wc) + pl.w < -wr) { return; }
  }
  // Pass 0 整栋级 Prev-Hi-Z 遮挡剔除（仅主相机开启 hiZParams.x > 0 时生效；CSM 恒为 0）
  if (vmTestSphereHiZOccluded(wc, wr, uCull.viewProj, prevHiZTex, uCull.hiZParams)) {
    let oSlot = atomicAdd(&cullFb.occlCount, 1u);
    if (oSlot < u32(uCull.errorAndCounts.w)) {
      occludedCandidates[oSlot] = VmPairItem(instId, 0xffffffffu);
      let wgNeed = (oSlot >> 6u) + 1u;
      if (wgNeed <= 65535u) { atomicMax(&cullFb.occlWgX, wgNeed); }
    }
    return;
  }

  let cCount = m.clusterRange.y;
  let tilesNeeded = (cCount + 255u) >> 8u;
  let maxTiles = min(65535u, u32(uCull.hiZParams.w));
  let baseTile = atomicAdd(&tileDispatch.count, tilesNeeded);
  for (var t : u32 = 0u; t < tilesNeeded; t = t + 1u) {
    let slot = baseTile + t;
    if (slot < maxTiles) {
      let off = t * 256u;
      taskTiles[slot] = VmTaskTile(instId, m.clusterRange.x + off, min(256u, cCount - off), 0u);
    }
  }
  let clampedEnd = min(baseTile + tilesNeeded, maxTiles);
  if (clampedEnd > 0u) { atomicMax(&tileDispatch.workgroupsX, clampedEnd); }
}
`;

/** 1. Pass 1 GPU 簇级 DAG + Demand-Paged 流式缺页回退/上报 + 亚像素剔除 + 视锥/背面锥/Hi-Z 分流（严格 7 Storage <= WebGPU 核心底线 8！）。 */
export const WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE = /* wgsl */ `${WGSL_VM_COMMON_HIZ_AND_MATH}
@group(0) @binding(0) var<uniform> uCull : VmCullUniforms;
@group(0) @binding(1) var<storage, read> clusters : array<VmClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> taskTiles : array<VmTaskTile>;
@group(0) @binding(4) var<storage, read_write> visibleDraws : array<VmPairItem>;
@group(0) @binding(5) var<storage, read_write> cullFb : VmCullFeedbackBuf;
@group(0) @binding(6) var prevHiZTex : texture_2d<f32>;
@group(0) @binding(7) var<storage, read_write> occludedCandidates : array<VmPairItem>;
@group(0) @binding(8) var<storage, read> pageTable : array<VmGpuPageEntry>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(workgroup_id) wgId : vec3<u32>, @builtin(local_invocation_id) lid : vec3<u32>) {
  if (wgId.x >= arrayLength(&taskTiles)) { return; }
  let tile = taskTiles[wgId.x];
  let inst = instances[tile.instanceId];
  let s = max(inst.posAndScale.w, 0.0001);
  let cr = inst.rotAndMeta.x;
  let sr = inst.rotAndMeta.y;
  let camPos = uCull.cameraPosAndProjScale.xyz;
  let projScale = uCull.cameraPosAndProjScale.w;
  let tau = uCull.errorAndCounts.x;
  let nearP = max(uCull.errorAndCounts.y, 0.05);
  let maxDraws = u32(uCull.errorAndCounts.w);
  let pageCount = arrayLength(&pageTable);
  let fbLen = arrayLength(&cullFb.streamingFeedback);

  for (var k : u32 = 0u; k < 4u; k = k + 1u) {
    let localIdx = lid.x + k * 64u;
    if (localIdx >= tile.clusterCount) { break; }
    let cid = tile.clusterStart + localIdx;
    let clu = clusters[cid];

    let pid = min(u32(max(0.0, round(clu.lodErrors.z))), pageCount - 1u);
    let pEntry = pageTable[pid];
    let cluLod = clu.geomRange.w;
    if (pEntry.slotBaseVertex == 0xffffffffu || cluLod < pEntry.activeMinLod) { continue; }

    let selfCenter = inst.posAndScale.xyz + vmRotY(clu.selfLodSphere.xyz, cr, sr) * s;
    let selfErrPx = vmEvalProjErrPx(clu.lodErrors.x * s, max(length(selfCenter - camPos), 0.0001), clu.selfLodSphere.w * s, projScale, nearP);
    let parentCenter = inst.posAndScale.xyz + vmRotY(clu.parentLodSphere.xyz, cr, sr) * s;
    let parentErrPx = vmEvalProjErrPx(clu.lodErrors.y * s, max(length(parentCenter - camPos), 0.0001), clu.parentLodSphere.w * s, projScale, nearP);
    if (parentErrPx <= tau) { continue; }
    if (selfErrPx > tau && cluLod > pEntry.activeMinLod) { continue; }

    let worldCenter = inst.posAndScale.xyz + vmRotY(clu.boundSphere.xyz, cr, sr) * s;
    let worldRadius = clu.boundSphere.w * s;
    var culled : bool = false;
    for (var p : u32 = 0u; p < 6u; p = p + 1u) {
      let pl = uCull.frustumPlanes[p];
      if (dot(pl.xyz, worldCenter) + pl.w < -worldRadius) { culled = true; break; }
    }
    if (culled) { continue; }
    let distCam = max(length(worldCenter - camPos), 0.0001);
    if ((worldRadius * 2.0 * projScale) / max(nearP, distCam) < 0.35 && clu.lodErrors.y < 1.0e18) { continue; }

    if (selfErrPx > tau && cluLod == pEntry.activeMinLod && pEntry.missingChildPage < fbLen) {
      let prio = clamp(u32(selfErrPx * 100.0), 1u, 1000000u);
      atomicMax(&cullFb.streamingFeedback[pEntry.missingChildPage], prio);
    }

    if (clu.coneAndCutoff.w < 0.995) {
      let toCluster = worldCenter - camPos;
      if (dot(toCluster / distCam, vmRotY(clu.coneAndCutoff.xyz, cr, sr)) >= clu.coneAndCutoff.w + worldRadius / distCam) { continue; }
    }

    let pair = VmPairItem(tile.instanceId, cid);
    if (vmTestSphereHiZOccluded(worldCenter, worldRadius, uCull.viewProj, prevHiZTex, uCull.hiZParams)) {
      let oSlot = atomicAdd(&cullFb.occlCount, 1u);
      if (oSlot < maxDraws) {
        occludedCandidates[oSlot] = pair;
        let wgNeed = (oSlot >> 6u) + 1u;
        if (wgNeed <= 65535u) { atomicMax(&cullFb.occlWgX, wgNeed); }
      }
      continue;
    }
    let slot = atomicAdd(&cullFb.drawInstanceCount, 1u);
    if (slot < maxDraws) { visibleDraws[slot] = pair; }
  }
}
`;

/** 2. Phase 2 统一零闪帧补画 GPU Compute：同时支持 Pass 0 整栋被挡恢复 (clusterId==0xffffffffu) 与 Pass 1 单簇恢复！ */
export const WGSL_VIRTUAL_MESH_HIZ_PHASE2_COMPUTE = /* wgsl */ `${WGSL_VM_COMMON_HIZ_AND_MATH}
@group(0) @binding(0) var<uniform> uCull : VmCullUniforms;
@group(0) @binding(1) var<storage, read> clusters : array<VmClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> occludedCandidates : array<VmPairItem>;
@group(0) @binding(4) var<storage, read> occludedDispatch : VmDispatchRead;
@group(0) @binding(5) var curHiZTex : texture_2d<f32>;
@group(0) @binding(6) var<storage, read_write> phase2Draws : array<VmPairItem>;
@group(0) @binding(7) var<storage, read_write> phase2IndirectArgs : VmIndirectDrawArgs;
@group(0) @binding(8) var<storage, read> meshes : array<VmMeshMeta>;
@group(0) @binding(9) var<storage, read> pageTable : array<VmGpuPageEntry>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= occludedDispatch.count) { return; }
  let pair = occludedCandidates[gid.x];
  let inst = instances[pair.instanceId];
  let s = max(inst.posAndScale.w, 0.0001);
  let cr = inst.rotAndMeta.x;
  let sr = inst.rotAndMeta.y;
  let maxDraws = u32(uCull.errorAndCounts.w);

  if (pair.clusterId == 0xffffffffu) {
    let meshId = min(u32(max(0.0, round(inst.rotAndMeta.z))), arrayLength(&meshes) - 1u);
    let m = meshes[meshId];
    let wcInst = inst.posAndScale.xyz + vmRotY(m.rootSphere.xyz, cr, sr) * s;
    if (vmTestSphereHiZOccluded(wcInst, m.rootSphere.w * s, uCull.viewProj, curHiZTex, uCull.hiZParams)) { return; }
    let camPos = uCull.cameraPosAndProjScale.xyz;
    let projScale = uCull.cameraPosAndProjScale.w;
    let tau = uCull.errorAndCounts.x;
    let nearP = max(uCull.errorAndCounts.y, 0.05);
    let pCnt = arrayLength(&pageTable);
    let cStart = m.clusterRange.x;
    let cCount = min(m.clusterRange.y, 256u);
    for (var i : u32 = 0u; i < cCount; i = i + 1u) {
      let cid = cStart + i;
      let clu = clusters[cid];
      let pEntry = pageTable[min(u32(max(0.0, round(clu.lodErrors.z))), pCnt - 1u)];
      let cluLod = clu.geomRange.w;
      if (pEntry.slotBaseVertex == 0xffffffffu || cluLod < pEntry.activeMinLod) { continue; }
      let sc = inst.posAndScale.xyz + vmRotY(clu.selfLodSphere.xyz, cr, sr) * s;
      let sErr = vmEvalProjErrPx(clu.lodErrors.x * s, max(length(sc - camPos), 0.0001), clu.selfLodSphere.w * s, projScale, nearP);
      let pc = inst.posAndScale.xyz + vmRotY(clu.parentLodSphere.xyz, cr, sr) * s;
      let pErr = vmEvalProjErrPx(clu.lodErrors.y * s, max(length(pc - camPos), 0.0001), clu.parentLodSphere.w * s, projScale, nearP);
      if (pErr <= tau || (sErr > tau && cluLod > pEntry.activeMinLod)) { continue; }
      let wc = inst.posAndScale.xyz + vmRotY(clu.boundSphere.xyz, cr, sr) * s;
      if (vmTestSphereHiZOccluded(wc, clu.boundSphere.w * s, uCull.viewProj, curHiZTex, uCull.hiZParams)) { continue; }
      let slot = atomicAdd(&phase2IndirectArgs.instanceCount, 1u);
      if (slot < maxDraws) { phase2Draws[slot] = VmPairItem(pair.instanceId, cid); }
    }
    return;
  }

  let clu = clusters[pair.clusterId];
  let wc = inst.posAndScale.xyz + vmRotY(clu.boundSphere.xyz, cr, sr) * s;
  if (vmTestSphereHiZOccluded(wc, clu.boundSphere.w * s, uCull.viewProj, curHiZTex, uCull.hiZParams)) { return; }
  let slot = atomicAdd(&phase2IndirectArgs.instanceCount, 1u);
  if (slot < maxDraws) { phase2Draws[slot] = pair; }
}
`;

/** 3. 硬件 Visibility Buffer 顶点着色器（按 pageTable 槽位基址零拷贝直读固定显存 GPU Page Pool！）。 */
export const WGSL_VIRTUAL_MESH_VISBUFFER_VERT = /* wgsl */ `
struct VmCamUniforms { viewProj : mat4x4<f32>, };
struct VmClusterMeta {
  boundSphere : vec4<f32>, coneAndCutoff : vec4<f32>, lodErrors : vec4<f32>,
  geomRange : vec4<u32>, selfLodSphere : vec4<f32>, parentLodSphere : vec4<f32>,
};
struct VmGpuPageEntry { slotBaseVertex : u32, slotFirstIndex : u32, childrenReady : u32, missingChildPage : u32, };
struct VmInstanceTrs { posAndScale : vec4<f32>, rotAndMeta : vec4<f32>, };
struct VmPairItem { instanceId : u32, clusterId : u32, };
struct VmPackedVertex { posAndU : vec4<f32>, normAndV : vec4<f32>, };
struct VmVisVertOut {
  @builtin(position) clipPos : vec4<f32>,
  @location(0) worldNormal : vec3<f32>,
  @location(1) @interpolate(flat) packedVisId : u32,
  @location(2) @interpolate(flat) materialId : f32,
  @location(3) vertAo : f32,
};

@group(0) @binding(0) var<uniform> uCam : VmCamUniforms;
@group(0) @binding(1) var<storage, read> clusters : array<VmClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> visibleDraws : array<VmPairItem>;
@group(0) @binding(4) var<storage, read> vertices : array<VmPackedVertex>;
@group(0) @binding(5) var<storage, read> indices : array<u32>;
@group(0) @binding(6) var<storage, read> pageTable : array<VmGpuPageEntry>;

fn vmRotY(v : vec3<f32>, c : f32, s : f32) -> vec3<f32> {
  return vec3<f32>(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}

@vertex
fn main(@builtin(vertex_index) vid : u32, @builtin(instance_index) drawIdx : u32) -> VmVisVertOut {
  var out : VmVisVertOut;
  if (drawIdx >= arrayLength(&visibleDraws)) {
    out.clipPos = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    out.worldNormal = vec3<f32>(0.0, 1.0, 0.0);
    out.packedVisId = 0xffffffffu; out.materialId = 0.0; out.vertAo = 1.0;
    return out;
  }
  let draw = visibleDraws[drawIdx];
  let clu = clusters[draw.clusterId];
  let pid = min(u32(max(0.0, round(clu.lodErrors.z))), arrayLength(&pageTable) - 1u);
  let pEntry = pageTable[pid];
  if (vid >= clu.geomRange.y || pEntry.slotBaseVertex == 0xffffffffu) {
    out.clipPos = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    out.worldNormal = vec3<f32>(0.0, 1.0, 0.0);
    out.packedVisId = 0xffffffffu; out.materialId = 0.0; out.vertAo = 1.0;
    return out;
  }
  let v = vertices[pEntry.slotBaseVertex + clu.geomRange.z + indices[pEntry.slotFirstIndex + clu.geomRange.x + vid]];
  let inst = instances[draw.instanceId];
  let wp = inst.posAndScale.xyz + vmRotY(v.posAndU.xyz, inst.rotAndMeta.x, inst.rotAndMeta.y) * inst.posAndScale.w;
  var clip = uCam.viewProj * vec4<f32>(wp, 1.0);
  clip.z = clip.z * 0.5 + clip.w * 0.5;
  out.clipPos = clip;
  out.worldNormal = normalize(vmRotY(v.normAndV.xyz, inst.rotAndMeta.x, inst.rotAndMeta.y));
  out.packedVisId = ((clu.geomRange.w & 15u) << 28u) | ((draw.clusterId & 4095u) << 16u) | (draw.instanceId & 65535u);
  out.materialId = inst.rotAndMeta.w;
  out.vertAo = clamp(0.55 + 0.45 * clamp(v.posAndU.y * 0.25 + 0.5, 0.0, 1.0), 0.45, 1.0);
  return out;
}
`;

/** 4. 硬件 Visibility Buffer 片元着色器：零光照直写 r32uint VisBuffer + rgba16float(octN.xy, materialId, vertAo)。 */
export const WGSL_VIRTUAL_MESH_VISBUFFER_FRAG = /* wgsl */ `
struct VmVisFragIn {
  @location(0) worldNormal : vec3<f32>,
  @location(1) @interpolate(flat) packedVisId : u32,
  @location(2) @interpolate(flat) materialId : f32,
  @location(3) vertAo : f32,
};
struct VmVisFragOut { @location(0) visId : u32, @location(1) normMatAo : vec4<f32>, };
fn octEncodeNormal(nIn : vec3<f32>) -> vec2<f32> {
  let n = nIn / max(abs(nIn.x) + abs(nIn.y) + abs(nIn.z), 0.0001);
  if (n.z >= 0.0) { return n.xy; }
  return vec2<f32>((1.0 - abs(n.y)) * select(-1.0, 1.0, n.x >= 0.0), (1.0 - abs(n.x)) * select(-1.0, 1.0, n.y >= 0.0));
}
@fragment
fn main(inp : VmVisFragIn) -> VmVisFragOut {
  var out : VmVisFragOut;
  let oct = octEncodeNormal(normalize(inp.worldNormal));
  out.visId = inp.packedVisId;
  out.normMatAo = vec4<f32>(oct.x, oct.y, inp.materialId, inp.vertAo);
  return out;
}
`;

/** 5. 全屏延迟 Resolve 顶点着色器。 */
export const WGSL_VIRTUAL_MESH_RESOLVE_VERT = /* wgsl */ `
struct VmResolveVertOut { @builtin(position) pos : vec4<f32>, };
@vertex
fn main(@builtin(vertex_index) vid : u32) -> VmResolveVertOut {
  var out : VmResolveVertOut;
  out.pos = vec4<f32>(f32((vid & 1u) << 2u) - 1.0, f32((vid & 2u) << 1u) - 1.0, 0.0, 1.0);
  return out;
}
`;

export {
  WGSL_VIRTUAL_MESH_SHADOW_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_SHADOW_VERT,
  WGSL_VIRTUAL_MESH_FT_PBR_RESOLVE_FRAG,
  WGSL_VIRTUAL_MESH_FT_PBR_RESOLVE_FRAG as WGSL_VIRTUAL_MESH_RESOLVE_FRAG,
} from './VirtualMeshPbrResolveWgsl.js';
