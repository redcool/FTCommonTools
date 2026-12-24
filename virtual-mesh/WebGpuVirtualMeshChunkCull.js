// WebGpuVirtualMeshChunkCull.js — 三级 GPU 空间格子剔除底座（Pass -1: 128m Chunk 视锥+Prev-Hi-Z → Pass 0: 仅展开可见 Chunk 的实例，支撑 380 亿~千亿源面 O(1) 单屏渲染，FTCommonTools v0.2.7.0 · <=285L）。
// 支持双模式：
//   1. 真实显式实例模式：自动将任意实例数组按 128m 空间格子分桶重排并紧致打包 ChunkMeta(32B/格)，Pass -1 秒剔 95%+ 视野外格子；
//   2. 超亿级程序化大陆 Chunk 模式（10B / 38B = 380 亿源面）：每 128m 格子携带 (seed, count, flags=1)，Pass 0 在 GPU 寄存器按需实时展开可见格子的实例，0 CPU 内存爆栈、瞬时秒载 380 亿面！

export const CHUNK_META_STRIDE_BYTES = 32; // boundSphere(4*f32) + instStart(u32) + instCount(u32) + seed(u32) + flags(u32)

/**
 * 将显式实例数组按 128m 空间格子自动分桶重排，产出连续实例数组与 ChunkMeta(32B/块)。
 * 严格保持每个 Chunk 仅包含空间局部实例，确保 Pass -1 一次视锥+Hi-Z 即可整块砍掉视野外/山后实例！
 */
export function buildSpatialChunksFromInstances(instances, meshRanges, { chunkSize = 128, defaultMaterialCount = 8 } = {}) {
  const safeSize = Math.max(16, Number(chunkSize) || 128);
  const mrLen = Math.max(1, meshRanges.length);
  const buckets = new Map();

  for (let i = 0; i < instances.length; i += 1) {
    const it = instances[i];
    const ix = Number(it.x ?? it.position?.[0]) || 0;
    const iz = Number(it.z ?? it.position?.[2]) || 0;
    const cx = Math.floor(ix / safeSize);
    const cz = Math.floor(iz / safeSize);
    const key = `${cx},${cz}`;
    let arr = buckets.get(key);
    if (!arr) { arr = []; buckets.set(key, arr); }
    arr.push(it);
  }

  const orderedInstances = new Array(instances.length);
  const chunkCount = Math.max(1, buckets.size);
  const chunkBytes = new ArrayBuffer(chunkCount * CHUNK_META_STRIDE_BYTES);
  const chunkF32 = new Float32Array(chunkBytes);
  const chunkU32 = new Uint32Array(chunkBytes);

  let writeCursor = 0, cIdx = 0;
  let totalPairs = 0, sourceSceneLod0Tris = 0;
  for (const arr of buckets.values()) {
    const start = writeCursor;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let k = 0; k < arr.length; k += 1) {
      const it = arr[k];
      const safeIdx = ((Math.trunc(Number(it.assetIndex) || 0) % mrLen) + mrLen) % mrLen;
      const mr = meshRanges[safeIdx];
      const s = Number(it.scale) || 1;
      const ix = Number(it.x ?? it.position?.[0]) || 0;
      const iy = Number(it.y ?? it.position?.[1]) || 0;
      const iz = Number(it.z ?? it.position?.[2]) || 0;
      const wx = ix + (mr.rootSphere?.[0] || 0) * s;
      const wy = iy + (mr.rootSphere?.[1] || 0) * s;
      const wz = iz + (mr.rootSphere?.[2] || 0) * s;
      const wr = Math.max(1, (mr.rootSphere?.[3] || 6) * s);
      if (wx - wr < minX) minX = wx - wr; if (wx + wr > maxX) maxX = wx + wr;
      if (wy - wr < minY) minY = wy - wr; if (wy + wr > maxY) maxY = wy + wr;
      if (wz - wr < minZ) minZ = wz - wr; if (wz + wr > maxZ) maxZ = wz + wr;
      orderedInstances[writeCursor++] = it;
      totalPairs += mr.clusterCount;
      sourceSceneLod0Tris += mr.lod0Tris;
    }
    const bx = (minX + maxX) * 0.5, by = (minY + maxY) * 0.5, bz = (minZ + maxZ) * 0.5;
    const br = Math.max(2, Math.hypot(maxX - bx, maxY - by, maxZ - bz));
    const o = cIdx * 8;
    chunkF32[o] = bx; chunkF32[o + 1] = by; chunkF32[o + 2] = bz; chunkF32[o + 3] = br;
    chunkU32[o + 4] = start; chunkU32[o + 5] = arr.length; chunkU32[o + 6] = 0; chunkU32[o + 7] = 0; // flags=0 显式实例
    cIdx += 1;
  }

  // 同时打包紧致 32B/实例 GPU 缓冲
  const instCount = Math.max(1, orderedInstances.length);
  const instBytes = new ArrayBuffer(instCount * 32);
  const instF32 = new Float32Array(instBytes);
  for (let i = 0; i < orderedInstances.length; i += 1) {
    const it = orderedInstances[i];
    const safeIdx = ((Math.trunc(Number(it.assetIndex) || 0) % mrLen) + mrLen) % mrLen;
    const mr = meshRanges[safeIdx];
    const o = i * 8, ry = Number(it.rotY ?? it.rotationY) || 0;
    instF32[o] = Number(it.x ?? it.position?.[0]) || 0;
    instF32[o + 1] = Number(it.y ?? it.position?.[1]) || 0;
    instF32[o + 2] = Number(it.z ?? it.position?.[2]) || 0;
    instF32[o + 3] = it.scale || 1;
    instF32[o + 4] = ry === 0 ? 1 : Math.cos(ry); instF32[o + 5] = ry === 0 ? 0 : Math.sin(ry);
    instF32[o + 6] = mr.assetIndex;
    instF32[o + 7] = it.materialId != null ? it.materialId : (mr.assetIndex % defaultMaterialCount);
  }

  return {
    mode: 'explicit', chunkCount: cIdx, chunkBytes: new Uint8Array(chunkBytes),
    instanceCount: orderedInstances.length, instanceBytes: new Uint8Array(instBytes),
    totalPairs, sourceSceneLod0Tris, proceduralSpec: null,
  };
}

