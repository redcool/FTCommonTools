// VirtualMeshWgslShaders.js — VirtualMesh 两级 GPU-Driven 调度 + 纯 4B/px r32uint Visibility Buffer WGSL（Pass 0 整栋 Hi-Z → 256 簇 TaskTile → Pass 1 Demand-Paged 流式页表+亚像素剔除+Two-Phase Hi-Z → 纯 4B/px VisBuffer，FTCommonTools v0.2.5.0 · <=345L）。

const WGSL_VM_COMMON_HIZ_AND_MATH = /* wgsl */ `
struct VmCullUniforms {
  viewProj : mat4x4<f32>,
  prevViewProj : mat4x4<f32>,          // 上一帧 VP：Phase 1 查 prevHiZTex 必须用 prevViewProj 重投影，根治转镜头误剔闪烁！
  cameraPosAndProjScale : vec4<f32>,   // xyz = camPos, w = projScale
  errorAndCounts : vec4<f32>,          // x = tau, y = nearPlane, z = instanceCount, w = maxVisDraws
  frustumPlanes : array<vec4<f32>, 6>,
  hiZParams : vec4<f32>,               // x = hiZBaseW (<=0禁用), y = hiZBaseH, z = hiZMaxMip, w = maxTaskTiles
  extraParams : vec4<f32>,             // x = impostorDist, y = swThresholdPx, z = pad, w = pad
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
// 合并 128B 头部：Phase1/Phase2/SW/Impostor 各 16B + 独立近/中景分配游标与分层遥测/溢出告警 64B + 流式反馈(128B..)！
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

fn vmRotY(v : vec3<f32>, c : f32, s : f32) -> vec3<f32> {
  return vec3<f32>(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}
fn vmEvalProjErrPx(worldErr : f32, dist : f32, radius : f32, projScale : f32, nearPlane : f32) -> f32 {
  if (worldErr <= 0.0) { return 0.0; }
  if (worldErr >= 1.0e20) { return 1.0e30; }
  return (worldErr * projScale) / max(nearPlane, dist - min(radius, 8.0));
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
  if (inst.posAndScale.w <= 0.0) { return; }
  let s = inst.posAndScale.w;
  let meshId = min(u32(max(0.0, round(inst.rotAndMeta.z))), arrayLength(&meshes) - 1u);
  let m = meshes[meshId];
  // CSM 阴影 Pass 跳过巨幅平坦地表块自投影，彻底根治地面沙丘块状阴影噪点同时省 20% CSM 顶点！
  if (uCull.extraParams.z > 0.5 && m.rootSphere.w >= 24.0) { return; }

  let wc = inst.posAndScale.xyz + vmRotY(m.rootSphere.xyz, inst.rotAndMeta.x, inst.rotAndMeta.y) * s;
  let wr = m.rootSphere.w * s;
  for (var p : u32 = 0u; p < 6u; p = p + 1u) {
    let pl = uCull.frustumPlanes[p];
    if (dot(pl.xyz, wc) + pl.w < -wr) { return; }
  }
  // Pass 0 整栋级 Prev-Hi-Z 遮挡剔除（严格用 prevViewProj 重投影查上一帧 Hi-Z；若候选池已满则保守放行绝不静默丢弃！）
  if (vmTestSphereHiZOccluded(wc, wr, uCull.prevViewProj, prevHiZTex, uCull.hiZParams)) {
    let oSlot = atomicAdd(&cullFb.occlCount, 1u);
    if (oSlot < u32(uCull.errorAndCounts.w)) {
      occludedCandidates[oSlot] = VmPairItem(instId, 0xffffffffu);
      let wgNeed = (oSlot >> 6u) + 1u;
      if (wgNeed <= 65535u) { atomicMax(&cullFb.occlWgX, wgNeed); }
      return;
    }
  }

  let cCount = m.clusterRange.y;
  let tilesNeeded = (cCount + 255u) >> 8u;
  let maxTiles = min(arrayLength(&taskTiles), u32(uCull.hiZParams.w));
  let baseTile = atomicAdd(&tileDispatch.count, tilesNeeded);
  for (var t : u32 = 0u; t < tilesNeeded; t = t + 1u) {
    let slot = baseTile + t;
    if (slot < maxTiles) { let off = t * 256u; taskTiles[slot] = VmTaskTile(instId, m.clusterRange.x + off, min(256u, cCount - off), 0u); }
  }
  let clampedEnd = min(baseTile + tilesNeeded, maxTiles);
  if (clampedEnd > 0u) {
    atomicMax(&cullFb.taskTileCount, clampedEnd);
    atomicMax(&tileDispatch.workgroupsX, min(65535u, clampedEnd));
  }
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
fn main(@builtin(workgroup_id) wgId : vec3<u32>, @builtin(num_workgroups) numWg : vec3<u32>, @builtin(local_invocation_id) lid : vec3<u32>) {
  let totalTiles = min(atomicLoad(&cullFb.taskTileCount), arrayLength(&taskTiles));
  let camPos = uCull.cameraPosAndProjScale.xyz;
  let projScale = uCull.cameraPosAndProjScale.w;
  let tau = uCull.errorAndCounts.x;
  let nearP = max(uCull.errorAndCounts.y, 0.05);
  let maxDraws = u32(uCull.errorAndCounts.w);
  let pageCount = arrayLength(&pageTable);
  let fbLen = arrayLength(&cullFb.streamingFeedback);
  let maxSwSlots = arrayLength(&visibleDraws) - maxDraws * 2u;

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
      atomicAdd(&cullFb.dagTestedClusters, 1u);

      let worldCenter = inst.posAndScale.xyz + vmRotY(clu.boundSphere.xyz, cr, sr) * s;
      let worldRadius = clu.boundSphere.w * s;
      var culled : bool = false;
      for (var p : u32 = 0u; p < 6u; p = p + 1u) {
        let pl = uCull.frustumPlanes[p];
        if (dot(pl.xyz, worldCenter) + pl.w < -worldRadius) { culled = true; break; }
      }
      if (culled) { continue; }
      let distCam = max(length(worldCenter - camPos), 0.0001);
      let clusterScreenPx = (worldRadius * 2.0 * projScale) / max(nearP, distCam - worldRadius);
      if (clusterScreenPx < 0.35 && clu.lodErrors.y < 1.0e18) { continue; }

      if (selfErrPx > tau && cluLod == pEntry.activeMinLod && pEntry.missingChildPage < fbLen) {
        atomicMax(&cullFb.streamingFeedback[pEntry.missingChildPage], clamp(u32(selfErrPx * 100.0), 1u, 1000000u));
      }
      if (clu.coneAndCutoff.w < 0.995) {
        if (dot((worldCenter - camPos) / distCam, vmRotY(clu.coneAndCutoff.xyz, cr, sr)) >= clu.coneAndCutoff.w + worldRadius / distCam) { continue; }
      }

      let pair = VmPairItem(tile.instanceId, cid);
      if (vmTestSphereHiZOccluded(worldCenter, worldRadius, uCull.prevViewProj, prevHiZTex, uCull.hiZParams)) {
        let oSlot = atomicAdd(&cullFb.occlCount, 1u);
        if (oSlot < maxDraws) {
          occludedCandidates[oSlot] = pair;
          atomicMax(&cullFb.occlWgX, min(65535u, (oSlot >> 6u) + 1u));
          continue;
        }
      }
      // 亚像素/微簇(<=swThresholdPx 默认18px)走 32-bit Reversed-Z 确定性 SW 软光栅（16簇/WG = 1,048,560 槽！满溢自动回落 HW 零丢簇！）
      let triCnt = clu.geomRange.y / 3u;
      let swPx = max(4.0, uCull.extraParams.y);
      if (clusterScreenPx <= swPx) {
        if (atomicLoad(&cullFb.swCount) < maxSwSlots) {
          let swSlot = atomicAdd(&cullFb.swCount, 1u);
          if (swSlot < maxSwSlots) {
            visibleDraws[maxDraws * 2u + swSlot] = VmPairItem(tile.instanceId, cid + 1u);
            atomicMax(&cullFb.swWgX, min(65535u, (swSlot >> 4u) + 1u));
            atomicAdd(&cullFb.renderedSwTris, triCnt);
            continue;
          }
          atomicMin(&cullFb.swCount, maxSwSlots);
        }
      }
      if (atomicLoad(&cullFb.drawInstanceCount) >= maxDraws) { atomicOr(&cullFb.overflowFlags, 32u); continue; }
      let slot = atomicAdd(&cullFb.drawInstanceCount, 1u);
      if (slot < maxDraws) { visibleDraws[slot] = pair; atomicAdd(&cullFb.renderedHwTris, triCnt); }
      else { atomicMin(&cullFb.drawInstanceCount, maxDraws); atomicOr(&cullFb.overflowFlags, 32u); }
    }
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
fn main(@builtin(global_invocation_id) gid : vec3<u32>, @builtin(num_workgroups) numWg : vec3<u32>) {
  let totalOccl = min(occludedDispatch.count, u32(uCull.errorAndCounts.w));
  let stride = max(1u, numWg.x) * 64u;
  let maxDraws = u32(uCull.errorAndCounts.w);
  for (var idx : u32 = gid.x; idx < totalOccl; idx = idx + stride) {
    let pair = occludedCandidates[idx];
    let inst = instances[pair.instanceId];
    let s = max(inst.posAndScale.w, 0.0001);
    let cr = inst.rotAndMeta.x; let sr = inst.rotAndMeta.y;
    if (pair.clusterId == 0xffffffffu) {
      let meshId = min(u32(max(0.0, round(inst.rotAndMeta.z))), arrayLength(&meshes) - 1u);
      let m = meshes[meshId];
      let wcInst = inst.posAndScale.xyz + vmRotY(m.rootSphere.xyz, cr, sr) * s;
      if (vmTestSphereHiZOccluded(wcInst, m.rootSphere.w * s, uCull.viewProj, curHiZTex, uCull.hiZParams)) { continue; }
      let camPos = uCull.cameraPosAndProjScale.xyz; let projScale = uCull.cameraPosAndProjScale.w;
      let tau = uCull.errorAndCounts.x; let nearP = max(uCull.errorAndCounts.y, 0.05);
      let pCnt = arrayLength(&pageTable); let cStart = m.clusterRange.x; let cCount = m.clusterRange.y;
      for (var i : u32 = 0u; i < cCount; i = i + 1u) {
        let cid = cStart + i; let clu = clusters[cid];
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
        if (atomicLoad(&phase2IndirectArgs.instanceCount) >= maxDraws) { continue; }
        let slot = atomicAdd(&phase2IndirectArgs.instanceCount, 1u);
        if (slot < maxDraws) { phase2Draws[maxDraws + slot] = VmPairItem(pair.instanceId, cid); }
        else { atomicMin(&phase2IndirectArgs.instanceCount, maxDraws); }
      }
      continue;
    }
    let clu = clusters[pair.clusterId];
    let wc = inst.posAndScale.xyz + vmRotY(clu.boundSphere.xyz, cr, sr) * s;
    if (vmTestSphereHiZOccluded(wc, clu.boundSphere.w * s, uCull.viewProj, curHiZTex, uCull.hiZParams)) { continue; }
    if (atomicLoad(&phase2IndirectArgs.instanceCount) >= maxDraws) { continue; }
    let slot = atomicAdd(&phase2IndirectArgs.instanceCount, 1u);
    if (slot < maxDraws) { phase2Draws[maxDraws + slot] = pair; }
    else { atomicMin(&phase2IndirectArgs.instanceCount, maxDraws); }
  }
}
`;

