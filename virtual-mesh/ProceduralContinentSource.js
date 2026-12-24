// ProceduralContinentSource.js — 超大规模（1B~100B 源面）程序化大陆场景源独立零件（L2 场景数据源层，FTCommonTools v0.3.2.0 · <=135L）。
// 职责：将 38B~100B 压测大陆的 Chunk 分格规划与 GPU 寄存器实例展开规则彻底从通用 ChunkCull 剔除器中剥离，
//       通用剔除器从此零业务硬编码，只认标准 ChunkStream + 可插拔展开函数！

import { CHUNK_META_STRIDE_BYTES } from './VmWgslCommon.js';

/** WGSL 独立零件：给定程序化 Chunk 元数据与局部索引，在 GPU 寄存器确定性展开一个 3D 实例（零 CPU 内存占用）。 */
export const WGSL_PROCEDURAL_CONTINENT_EXPAND_FN = /* wgsl */ `
fn ciHash(n : u32) -> f32 {
  var h = n * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  return f32(((h >> 22u) ^ h) & 0x00ffffffu) / 16777216.0;
}

fn expandProceduralContinentInstance(ck : VmChunkMeta, localIdx : u32, meshLen : u32) -> VmInstanceTrs {
  let hBase = (ck.chunkInfo.x * 2654435761u) ^ (localIdx * 2246822519u);
  let ckSz = f32(max(16u, ck.chunkInfo.z & 0xffffu));
  let subN = max(1u, u32(ceil(sqrt(f32(max(1u, ck.chunkInfo.y))))));
  let cellS = ckSz / f32(subN);
  let lx = -ckSz * 0.5 + (f32(localIdx % subN) + 0.28 + ciHash(hBase + 1u) * 0.44) * cellS;
  let lz = -ckSz * 0.5 + (f32(min(subN - 1u, localIdx / subN)) + 0.28 + ciHash(hBase + 2u) * 0.44) * cellS;
  let ang = ciHash(hBase + 3u) * 6.2831853;
  let midRaw = (hBase >> 4u) % meshLen;
  let mid = select(midRaw, midRaw % max(1u, meshLen - 1u), meshes[midRaw].rootSphere.w >= 24.0);
  // 自动按格子尺寸归一化超大摄影测量悬崖/岩盘缩放，避免巨型岩体过密互穿造成 10x 过绘
  let normSc = min(1.0, (cellS * 0.68) / max(meshes[mid].rootSphere.w, 1.0));
  let sc = (0.88 + ciHash(hBase + 4u) * 0.30) * normSc;
  let matPick = (hBase >> 8u) % 7u;
  let baseMat = select(matPick, matPick + 1u, matPick >= 5u);
  let matId = select(baseMat, 5u, mid == 5u || mid == 10u);
  return VmInstanceTrs(vec4<f32>(ck.boundSphere.x + lx, 0.0, ck.boundSphere.z + lz, sc), vec4<f32>(cos(ang), sin(ang), f32(mid), f32(matId)));
}
`;

/**
 * 构建外圈超大规模程序化大陆 Chunk 描述（仅占几百 KB，零重叠对接内圈显式场景）。
 * 接收已分桶的内圈 `baseChunkData`（由通用 buildSpatialChunksFromInstances 产出），严格单向组合！
 */