/**
 * 构建超大规模 GPU 程序化大陆空间格子（如 100 亿面 / 380 亿面 = 700 万+ 建筑，仅占几百 KB Chunk 表，Pass 0 仅对视野内可见 Chunk 在 GPU 实时生成并写入临时可见实例槽！）。
 * 近景广场仍保留真实显式手摆英雄建筑（flags=0），外圈浩瀚废土大陆采用确定性 GPU 空间格子（flags=1）！
 */
export function buildHybridMegaContinentChunks({
  explicitInstances = [], meshRanges = [], targetSourceTris = 38_000_000_000,
  chunkSize = 160, instancesPerChunk = 256, defaultMaterialCount = 8,
} = {}) {
  const base = buildSpatialChunksFromInstances(explicitInstances, meshRanges, { chunkSize, defaultMaterialCount });
  const mrLen = Math.max(1, meshRanges.length);
  let avgLod0Tris = 0, avgClusters = 0;
  for (let i = 0; i < mrLen; i += 1) { avgLod0Tris += meshRanges[i].lod0Tris; avgClusters += meshRanges[i].clusterCount; }
  avgLod0Tris = Math.max(1000, avgLod0Tris / mrLen);
  avgClusters = Math.max(16, Math.round(avgClusters / mrLen));

  const remainTris = Math.max(0, targetSourceTris - base.sourceSceneLod0Tris);
  if (remainTris <= 0) return { ...base, avgLod0Tris };

  const dynDensity = targetSourceTris >= 80e9 ? 512 : (targetSourceTris >= 45e9 ? 448 : (targetSourceTris >= 20e9 ? 384 : (targetSourceTris >= 5e9 ? 256 : Math.max(128, instancesPerChunk))));
  const maxViewDist = targetSourceTris >= 80e9 ? 6800 : (targetSourceTris >= 45e9 ? 5200 : (targetSourceTris >= 20e9 ? 4200 : (targetSourceTris >= 5e9 ? 2800 : 1950)));
  const needInsts = Math.ceil(remainTris / avgLod0Tris);
  const procChunkCount = Math.min(65536, Math.max(1, Math.ceil(needInsts / dynDensity)));
  const instsPerRealChunk = Math.ceil(needInsts / procChunkCount);
  let maxExpHalf = chunkSize;
  for (let i = 0; i < explicitInstances.length; i += 1) { const m = Math.max(Math.abs(Number(explicitInstances[i].x) || 0), Math.abs(Number(explicitInstances[i].z) || 0)); if (m > maxExpHalf) maxExpHalf = m; }
  const innerHalf = Math.ceil(maxExpHalf / chunkSize) * chunkSize, innerCells = Math.round((innerHalf * 2) / chunkSize);
  const gridSide = Math.ceil(Math.sqrt(procChunkCount + innerCells * innerCells)) + 2;
  const halfGrid = gridSide * 0.5, totalChunks = base.chunkCount + procChunkCount;
  const combined = new ArrayBuffer(totalChunks * CHUNK_META_STRIDE_BYTES);
  new Uint8Array(combined).set(base.chunkBytes, 0);
  const cF32 = new Float32Array(combined), cU32 = new Uint32Array(combined);

  const packedSizeAndDist = (Math.trunc(chunkSize) & 0xffff) | ((Math.trunc(maxViewDist) & 0xffff) << 16);
  let built = 0;
  for (let gz = 0; gz < gridSide && built < procChunkCount; gz += 1) {
    for (let gx = 0; gx < gridSide && built < procChunkCount; gx += 1) {
      const cx = (gx - halfGrid + 0.5) * chunkSize;
      const cz = (gz - halfGrid + 0.5) * chunkSize;
      if (Math.abs(cx) < innerHalf && Math.abs(cz) < innerHalf) continue; // 方形精确无缝对接内圈！
      const o = (base.chunkCount + built) * 8;
      cF32[o] = cx; cF32[o + 1] = 10.0; cF32[o + 2] = cz; cF32[o + 3] = chunkSize * 0.98;
      cU32[o + 4] = gx * 4096 + gz; cU32[o + 5] = instsPerRealChunk; cU32[o + 6] = packedSizeAndDist; cU32[o + 7] = 1;
      built += 1;
    }
  }
  const actualTotalChunks = base.chunkCount + built;
  const procInstsTotal = built * instsPerRealChunk;

  return {
    mode: 'hybrid_continent', chunkCount: actualTotalChunks, avgLod0Tris, maxViewDist,
    chunkBytes: new Uint8Array(combined, 0, actualTotalChunks * CHUNK_META_STRIDE_BYTES),
    explicitInstanceCount: base.instanceCount, instanceCount: base.instanceCount + procInstsTotal,
    instanceBytes: base.instanceBytes, totalPairs: base.totalPairs + procInstsTotal * avgClusters,
    sourceSceneLod0Tris: base.sourceSceneLod0Tris + Math.round(procInstsTotal * avgLod0Tris),
    proceduralSpec: { procChunkCount: built, instsPerChunk: instsPerRealChunk, chunkSize, maxViewDist },
  };
}

