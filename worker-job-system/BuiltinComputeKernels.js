// BuiltinComputeKernels.js — L1 纯相对路径无 DOM 内置计算内核（P0-1 整包零拷贝 KTX2/海面解码 + P0-2 2.5D FlowField 扇区重算）。
// 工程铁律（圆桌 M-20261214-GRAPHICS-JOBS 条款 #4/#5/#6，严守 <= 420L）：
//   1. 100% 静态相对导入、零 DOM、零 bare specifier、零向上 ../ 依赖，Module Worker 与 main_fallback 产出逐字节一致；
//   2. P0-1：单次 Transferable 送入整包 rawKtx2Buf 完成容器头解析 + ZLIB 解压 + vkFormat 同构守门，返回单块连续 packedLevelsBuf + levelOffsets[]；
//   3. P0-2：基于纯未漂移逻辑网格坐标与合并 dirtyRect 计算 8 方向 Dijkstra 积分场 + 归一化方向场写入预分配 flowOutBuf（0 拷贝）。

import {
  evaluateKtx2SourceFormatGuard,
  parseKtx2HeaderAndMetadata,
  unpackKtx2LevelPayload,
} from './Ktx2BinaryCodec.js';

const BLOCK_SPECS = Object.freeze({
  'bc7-rgba': { bw: 4, bh: 4, bpb: 16 },
  'bc7-srgb': { bw: 4, bh: 4, bpb: 16 },
  'bc5-rg': { bw: 4, bh: 4, bpb: 16 },
  'astc-4x4-rgba': { bw: 4, bh: 4, bpb: 16 },
  'astc-4x4-srgb': { bw: 4, bh: 4, bpb: 16 },
  'astc-6x6-rgba': { bw: 6, bh: 6, bpb: 16 },
  'astc-6x6-srgb': { bw: 6, bh: 6, bpb: 16 },
  'astc-8x8-rgba': { bw: 8, bh: 8, bpb: 16 },
  'astc-8x8-srgb': { bw: 8, bh: 8, bpb: 16 },
  'etc2-rgba': { bw: 4, bh: 4, bpb: 16 },
});

function resolveTargetFormatPure(caps = {}, { channelLayout = 'rgba_srgb', colorSpace = null, preferredAstcBlock = '4x4', forceFallbackRgba8 = false } = {}) {
  const layout = String(channelLayout || 'rgba_srgb').toLowerCase();
  const isNormalXy = layout === 'normal_xy_linear';
  const isDualNormal = layout === 'dual_normal_rg_ba_linear';
  const isSrgb = colorSpace === 'srgb' || (!isNormalXy && !isDualNormal && layout === 'rgba_srgb');
  const astcBlock = String(preferredAstcBlock || '4x4').toLowerCase();

  if (forceFallbackRgba8) return isSrgb ? 'rgba8-srgb' : 'rgba8-unorm';
  if (isNormalXy && !isDualNormal && (caps.bc5 || caps.hasBc5 || caps.bc7 || caps.hasBc7)) return 'bc5-rg';
  if (caps.bc7 || caps.hasBc7) return isSrgb ? 'bc7-srgb' : 'bc7-rgba';
  if (caps.astc || caps.hasAstc) {
    if (isDualNormal) return 'astc-4x4-rgba';
    if (astcBlock === '6x6') return isSrgb ? 'astc-6x6-srgb' : 'astc-6x6-rgba';
    if (astcBlock === '8x8') return isSrgb ? 'astc-8x8-srgb' : 'astc-8x8-rgba';
    return isSrgb ? 'astc-4x4-srgb' : 'astc-4x4-rgba';
  }
  if ((caps.etc2 || caps.hasEtc2) && !isDualNormal) return 'etc2-rgba';
  return isSrgb ? 'rgba8-srgb' : 'rgba8-unorm';
}

function estimateSingleLevelBytes(width, height, format, layerCount) {
  const spec = BLOCK_SPECS[format];
  if (spec) {
    return Math.max(1, Math.ceil(width / spec.bw)) * Math.max(1, Math.ceil(height / spec.bh)) * spec.bpb * layerCount;
  }
  return Math.max(1, width) * Math.max(1, height) * 4 * layerCount;
}

/**
 * P0-1：整包零拷贝 KTX2 / 64 帧海面解码核。
 * 单次 Transferable 送入 rawKtx2Buf，内部完成容器头解析 + ZLIB 解压 + vkFormat 同构守门，
 * 将所有请求 Mip 级别打包为单块连续 packedLevelsBuf + levelOffsets[] 零拷贝返回并归还原 rawKtx2Buf。
 */
