// WebGpuVirtualMeshSceneStreamer.js — 真 HTTP/2 Range 206 多区块大世界 VirtualMesh 流式加载器（FTCommonTools v0.2.4.0 · <=170L）。
// 零 Three.js/DOM 静态依赖、零跨模块 import：
//   启动仅通过 Range: bytes 拉取 Header + PageTable + ClusterMeta + 根页（通常 <15% 磁盘体积），
//   精细 LOD 0/1 页 100% 延后至 GPU streamingFeedback 触发时按需 HTTP 206 实时拉取！

import { parseFtvgHeaderAndTables, FTVM_HEADER_BYTES } from './FtvmBinaryFormat.js';

async function fetchRangeSlice(url, start, end, doFetch) {
  const resp = await doFetch(url, { headers: { Range: `bytes=${start}-${end}` } });
  if (!resp.ok && resp.status !== 206) {
    throw new Error(`HTTP ${resp.status} fetching range ${start}-${end} of ${url}`);
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  const contentRange = resp.headers?.get?.('content-range') || '';
  const totalMatch = /\/(\d+)$/.exec(contentRange);
  const totalSize = totalMatch ? Number(totalMatch[1]) : bytes.byteLength;
  return { status: resp.status, bytes, totalSize };
}

/**
 * 通过真实 HTTP Range 206 仅拉取单份 .ftvm v2 的头部元表与永久钉驻根页（严禁首帧整包下载细页）。
 */
export async function fetchFtvmHeaderAndRootRange(url, { fetchImpl = null } = {}) {
  const doFetch = fetchImpl || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!doFetch) throw new Error('fetchImpl unavailable for VirtualMesh HTTP 206 streaming');

  let downloadedBytes = 0;
  let range206Count = 0;

  // 1. 拉取前 64B Header，读取 pagesDataOffset
  const headProbe = await fetchRangeSlice(url, 0, FTVM_HEADER_BYTES - 1, doFetch);
  downloadedBytes += headProbe.bytes.byteLength;
  if (headProbe.status === 206) range206Count += 1;

  // 若服务端不支持 206 直接回了 200 整包，则直接零额外网络请求切片提取 Header + RootPages
  if (headProbe.status === 200 && headProbe.bytes.byteLength >= FTVM_HEADER_BYTES) {
    const parsed = parseFtvgHeaderAndTables(headProbe.bytes);
    const rootPages = new Map();
    for (let lp = 0; lp < parsed.pageTable.length; lp += 1) {
      const pe = parsed.pageTable[lp];
      if (pe.lodMax >= parsed.header.maxLodLevel) {
        rootPages.set(lp, headProbe.bytes.subarray(pe.byteOffset, pe.byteOffset + pe.byteLength));
      }
    }
    return {
      url,
      headerBuffer: headProbe.bytes.subarray(0, parsed.header.pagesDataOffset),
      rootPages,
      header: parsed.header,
      pageTable: parsed.pageTable,
      downloadedBytes,
      totalFileBytes: headProbe.bytes.byteLength,
      range206Count,
    };
  }

  const dv = new DataView(headProbe.bytes.buffer, headProbe.bytes.byteOffset, headProbe.bytes.byteLength);
  const pagesDataOffset = dv.getUint32(56, true);
  if (pagesDataOffset < FTVM_HEADER_BYTES) throw new Error(`Invalid .ftvm pagesDataOffset=${pagesDataOffset} in ${url}`);

  // 2. 拉取剩余元表 [64 .. pagesDataOffset-1] 并拼成完整 headerBuffer
  const metaTail = await fetchRangeSlice(url, FTVM_HEADER_BYTES, pagesDataOffset - 1, doFetch);
  downloadedBytes += metaTail.bytes.byteLength;
  if (metaTail.status === 206) range206Count += 1;

  const headerBuffer = new Uint8Array(pagesDataOffset);
  headerBuffer.set(headProbe.bytes.subarray(0, FTVM_HEADER_BYTES), 0);
  headerBuffer.set(metaTail.bytes, FTVM_HEADER_BYTES);
  const parsed = parseFtvgHeaderAndTables(headerBuffer);

  // 3. 仅拉取根 LOD 页（永久钉驻，保证 0 破洞），绝不下载细页！
  const rootPages = new Map();
  for (let lp = 0; lp < parsed.pageTable.length; lp += 1) {
    const pe = parsed.pageTable[lp];
    if (pe.lodMax < parsed.header.maxLodLevel) continue;
    const rp = await fetchRangeSlice(url, pe.byteOffset, pe.byteOffset + pe.byteLength - 1, doFetch);
    downloadedBytes += rp.bytes.byteLength;
    if (rp.status === 206) range206Count += 1;
    rootPages.set(lp, rp.status === 206 ? rp.bytes : rp.bytes.subarray(pe.byteOffset, pe.byteOffset + pe.byteLength));
  }

  return {
    url,
    headerBuffer,
    rootPages,
    header: parsed.header,
    pageTable: parsed.pageTable,
    downloadedBytes,
    totalFileBytes: Math.max(headProbe.totalSize, metaTail.totalSize, downloadedBytes),
    range206Count,
  };
}