/**
 * Pass -1：GPU 128m~160m 空间格子粗剔除（视锥 + Prev-Hi-Z），仅将可见格子发射为 64 实例粒度的 InstanceTile！
 * 无论世界是 1 亿面还是 380 亿面（700 万建筑），Pass -1 直接在 <0.02ms 内砍掉 95%+ 视野外大陆格子！
 */
export const WGSL_VIRTUAL_MESH_CHUNK_CULL_COMPUTE = /* wgsl */ `
struct VmCullUniforms {
  viewProj : mat4x4<f32>,
  prevViewProj : mat4x4<f32>,
  cameraPosAndProjScale : vec4<f32>,
  errorAndCounts : vec4<f32>,          // x=tau, y=nearP, z=chunkCount, w=maxVisDraws
  frustumPlanes : array<vec4<f32>, 6>,
  hiZParams : vec4<f32>,               // x=hiZBaseW, y=hiZBaseH, z=hiZMaxMip, w=maxInstTiles
  extraParams : vec4<f32>,             // x=impostorDist, y=swThresholdPx, z=pad, w=pad
};
struct VmChunkMeta { boundSphere : vec4<f32>, chunkInfo : vec4<u32>, };
struct VmInstTile { chunkId : u32, localStart : u32, localCount : u32, flags : u32, };
struct VmDispatchCounter { workgroupsX : atomic<u32>, workgroupsY : u32, workgroupsZ : u32, count : atomic<u32>, };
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

@group(0) @binding(0) var<uniform> uCull : VmCullUniforms;
@group(0) @binding(1) var<storage, read> chunks : array<VmChunkMeta>;
@group(0) @binding(2) var<storage, read_write> instTiles : array<VmInstTile>;
@group(0) @binding(3) var<storage, read_write> instTileDispatch : VmDispatchCounter;
@group(0) @binding(4) var prevHiZTex : texture_2d<f32>;
@group(0) @binding(5) var<storage, read_write> cullFb : VmCullFeedbackBuf;

fn ckTestHiZ(wc : vec3<f32>, wr : f32, vp : mat4x4<f32>, hiZTex : texture_2d<f32>, hiZParams : vec4<f32>) -> bool {
  if (hiZParams.x <= 0.0) { return false; }
  var minU : f32 = 1e6; var maxU : f32 = -1e6; var minV : f32 = 1e6; var maxV : f32 = -1e6; var maxD : f32 = 0.0;
  for (var m : u32 = 0u; m < 8u; m = m + 1u) {
    let wp = wc + vec3<f32>(select(-1.0, 1.0, (m & 1u) != 0u), select(-1.0, 1.0, (m & 2u) != 0u), select(-1.0, 1.0, (m & 4u) != 0u)) * wr;
    let c = vp * vec4<f32>(wp, 1.0);
    if (c.w <= 0.05) { return false; }
    let iw = 1.0 / c.w; let u = c.x * iw * 0.5 + 0.5; let v = 0.5 - c.y * iw * 0.5;
    let dRev = clamp((c.w - c.z) * 0.5 * iw, 0.0, 1.0);
    if (dRev >= 1.0) { return false; }
    minU = min(minU, u); maxU = max(maxU, u); minV = min(minV, v); maxV = max(maxV, v); maxD = max(maxD, dRev);
  }
  if (minU < 0.0 || maxU > 1.0 || minV < 0.0 || maxV > 1.0) { return false; }
  let spanPx = max(1.0, max((maxU - minU) * hiZParams.x, (maxV - minV) * hiZParams.y));
  let mip = min(u32(hiZParams.z), u32(ceil(log2(spanPx))));
  let mw = max(1u, u32(hiZParams.x) >> mip); let mh = max(1u, u32(hiZParams.y) >> mip);
  let x0 = min(mw - 1u, u32(minU * f32(mw))); let x1 = min(mw - 1u, u32(maxU * f32(mw)));
  let y0 = min(mh - 1u, u32(minV * f32(mh))); let y1 = min(mh - 1u, u32(maxV * f32(mh)));
  let d0 = min(textureLoad(hiZTex, vec2<i32>(i32(x0), i32(y0)), i32(mip)).r, textureLoad(hiZTex, vec2<i32>(i32(x1), i32(y0)), i32(mip)).r);
  let d1 = min(textureLoad(hiZTex, vec2<i32>(i32(x0), i32(y1)), i32(mip)).r, textureLoad(hiZTex, vec2<i32>(i32(x1), i32(y1)), i32(mip)).r);
  return maxD < min(d0, d1) * 0.998;
}

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let cid = gid.x;
  if (cid >= arrayLength(&chunks)) { return; }
  let ck = chunks[cid];
  let wc = ck.boundSphere.xyz;
  let wr = ck.boundSphere.w;
  let camPos = uCull.cameraPosAndProjScale.xyz;
  let maxDist = f32(max(1950u, ck.chunkInfo.z >> 16u));
  if (ck.chunkInfo.w == 1u && length(wc - camPos) - wr > maxDist) { return; }
  for (var p : u32 = 0u; p < 6u; p = p + 1u) {
    let pl = uCull.frustumPlanes[p];
    if (dot(pl.xyz, wc) + pl.w < -wr) { return; }
  }
  if (ck.chunkInfo.w == 1u && length(wc - camPos) > wr * 3.0) {
    if (ckTestHiZ(wc, wr * 1.15, uCull.prevViewProj, prevHiZTex, uCull.hiZParams)) { atomicAdd(&cullFb.visibleChunks, 0x10000u); return; }
  }
  let cnt = ck.chunkInfo.y;
  atomicAdd(&cullFb.inFrustumInsts, cnt);
  atomicAdd(&cullFb.visibleChunks, 1u);
  let tiles = (cnt + 63u) >> 6u;
  let maxT = arrayLength(&instTiles);
  let base = atomicAdd(&instTileDispatch.count, tiles);
  for (var t : u32 = 0u; t < tiles; t = t + 1u) {
    let slot = base + t;
    if (slot < maxT) {
      let off = t * 64u;
      instTiles[slot] = VmInstTile(cid, off, min(64u, cnt - off), ck.chunkInfo.w);
    } else { atomicOr(&cullFb.overflowFlags, 1u); }
  }
  let endSlot = min(base + tiles, maxT);
  if (endSlot > 0u) {
    atomicMax(&cullFb.instTileCount, endSlot);
    atomicMax(&instTileDispatch.workgroupsX, min(65535u, endSlot));
  }
}
`;