export function runKtx2WholeDecodeKernel(payload = {}) {
  const rawBuf = payload.rawKtx2Buffer instanceof ArrayBuffer ? payload.rawKtx2Buffer : null;
  if (!rawBuf || rawBuf.byteLength === 0) {
    throw new Error('decode_ktx2_whole 需要非空 ArrayBuffer (rawKtx2Buffer)');
  }

  const srcBytes = new Uint8Array(rawBuf);
  const parsed = parseKtx2HeaderAndMetadata(srcBytes);
  const targetFormat = resolveTargetFormatPure(payload.capabilities || {}, {
    channelLayout: parsed.ftChannelLayout,
    colorSpace: parsed.ftColorSpace,
    preferredAstcBlock: payload.preferredAstcBlock || parsed.astcBlockSize || '4x4',
    forceFallbackRgba8: Boolean(payload.forceFallbackRgba8),
  });
  const isCompressedTarget = Boolean(BLOCK_SPECS[targetFormat]);
  const guard = evaluateKtx2SourceFormatGuard(parsed, targetFormat, {
    hasExternalTranscoder: false,
    isCompressedTarget,
  });
  const effectiveCompressed = guard.effectiveCompressed;
  const finalFormat = effectiveCompressed ? targetFormat : 'rgba8-unorm';

  const minLevel = Math.max(0, Math.min(parsed.levelCount - 1, Math.floor(payload.minMipLevel ?? 0)));
  const maxLevel = Math.max(minLevel, Math.min(parsed.levelCount - 1, Math.floor(payload.maxMipLevel ?? parsed.levelCount - 1)));

  // 第一遍：解压每级并计算连续输出总字节（4 字节对齐），实现单次分配连续打包
  const levelEntries = [];
  let totalPackedBytes = 0;
  let unpackedSupercompression = false;

  for (let lv = minLevel; lv <= maxLevel; lv += 1) {
    const info = parsed.levels[lv];
    const rawSlice =
      info.byteOffset + info.byteLength <= srcBytes.byteLength
        ? srcBytes.subarray(info.byteOffset, info.byteOffset + info.byteLength)
        : new Uint8Array(0);
    const expectedBytes = effectiveCompressed
      ? estimateSingleLevelBytes(info.width, info.height, targetFormat, parsed.layerCount)
      : info.width * info.height * 4 * parsed.layerCount;

    let unpacked = { ok: false, decompressed: false, bytes: rawSlice, error: null };
    try {
      unpacked = unpackKtx2LevelPayload(rawSlice, parsed, info.uncompressedByteLength || expectedBytes);
      if (unpacked.decompressed) unpackedSupercompression = true;
    } catch (unpackErr) {
      unpacked = { ok: false, decompressed: false, bytes: rawSlice, error: String(unpackErr?.message || unpackErr) };
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn(`[BuiltinComputeKernels] KTX2 level ${lv} unpack fallback:`, unpacked.error);
      }
    }

    const alignedOffset = (totalPackedBytes + 3) & ~3;
    levelEntries.push({
      level: lv,
      width: info.width,
      height: info.height,
      byteOffset: alignedOffset,
      byteLength: expectedBytes,
      unpackedOk: unpacked.ok,
      payloadBytes: unpacked.ok ? unpacked.bytes : rawSlice,
    });
    totalPackedBytes = alignedOffset + expectedBytes;
  }

  // 若调用方提供足够大的复用 outBuffer 则原地写入，否则一次性分配连续 packedLevelsBuf
  let packedLevelsBuf =
    payload.outBuffer instanceof ArrayBuffer && payload.outBuffer.byteLength >= totalPackedBytes
      ? payload.outBuffer
      : new ArrayBuffer(Math.max(16, totalPackedBytes));
  const packedBytes = new Uint8Array(packedLevelsBuf);
  const levelOffsets = [];

  for (let i = 0; i < levelEntries.length; i += 1) {
    const entry = levelEntries[i];
    const dst = packedBytes.subarray(entry.byteOffset, entry.byteOffset + entry.byteLength);
    if (effectiveCompressed) {
      dst.fill(0);
      const copyLen = Math.min(entry.byteLength, entry.payloadBytes.byteLength);
      if (copyLen > 0) dst.set(entry.payloadBytes.subarray(0, copyLen), 0);
    } else if (entry.unpackedOk && entry.payloadBytes.byteLength >= entry.byteLength) {
      dst.set(entry.payloadBytes.subarray(0, entry.byteLength), 0);
    } else {
      const isDual = parsed.ftChannelLayout === 'dual_normal_rg_ba_linear';
      const isNorm = isDual || parsed.ftChannelLayout === 'normal_xy_linear';
      for (let p = 0; p < entry.byteLength; p += 4) {
        if (isNorm) {
          dst[p] = 128;
          dst[p + 1] = 128;
          dst[p + 2] = isDual ? 128 : 255;
          dst[p + 3] = isDual ? 128 : 255;
        } else {
          dst[p] = 180;
          dst[p + 1] = 176;
          dst[p + 2] = 168;
          dst[p + 3] = 255;
        }
      }
    }
    levelOffsets.push({
      level: entry.level,
      width: entry.width,
      height: entry.height,
      byteOffset: entry.byteOffset,
      byteLength: entry.byteLength,
    });
  }

  const transferables = [packedLevelsBuf];
  if (rawBuf !== packedLevelsBuf) transferables.push(rawBuf);

  return {
    value: {
      width: parsed.pixelWidth,
      height: parsed.pixelHeight,
      layerCount: parsed.layerCount,
      isTextureArray: parsed.isTextureArray,
      astcBlockSize: parsed.astcBlockSize,
      levelCount: parsed.levelCount,
      decodedLevelRange: [minLevel, maxLevel],
      targetFormat: finalFormat,
      isBlockCompressed: effectiveCompressed,
      sourceVkFormat: parsed.vkFormat,
      sourceFormatMismatch: guard.sourceFormatMismatch,
      unpackedSupercompression,
      channelLayout: parsed.ftChannelLayout,
      colorSpace: parsed.ftColorSpace,
      profile: parsed.ftProfile,
      kvd: parsed.kvd,
      packedLevelsBuf,
      levelOffsets,
      totalGpuBytes: totalPackedBytes,
      returnedRawBuffer: rawBuf,
    },
    transferables,
  };
}