export function appendProceduralContinentChunks({
  baseChunkData,
  explicitInstances = [],
  meshRanges = [],
  targetSourceTris = 38_000_000_000,
  chunkSize = 160,
  instancesPerChunk = 256,
} = {}) {
  const mrLen = Math.max(1, meshRanges.length);
  let avgLod0Tris = 0, avgClusters = 0;
  for (let i = 0; i < mrLen; i += 1) {
    avgLod0Tris += meshRanges[i].lod0Tris;
    avgClusters += meshRanges[i].clusterCount;
  }
  avgLod0Tris = Math.max(1000, avgLod0Tris / mrLen);
  avgClusters = Math.max(16, Math.round(avgClusters / mrLen));

  const remainTris = Math.max(0, targetSourceTris - baseChunkData.sourceSceneLod0Tris);
  if (remainTris <= 0) return { ...baseChunkData, avgLod0Tris };

  const dynDensity = targetSourceTris >= 80e9 ? 512
    : (targetSourceTris >= 45e9 ? 448
      : (targetSourceTris >= 20e9 ? 384
        : (targetSourceTris >= 5e9 ? 256 : Math.max(128, instancesPerChunk))));
  const maxViewDist = targetSourceTris >= 80e9 ? 6800
    : (targetSourceTris >= 45e9 ? 5200
      : (targetSourceTris >= 20e9 ? 4200
        : (targetSourceTris >= 5e9 ? 2800 : 1950)));

  const needInsts = Math.ceil(remainTris / avgLod0Tris);
  const procChunkCount = Math.min(65536, Math.max(1, Math.ceil(needInsts / dynDensity)));
  const instsPerRealChunk = Math.ceil(needInsts / procChunkCount);

  let maxExpHalf = chunkSize;
  for (let i = 0; i < explicitInstances.length; i += 1) {
    const ix = Number(explicitInstances[i].x ?? explicitInstances[i].position?.[0]) || 0;
    const iz = Number(explicitInstances[i].z ?? explicitInstances[i].position?.[2]) || 0;
    const m = Math.max(Math.abs(ix), Math.abs(iz));
    if (m > maxExpHalf) maxExpHalf = m;
  }
  const innerHalf = Math.ceil(maxExpHalf / chunkSize) * chunkSize;
  const innerCells = Math.round((innerHalf * 2) / chunkSize);
  const gridSide = Math.ceil(Math.sqrt(procChunkCount + innerCells * innerCells)) + 2;
  const halfGrid = gridSide * 0.5;
  const totalChunks = baseChunkData.chunkCount + procChunkCount;

  const combined = new ArrayBuffer(totalChunks * CHUNK_META_STRIDE_BYTES);
  new Uint8Array(combined).set(baseChunkData.chunkBytes, 0);
  const cF32 = new Float32Array(combined), cU32 = new Uint32Array(combined);

  const packedSizeAndDist = (Math.trunc(chunkSize) & 0xffff) | ((Math.trunc(maxViewDist) & 0xffff) << 16);
  let built = 0;
  for (let gz = 0; gz < gridSide && built < procChunkCount; gz += 1) {
    for (let gx = 0; gx < gridSide && built < procChunkCount; gx += 1) {
      const cx = (gx - halfGrid + 0.5) * chunkSize;
      const cz = (gz - halfGrid + 0.5) * chunkSize;
      if (Math.abs(cx) < innerHalf && Math.abs(cz) < innerHalf) continue;
      const o = (baseChunkData.chunkCount + built) * 8;
      cF32[o] = cx; cF32[o + 1] = 10.0; cF32[o + 2] = cz; cF32[o + 3] = chunkSize * 0.98;
      cU32[o + 4] = gx * 4096 + gz;
      cU32[o + 5] = instsPerRealChunk;
      cU32[o + 6] = packedSizeAndDist;
      cU32[o + 7] = 1; // flags=1 程序化展开块
      built += 1;
    }
  }
  const actualTotalChunks = baseChunkData.chunkCount + built;
  const procInstsTotal = built * instsPerRealChunk;

  return {
    mode: 'hybrid_continent',
    chunkCount: actualTotalChunks,
    avgLod0Tris,
    maxViewDist,
    chunkBytes: new Uint8Array(combined, 0, actualTotalChunks * CHUNK_META_STRIDE_BYTES),
    explicitInstanceCount: baseChunkData.instanceCount,
    instanceCount: baseChunkData.instanceCount + procInstsTotal,
    instanceBytes: baseChunkData.instanceBytes,
    totalPairs: baseChunkData.totalPairs + procInstsTotal * avgClusters,
    sourceSceneLod0Tris: baseChunkData.sourceSceneLod0Tris + Math.round(procInstsTotal * avgLod0Tris),
    proceduralSpec: { procChunkCount: built, instsPerChunk: instsPerRealChunk, chunkSize, maxViewDist },
  };
}
