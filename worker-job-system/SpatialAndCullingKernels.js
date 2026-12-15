// SpatialAndCullingKernels.js — L1 纯相对路径无 DOM Phase J-B 零拷贝核（P1-3 SAH BVH/地形块/64³ 云噪 + P1-4 WebGL2 软件遮挡剔除）。
// 工程铁律（决策 #66 Wave 2 · SPEC-ENG-KISS-001 <= 420L）：
//   1. 严格 0 向上 ../、0 DOM、0 bare specifier，真实 Chromium Module Worker 与 main_fallback 产出逐字节一致；
//   2. P1-3：32B/节点 SAH BVH 构树（对齐 FlatBvhSahBuilder）、4-Splat 归一化语义地形块（R+G+B+A===255）、64³ 1 MiB 云噪（与 ProceduralSkyMathAndNoise 数值同源）；
//   3. P1-4：1,000+ 体视锥 + 128×64 深度缓冲软件遮挡剔除，输出紧凑 Uint32Array 位图（visibilityBitset）零拷贝回传。

const BVH_MAGIC = 0x56425446; // 'FTBV'
const BVH_NODE_BYTES = 32;
const BVH_NODE_WORDS = 8;
const SAH_BINS = 8;
function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
function aabbArea(minX, minY, minZ, maxX, maxY, maxZ) {
  const dx = Math.max(0, maxX - minX);
  const dy = Math.max(0, maxY - minY);
  const dz = Math.max(0, maxZ - minZ);
  return 2 * (dx * dy + dy * dz + dz * dx);
}
/**
 * P1-3A：迭代式 SAH Binned BVH 零拷贝构树核（primBounds Float32Array[6*n] -> 32B/node ArrayBuffer）。
 */