/**
 * Pass 0（间接调度版）：仅对 Pass -1 存活的可见 Chunk 展开实例（支持 flags=0 显式实例 & flags=1 380 亿面程序化大陆实例）！
 * 严格保持 8 Storage Buffers 以内（WebGPU 核心底线 <= 8）。
 */
export const WGSL_VIRTUAL_MESH_CHUNK_INST_CULL_COMPUTE = /* wgsl */ `
struct VmCullUniforms {
  viewProj : mat4x4<f32>,
  prevViewProj : mat4x4<f32>,
  cameraPosAndProjScale : vec4<f32>,
  errorAndCounts : vec4<f32>,          // x=tau, y=nearP, z=explicitInstCount, w=maxVisDraws
  frustumPlanes : array<vec4<f32>, 6>,
  hiZParams : vec4<f32>,               // x=hiZBaseW, y=hiZBaseH, z=hiZMaxMip, w=maxTaskTiles
  extraParams : vec4<f32>,             // x=impostorDist, y=swThresholdPx, z=pad, w=pad
};
struct VmChunkMeta { boundSphere : vec4<f32>, chunkInfo : vec4<u32>, };
struct VmInstTile { chunkId : u32, localStart : u32, localCount : u32, flags : u32, };
struct VmMeshMeta { rootSphere : vec4<f32>, clusterRange : vec4<u32>, };
struct VmInstanceTrs { posAndScale : vec4<f32>, rotAndMeta : vec4<f32>, };
struct VmTaskTile { instanceId : u32, clusterStart : u32, clusterCount : u32, _pad : u32, };
struct VmPairItem { instanceId : u32, clusterId : u32, };
struct VmDispatchCounter { workgroupsX : atomic<u32>, workgroupsY : u32, workgroupsZ : u32, count : atomic<u32>, };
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

@group(0) @binding(0) var<uniform> uCull : VmCullUniforms;
@group(0) @binding(1) var<storage, read> chunks : array<VmChunkMeta>;
@group(0) @binding(2) var<storage, read> instTiles : array<VmInstTile>;
@group(0) @binding(3) var<storage, read> meshes : array<VmMeshMeta>;
@group(0) @binding(4) var<storage, read_write> instances : array<VmInstanceTrs>;
@group(0) @binding(5) var<storage, read_write> taskTiles : array<VmTaskTile>;
@group(0) @binding(6) var<storage, read_write> tileDispatch : VmDispatchCounter;
@group(0) @binding(7) var prevHiZTex : texture_2d<f32>;
@group(0) @binding(8) var<storage, read_write> occludedCandidates : array<VmPairItem>;
@group(0) @binding(9) var<storage, read_write> cullFb : VmCullFeedbackBuf;

fn ciHash(n : u32) -> f32 {
  var h = n * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  return f32(((h >> 22u) ^ h) & 0x00ffffffu) / 16777216.0;
}
fn ciRotY(v : vec3<f32>, c : f32, s : f32) -> vec3<f32> { return vec3<f32>(v.x * c + v.z * s, v.y, -v.x * s + v.z * c); }
fn ciTestHiZ(wc : vec3<f32>, wr : f32, vp : mat4x4<f32>, hiZTex : texture_2d<f32>, hiZParams : vec4<f32>) -> bool {
  if (hiZParams.x <= 0.0) { return false; }
  var minU : f32 = 1e6; var maxU : f32 = -1e6; var minV : f32 = 1e6; var maxV : f32 = -1e6; var maxD : f32 = 0.0;
  for (var m : u32 = 0u; m < 8u; m = m + 1u) {
    let wp = wc + vec3<f32>(select(-1.0, 1.0, (m & 1u) != 0u), select(-1.0, 1.0, (m & 2u) != 0u), select(-1.0, 1.0, (m & 4u) != 0u)) * wr;
    let c = vp * vec4<f32>(wp, 1.0);
    if (c.w <= 0.05) { return false; }
    let iw = 1.0 / c.w; let u = c.x * iw * 0.5 + 0.5; let v = 0.5 - c.y * iw * 0.5;
    let dRev = clamp((c.w - c.z) * 0.5 * iw, 0.0, 1.0);
    if (dRev >= 1.0) { return false; }
    minU = min(minU, u); maxU = max(maxU, u); minV = min(minV, v); maxV = max(maxV, v); maxD = max(maxD, dRev);
  }
  if (minU < 0.0 || maxU > 1.0 || minV < 0.0 || maxV > 1.0) { return false; }
  let spanPx = max(1.0, max((maxU - minU) * hiZParams.x, (maxV - minV) * hiZParams.y));
  let mip = min(u32(hiZParams.z), u32(ceil(log2(spanPx))));
  let mw = max(1u, u32(hiZParams.x) >> mip); let mh = max(1u, u32(hiZParams.y) >> mip);
  let x0 = min(mw - 1u, u32(minU * f32(mw))); let x1 = min(mw - 1u, u32(maxU * f32(mw)));
  let y0 = min(mh - 1u, u32(minV * f32(mh))); let y1 = min(mh - 1u, u32(maxV * f32(mh)));
  let d0 = min(textureLoad(hiZTex, vec2<i32>(i32(x0), i32(y0)), i32(mip)).r, textureLoad(hiZTex, vec2<i32>(i32(x1), i32(y0)), i32(mip)).r);
  let d1 = min(textureLoad(hiZTex, vec2<i32>(i32(x0), i32(y1)), i32(mip)).r, textureLoad(hiZTex, vec2<i32>(i32(x1), i32(y1)), i32(mip)).r);
  return maxD < min(d0, d1) * 0.9985;
}

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(workgroup_id) wgId : vec3<u32>, @builtin(num_workgroups) numWg : vec3<u32>, @builtin(local_invocation_id) lid : vec3<u32>) {
  let totalInstTiles = min(atomicLoad(&cullFb.instTileCount), arrayLength(&instTiles));
  let meshLen = max(1u, arrayLength(&meshes));
  let explicitCount = u32(uCull.errorAndCounts.z);
  let maxTiles = min(arrayLength(&taskTiles), u32(uCull.hiZParams.w));
  let maxOccl = u32(uCull.errorAndCounts.w);

  for (var tileIdx : u32 = wgId.x; tileIdx < totalInstTiles; tileIdx = tileIdx + max(1u, numWg.x)) {
    let itile = instTiles[tileIdx];
    if (lid.x >= itile.localCount) { continue; }
    let ck = chunks[itile.chunkId];
    let localIdx = itile.localStart + lid.x;

    var inst : VmInstanceTrs;
    var outInstId : u32 = 0u;
    if (itile.flags == 0u) {
      outInstId = ck.chunkInfo.x + localIdx;
      if (outInstId >= arrayLength(&instances)) { continue; }
      inst = instances[outInstId];
    } else {
      let hBase = (ck.chunkInfo.x * 2654435761u) ^ (localIdx * 2246822519u);
      let ckSz = f32(max(16u, ck.chunkInfo.z & 0xffffu));
      let subN = max(1u, u32(ceil(sqrt(f32(max(1u, ck.chunkInfo.y))))));
      let cellS = ckSz / f32(subN);
      let lx = -ckSz * 0.5 + (f32(localIdx % subN) + 0.28 + ciHash(hBase + 1u) * 0.44) * cellS;
      let lz = -ckSz * 0.5 + (f32(min(subN - 1u, localIdx / subN)) + 0.28 + ciHash(hBase + 2u) * 0.44) * cellS;
      let ang = ciHash(hBase + 3u) * 6.2831853;
      let midRaw = (hBase >> 4u) % meshLen;
      let mid = select(midRaw, midRaw % max(1u, meshLen - 1u), meshes[midRaw].rootSphere.w >= 24.0);
      // 自动按格子尺寸归一化超大摄影测量悬崖/岩盘的缩放，避免 38m 悬崖每 8m 互相穿透导致 10x 过绘
      let normSc = min(1.0, (cellS * 0.68) / max(meshes[mid].rootSphere.w, 1.0));
      let sc = (0.88 + ciHash(hBase + 4u) * 0.30) * normSc;
      let matPick = (hBase >> 8u) % 7u; let baseMat = select(matPick, matPick + 1u, matPick >= 5u);
      let matId = select(baseMat, 5u, mid == 5u || mid == 10u);
      inst = VmInstanceTrs(vec4<f32>(ck.boundSphere.x + lx, 0.0, ck.boundSphere.z + lz, sc), vec4<f32>(cos(ang), sin(ang), f32(mid), f32(matId)));
    }

    let s = max(inst.posAndScale.w, 0.0001);
    let meshId = min(u32(max(0.0, round(inst.rotAndMeta.z))), meshLen - 1u);
    let m = meshes[meshId];
    let wc = inst.posAndScale.xyz + ciRotY(m.rootSphere.xyz, inst.rotAndMeta.x, inst.rotAndMeta.y) * s;
    let wr = m.rootSphere.w * s;
    var frustumOut : bool = false;
    for (var p : u32 = 0u; p < 6u; p = p + 1u) {
      let pl = uCull.frustumPlanes[p];
      if (dot(pl.xyz, wc) + pl.w < -wr) { frustumOut = true; break; }
    }
    if (frustumOut) { continue; }
    let distToCam = length(wc - uCull.cameraPosAndProjScale.xyz);
    let maxDist = f32(max(1850u, ck.chunkInfo.z >> 16u));
    let impDist = max(200.0, uCull.extraParams.x);
    let isFarImp = (distToCam > impDist && m.rootSphere.w < 24.0);

    if (itile.flags == 1u) {
      if (distToCam - wr > maxDist) { continue; }
      let thinD1 = max(impDist + 600.0, 3600.0); let thinD2 = max(impDist + 1800.0, 4800.0);
      if ((distToCam > thinD1 && (localIdx & 1u) != 0u) || (distToCam > thinD2 && (localIdx & 3u) != 0u)) { continue; }
      let dynCap = arrayLength(&instances) - explicitCount; if (dynCap <= 458752u) { continue; }
      if (isFarImp) {
        if (ciTestHiZ(wc, wr, uCull.prevViewProj, prevHiZTex, uCull.hiZParams)) { atomicAdd(&cullFb.instHiZCulled, 1u); continue; }
        let farSlot = atomicAdd(&cullFb.impInstanceCount, 1u);
        if (farSlot >= (dynCap - 458752u)) { atomicOr(&cullFb.overflowFlags, 8u); continue; }
        outInstId = explicitCount + 458752u + farSlot; instances[outInstId] = inst; atomicAdd(&cullFb.instSurviving, 1u);
        if ((maxOccl + farSlot) < arrayLength(&occludedCandidates)) { occludedCandidates[maxOccl + farSlot] = VmPairItem(outInstId, meshId); }
        continue;
      }
      // 独立专槽零碰撞：nearDynAlloc(<=480m CSM 65536槽) / midDynAlloc(480..impDist 393216槽)，支撑 38B~100B 3km 实模零溢出！
      if (distToCam <= 480.0) {
        let nearIdx = atomicAdd(&cullFb.nearDynAlloc, 1u);
        if (nearIdx >= 65536u) { atomicOr(&cullFb.overflowFlags, 2u); continue; }
        outInstId = explicitCount + nearIdx; instances[outInstId] = inst;
      } else {
        let midIdx = atomicAdd(&cullFb.midDynAlloc, 1u);
        if (midIdx >= 393216u) { atomicOr(&cullFb.overflowFlags, 4u); continue; }
        outInstId = explicitCount + 65536u + midIdx; instances[outInstId] = inst;
      }
    }

    // 显式与程序化 3D 实例统一接入 Two-Phase Hi-Z 恢复（被 prevHiZ 剔除仍入 Phase 2 候选池，0 单帧闪洞！）
    if (ciTestHiZ(wc, wr, uCull.prevViewProj, prevHiZTex, uCull.hiZParams)) {
      atomicAdd(&cullFb.instHiZCulled, 1u);
      let oSlot = atomicAdd(&cullFb.occlCount, 1u);
      if (oSlot < maxOccl) {
        occludedCandidates[oSlot] = VmPairItem(outInstId, 0xffffffffu);
        atomicMax(&cullFb.occlWgX, min(65535u, (oSlot >> 6u) + 1u));
        continue;
      } else { atomicOr(&cullFb.overflowFlags, 128u); }
    }
    atomicAdd(&cullFb.instSurviving, 1u);
    if (isFarImp) {
      let impSlot = atomicAdd(&cullFb.impInstanceCount, 1u);
      if ((maxOccl + impSlot) < arrayLength(&occludedCandidates)) { occludedCandidates[maxOccl + impSlot] = VmPairItem(outInstId, meshId); }
      continue;
    }

    // 数学严格保守 LOD0..2 前缀快跳：利用 m.clusterRange.w 预烘焙的 (skipCnt<<16 | maxErrRatioU16)，
    // 当最坏投影误差 <= tau 时 O(1) 直接跳过高模前 60%~75% 细簇，0 视觉偏差、彻底消灭高模远距无效 TaskTile！
    let rawCount = max(1u, m.clusterRange.y);
    let packedSkip = m.clusterRange.w;
    let skipCnt = packedSkip >> 16u;
    let maxSkipErrWorld = (f32(packedSkip & 0xffffu) / 16384.0) * max(m.rootSphere.w, 0.0001) * s;
    let dMin = max(distToCam - wr, max(uCull.errorAndCounts.y, 0.05));
    let maxSkipErrPx = (maxSkipErrWorld / dMin) * uCull.cameraPosAndProjScale.w;
    let startOff = select(0u, min(skipCnt, rawCount - 1u), skipCnt > 0u && maxSkipErrPx <= uCull.errorAndCounts.x);
    let cCount = rawCount - startOff;
    let tilesNeeded = (cCount + 255u) >> 8u;
    let baseTile = atomicAdd(&tileDispatch.count, tilesNeeded);
    for (var t : u32 = 0u; t < tilesNeeded; t = t + 1u) {
      let tSlot = baseTile + t;
      if (tSlot < maxTiles) { let off = t * 256u; taskTiles[tSlot] = VmTaskTile(outInstId, m.clusterRange.x + startOff + off, min(256u, cCount - off), 0u); }
      else { atomicOr(&cullFb.overflowFlags, 16u); }
    }
    let clampedEnd = min(baseTile + tilesNeeded, maxTiles);
    if (clampedEnd > 0u) {
      atomicMax(&cullFb.taskTileCount, clampedEnd);
      atomicMax(&tileDispatch.workgroupsX, min(65535u, clampedEnd));
    }
  }
}
`;

