// FtNanitePageArena.js — 固定显存预算 LRU GPU 流式页池 + HTTP/2 Range 按需流式拉取器（FTCommonTools v0.1.8.0 · <=240L）。
// 工程纪律：
//   1. 根 LOD 所在页永久钉住（pinned），保证任何时刻 0 破洞、0 闪空；
//   2. 精细 LOD 页按需经 HTTP `Range: bytes=start-end`（206 Partial Content，自动兼容 200 整包切片）异步流式拉取；
//   3. 严格控制常驻字节 <= vramBudgetBytes，超限按 LRU 淘汰冷页；4 轮创建/销毁严格 +0/+0。

import { decodeClusterFromPageBytes, FTVM_CLUSTER_META_STRIDE } from './FtvmBinaryFormat.js';

/** 创建固定字节预算的 LRU 流式页池（支持内存整包或 HTTP/2 Range 206 真流式分页）。 */
export function createFtNanitePageArena({
  header,
  pageTable,
  clusterMetaU32,
  vramBudgetBytes = 16 * 1024 * 1024,
  assetUrl = null,
  inlineBuffer = null,
  fetchImpl = null,
  onPageResident = null,
} = {}) {
  const budget = Math.max(64 * 1024, Number(vramBudgetBytes) || 16 * 1024 * 1024);
  const inlineBytes = inlineBuffer
    ? (inlineBuffer instanceof Uint8Array ? inlineBuffer : new Uint8Array(inlineBuffer))
    : null;
  const doFetch = fetchImpl || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);

  const residentMap = new Map(); // pageId -> { pageId, rawBytes, decodedClusters: Map, byteLength, lastUseTick, pinned }
  const inflightMap = new Map(); // pageId -> Promise
  let residentBytes = 0;
  let tick = 0;
  let rangeRequests = 0;
  let bytesStreamed = 0;
  let evictions = 0;
  let cacheHits = 0;
  let disposed = false;

  function isRootPage(pageEntry) {
    return pageEntry.lodMax >= header.maxLodLevel;
  }

  function evictIfNeeded(incomingBytes) {
    while (residentBytes + incomingBytes > budget) {
      let oldestKey = -1;
      let oldestTick = Infinity;
      for (const [pid, rec] of residentMap.entries()) {
        if (rec.pinned) continue;
        if (rec.lastUseTick < oldestTick) {
          oldestTick = rec.lastUseTick;
          oldestKey = pid;
        }
      }
      if (oldestKey < 0) break;
      const victim = residentMap.get(oldestKey);
      residentBytes -= victim.byteLength;
      victim.decodedClusters.clear();
      residentMap.delete(oldestKey);
      evictions += 1;
    }
  }

  function commitPageBytes(pageId, rawBytes) {
    if (disposed || residentMap.has(pageId)) return residentMap.get(pageId) || null;
    const entry = pageTable[pageId];
    if (!entry) return null;
    const pinned = isRootPage(entry);
    evictIfNeeded(rawBytes.byteLength);
    tick += 1;
    const rec = {
      pageId,
      rawBytes,
      decodedClusters: new Map(),
      byteLength: rawBytes.byteLength,
      lastUseTick: tick,
      pinned,
    };
    residentMap.set(pageId, rec);
    residentBytes += rawBytes.byteLength;
    onPageResident?.(pageId, rec);
    return rec;
  }

  /** 同步立即驻留所有根 LOD 页（当提供 inlineBuffer 时 0ms 就绪，零首次加载空白）。 */
  function pinRootPagesFromInline() {
    if (!inlineBytes) return 0;
    let pinnedCount = 0;
    for (let i = 0; i < pageTable.length; i += 1) {
      const p = pageTable[i];
      if (!isRootPage(p)) continue;
      if (p.byteOffset + p.byteLength <= inlineBytes.byteLength) {
        commitPageBytes(i, inlineBytes.subarray(p.byteOffset, p.byteOffset + p.byteLength));
        pinnedCount += 1;
      }
    }
    return pinnedCount;
  }

  /** 同步或异步按需流式加载单个页（优先 HTTP/2 Range: bytes=start-end）。 */
  async function fetchPageAsync(pageId) {
    if (disposed) return null;
    const existing = residentMap.get(pageId);
    if (existing) {
      tick += 1;
      existing.lastUseTick = tick;
      cacheHits += 1;
      return existing;
    }
    if (inflightMap.has(pageId)) return inflightMap.get(pageId);

    const entry = pageTable[pageId];
    if (!entry) return null;

    // 若已有内存整包且未显式强制远端 Range，则零网络切片直接入池
    if (inlineBytes && !assetUrl && entry.byteOffset + entry.byteLength <= inlineBytes.byteLength) {
      const slice = inlineBytes.subarray(entry.byteOffset, entry.byteOffset + entry.byteLength);
      bytesStreamed += slice.byteLength;
      return commitPageBytes(pageId, slice);
    }

    if (!assetUrl || !doFetch) {
      if (inlineBytes && entry.byteOffset + entry.byteLength <= inlineBytes.byteLength) {
        const slice = inlineBytes.subarray(entry.byteOffset, entry.byteOffset + entry.byteLength);
        bytesStreamed += slice.byteLength;
        return commitPageBytes(pageId, slice);
      }
      return null;
    }

    const endByte = entry.byteOffset + entry.byteLength - 1;
    rangeRequests += 1;
    const prom = (async () => {
      try {
        const resp = await doFetch(assetUrl, {
          headers: { Range: `bytes=${entry.byteOffset}-${endByte}` },
        });
        if (!resp.ok && resp.status !== 206) {
          throw new Error(`HTTP ${resp.status} streaming page ${pageId}`);
        }
        const ab = await resp.arrayBuffer();
        const u8 = new Uint8Array(ab);
        const pageSlice = resp.status === 206
          ? u8
          : u8.subarray(entry.byteOffset, entry.byteOffset + entry.byteLength);
        bytesStreamed += pageSlice.byteLength;
        return commitPageBytes(pageId, pageSlice);
      } finally {
        inflightMap.delete(pageId);
      }
    })();
    inflightMap.set(pageId, prom);
    return prom;
  }

  function requestPages(pageIds) {
    const promises = [];
    for (let i = 0; i < pageIds.length; i += 1) {
      const pid = pageIds[i];
      if (!residentMap.has(pid) && !inflightMap.has(pid)) {
        promises.push(fetchPageAsync(pid));
      }
    }
    return Promise.all(promises);
  }

  /** 获取并按需缓存页内单个簇的解码几何（pos/norm/idx）。 */
  function getDecodedCluster(clusterId) {
    const o = clusterId * FTVM_CLUSTER_META_STRIDE;
    const pageId = clusterMetaU32[o + 12];
    const rec = residentMap.get(pageId);
    if (!rec) return null;
    tick += 1;
    rec.lastUseTick = tick;
    let decoded = rec.decodedClusters.get(clusterId);
    if (!decoded) {
      const offsetInPage = clusterMetaU32[o + 13];
      const vertCount = clusterMetaU32[o + 14];
      const triCount = clusterMetaU32[o + 15];
      decoded = decodeClusterFromPageBytes(rec.rawBytes, offsetInPage, vertCount, triCount);
      rec.decodedClusters.set(clusterId, decoded);
    }
    return decoded;
  }

  function isPageResident(pageId) {
    return residentMap.has(pageId);
  }

  function getStats() {
    return {
      totalPages: pageTable.length,
      residentPages: residentMap.size,
      residentBytes,
      vramBudgetBytes: budget,
      rangeRequests,
      bytesStreamed,
      evictions,
      cacheHits,
      inflightCount: inflightMap.size,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const rec of residentMap.values()) rec.decodedClusters.clear();
    residentMap.clear();
    inflightMap.clear();
    residentBytes = 0;
  }

  pinRootPagesFromInline();

  return {
    isPageResident,
    fetchPageAsync,
    requestPages,
    getDecodedCluster,
    pinRootPagesFromInline,
    getStats,
    dispose,
  };
}
