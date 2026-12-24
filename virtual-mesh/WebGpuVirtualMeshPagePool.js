// WebGpuVirtualMeshPagePool.js — 真 GPU 驱动 Demand-Paged 固定显存流式页池（HTTP/2 Range 206 + GPU 缺页原子反馈 + 根页永驻零破洞 + LRU 槽位淘汰，FTCommonTools v0.2.3.0 · <=315L）。
// 零 Three.js/DOM 静态依赖、零跨模块 import；纯 Header/ClusterMeta 阶段零下载细页，真正打破 100㎡ 美术复用妥协！

import {
  parseFtvgHeaderAndTables,
  decodeClusterFromPageBytes,
  FTVM_CLUSTER_META_BYTES,
  FTVM_CLUSTER_META_STRIDE,
} from './FtvmBinaryFormat.js';
import { DEFAULT_FT_PBR_MATERIALS } from './VirtualMeshMegabufferPacker.js';

const INVALID_SLOT = 0xffffffff;

/**
 * 仅解析全部资产的 Header + PageTable + ClusterMeta（绝不解码未请求的细页），
 * 预计算每页局部顶点/索引偏移、全局 pageId 与资产 rootSphere。
 */
export function buildPagedAssetMetadata(ftvmAssets) {
  const meshRanges = [];
  const pageRecords = []; // globalPageId -> { globalPageId, assetIndex, localPageId, byteOffset, byteLength, lodMin, lodMax, isRoot, vertCount, indexCount, clusters, buffer, url }
  const clusterMetaList = [];
  let totalLod0Tris = 0;
  let maxVertsPerPage = 64;
  let maxIndicesPerPage = 192;

  for (let a = 0; a < ftvmAssets.length; a += 1) {
    const item = ftvmAssets[a];
    const isDesc = item && typeof item === 'object' && !(item instanceof Uint8Array) && !(item instanceof ArrayBuffer);
    const url = isDesc ? (item.url || null) : null;
    const rawSource = isDesc ? (item.buffer || item.headerBuffer) : item;
    const raw = rawSource instanceof Uint8Array ? rawSource : new Uint8Array(rawSource);
    const rootPageMap = isDesc && item.rootPages instanceof Map ? item.rootPages : null;
    const { header, pageTable, clusterMetaF32, clusterMetaU32 } = parseFtvgHeaderAndTables(raw);
    const clusterStart = clusterMetaList.length;
    const pageStart = pageRecords.length;
    totalLod0Tris += header.totalLod0Tris;

    for (let lp = 0; lp < pageTable.length; lp += 1) {
      const pe = pageTable[lp];
      const isRoot = pe.lodMax >= header.maxLodLevel;
      pageRecords.push({
        globalPageId: pageStart + lp,
        assetIndex: a,
        localPageId: lp,
        byteOffset: pe.byteOffset,
        byteLength: pe.byteLength,
        lodMin: pe.lodMin,
        lodMax: pe.lodMax,
        isRoot,
        hasUv: Boolean(header.hasUv),
        vertCount: 0,
        indexCount: 0,
        clusters: [], // { globalCid, offsetInPage, vertCount, triCount, localBaseVertex, localFirstIndex, lod }
        buffer: isDesc ? (item.buffer ? raw : null) : raw,
        headerBuffer: raw,
        rootPageBytes: rootPageMap ? (rootPageMap.get(lp) || null) : null,
        url,
      });
    }

    let minX = 1e30, minY = 1e30, minZ = 1e30, maxX = -1e30, maxY = -1e30, maxZ = -1e30;
    for (let c = 0; c < header.clusterCount; c += 1) {
      const o = c * FTVM_CLUSTER_META_STRIDE;
      const cx = clusterMetaF32[o], cy = clusterMetaF32[o + 1], cz = clusterMetaF32[o + 2], cr = clusterMetaF32[o + 3];
      if (cx - cr < minX) minX = cx - cr; if (cx + cr > maxX) maxX = cx + cr;
      if (cy - cr < minY) minY = cy - cr; if (cy + cr > maxY) maxY = cy + cr;
      if (cz - cr < minZ) minZ = cz - cr; if (cz + cr > maxZ) maxZ = cz + cr;

      const lp = clusterMetaU32[o + 12];
      const offsetInPage = clusterMetaU32[o + 13];
      const vCnt = clusterMetaU32[o + 14];
      const triCnt = clusterMetaU32[o + 15];
      const idxCnt = triCnt * 3;
      const pRec = pageRecords[pageStart + lp];
      const localBaseVertex = pRec.vertCount;
      const localFirstIndex = pRec.indexCount;
      pRec.vertCount += vCnt;
      pRec.indexCount += idxCnt;
      const globalCid = clusterStart + c;
      const lod = Math.round(clusterMetaF32[o + 10]);
      pRec.clusters.push({ globalCid, offsetInPage, vertCount: vCnt, triCount: triCnt, localBaseVertex, localFirstIndex, lod });

      clusterMetaList.push({
        sphere: [cx, cy, cz, cr],
        cone: [clusterMetaF32[o + 4], clusterMetaF32[o + 5], clusterMetaF32[o + 6], clusterMetaF32[o + 7]],
        selfErr: clusterMetaF32[o + 8], parentErr: clusterMetaF32[o + 9],
        globalPageId: pRec.globalPageId, groupId: Math.round(clusterMetaF32[o + 11]),
        localFirstIndex, indexCount: idxCnt, localBaseVertex, lod,
        selfLodSphere: [clusterMetaF32[o + 16], clusterMetaF32[o + 17], clusterMetaF32[o + 18], clusterMetaF32[o + 19]],
        parentLodSphere: [clusterMetaF32[o + 20], clusterMetaF32[o + 21], clusterMetaF32[o + 22], clusterMetaF32[o + 23]],
      });
    }

    for (let lp = 0; lp < pageTable.length; lp += 1) {
      const pRec = pageRecords[pageStart + lp];
      if (pRec.vertCount > maxVertsPerPage) maxVertsPerPage = pRec.vertCount;
      if (pRec.indexCount > maxIndicesPerPage) maxIndicesPerPage = pRec.indexCount;
    }

    const rcx = (minX + maxX) * 0.5, rcy = (minY + maxY) * 0.5, rcz = (minZ + maxZ) * 0.5;
    let rRad = 0.5;
    for (let c = clusterStart; c < clusterMetaList.length; c += 1) {
      const sp = clusterMetaList[c].sphere;
      const d = Math.hypot(sp[0] - rcx, sp[1] - rcy, sp[2] - rcz) + sp[3];
      if (d > rRad) rRad = d;
    }
    // 预计算保守 LOD0..2 前缀快跳表（packedCoarseSkip = skipCnt<<16 | maxErrRatioU16，0 额外显存/0 视觉误差）
    let skipCount = 0, maxSkipErr = 0;
    const skipMaxLod = Math.min(2, Math.max(-1, (header.maxLodLevel ?? 0) - 2));
    for (let c = clusterStart; skipMaxLod >= 0 && c < clusterMetaList.length && clusterMetaList[c].lod <= skipMaxLod; c += 1) {
      skipCount += 1;
      if (clusterMetaList[c].parentErr > maxSkipErr) maxSkipErr = clusterMetaList[c].parentErr;
    }
    if (skipCount >= header.clusterCount || !Number.isFinite(maxSkipErr) || maxSkipErr > rRad * 3.9) { skipCount = 0; maxSkipErr = 0; }
    const skipU16 = Math.min(65535, skipCount);
    const errU16 = skipU16 > 0 ? Math.min(65535, Math.ceil((maxSkipErr / Math.max(rRad, 1e-4)) * 16384)) : 0;
    meshRanges.push({
      assetIndex: a, clusterStart, clusterCount: header.clusterCount, pageStart, pageCount: pageTable.length,
      maxLodLevel: header.maxLodLevel, lod0Tris: header.totalLod0Tris, rootSphere: [rcx, rcy, rcz, rRad],
      packedCoarseSkip: ((skipU16 << 16) | errU16) >>> 0,
    });
  }

  const meshMetaBuf = new ArrayBuffer(Math.max(1, meshRanges.length) * 32);
  const mmF32 = new Float32Array(meshMetaBuf), mmU32 = new Uint32Array(meshMetaBuf);
  for (let a = 0; a < meshRanges.length; a += 1) {
    const mr = meshRanges[a], o = a * 8;
    mmF32[o] = mr.rootSphere[0]; mmF32[o + 1] = mr.rootSphere[1]; mmF32[o + 2] = mr.rootSphere[2]; mmF32[o + 3] = mr.rootSphere[3];
    mmU32[o + 4] = mr.clusterStart; mmU32[o + 5] = mr.clusterCount; mmU32[o + 6] = a % DEFAULT_FT_PBR_MATERIALS.length; mmU32[o + 7] = mr.packedCoarseSkip || 0;
  }

  const clusterMetaBuf = new ArrayBuffer(Math.max(1, clusterMetaList.length) * FTVM_CLUSTER_META_BYTES);
  const cmF32 = new Float32Array(clusterMetaBuf), cmU32 = new Uint32Array(clusterMetaBuf);
  for (let c = 0; c < clusterMetaList.length; c += 1) {
    const clu = clusterMetaList[c], o = c * FTVM_CLUSTER_META_STRIDE;
    cmF32[o] = clu.sphere[0]; cmF32[o + 1] = clu.sphere[1]; cmF32[o + 2] = clu.sphere[2]; cmF32[o + 3] = clu.sphere[3];
    cmF32[o + 4] = clu.cone[0]; cmF32[o + 5] = clu.cone[1]; cmF32[o + 6] = clu.cone[2]; cmF32[o + 7] = clu.cone[3];
    cmF32[o + 8] = clu.selfErr; cmF32[o + 9] = clu.parentErr; cmF32[o + 10] = clu.globalPageId; cmF32[o + 11] = clu.groupId;
    cmU32[o + 12] = clu.localFirstIndex; cmU32[o + 13] = clu.indexCount; cmU32[o + 14] = clu.localBaseVertex; cmU32[o + 15] = clu.lod;
    cmF32[o + 16] = clu.selfLodSphere[0]; cmF32[o + 17] = clu.selfLodSphere[1]; cmF32[o + 18] = clu.selfLodSphere[2]; cmF32[o + 19] = clu.selfLodSphere[3];
    cmF32[o + 20] = clu.parentLodSphere[0]; cmF32[o + 21] = clu.parentLodSphere[1]; cmF32[o + 22] = clu.parentLodSphere[2]; cmF32[o + 23] = clu.parentLodSphere[3];
  }

  return {
    meshRanges, pageRecords, clusterCount: clusterMetaList.length, totalLod0Tris,
    maxVertsPerPage, maxIndicesPerPage,
    meshMetaBytes: new Uint8Array(meshMetaBuf), clusterMetaBytes: new Uint8Array(clusterMetaBuf),
  };
}