// P0-2：8 方向偏移与定点数权重（正交 10、对角 14，避免浮点抖动，保证 Worker 与 main_fallback 逐字节一致）
const FF_DX = [1, -1, 0, 0, 1, -1, 1, -1];
const FF_DZ = [0, 0, 1, -1, 1, 1, -1, -1];
const FF_STEP = [10, 10, 10, 10, 14, 14, 14, 14];
const FF_INF = 0x3fffffff;

/**
 * P0-2：2.5D FlowField 扇区 Ping-Pong 零拷贝重算核（纯未漂移逻辑网格坐标）。
 * 输入 costGridBuf (Uint8Array: 0..254 代价, 255 阻挡) + 预分配 flowOutBuf (Float32Array: cells*2 交错 dirX,dirZ)。
 */
export function runFlowFieldSectorKernel(payload = {}) {
  const sectorCells = Math.max(2, Math.min(256, Math.trunc(Number(payload.sectorCells) || 16)));
  const totalCells = sectorCells * sectorCells;
  const costBuf = payload.costGridBuf instanceof ArrayBuffer ? payload.costGridBuf : null;
  if (!costBuf || costBuf.byteLength < totalCells) {
    throw new Error(`rebuild_flowfield_sector 需要至少 ${totalCells} 字节 costGridBuf`);
  }
  const requiredOutBytes = totalCells * 8; // Float32 × 2
  const flowOutBuf =
    payload.flowOutBuf instanceof ArrayBuffer && payload.flowOutBuf.byteLength >= requiredOutBytes
      ? payload.flowOutBuf
      : new ArrayBuffer(requiredOutBytes);

  const cost = new Uint8Array(costBuf, 0, totalCells);
  const flowXY = new Float32Array(flowOutBuf, 0, totalCells * 2);
  flowXY.fill(0);

  const integration = new Uint32Array(totalCells);
  integration.fill(FF_INF);

  // 最小二进制堆（纯 TypedArray 零 GC）
  const heapNodes = new Int32Array(totalCells * 4);
  const heapCosts = new Uint32Array(totalCells * 4);
  let heapSize = 0;

  function heapPush(node, c) {
    let i = heapSize++;
    heapNodes[i] = node;
    heapCosts[i] = c;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapCosts[p] <= heapCosts[i]) break;
      const tn = heapNodes[p]; const tc = heapCosts[p];
      heapNodes[p] = heapNodes[i]; heapCosts[p] = heapCosts[i];
      heapNodes[i] = tn; heapCosts[i] = tc;
      i = p;
    }
  }

  function heapPop() {
    const top = heapNodes[0];
    heapSize -= 1;
    if (heapSize > 0) {
      heapNodes[0] = heapNodes[heapSize];
      heapCosts[0] = heapCosts[heapSize];
      let i = 0;
      while (true) {
        let s = i;
        const l = (i << 1) + 1;
        const r = l + 1;
        if (l < heapSize && heapCosts[l] < heapCosts[s]) s = l;
        if (r < heapSize && heapCosts[r] < heapCosts[s]) s = r;
        if (s === i) break;
        const tn = heapNodes[i]; const tc = heapCosts[i];
        heapNodes[i] = heapNodes[s]; heapCosts[i] = heapCosts[s];
        heapNodes[s] = tn; heapCosts[s] = tc;
        i = s;
      }
    }
    return top;
  }

  // 支持单目标点或门洞多出口种子（均使用纯逻辑本地坐标）
  const seeds = Array.isArray(payload.goalCells) && payload.goalCells.length > 0
    ? payload.goalCells
    : [{ x: Math.max(0, Math.min(sectorCells - 1, Math.trunc(Number(payload.goalLocalX) || 0))), z: Math.max(0, Math.min(sectorCells - 1, Math.trunc(Number(payload.goalLocalZ) || 0))) }];

  for (let i = 0; i < seeds.length; i += 1) {
    const gx = Math.max(0, Math.min(sectorCells - 1, Math.trunc(Number(seeds[i].x) || 0)));
    const gz = Math.max(0, Math.min(sectorCells - 1, Math.trunc(Number(seeds[i].z) || 0)));
    const idx = gz * sectorCells + gx;
    if (cost[idx] < 255 && integration[idx] !== 0) {
      integration[idx] = 0;
      heapPush(idx, 0);
    }
  }

  while (heapSize > 0) {
    const cur = heapPop();
    const curCost = integration[cur];
    const cx = cur % sectorCells;
    const cz = (cur - cx) / sectorCells;

    for (let d = 0; d < 8; d += 1) {
      const nx = cx + FF_DX[d];
      const nz = cz + FF_DZ[d];
      if (nx < 0 || nx >= sectorCells || nz < 0 || nz >= sectorCells) continue;
      const nIdx = nz * sectorCells + nx;
      const cellWeight = cost[nIdx];
      if (cellWeight >= 255) continue;
      // 严禁对角穿墙角
      if (d >= 4) {
        if (cost[cz * sectorCells + nx] >= 255 || cost[nz * sectorCells + cx] >= 255) continue;
      }
      const nextVal = curCost + Math.max(1, cellWeight) * FF_STEP[d];
      if (nextVal < integration[nIdx]) {
        integration[nIdx] = nextVal;
        heapPush(nIdx, nextVal);
      }
    }
  }

  let reachableCells = 0;
  for (let z = 0; z < sectorCells; z += 1) {
    for (let x = 0; x < sectorCells; x += 1) {
      const idx = z * sectorCells + x;
      const myVal = integration[idx];
      if (myVal >= FF_INF) continue;
      reachableCells += 1;
      if (myVal === 0) continue;

      let bestVal = myVal;
      let bestDx = 0;
      let bestDz = 0;
      for (let d = 0; d < 8; d += 1) {
        const nx = x + FF_DX[d];
        const nz = z + FF_DZ[d];
        if (nx < 0 || nx >= sectorCells || nz < 0 || nz >= sectorCells) continue;
        if (d >= 4 && (cost[z * sectorCells + nx] >= 255 || cost[nz * sectorCells + x] >= 255)) continue;
        const nv = integration[nz * sectorCells + nx];
        if (nv < bestVal) {
          bestVal = nv;
          bestDx = FF_DX[d];
          bestDz = FF_DZ[d];
        }
      }
      if (bestDx !== 0 || bestDz !== 0) {
        const invLen = 1 / Math.hypot(bestDx, bestDz);
        flowXY[idx * 2] = bestDx * invLen;
        flowXY[idx * 2 + 1] = bestDz * invLen;
      }
    }
  }

  const transferables = [flowOutBuf];
  if (costBuf !== flowOutBuf) transferables.push(costBuf);

  return {
    value: {
      sectorId: Number(payload.sectorId ?? 0),
      sectorCells,
      reachableCells,
      dirtyRect: payload.dirtyRect || null,
      originShiftEpoch: Number(payload.originShiftEpoch ?? 0),
      generationId: Number(payload.generationId ?? 0),
      flowOutBuf,
      returnedCostBuf: costBuf,
    },
    transferables,
  };
}

export const BUILTIN_COMPUTE_KERNELS = Object.freeze({
  decode_ktx2_whole: runKtx2WholeDecodeKernel,
  rebuild_flowfield_sector: runFlowFieldSectorKernel,
});