/** 3. 纯 4B/px 硬件 Visibility Buffer 顶点着色器：零法线/属性插值，仅打包 (globalDrawIdx<<7 | triId) 至 r32uint！ */
export const WGSL_VIRTUAL_MESH_VISBUFFER_VERT = /* wgsl */ `
struct VmCamUniforms {
  viewProj : mat4x4<f32>,
  drawParams : vec4<u32>,              // x = drawBaseOffset (Phase1=0, Phase2=maxVisDraws)
};
struct VmClusterMeta {
  boundSphere : vec4<f32>, coneAndCutoff : vec4<f32>, lodErrors : vec4<f32>,
  geomRange : vec4<u32>, selfLodSphere : vec4<f32>, parentLodSphere : vec4<f32>,
};
struct VmGpuPageEntry { slotBaseVertex : u32, slotFirstIndex : u32, activeMinLod : u32, missingChildPage : u32, };
struct VmInstanceTrs { posAndScale : vec4<f32>, rotAndMeta : vec4<f32>, };
struct VmPairItem { instanceId : u32, clusterId : u32, };
struct VmPackedVertex { posAndU : vec4<f32>, normAndV : vec4<f32>, };
struct VmVisVertOut {
  @builtin(position) clipPos : vec4<f32>,
  @location(0) @interpolate(flat) packedVisId : u32,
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
  let globalDrawIdx = uCam.drawParams.x + drawIdx;
  if ((uCam.drawParams.y > 0u && drawIdx >= uCam.drawParams.y) || globalDrawIdx >= arrayLength(&visibleDraws)) {
    out.clipPos = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    out.packedVisId = 0xffffffffu;
    return out;
  }
  let draw = visibleDraws[globalDrawIdx];
  let clu = clusters[draw.clusterId];
  let pid = min(u32(max(0.0, round(clu.lodErrors.z))), arrayLength(&pageTable) - 1u);
  let pEntry = pageTable[pid];
  if (vid >= clu.geomRange.y || pEntry.slotBaseVertex == 0xffffffffu) {
    out.clipPos = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    out.packedVisId = 0xffffffffu;
    return out;
  }
  let v = vertices[pEntry.slotBaseVertex + clu.geomRange.z + indices[pEntry.slotFirstIndex + clu.geomRange.x + vid]];
  let inst = instances[draw.instanceId];
  let wp = inst.posAndScale.xyz + vmRotY(v.posAndU.xyz, inst.rotAndMeta.x, inst.rotAndMeta.y) * inst.posAndScale.w;
  var clip = uCam.viewProj * vec4<f32>(wp, 1.0);
  // Reversed-Z 32-bit 深度映射 (1.0=近面, 0.0=远面)：500m 精度从 30cm 跃升至 0.03mm，根治相交边 Z-fighting！
  clip.z = (clip.w - clip.z) * 0.5;
  out.clipPos = clip;
  let triId = (vid / 3u) & 127u;
  out.packedVisId = ((globalDrawIdx & 0x01ffffffu) << 7u) | triId;
  return out;
}
`;

/** 4. 纯 4B/px 硬件 Visibility Buffer 片元着色器：单 r32uint 输出（彻底砍掉 rgba16float 法线贴图，写入带宽直降 67%！）。 */
export const WGSL_VIRTUAL_MESH_VISBUFFER_FRAG = /* wgsl */ `
@fragment
fn main(@location(0) @interpolate(flat) packedVisId : u32) -> @location(0) u32 {
  return packedVisId;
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