function resolveChunkUrl(manifestUrl, chunkFile) {
  if (/^https?:\/\//i.test(chunkFile) || chunkFile.startsWith('/')) return chunkFile;
  const slash = manifestUrl.lastIndexOf('/');
  return slash >= 0 ? `${manifestUrl.slice(0, slash + 1)}${chunkFile}` : chunkFile;
}

/**
 * 加载由 ft-vm-bake.mjs --mode scene 产出的 64m 场景分块清单 chunk-manifest.json：
 *   每个区块独立以 HTTP 206 拉取 Header + 根页，返回可直接喂给 createWebGpuVirtualMeshRenderer 的流式资产数组与实例表！
 */
export async function loadVirtualMeshSceneFromManifest({
  manifestUrl,
  fetchImpl = null,
  concurrency = 6,
  materialIdResolver = null,
} = {}) {
  const doFetch = fetchImpl || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!doFetch) throw new Error('fetchImpl unavailable');
  const mResp = await doFetch(manifestUrl);
  if (!mResp.ok) throw new Error(`HTTP ${mResp.status} loading manifest ${manifestUrl}`);
  const manifest = await mResp.json();
  const chunks = Array.isArray(manifest.chunks) ? manifest.chunks : [];
  if (chunks.length === 0) throw new Error(`Manifest ${manifestUrl} has 0 chunks`);

  const ftvmAssets = new Array(chunks.length);
  const instances = new Array(chunks.length);
  let startupNetworkBytes = 0;
  let totalDiskBytes = 0;
  let startupRange206Requests = 0;

  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), chunks.length) }, async () => {
    while (cursor < chunks.length) {
      const idx = cursor;
      cursor += 1;
      const ch = chunks[idx];
      const chunkUrl = resolveChunkUrl(manifestUrl, ch.file);
      const desc = await fetchFtvmHeaderAndRootRange(chunkUrl, { fetchImpl: doFetch });
      ftvmAssets[idx] = { url: desc.url, headerBuffer: desc.headerBuffer, rootPages: desc.rootPages };
      // 若区块几何已按世界坐标烘焙（ft-vm-bake scene 模式），实例位姿为单位原点；否则按 origin 偏移
      const ox = Number(ch.origin?.[0] || 0), oy = Number(ch.origin?.[1] || 0), oz = Number(ch.origin?.[2] || 0);
      const matId = typeof materialIdResolver === 'function' ? materialIdResolver(ch, idx) : (idx % 6);
      instances[idx] = { assetIndex: idx, x: ox, y: oy, z: oz, scale: 1.0, rotY: 0, materialId: matId };
      startupNetworkBytes += desc.downloadedBytes;
      totalDiskBytes += Number(ch.byteLength || desc.totalFileBytes || desc.downloadedBytes);
      startupRange206Requests += desc.range206Count;
    }
  });
  await Promise.all(workers);

  return {
    manifest,
    ftvmAssets,
    instances,
    chunkCount: chunks.length,
    startupNetworkBytes,
    totalDiskBytes,
    startupRange206Requests,
    savedRatio: totalDiskBytes > 0 ? Math.max(0, 1 - startupNetworkBytes / totalDiskBytes) : 0,
  };
}