export function runSahBvhBuildKernel(payload = {}) {
  const boundsBuf = payload.primBoundsBuf instanceof ArrayBuffer ? payload.primBoundsBuf : null;
  const primCount = Math.max(0, Math.trunc(Number(payload.primCount ?? (boundsBuf ? Math.floor(boundsBuf.byteLength / 24) : 0)) || 0));
  const maxLeafSize = Math.max(1, Math.min(32, Math.trunc(Number(payload.maxLeafSize) || 4)));
  const chunkKey = String(payload.chunkKey ?? 'chunk_0_0');
  if (primCount === 0 || !boundsBuf || boundsBuf.byteLength < primCount * 24) {
    const emptyNodes = payload.nodeOutBuf instanceof ArrayBuffer && payload.nodeOutBuf.byteLength >= BVH_NODE_BYTES
      ? payload.nodeOutBuf : new ArrayBuffer(BVH_NODE_BYTES);
    const emptyOrder = payload.primOrderOutBuf instanceof ArrayBuffer && payload.primOrderOutBuf.byteLength >= 4
      ? payload.primOrderOutBuf : new ArrayBuffer(4);
    const tr = [emptyNodes, emptyOrder];
    if (boundsBuf && boundsBuf !== emptyNodes && boundsBuf !== emptyOrder) tr.push(boundsBuf);
    return {
      value: {
        chunkKey, magic: BVH_MAGIC, version: 1, nodeByteStride: BVH_NODE_BYTES,
        primCount: 0, nodeCount: 0, bvhNodesBuf: emptyNodes, primOrderBuf: emptyOrder, returnedBoundsBuf: boundsBuf,
      },
      transferables: tr,
    };
  }
  const bounds = new Float32Array(boundsBuf, 0, primCount * 6);
  const maxNodes = Math.max(2, primCount * 2);
  const requiredNodeBytes = maxNodes * BVH_NODE_BYTES;
  const bvhNodesBuf =
    payload.nodeOutBuf instanceof ArrayBuffer && payload.nodeOutBuf.byteLength >= requiredNodeBytes
      ? payload.nodeOutBuf : new ArrayBuffer(requiredNodeBytes);
  const primOrderBuf =
    payload.primOrderOutBuf instanceof ArrayBuffer && payload.primOrderOutBuf.byteLength >= primCount * 4
      ? payload.primOrderOutBuf : new ArrayBuffer(primCount * 4);
  const nodeF32 = new Float32Array(bvhNodesBuf);
  const nodeU32 = new Uint32Array(bvhNodesBuf);
  const order = new Uint32Array(primOrderBuf, 0, primCount);
  const centroids = new Float32Array(primCount * 3);
  for (let i = 0; i < primCount; i += 1) {
    order[i] = i;
    const o6 = i * 6;
    centroids[i * 3] = (bounds[o6] + bounds[o6 + 3]) * 0.5;
    centroids[i * 3 + 1] = (bounds[o6 + 1] + bounds[o6 + 4]) * 0.5;
    centroids[i * 3 + 2] = (bounds[o6 + 2] + bounds[o6 + 5]) * 0.5;
  }
  const binCount = new Int32Array(SAH_BINS);
  const binMinX = new Float32Array(SAH_BINS); const binMinY = new Float32Array(SAH_BINS); const binMinZ = new Float32Array(SAH_BINS);
  const binMaxX = new Float32Array(SAH_BINS); const binMaxY = new Float32Array(SAH_BINS); const binMaxZ = new Float32Array(SAH_BINS);
  const leftArea = new Float32Array(SAH_BINS - 1); const leftCnt = new Int32Array(SAH_BINS - 1);
  let nodeCount = 1;
  const stack = [0, 0, primCount];
  while (stack.length > 0) {
    const count = stack.pop(); const first = stack.pop(); const nodeIdx = stack.pop();
    const nw = nodeIdx * BVH_NODE_WORDS;
    let minX = Infinity; let minY = Infinity; let minZ = Infinity;
    let maxX = -Infinity; let maxY = -Infinity; let maxZ = -Infinity;
    let cMinX = Infinity; let cMinY = Infinity; let cMinZ = Infinity;
    let cMaxX = -Infinity; let cMaxY = -Infinity; let cMaxZ = -Infinity;
    for (let i = first; i < first + count; i += 1) {
      const pid = order[i]; const o6 = pid * 6; const o3 = pid * 3;
      if (bounds[o6] < minX) minX = bounds[o6]; if (bounds[o6 + 1] < minY) minY = bounds[o6 + 1]; if (bounds[o6 + 2] < minZ) minZ = bounds[o6 + 2];
      if (bounds[o6 + 3] > maxX) maxX = bounds[o6 + 3]; if (bounds[o6 + 4] > maxY) maxY = bounds[o6 + 4]; if (bounds[o6 + 5] > maxZ) maxZ = bounds[o6 + 5];
      const cx = centroids[o3]; const cy = centroids[o3 + 1]; const cz = centroids[o3 + 2];
      if (cx < cMinX) cMinX = cx; if (cx > cMaxX) cMaxX = cx;
      if (cy < cMinY) cMinY = cy; if (cy > cMaxY) cMaxY = cy;
      if (cz < cMinZ) cMinZ = cz; if (cz > cMaxZ) cMaxZ = cz;
    }
    nodeF32[nw] = minX; nodeF32[nw + 1] = minY; nodeF32[nw + 2] = minZ;
    nodeF32[nw + 4] = maxX; nodeF32[nw + 5] = maxY; nodeF32[nw + 6] = maxZ;
    if (count <= maxLeafSize) { nodeU32[nw + 3] = first >>> 0; nodeU32[nw + 7] = count >>> 0; continue; }
    const ex = cMaxX - cMinX; const ey = cMaxY - cMinY; const ez = cMaxZ - cMinZ;
    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    const axisMin = axis === 0 ? cMinX : axis === 1 ? cMinY : cMinZ;
    const axisExtent = axis === 0 ? ex : axis === 1 ? ey : ez;
    let mid = first + (count >> 1);
    if (axisExtent > 1e-6) {
      binCount.fill(0);
      for (let b = 0; b < SAH_BINS; b += 1) {
        binMinX[b] = Infinity; binMinY[b] = Infinity; binMinZ[b] = Infinity;
        binMaxX[b] = -Infinity; binMaxY[b] = -Infinity; binMaxZ[b] = -Infinity;
      }
      const scale = SAH_BINS / axisExtent;
      for (let i = first; i < first + count; i += 1) {
        const pid = order[i]; const o6 = pid * 6;
        const b = Math.min(SAH_BINS - 1, Math.max(0, Math.floor((centroids[pid * 3 + axis] - axisMin) * scale)));
        binCount[b] += 1;
        if (bounds[o6] < binMinX[b]) binMinX[b] = bounds[o6]; if (bounds[o6 + 1] < binMinY[b]) binMinY[b] = bounds[o6 + 1]; if (bounds[o6 + 2] < binMinZ[b]) binMinZ[b] = bounds[o6 + 2];
        if (bounds[o6 + 3] > binMaxX[b]) binMaxX[b] = bounds[o6 + 3]; if (bounds[o6 + 4] > binMaxY[b]) binMaxY[b] = bounds[o6 + 4]; if (bounds[o6 + 5] > binMaxZ[b]) binMaxZ[b] = bounds[o6 + 5];
      }
      let lMinX = Infinity; let lMinY = Infinity; let lMinZ = Infinity;
      let lMaxX = -Infinity; let lMaxY = -Infinity; let lMaxZ = -Infinity; let lSum = 0;
      for (let b = 0; b < SAH_BINS - 1; b += 1) {
        if (binCount[b] > 0) {
          lSum += binCount[b];
          if (binMinX[b] < lMinX) lMinX = binMinX[b]; if (binMinY[b] < lMinY) lMinY = binMinY[b]; if (binMinZ[b] < lMinZ) lMinZ = binMinZ[b];
          if (binMaxX[b] > lMaxX) lMaxX = binMaxX[b]; if (binMaxY[b] > lMaxY) lMaxY = binMaxY[b]; if (binMaxZ[b] > lMaxZ) lMaxZ = binMaxZ[b];
        }
        leftCnt[b] = lSum;
        leftArea[b] = lSum > 0 ? aabbArea(lMinX, lMinY, lMinZ, lMaxX, lMaxY, lMaxZ) : 0;
      }
      let rMinX = Infinity; let rMinY = Infinity; let rMinZ = Infinity;
      let rMaxX = -Infinity; let rMaxY = -Infinity; let rMaxZ = -Infinity;
      let rSum = 0; let bestCost = Infinity; let bestSplit = -1;
      for (let b = SAH_BINS - 1; b >= 1; b -= 1) {
        if (binCount[b] > 0) {
          rSum += binCount[b];
          if (binMinX[b] < rMinX) rMinX = binMinX[b]; if (binMinY[b] < rMinY) rMinY = binMinY[b]; if (binMinZ[b] < rMinZ) rMinZ = binMinZ[b];
          if (binMaxX[b] > rMaxX) rMaxX = binMaxX[b]; if (binMaxY[b] > rMaxY) rMaxY = binMaxY[b]; if (binMaxZ[b] > rMaxZ) rMaxZ = binMaxZ[b];
        }
        const lc = leftCnt[b - 1];
        if (lc > 0 && rSum > 0) {
          const cost = lc * leftArea[b - 1] + rSum * aabbArea(rMinX, rMinY, rMinZ, rMaxX, rMaxY, rMaxZ);
          if (cost < bestCost) { bestCost = cost; bestSplit = b; }
        }
      }
      if (bestSplit > 0) {
        const splitPos = axisMin + (bestSplit * axisExtent) / SAH_BINS;
        let i = first; let j = first + count - 1;
        while (i <= j) {
          if (centroids[order[i] * 3 + axis] < splitPos) i += 1;
          else { const tmp = order[i]; order[i] = order[j]; order[j] = tmp; j -= 1; }
        }
        if (i > first && i < first + count) mid = i;
      }
    }
    const leftIdx = nodeCount; nodeCount += 2;
    nodeU32[nw + 3] = leftIdx >>> 0; nodeU32[nw + 7] = 0;
    stack.push(leftIdx + 1, mid, first + count - mid);
    stack.push(leftIdx, first, mid - first);
  }
  const transferables = [bvhNodesBuf, primOrderBuf, boundsBuf];
  return {
    value: {
      chunkKey, magic: BVH_MAGIC, version: 1, nodeByteStride: BVH_NODE_BYTES,
      primCount, nodeCount, bvhNodesBuf, primOrderBuf, returnedBoundsBuf: boundsBuf,
    },
    transferables,
  };
}
/**
 * P1-3B：语义地形块零拷贝生成核（纯未漂移逻辑坐标 -> Float32Array 高度图 + 归一化 RGBA8 4-Splat 严格 R+G+B+A===255）。
 */