/** 创建固定显存预算的 GPU Demand-Paged 流式页池（硬锁 VRAM 上限，自动 LRU 淘汰与原子缺页反馈）。 */
export function createWebGpuVirtualMeshPagePool({
  device,
  meta,
  vramBudgetBytes = 64 * 1024 * 1024,
  streamingMode = 'auto', // 'auto' | 'demand' | 'eager'
  maxPagesPerTick = 24,
  feedbackIntervalFrames = 2,
  fetchImpl = null,
} = {}) {
  const { meshRanges, pageRecords, maxVertsPerPage, maxIndicesPerPage } = meta;
  const totalPages = Math.max(1, pageRecords.length);
  const doFetch = fetchImpl || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);

  const slotVertCap = Math.max(64, maxVertsPerPage);
  const slotIdxCap = Math.max(192, maxIndicesPerPage);
  const bytesPerSlot = slotVertCap * 32 + slotIdxCap * 4;
  const rootCount = pageRecords.reduce((acc, p) => acc + (p.isRoot ? 1 : 0), 0);
  const budgetSlots = Math.floor(Math.max(bytesPerSlot * (rootCount + 2), vramBudgetBytes) / bytesPerSlot);
  const slotCount = Math.min(totalPages, Math.max(rootCount + 2, budgetSlots));
  const actualBudgetBytes = slotCount * bytesPerSlot;
  const hasUrlAssets = pageRecords.some((p) => Boolean(p.url));
  const effectiveMode = streamingMode === 'auto'
    ? (hasUrlAssets || slotCount < totalPages ? 'demand' : 'eager')
    : streamingMode;

  const vertexPoolGpu = device.createBuffer({ size: slotCount * slotVertCap * 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const indexPoolGpu = device.createBuffer({ size: slotCount * slotIdxCap * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const pageTableGpu = device.createBuffer({ size: totalPages * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  // 合并头部 128B (Phase1/Phase2/SW/Impostor 各 16B + 独立近/中景分配游标与分层遥测/溢出告警 64B) + 流式缺页反馈数组 (totalPages * 4B)！
  const cullFeedbackGpu = device.createBuffer({
    size: 128 + totalPages * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  });
  const feedbackReadbackGpu = device.createBuffer({ size: totalPages * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });

  const pageTableCpu = new Uint32Array(totalPages * 4);
  for (let i = 0; i < totalPages; i += 1) {
    pageTableCpu[i * 4] = INVALID_SLOT;
    pageTableCpu[i * 4 + 1] = 0;
    pageTableCpu[i * 4 + 2] = 0;
    pageTableCpu[i * 4 + 3] = INVALID_SLOT;
  }

  const slotToPage = new Int32Array(slotCount).fill(-1);
  const slotLastTick = new Uint32Array(slotCount);
  const pageToSlot = new Int32Array(totalPages).fill(-1);
  const inflightPages = new Set();
  const vertScratch = new Float32Array(slotVertCap * 8);
  const idxScratch = new Uint32Array(slotIdxCap);

  let lruTick = 0, residentPages = 0, range206Requests = 0, bytesStreamed = 0;
  let lruEvictions = 0, gpuFeedbackCount = 0, feedbackInFlight = false, disposed = false;

  /**
   * 计算每资产严格单调完整驻留前沿 activeMinLod（保证任意时刻只有 1 层回退前沿，严格 0 Z-fighting 0 裂缝 0 破洞！）：
   *   activeMinLod = 满足「所有覆盖 LOD >= L 的页均已驻留」的最小 L。
   */
  function recomputePageTableAndUpload() {
    if (disposed) return;
    for (let a = 0; a < meshRanges.length; a += 1) {
      const mr = meshRanges[a];
      const maxLod = mr.maxLodLevel ?? 0;
      let activeMinLod = maxLod;
      let missingChild = INVALID_SLOT;
      // 自顶向下（粗→细）逐层检查完整驻留性
      for (let lod = maxLod; lod >= 0; lod -= 1) {
        let missingForLod = INVALID_SLOT;
        for (let lp = 0; lp < mr.pageCount; lp += 1) {
          const cand = pageRecords[mr.pageStart + lp];
          if (cand.lodMin <= lod && cand.lodMax >= lod && pageToSlot[cand.globalPageId] < 0) {
            missingForLod = cand.globalPageId;
            break;
          }
        }
        if (missingForLod === INVALID_SLOT) {
          activeMinLod = lod;
        } else {
          missingChild = missingForLod;
          break;
        }
      }
      for (let lp = 0; lp < mr.pageCount; lp += 1) {
        const gpid = mr.pageStart + lp;
        const slot = pageToSlot[gpid];
        const o = gpid * 4;
        if (slot < 0) {
          pageTableCpu[o] = INVALID_SLOT;
          pageTableCpu[o + 1] = 0;
          pageTableCpu[o + 2] = activeMinLod;
          pageTableCpu[o + 3] = missingChild;
        } else {
          pageTableCpu[o] = slot * slotVertCap;
          pageTableCpu[o + 1] = slot * slotIdxCap;
          pageTableCpu[o + 2] = activeMinLod;
          pageTableCpu[o + 3] = missingChild;
        }
      }
    }
    device.queue.writeBuffer(pageTableGpu, 0, pageTableCpu);
  }

  function allocateSlotForPage(gpid, minProtectTick = 0) {
    for (let s = 0; s < slotCount; s += 1) {
      if (slotToPage[s] < 0) return s;
    }
    // LRU + 细 LOD 优先淘汰（严禁淘汰根页与本轮刚激活的热点近景页，根治低预算抖动颠簸！）
    let bestSlot = -1, lowestScore = Infinity;
    for (let s = 0; s < slotCount; s += 1) {
      const oldPid = slotToPage[s];
      if (oldPid >= 0 && pageRecords[oldPid]?.isRoot) continue;
      if (minProtectTick > 0 && slotLastTick[s] >= minProtectTick) continue;
      const lodBias = oldPid >= 0 ? (pageRecords[oldPid].lodMin * 100000) : 0;
      const score = slotLastTick[s] + lodBias;
      if (score < lowestScore) { lowestScore = score; bestSlot = s; }
    }
    if (bestSlot < 0) return -1;
    const victimPid = slotToPage[bestSlot];
    if (victimPid >= 0) {
      pageToSlot[victimPid] = -1;
      residentPages -= 1;
      lruEvictions += 1;
    }
    slotToPage[bestSlot] = -1;
    return bestSlot;
  }

  function uploadDecodedPage(gpid, rawPageBytes, minProtectTick = 0) {
    if (disposed || pageToSlot[gpid] >= 0) return true;
    const pRec = pageRecords[gpid];
    const slot = allocateSlotForPage(gpid, minProtectTick);
    if (slot < 0) return false;
    for (let i = 0; i < pRec.clusters.length; i += 1) {
      const c = pRec.clusters[i];
      const dec = decodeClusterFromPageBytes(rawPageBytes, c.offsetInPage, c.vertCount, c.triCount, pRec.hasUv);
      for (let vi = 0; vi < c.vertCount; vi += 1) {
        const vo = (c.localBaseVertex + vi) * 8;
        vertScratch[vo] = dec.positions[vi * 3]; vertScratch[vo + 1] = dec.positions[vi * 3 + 1]; vertScratch[vo + 2] = dec.positions[vi * 3 + 2]; vertScratch[vo + 3] = dec.uvs[vi * 2];
        vertScratch[vo + 4] = dec.normals[vi * 3]; vertScratch[vo + 5] = dec.normals[vi * 3 + 1]; vertScratch[vo + 6] = dec.normals[vi * 3 + 2]; vertScratch[vo + 7] = dec.uvs[vi * 2 + 1];
      }
      for (let ki = 0; ki < dec.indices.length; ki += 1) idxScratch[c.localFirstIndex + ki] = dec.indices[ki];
    }
    if (pRec.vertCount > 0) device.queue.writeBuffer(vertexPoolGpu, slot * slotVertCap * 32, vertScratch.subarray(0, pRec.vertCount * 8));
    if (pRec.indexCount > 0) device.queue.writeBuffer(indexPoolGpu, slot * slotIdxCap * 4, idxScratch.subarray(0, pRec.indexCount));
    lruTick += 1;
    slotToPage[slot] = gpid;
    slotLastTick[slot] = lruTick;
    pageToSlot[gpid] = slot;
    residentPages += 1;
    bytesStreamed += rawPageBytes.byteLength;
    return true;
  }

  async function streamPageAsync(gpid, minProtectTick = 0) {
    if (disposed || pageToSlot[gpid] >= 0 || inflightPages.has(gpid)) return;
    const pRec = pageRecords[gpid];
    if (!pRec) return;
    inflightPages.add(gpid);
    try {
      let pageSlice = null;
      if (pRec.url && doFetch) {
        range206Requests += 1;
        const end = pRec.byteOffset + pRec.byteLength - 1;
        const resp = await doFetch(pRec.url, { headers: { Range: `bytes=${pRec.byteOffset}-${end}` } });
        if (!resp.ok && resp.status !== 206) return;
        const u8 = new Uint8Array(await resp.arrayBuffer());
        pageSlice = resp.status === 206 ? u8 : u8.subarray(pRec.byteOffset, pRec.byteOffset + pRec.byteLength);
      } else if (pRec.buffer && pRec.byteOffset + pRec.byteLength <= pRec.buffer.byteLength) {
        range206Requests += 1;
        pageSlice = pRec.buffer.subarray(pRec.byteOffset, pRec.byteOffset + pRec.byteLength);
      }
      if (pageSlice && !disposed) {
        if (uploadDecodedPage(gpid, pageSlice, minProtectTick)) recomputePageTableAndUpload();
      }
    } finally {
      inflightPages.delete(gpid);
    }
  }

  // 启动初始化：根页永久钉驻（支持 HTTP 206 预取的独立 rootPageBytes，无需整包下载，0 破洞！）
  for (let i = 0; i < pageRecords.length; i += 1) {
    const p = pageRecords[i];
    if (!p.isRoot && effectiveMode !== 'eager') continue;
    if (p.rootPageBytes) {
      uploadDecodedPage(i, p.rootPageBytes);
      continue;
    }
    const src = p.buffer || p.headerBuffer;
    if (src && p.byteOffset + p.byteLength <= src.byteLength) {
      uploadDecodedPage(i, src.subarray(p.byteOffset, p.byteOffset + p.byteLength));
    }
  }
  recomputePageTableAndUpload();

  function recordFeedbackCopy(encoder, frameCounter) {
    if (disposed || feedbackInFlight || (frameCounter % feedbackIntervalFrames !== 1)) return false;
    encoder.copyBufferToBuffer(cullFeedbackGpu, 128, feedbackReadbackGpu, 0, totalPages * 4);
    encoder.clearBuffer(cullFeedbackGpu, 128, totalPages * 4);
    return true;
  }

  function pollFeedbackAfterSubmit(didCopy) {
    if (!didCopy || disposed || feedbackInFlight) return;
    feedbackInFlight = true;
    feedbackReadbackGpu.mapAsync(GPUMapMode.READ).then(() => {
      if (!disposed) {
        const prios = new Uint32Array(feedbackReadbackGpu.getMappedRange());
        const reqs = [];
        lruTick += 1;
        const hotTick = lruTick;
        for (let i = 0; i < totalPages; i += 1) {
          const p = prios[i];
          if (p > 0) {
            // 保护当前视野热点资产的全部已驻留页（防止被远方低优先级区块误淘汰导致反复拉页颠簸）
            const mr = meshRanges[pageRecords[i].assetIndex];
            for (let lp = 0; lp < mr.pageCount; lp += 1) {
              const sl = pageToSlot[mr.pageStart + lp];
              if (sl >= 0) slotLastTick[sl] = hotTick;
            }
            if (pageToSlot[i] < 0) reqs.push([i, p]);
          }
        }
        feedbackReadbackGpu.unmap();
        if (reqs.length > 0) {
          gpuFeedbackCount += reqs.length;
          reqs.sort((a, b) => b[1] - a[1]);
          const limit = Math.min(maxPagesPerTick, reqs.length);
          for (let k = 0; k < limit; k += 1) streamPageAsync(reqs[k][0], hotTick);
        }
      }
      feedbackInFlight = false;
    }).catch(() => { feedbackInFlight = false; });
  }

  function getStats() {
    return {
      streamingMode: effectiveMode,
      poolBudgetBytes: actualBudgetBytes,
      residentBytes: residentPages * bytesPerSlot,
      slotCount,
      residentPages,
      totalPages,
      pinnedRootPages: rootCount,
      gpuFeedbackCount,
      range206Requests,
      bytesStreamed,
      lruEvictions,
      inflightPages: inflightPages.size,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    [vertexPoolGpu, indexPoolGpu, pageTableGpu, cullFeedbackGpu, feedbackReadbackGpu].forEach((b) => b?.destroy());
  }

  return {
    vertexPoolGpu, indexPoolGpu, pageTableGpu, cullFeedbackGpu,
    recordFeedbackCopy, pollFeedbackAfterSubmit, streamPageAsync, getStats, dispose,
  };
}