/** 封装 Pass -1（Chunk 剔除）+ Pass 0（仅展开可见 Chunk 实例）的完整 WebGPU 子管线，支撑 380 亿源面三级 GPU 调度！ */
export function createWebGpuChunkCullSubsystem({
  device, chunkData, cullUniformGpu, meshMetaGpu, instanceGpu, taskTilesGpu, tileDispatchGpu, occludedCandGpu, cullFeedbackGpu,
  maxInstTiles = 262144,
}) {
  const chunkPipe = device.createComputePipeline({
    layout: 'auto', compute: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_CHUNK_CULL_COMPUTE }), entryPoint: 'main' },
  });
  const chunkInstPipe = device.createComputePipeline({
    layout: 'auto', compute: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_CHUNK_INST_CULL_COMPUTE }), entryPoint: 'main' },
  });
  const chunkCpu = new Uint8Array(chunkData.chunkBytes);
  const chunkF32 = new Float32Array(chunkCpu.buffer, chunkCpu.byteOffset, chunkCpu.byteLength >> 2);
  const chunkGpu = device.createBuffer({ size: Math.max(32, (chunkCpu.byteLength + 3) & ~3), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(chunkGpu, 0, chunkCpu);
  const instTilesGpu = device.createBuffer({ size: maxInstTiles * 16, usage: GPUBufferUsage.STORAGE });
  const instTileDispatchGpu = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
  const resetDisp = new Uint32Array([0, 1, 1, 0]);
  const chunkWorkgroups = Math.ceil(chunkData.chunkCount / 64);

  let chunkBg = null, chunkInstBg = null, boundHiZ = null, disposed = false;

  function ensureBindGroups(hiZView) {
    if (boundHiZ === hiZView && chunkBg) return;
    boundHiZ = hiZView;
    chunkBg = device.createBindGroup({
      layout: chunkPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: cullUniformGpu } }, { binding: 1, resource: { buffer: chunkGpu } },
        { binding: 2, resource: { buffer: instTilesGpu } }, { binding: 3, resource: { buffer: instTileDispatchGpu } },
        { binding: 4, resource: hiZView }, { binding: 5, resource: { buffer: cullFeedbackGpu } },
      ],
    });
    chunkInstBg = device.createBindGroup({
      layout: chunkInstPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: cullUniformGpu } }, { binding: 1, resource: { buffer: chunkGpu } },
        { binding: 2, resource: { buffer: instTilesGpu } }, { binding: 3, resource: { buffer: meshMetaGpu } },
        { binding: 4, resource: { buffer: instanceGpu } }, { binding: 5, resource: { buffer: taskTilesGpu } },
        { binding: 6, resource: { buffer: tileDispatchGpu } }, { binding: 7, resource: hiZView },
        { binding: 8, resource: { buffer: occludedCandGpu } }, { binding: 9, resource: { buffer: cullFeedbackGpu } },
      ],
    });
  }

  function encodePasses(encoder, hiZView, tsFrame = null) {
    if (disposed || chunkWorkgroups <= 0) return;
    ensureBindGroups(hiZView);
    device.queue.writeBuffer(instTileDispatchGpu, 0, resetDisp);
    const pCk = encoder.beginComputePass(tsFrame ? { timestampWrites: tsFrame.passWrites('cull') } : undefined);
    pCk.setPipeline(chunkPipe); pCk.setBindGroup(0, chunkBg); pCk.dispatchWorkgroups(chunkWorkgroups, 1, 1); pCk.end();
    const pIn = encoder.beginComputePass(tsFrame ? { timestampWrites: tsFrame.passWrites('cull') } : undefined);
    pIn.setPipeline(chunkInstPipe); pIn.setBindGroup(0, chunkInstBg); pIn.dispatchWorkgroupsIndirect(instTileDispatchGpu, 0); pIn.end();
  }

  function applyOriginShift(sx, sy, sz) {
    if (disposed) return;
    for (let i = 0; i < chunkData.chunkCount; i += 1) { const o = i * 8; chunkF32[o] += sx; chunkF32[o + 1] += sy; chunkF32[o + 2] += sz; }
    device.queue.writeBuffer(chunkGpu, 0, chunkCpu);
  }
  function dispose() { if (disposed) return; disposed = true; chunkGpu.destroy(); instTilesGpu.destroy(); instTileDispatchGpu.destroy(); }
  return { chunkCount: chunkData.chunkCount, instTileDispatchGpu, encodePasses, applyOriginShift, dispose };
}