export function runTerrainChunkKernel(payload = {}) {
  const chunkX = Math.trunc(Number(payload.chunkX) || 0);
  const chunkZ = Math.trunc(Number(payload.chunkZ) || 0);
  const chunkSizeMeters = Math.max(8, Number(payload.chunkSizeMeters) || 100);
  const gridRes = Math.max(5, Math.min(129, Math.trunc(Number(payload.gridRes) || 33)));
  const seed = Math.trunc(Number(payload.seed) || 20261214);
  const totalVerts = gridRes * gridRes;
  const heightOutBuf =
    payload.heightOutBuf instanceof ArrayBuffer && payload.heightOutBuf.byteLength >= totalVerts * 4
      ? payload.heightOutBuf : new ArrayBuffer(totalVerts * 4);
  const splatOutBuf =
    payload.splatOutBuf instanceof ArrayBuffer && payload.splatOutBuf.byteLength >= totalVerts * 4
      ? payload.splatOutBuf : new ArrayBuffer(totalVerts * 4);
  const heights = new Float32Array(heightOutBuf, 0, totalVerts);
  const splat = new Uint8Array(splatOutBuf, 0, totalVerts * 4);
  const step = chunkSizeMeters / (gridRes - 1);
  const baseX = chunkX * chunkSizeMeters;
  const baseZ = chunkZ * chunkSizeMeters;
  const phase = (seed & 1023) * 0.013;
  let minHeight = Infinity;
  let maxHeight = -Infinity;
  for (let gz = 0; gz < gridRes; gz += 1) {
    const wz = baseZ + gz * step;
    for (let gx = 0; gx < gridRes; gx += 1) {
      const wx = baseX + gx * step;
      const h =
        Math.sin(wx * 0.045 + phase) * Math.cos(wz * 0.038 - phase) * 3.2 +
        Math.sin((wx + wz) * 0.11 + phase * 2) * 0.85 +
        Math.cos((wx - wz) * 0.23) * 0.24;
      const idx = gz * gridRes + gx;
      heights[idx] = h;
      if (h < minHeight) minHeight = h;
      if (h > maxHeight) maxHeight = h;
      // 4-Splat 语义权重严格归一化至 R+G+B+A === 255（R=碎石/岩, G=荒草, B=泥沙/低洼, A=道路带）
      const roadDist = Math.abs(Math.sin(wx * 0.025) * 18 - wz * 0.15);
      const wRoad = roadDist < 2.4 ? (1 - roadDist / 2.4) * 0.85 : 0;
      const wRock = clamp01((h - 1.2) * 0.35);
      const wMud = clamp01((-h - 0.5) * 0.45);
      const wGrass = Math.max(0.05, 1.0 - wRoad - wRock - wMud);
      const sum = wRock + wGrass + wMud + wRoad;
      const r = Math.round((wRock / sum) * 255);
      const g = Math.round((wGrass / sum) * 255);
      const b = Math.round((wMud / sum) * 255);
      const a = Math.max(0, 255 - r - g - b);
      const o4 = idx * 4;
      splat[o4] = r; splat[o4 + 1] = g; splat[o4 + 2] = b; splat[o4 + 3] = a;
    }
  }
  return {
    value: { chunkX, chunkZ, gridRes, chunkSizeMeters, minHeight, maxHeight, heightOutBuf, splatOutBuf },
    transferables: [heightOutBuf, splatOutBuf],
  };
}
// P1-3C：与 ProceduralSkyMathAndNoise.js 数值 100% 同源的 3D 周期 Perlin-Worley 云噪声（64³ = 1 MiB <= 4 MiB）
function hash3Periodic(ix, iy, iz, period) {
  const wx = ((ix % period) + period) % period;
  const wy = ((iy % period) + period) % period;
  const wz = ((iz % period) + period) % period;
  let n = Math.imul(wx, 374761393) + Math.imul(wy, 668265263) + Math.imul(wz, 2147483647);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}
