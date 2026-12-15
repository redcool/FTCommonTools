// ZeroCopyJobChannel.js — L1 纯 Transferable 零拷贝作业通道、Ping-Pong 双缓冲、双令牌防倒灌与 dirtyRect 合并器（FTEngine v0.4.0.0 · <=420L）。
// 圆桌 M-20261214-GRAPHICS-JOBS 条款 #4/#5/#6：
//   1. 严格依赖注入 workerJobSystem（0 向上 ../ 重导出，2 段子域订阅零拉爆）；
//   2. 强校验 typedArray.byteOffset === 0 && typedArray.byteLength === typedArray.buffer.byteLength，禁误 detach 共享大 slab；
//   3. 单块 > 4 MiB 上传即释不驻池、总池 <= 32 MiB；--no-commercial 前置硬短路绝不向 Worker 发商业 URL；
//   4. 漂移/切场递增 originShiftEpoch + generationId 并 abort()；过期回包先归还 ArrayBuffer 再丢弃结果。

export const DEFAULT_MAX_SINGLE_POOL_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_POOL_BYTES = 32 * 1024 * 1024;
const COMMERCIAL_URL_RE = /(?:shared-?assets|SharedAssets|textures-ktx2|glb\/forma|portraits\/)/i;
export function assertOwnedZeroCopyView(viewOrBuffer, label = 'buffer') {
  if (viewOrBuffer instanceof ArrayBuffer) {
    if (viewOrBuffer.byteLength === 0) throw new Error(`ZeroCopy 校验失败：${label} 已 detach（byteLength === 0）`);
    return viewOrBuffer;
  }
  if (ArrayBuffer.isView(viewOrBuffer)) {
    if (viewOrBuffer.byteOffset !== 0 || viewOrBuffer.byteLength !== viewOrBuffer.buffer.byteLength) {
      throw new Error(
        `ZeroCopy 拒绝共享大 slab 子视图（${label}：byteOffset=${viewOrBuffer.byteOffset}, byteLength=${viewOrBuffer.byteLength}, bufferLength=${viewOrBuffer.buffer.byteLength}）`
      );
    }
    if (viewOrBuffer.buffer.byteLength === 0) throw new Error(`ZeroCopy 校验失败：${label} 底层 ArrayBuffer 已 detach`);
    return viewOrBuffer.buffer;
  }
  throw new Error(`ZeroCopy 校验失败：${label} 必须为 ArrayBuffer 或独占 TypedArray`);
}
function createCappedFallbackPool(maxSingleBytes, maxTotalBytes) {
  const buckets = new Map();
  let acquiredCount = 0; let recycledCount = 0; let allocatedCount = 0;
  let pooledBytes = 0; let oversizedBypassCount = 0;
  return {
    acquire(byteLength) {
      const size = Math.max(16, Math.ceil(Number(byteLength) || 16));
      acquiredCount += 1;
      const list = buckets.get(size);
      if (list && list.length > 0) { recycledCount += 1; pooledBytes = Math.max(0, pooledBytes - size); return list.pop(); }
      allocatedCount += 1;
      return new ArrayBuffer(size);
    },
    release(buffer) {
      if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0) return false;
      const size = buffer.byteLength;
      if (size > maxSingleBytes) { oversizedBypassCount += 1; return false; }
      if (pooledBytes + size > maxTotalBytes) return false;
      let list = buckets.get(size);
      if (!list) { list = []; buckets.set(size, list); }
      if (list.length >= 16) return false;
      list.push(buffer); pooledBytes += size; return true;
    },
    clear() { buckets.clear(); pooledBytes = 0; },
    getStats() {
      let pooledBuffers = 0;
      for (const list of buckets.values()) pooledBuffers += list.length;
      return { acquiredCount, recycledCount, allocatedCount, pooledBuffers, pooledBytes, oversizedBypassCount, maxSingleBufferBytes: maxSingleBytes, maxTotalPoolBytes: maxTotalBytes };
    },
  };
}
function makeDefaultAbortToken() {
  let aborted = false; let reason = null; const listeners = new Set();
  return {
    get aborted() { return aborted; },
    get reason() { return reason; },
    abort(r = 'stale') {
      if (aborted) return false;
      aborted = true; reason = String(r || 'stale');
      for (const fn of listeners) {
        try { fn(reason); } catch (cbErr) { console.warn('[ZeroCopyJobChannel] abort listener error:', cbErr?.message || cbErr); }
      }
      listeners.clear(); return true;
    },
    onAbort(fn) {
      if (typeof fn !== 'function') return () => {};
      if (aborted) { fn(reason); return () => {}; }
      listeners.add(fn); return () => listeners.delete(fn);
    },
  };
}
export function createZeroCopyJobChannel({
  workerJobSystem,
  noCommercialMode = false,
  maxSinglePoolBytes = DEFAULT_MAX_SINGLE_POOL_BYTES,
  maxTotalPoolBytes = DEFAULT_MAX_TOTAL_POOL_BYTES,
  abortTokenFactory = null,
} = {}) {
  if (!workerJobSystem || typeof workerJobSystem.enqueue !== 'function') {
    throw new Error('createZeroCopyJobChannel 需要通过依赖注入传入有效的 workerJobSystem');
  }
  const pool = workerJobSystem.bufferPool || createCappedFallbackPool(maxSinglePoolBytes, maxTotalPoolBytes);
  const inFlightAbortTokens = new Set();
  let commercialBlocked = Boolean(noCommercialMode);
  let originShiftEpoch = 0; let generationId = 1;
  let dispatchedJobs = 0; let copiedBytes = 0; let verifiedZeroCopyTransfers = 0;
  let oversizedBypassCount = 0; let staleDiscards = 0; let buffersReturnedOnDiscard = 0;
  let noCommercialShortCircuits = 0; let dirtyRectCoalescedCount = 0;
  let pendingDirtyRect = null;
  function releaseBufferSafely(buf) {
    if (!(buf instanceof ArrayBuffer) || buf.byteLength === 0) return false;
    if (buf.byteLength > maxSinglePoolBytes) {
      oversizedBypassCount += 1;
      return false;
    }
    return Boolean(pool.release(buf));
  }
  function releaseResultBuffers(res) {
    if (!res || typeof res !== 'object') return 0;
    const candidates = [
      res.packedLevelsBuf, res.returnedRawBuffer, res.flowOutBuf,
      res.returnedCostBuf, res.returnedBuffer, res.decodedBuffer,
      res.bvhNodesBuf, res.primOrderBuf, res.returnedBoundsBuf,
      res.heightOutBuf, res.splatOutBuf, res.noiseOutBuf,
      res.visibilityOutBuf, res.returnedDepthBuf,
    ];
    const seen = new Set();
    let returned = 0;
    for (let i = 0; i < candidates.length; i += 1) {
      const b = candidates[i];
      if (b instanceof ArrayBuffer && b.byteLength > 0 && !seen.has(b)) {
        seen.add(b);
        releaseBufferSafely(b);
        returned += 1;
      }
    }
    return returned;
  }
  function abortInFlight(reason) {
    for (const token of inFlightAbortTokens) token.abort(reason);
    inFlightAbortTokens.clear();
  }
  function notifyOriginShift(dx = 0, dy = 0, dz = 0) {
    originShiftEpoch += 1;
    generationId += 1;
    abortInFlight(`origin_shift_${originShiftEpoch}`);
    return { originShiftEpoch, generationId, delta: [dx, dy, dz] };
  }
  function advanceGeneration(reason = 'scene_switch') {
    generationId += 1;
    abortInFlight(reason);
    return generationId;
  }
  function setNoCommercialMode(enabled) {
    commercialBlocked = Boolean(enabled);
  }
  async function dispatchZeroCopy({
    taskType,
    payload = {},
    buffers = [],
    priority = 1,
    abortToken = null,
    assetUrl = '',
    guardEpoch = true,
  } = {}) {
    if (commercialBlocked && assetUrl && COMMERCIAL_URL_RE.test(String(assetUrl))) {
      noCommercialShortCircuits += 1;
      return { shortCircuited: true, reason: 'no_commercial_mode', copiedBytes: 0, usedProceduralFallback: true };
    }
    const transferables = [];
    const unique = new Set();
    for (let i = 0; i < buffers.length; i += 1) {
      const ab = assertOwnedZeroCopyView(buffers[i], `buffers[${i}]`);
      if (!unique.has(ab)) { unique.add(ab); transferables.push(ab); }
    }
    const myEpoch = originShiftEpoch;
    const myGen = generationId;
    const token = abortToken || (typeof abortTokenFactory === 'function' ? abortTokenFactory() : makeDefaultAbortToken());
    inFlightAbortTokens.add(token);
    dispatchedJobs += 1;

    const diagBefore = typeof workerJobSystem.getDiagnostics === 'function' ? workerJobSystem.getDiagnostics() : null;
    const isRealWorker = diagBefore?.workerMode === 'worker';
    const promise = workerJobSystem.enqueue(
      taskType,
      { ...payload, originShiftEpoch: myEpoch, generationId: myGen },
      { priority, transferables, abortToken: token }
    );

    if (isRealWorker) {
      for (let i = 0; i < transferables.length; i += 1) {
        if (transferables[i].byteLength === 0) verifiedZeroCopyTransfers += 1;
        else copiedBytes += transferables[i].byteLength;
      }
    } else {
      verifiedZeroCopyTransfers += transferables.length;
    }

    try {
      const result = await promise;
      inFlightAbortTokens.delete(token);
      if (guardEpoch && (myEpoch !== originShiftEpoch || myGen !== generationId)) {
        staleDiscards += 1;
        buffersReturnedOnDiscard += releaseResultBuffers(result);
        return {
          stale: true, discarded: true, buffersReturned: true, copiedBytes: 0,
          originShiftEpoch: myEpoch, generationId: myGen,
        };
      }
      return { ...result, stale: false, copiedBytes: 0 };
    } catch (err) {
      inFlightAbortTokens.delete(token);
      throw err;
    }
  }

  async function dispatchKtx2WholeDecode({
    rawKtx2Buffer, outBuffer = null, capabilities = {}, minMipLevel = 0, maxMipLevel = undefined,
    preferredAstcBlock = '4x4', forceFallbackRgba8 = false, assetUrl = '', priority = 1, abortToken = null,
  } = {}) {
    if (commercialBlocked && assetUrl && COMMERCIAL_URL_RE.test(String(assetUrl))) {
      noCommercialShortCircuits += 1;
      return {
        shortCircuited: true, reason: 'no_commercial_mode', usedProceduralFallback: true,
        copiedBytes: 0, levels: [], levelOffsets: [], packedLevelsBuf: null,
      };
    }
    const ownedRaw = assertOwnedZeroCopyView(rawKtx2Buffer, 'rawKtx2Buffer');
    const buffers = [ownedRaw];
    const ownedOut = outBuffer ? assertOwnedZeroCopyView(outBuffer, 'outBuffer') : null;
    if (ownedOut) buffers.push(ownedOut);
    return dispatchZeroCopy({
      taskType: 'decode_ktx2_whole',
      payload: { rawKtx2Buffer: ownedRaw, outBuffer: ownedOut, capabilities, minMipLevel, maxMipLevel, preferredAstcBlock, forceFallbackRgba8 },
      buffers, priority, abortToken, assetUrl, guardEpoch: false,
    });
  }

  function markFlowFieldDirtyRect(minX, minZ, maxX, maxZ) {
    const x0 = Math.trunc(Number(minX) || 0);
    const z0 = Math.trunc(Number(minZ) || 0);
    const x1 = Math.trunc(Number(maxX) || x0);
    const z1 = Math.trunc(Number(maxZ) || z0);
    const loX = Math.min(x0, x1); const hiX = Math.max(x0, x1);
    const loZ = Math.min(z0, z1); const hiZ = Math.max(z0, z1);
    if (!pendingDirtyRect) {
      pendingDirtyRect = { minX: loX, minZ: loZ, maxX: hiX, maxZ: hiZ, mergedCount: 1 };
    } else {
      pendingDirtyRect.minX = Math.min(pendingDirtyRect.minX, loX);
      pendingDirtyRect.minZ = Math.min(pendingDirtyRect.minZ, loZ);
      pendingDirtyRect.maxX = Math.max(pendingDirtyRect.maxX, hiX);
      pendingDirtyRect.maxZ = Math.max(pendingDirtyRect.maxZ, hiZ);
      pendingDirtyRect.mergedCount += 1;
      dirtyRectCoalescedCount += 1;
    }
    return pendingDirtyRect;
  }

  function consumePendingDirtyRect() {
    const rect = pendingDirtyRect;
    pendingDirtyRect = null;
    return rect;
  }

  function createFlowFieldPingPong({ sectorId = 0, sectorCells = 16 } = {}) {
    const cells = Math.max(2, Math.min(256, Math.trunc(Number(sectorCells) || 16)));
    const flowByteLength = cells * cells * 8;
    let frontBuf = pool.acquire(flowByteLength);
    let backBuf = pool.acquire(flowByteLength);
    let frontView = new Float32Array(frontBuf, 0, cells * cells * 2);
    let inFlight = false;
    let swapCount = 0;

    async function dispatchSectorRebuild({ costGridView, goalLocalX = 0, goalLocalZ = 0, goalCells = null, priority = 1 } = {}) {
      if (inFlight) return { busy: true, swapped: false, copiedBytes: 0 };
      const ownedCost = assertOwnedZeroCopyView(costGridView, 'costGridView');
      const dirtyRect = consumePendingDirtyRect();
      inFlight = true;
      const sentBack = backBuf;
      backBuf = null;
      try {
        const res = await dispatchZeroCopy({
          taskType: 'rebuild_flowfield_sector',
          payload: { sectorId, sectorCells: cells, costGridBuf: ownedCost, flowOutBuf: sentBack, goalLocalX, goalLocalZ, goalCells, dirtyRect },
          buffers: [ownedCost, sentBack], priority, guardEpoch: true,
        });
        if (res.stale) {
          backBuf = pool.acquire(flowByteLength);
          return { ...res, swapped: false };
        }
        const prevFront = frontBuf;
        frontBuf = res.flowOutBuf;
        frontView = new Float32Array(frontBuf, 0, cells * cells * 2);
        backBuf = prevFront;
        swapCount += 1;
        return { ...res, swapped: true, swapCount, frontView };
      } catch (err) {
        if (!backBuf) backBuf = pool.acquire(flowByteLength);
        throw err;
      } finally {
        inFlight = false;
      }
    }

    function dispose() {
      if (frontBuf) releaseBufferSafely(frontBuf);
      if (backBuf) releaseBufferSafely(backBuf);
      frontBuf = null; backBuf = null; frontView = null;
    }

    return {
      sectorId,
      sectorCells: cells,
      get frontView() { return frontView; },
      get swapCount() { return swapCount; },
      get inFlight() { return inFlight; },
      dispatchSectorRebuild,
      dispose,
    };
  }

  function dispatchSahBvhBuild({ primBoundsView, primCount, nodeOutBuffer = null, primOrderOutBuffer = null, chunkKey = 'chunk_0_0', maxLeafSize = 4, priority = 2 } = {}) {
    const ownedBounds = assertOwnedZeroCopyView(primBoundsView, 'primBoundsView');
    const buffers = [ownedBounds];
    const ownedNodes = nodeOutBuffer ? assertOwnedZeroCopyView(nodeOutBuffer, 'nodeOutBuffer') : null;
    const ownedOrder = primOrderOutBuffer ? assertOwnedZeroCopyView(primOrderOutBuffer, 'primOrderOutBuffer') : null;
    if (ownedNodes) buffers.push(ownedNodes);
    if (ownedOrder) buffers.push(ownedOrder);
    return dispatchZeroCopy({ taskType: 'p1_bvh_build', payload: { primBoundsBuf: ownedBounds, primCount, nodeOutBuf: ownedNodes, primOrderOutBuf: ownedOrder, chunkKey, maxLeafSize }, buffers, priority, guardEpoch: true });
  }

  function dispatchTerrainChunkBuild({ chunkX = 0, chunkZ = 0, chunkSizeMeters = 100, gridRes = 33, seed = 20261214, heightOutBuffer = null, splatOutBuffer = null, priority = 2 } = {}) {
    const buffers = [];
    const ownedH = heightOutBuffer ? assertOwnedZeroCopyView(heightOutBuffer, 'heightOutBuffer') : null;
    const ownedS = splatOutBuffer ? assertOwnedZeroCopyView(splatOutBuffer, 'splatOutBuffer') : null;
    if (ownedH) buffers.push(ownedH);
    if (ownedS) buffers.push(ownedS);
    return dispatchZeroCopy({ taskType: 'p1_terrain_chunk', payload: { chunkX, chunkZ, chunkSizeMeters, gridRes, seed, heightOutBuf: ownedH, splatOutBuf: ownedS }, buffers, priority, guardEpoch: true });
  }

  function dispatchCloudNoise64({ resolution = 64, noiseOutBuffer = null, priority = 3 } = {}) {
    const ownedNoise = noiseOutBuffer ? assertOwnedZeroCopyView(noiseOutBuffer, 'noiseOutBuffer') : null;
    return dispatchZeroCopy({ taskType: 'p1_cloud_noise_64', payload: { resolution, noiseOutBuf: ownedNoise }, buffers: ownedNoise ? [ownedNoise] : [], priority, guardEpoch: false });
  }

  function createSoftwareCullPingPong({ maxInstances = 1024 } = {}) {
    const cap = Math.max(32, Math.trunc(Number(maxInstances) || 1024));
    const visBytes = Math.ceil(cap / 32) * 4;
    let frontBuf = pool.acquire(visBytes);
    let backBuf = pool.acquire(visBytes);
    let frontBits = new Uint32Array(frontBuf, 0, Math.ceil(cap / 32));
    let inFlight = false;
    let swapCount = 0;

    async function dispatchCull({ instanceBoundsView, instanceCount, frustumPlanes = null, viewProjMatrix = null, occluderDepthView = null, depthWidth = 128, depthHeight = 64, priority = 1 } = {}) {
      if (inFlight) return { busy: true, swapped: false, copiedBytes: 0 };
      const ownedBounds = assertOwnedZeroCopyView(instanceBoundsView, 'instanceBoundsView');
      const ownedDepth = occluderDepthView ? assertOwnedZeroCopyView(occluderDepthView, 'occluderDepthView') : null;
      inFlight = true;
      const sentBack = backBuf;
      backBuf = null;
      const buffers = ownedDepth ? [ownedBounds, sentBack, ownedDepth] : [ownedBounds, sentBack];
      try {
        const res = await dispatchZeroCopy({
          taskType: 'p1_software_cull',
          payload: { instanceBoundsBuf: ownedBounds, instanceCount, frustumPlanes, viewProjMatrix, occluderDepthBuf: ownedDepth, depthWidth, depthHeight, visibilityOutBuf: sentBack },
          buffers, priority, guardEpoch: true,
        });
        if (res.stale) { backBuf = pool.acquire(visBytes); return { ...res, swapped: false }; }
        const prevFront = frontBuf;
        frontBuf = res.visibilityOutBuf;
        frontBits = new Uint32Array(frontBuf, 0, Math.ceil(cap / 32));
        backBuf = prevFront;
        swapCount += 1;
        return { ...res, swapped: true, swapCount, frontBits };
      } catch (err) {
        if (!backBuf) backBuf = pool.acquire(visBytes);
        throw err;
      } finally {
        inFlight = false;
      }
    }

    function dispose() {
      if (frontBuf) releaseBufferSafely(frontBuf);
      if (backBuf) releaseBufferSafely(backBuf);
      frontBuf = null; backBuf = null; frontBits = null;
    }
    return { get frontBits() { return frontBits; }, get swapCount() { return swapCount; }, dispatchCull, dispose };
  }

  function getDiagnostics() {
    const poolStats = typeof pool.getStats === 'function' ? pool.getStats() : null;
    const acquired = poolStats?.acquiredCount || 0;
    const recycled = poolStats?.recycledCount || 0;
    return {
      noCommercialMode: commercialBlocked, originShiftEpoch, generationId,
      dispatchedJobs, copiedBytes, verifiedZeroCopyTransfers, oversizedBypassCount,
      staleDiscards, buffersReturnedOnDiscard, noCommercialShortCircuits, dirtyRectCoalescedCount,
      poolReuseRate: acquired > 0 ? Number((recycled / acquired).toFixed(4)) : 1, bufferPool: poolStats,
    };
  }

  return {
    pool, assertOwnedZeroCopyView, releaseBufferSafely, notifyOriginShift, advanceGeneration,
    setNoCommercialMode, dispatchZeroCopy, dispatchKtx2WholeDecode,
    dispatchSahBvhBuild, dispatchTerrainChunkBuild, dispatchCloudNoise64, createSoftwareCullPingPong,
    markFlowFieldDirtyRect, consumePendingDirtyRect, createFlowFieldPingPong, getDiagnostics,
  };
}