function periodicValueNoise3D(x, y, z, period) {
  const fx = Math.floor(x); const fy = Math.floor(y); const fz = Math.floor(z);
  const tx = x - fx; const ty = y - fy; const tz = z - fz;
  const ux = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
  const uy = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
  const uz = tz * tz * tz * (tz * (tz * 6 - 15) + 10);
  const x00 = hash3Periodic(fx, fy, fz, period) + (hash3Periodic(fx + 1, fy, fz, period) - hash3Periodic(fx, fy, fz, period)) * ux;
  const x10 = hash3Periodic(fx, fy + 1, fz, period) + (hash3Periodic(fx + 1, fy + 1, fz, period) - hash3Periodic(fx, fy + 1, fz, period)) * ux;
  const x01 = hash3Periodic(fx, fy, fz + 1, period) + (hash3Periodic(fx + 1, fy, fz + 1, period) - hash3Periodic(fx, fy, fz + 1, period)) * ux;
  const x11 = hash3Periodic(fx, fy + 1, fz + 1, period) + (hash3Periodic(fx + 1, fy + 1, fz + 1, period) - hash3Periodic(fx, fy + 1, fz + 1, period)) * ux;
  const y0 = x00 + (x10 - x00) * uy;
  const y1 = x01 + (x11 - x01) * uy;
  return y0 + (y1 - y0) * uz;
}
function periodicWorley3D(x, y, z, cells) {
  const gx = Math.floor(x); const gy = Math.floor(y); const gz = Math.floor(z);
  let minDistSq = 9.0;
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const cx = gx + dx; const cy = gy + dy; const cz = gz + dz;
        const px = cx + hash3Periodic(cx, cy, cz, cells) - x;
        const py = cy + hash3Periodic(cx + 17, cy + 31, cz + 7, cells) - y;
        const pz = cz + hash3Periodic(cx + 53, cy + 11, cz + 41, cells) - z;
        const d2 = px * px + py * py + pz * pz;
        if (d2 < minDistSq) minDistSq = d2;
      }
    }
  }
  const u = clamp01(1.0 - Math.sqrt(minDistSq));
  return u * u * (3 - 2 * u);
}
export function runCloudNoise64Kernel(payload = {}) {
  const size = Number(payload.resolution) === 32 ? 32 : 64;
  const byteLength = size * size * size * 4;
  const noiseOutBuf =
    payload.noiseOutBuf instanceof ArrayBuffer && payload.noiseOutBuf.byteLength >= byteLength
      ? payload.noiseOutBuf : new ArrayBuffer(byteLength);
  const data = new Uint8Array(noiseOutBuf, 0, byteLength);
  const invSize = 1.0 / size;
  let off = 0;

  for (let z = 0; z < size; z += 1) {
    const fz = z * invSize;
    for (let y = 0; y < size; y += 1) {
      const fy = y * invSize;
      for (let x = 0; x < size; x += 1) {
        const fx = x * invSize;
        const pLow = periodicValueNoise3D(fx * 4, fy * 4, fz * 4, 4);
        const pMid = periodicValueNoise3D(fx * 8, fy * 8, fz * 8, 8);
        const pHigh = periodicValueNoise3D(fx * 16, fy * 16, fz * 16, 16);
        const fbm = 0.52 * pLow + 0.32 * pMid + 0.16 * pHigh;
        const wLow = periodicWorley3D(fx * 4, fy * 4, fz * 4, 4);
        const wHigh = periodicWorley3D(fx * 8, fy * 8, fz * 8, 8);
        const baseCloud = clamp01(0.42 * wLow + 0.58 * fbm);
        const detailMid = clamp01(0.45 * wHigh + 0.35 * pMid + 0.20 * pHigh);
        const detailFine = clamp01(0.55 * periodicValueNoise3D(fx * 12, fy * 12, fz * 12, 12) + 0.45 * pHigh);
        data[off] = Math.round((1.0 - baseCloud) * 255);
        data[off + 1] = Math.round(detailMid * 255);
        data[off + 2] = Math.round(detailFine * 255);
        data[off + 3] = Math.round(baseCloud * 255);
        off += 4;
      }
    }
  }

  return {
    value: { resolution: size, byteLength, format: 'RGBA8', noiseOutBuf },
    transferables: [noiseOutBuf],
  };
}

/**
 * P1-4：WebGL2 千体同屏软件视锥 + 128×64 深度缓冲保守遮挡剔除零拷贝核。
 * 输入 instanceBoundsBuf (Float32Array[4*n]: cx,cy,cz,radius) + frustumPlanes[24] + 可选 occluderDepthBuf(128×64) -> visibilityOutBuf (Uint32Array bitset)。
 */
export function runSoftwareOcclusionCullKernel(payload = {}) {
  const boundsBuf = payload.instanceBoundsBuf instanceof ArrayBuffer ? payload.instanceBoundsBuf : null;
  const instanceCount = Math.max(0, Math.trunc(Number(payload.instanceCount ?? (boundsBuf ? Math.floor(boundsBuf.byteLength / 16) : 0)) || 0));
  const wordCount = Math.max(1, Math.ceil(instanceCount / 32));
  const visibilityOutBuf =
    payload.visibilityOutBuf instanceof ArrayBuffer && payload.visibilityOutBuf.byteLength >= wordCount * 4
      ? payload.visibilityOutBuf : new ArrayBuffer(wordCount * 4);
  const visWords = new Uint32Array(visibilityOutBuf, 0, wordCount);
  visWords.fill(0);

  const depthBuf = payload.occluderDepthBuf instanceof ArrayBuffer ? payload.occluderDepthBuf : null;
  const depthW = Math.max(1, Math.trunc(Number(payload.depthWidth) || 128));
  const depthH = Math.max(1, Math.trunc(Number(payload.depthHeight) || 64));
  const depth = depthBuf && depthBuf.byteLength >= depthW * depthH * 4 ? new Float32Array(depthBuf, 0, depthW * depthH) : null;
  const planes = payload.frustumPlanes || null;
  const vp = payload.viewProjMatrix || null;
  const depthBias = Number.isFinite(Number(payload.depthBias)) ? Number(payload.depthBias) : 0.004;

  let visibleCount = 0;
  let frustumCulledCount = 0;
  let occlusionCulledCount = 0;

  if (boundsBuf && instanceCount > 0) {
    const spheres = new Float32Array(boundsBuf, 0, instanceCount * 4);
    for (let i = 0; i < instanceCount; i += 1) {
      const o4 = i * 4;
      const cx = spheres[o4]; const cy = spheres[o4 + 1]; const cz = spheres[o4 + 2];
      const rad = Math.max(0.01, spheres[o4 + 3]);

      // Stage 1: 6 平面视锥粗剔除
      let inside = true;
      if (planes && planes.length >= 24) {
        for (let p = 0; p < 24; p += 4) {
          if (planes[p] * cx + planes[p + 1] * cy + planes[p + 2] * cz + planes[p + 3] < -rad) {
            inside = false;
            break;
          }
        }
      }
      if (!inside) { frustumCulledCount += 1; continue; }

      // Stage 2: 128×64 软件深度缓冲保守遮挡剔除（仅当提供 viewProjMatrix 与 occluderDepthBuf）
      if (depth && vp && vp.length >= 16) {
        const clipX = vp[0] * cx + vp[4] * cy + vp[8] * cz + vp[12];
        const clipY = vp[1] * cx + vp[5] * cy + vp[9] * cz + vp[13];
        const clipZ = vp[2] * cx + vp[6] * cy + vp[10] * cz + vp[14];
        const clipW = vp[3] * cx + vp[7] * cy + vp[11] * cz + vp[15];
        if (clipW > rad + 0.05) {
          const invW = 1 / clipW;
          const ndcX = clipX * invW;
          const ndcY = clipY * invW;
          const ndcZ = (clipZ - rad * 0.5) * invW * 0.5 + 0.5; // 前沿保守最近深度 [0..1]
          const sx = Math.max(0, Math.min(depthW - 1, Math.floor((ndcX * 0.5 + 0.5) * depthW)));
          const sy = Math.max(0, Math.min(depthH - 1, Math.floor((ndcY * 0.5 + 0.5) * depthH)));
          const radPx = Math.max(0, Math.min(4, Math.ceil((rad * invW) * depthW * 0.25)));
          let maxOccZ = 0;
          const x0 = Math.max(0, sx - radPx); const x1 = Math.min(depthW - 1, sx + radPx);
          const y0 = Math.max(0, sy - radPx); const y1 = Math.min(depthH - 1, sy + radPx);
          for (let py = y0; py <= y1; py += 1) {
            const row = py * depthW;
            for (let px = x0; px <= x1; px += 1) {
              const d = depth[row + px];
              if (d > maxOccZ) maxOccZ = d;
            }
          }
          if (ndcZ > maxOccZ + depthBias) {
            occlusionCulledCount += 1;
            continue;
          }
        }
      }

      visWords[i >>> 5] |= (1 << (i & 31)) >>> 0;
      visibleCount += 1;
    }
  }

  const transferables = [visibilityOutBuf];
  if (boundsBuf && boundsBuf !== visibilityOutBuf) transferables.push(boundsBuf);
  if (depthBuf && depthBuf !== visibilityOutBuf && depthBuf !== boundsBuf) transferables.push(depthBuf);

  return {
    value: {
      instanceCount, visibleCount, frustumCulledCount, occlusionCulledCount,
      originShiftEpoch: Number(payload.originShiftEpoch ?? 0),
      generationId: Number(payload.generationId ?? 0),
      visibilityOutBuf, returnedBoundsBuf: boundsBuf, returnedDepthBuf: depthBuf,
    },
    transferables,
  };
}

export const SPATIAL_AND_CULLING_KERNELS = Object.freeze({
  p1_bvh_build: runSahBvhBuildKernel,
  p1_terrain_chunk: runTerrainChunkKernel,
  p1_cloud_noise_64: runCloudNoise64Kernel,
  p1_software_cull: runSoftwareOcclusionCullKernel,
});
