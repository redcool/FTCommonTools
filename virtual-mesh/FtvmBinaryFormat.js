// FtvmBinaryFormat.js — VirtualMesh .ftvm 虚拟几何二进制页容器编解码器（FTCommonTools v0.1.9.0 · <=350L）。
// 严格对齐 Rust 1.95 ft-virtual-mesh-baker 输出字节布局（小端、16B GPU 对齐，向后兼容旧 FTVG 魔数）：
//   [0..64)      Header (64B)
//   [64..)       PageTable (pageCount × 24B) — 专供 HTTP/2 Range 按需流式页拉取
//   [meta..)     ClusterMeta (clusterCount × 64B) — 直传 WebGPU Storage Buffer
//   [pages..)    Streaming Pages — 16-bit 局部量化顶点 + Oct8 法线 + u8 局部索引（约 8B/vert + 3B/tri）

export const FTVM_MAGIC = 'FTVM';
export const FTVG_MAGIC = FTVM_MAGIC;
export const FTVM_VERSION = 1;
export const FTVG_VERSION = FTVM_VERSION;
export const FTVM_HEADER_BYTES = 64;
export const FTVG_HEADER_BYTES = 64;
export const FTVM_PAGE_ENTRY_BYTES = 24;
export const FTVG_PAGE_ENTRY_BYTES = 24;
export const FTVM_CLUSTER_META_BYTES = 64;
export const FTVG_CLUSTER_META_BYTES = 64;

/** 解码 Octahedral 2×i8 压缩法线为单位三维向量。 */
export function decodeOctNormalI8(qx, qy, out3, offset = 0) {
  let x = Math.max(-1, Math.min(1, qx / 127));
  let y = Math.max(-1, Math.min(1, qy / 127));
  const z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) {
    const ox = (1 - Math.abs(y)) * (x >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(x)) * (y >= 0 ? 1 : -1);
    x = ox;
    y = oy;
  }
  const invLen = 1 / (Math.hypot(x, y, z) || 1);
  out3[offset] = x * invLen;
  out3[offset + 1] = y * invLen;
  out3[offset + 2] = z * invLen;
}

function encodeOctNormalI8(nx, ny, nz) {
  const s = Math.abs(nx) + Math.abs(ny) + Math.abs(nz);
  let ox = s > 1e-6 ? nx / s : 0;
  let oy = s > 1e-6 ? ny / s : 1;
  if (nz < 0) {
    const tx = (1 - Math.abs(oy)) * (ox >= 0 ? 1 : -1);
    const ty = (1 - Math.abs(ox)) * (oy >= 0 ? 1 : -1);
    ox = tx;
    oy = ty;
  }
  return [
    Math.max(-127, Math.min(127, Math.round(ox * 127))) & 0xff,
    Math.max(-127, Math.min(127, Math.round(oy * 127))) & 0xff,
  ];
}

function toUint8View(buf) {
  if (buf instanceof Uint8Array) return buf;
  if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
  if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  throw new Error('Expected ArrayBuffer or TypedArray for .ftvg binary');
}

/** 解析 .ftvg 二进制头、页表与 16B 对齐簇元数据（支持仅加载头部前缀用于 HTTP/2 Range 按需流式拉页）。 */
export function parseFtvgHeaderAndTables(buffer) {
  const bytes = toUint8View(buffer);
  if (bytes.byteLength < FTVG_HEADER_BYTES) {
    throw new Error(`Invalid .ftvg buffer: too short (${bytes.byteLength}B)`);
  }
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== FTVM_MAGIC && magic !== 'FTVG') {
    throw new Error(`Invalid .ftvm magic "${magic}", expected "${FTVM_MAGIC}"`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint32(4, true);
  if (version !== FTVG_VERSION) {
    throw new Error(`Unsupported .ftvg version ${version}`);
  }

  const header = {
    version,
    clusterCount: dv.getUint32(8, true),
    groupCount: dv.getUint32(12, true),
    pageCount: dv.getUint32(16, true),
    maxLodLevel: dv.getUint32(20, true),
    totalLod0Tris: dv.getUint32(24, true),
    pageBudgetBytes: dv.getUint32(28, true),
    rootSphere: [
      dv.getFloat32(32, true),
      dv.getFloat32(36, true),
      dv.getFloat32(40, true),
      dv.getFloat32(44, true),
    ],
    pageTableOffset: dv.getUint32(48, true),
    clusterMetaOffset: dv.getUint32(52, true),
    pagesDataOffset: dv.getUint32(56, true),
  };

  if (bytes.byteLength < header.pagesDataOffset) {
    throw new Error(`Incomplete .ftvg metadata prefix (${bytes.byteLength} < ${header.pagesDataOffset})`);
  }

  const pageTable = new Array(header.pageCount);
  for (let i = 0; i < header.pageCount; i += 1) {
    const o = header.pageTableOffset + i * FTVG_PAGE_ENTRY_BYTES;
    pageTable[i] = {
      pageId: i,
      byteOffset: dv.getUint32(o, true),
      byteLength: dv.getUint32(o + 4, true),
      clusterStart: dv.getUint32(o + 8, true),
      clusterCount: dv.getUint32(o + 12, true),
      lodMin: dv.getUint32(o + 16, true),
      lodMax: dv.getUint32(o + 20, true),
    };
  }

  // 复制为 16B 对齐独立缓冲，可直接无拷贝上传至 WebGPU Storage Buffer
  const metaByteLen = header.clusterCount * FTVG_CLUSTER_META_BYTES;
  const metaBuf = new ArrayBuffer(metaByteLen);
  new Uint8Array(metaBuf).set(bytes.subarray(header.clusterMetaOffset, header.clusterMetaOffset + metaByteLen));
  const clusterMetaF32 = new Float32Array(metaBuf);
  const clusterMetaU32 = new Uint32Array(metaBuf);

  return {
    header,
    pageTable,
    clusterMetaF32,
    clusterMetaU32,
    clusterMetaBuffer: metaBuf,
    hasInlinePages: bytes.byteLength >= header.pagesDataOffset + (pageTable.length > 0
      ? (pageTable[pageTable.length - 1].byteOffset + pageTable[pageTable.length - 1].byteLength - header.pagesDataOffset)
      : 0),
  };
}

/** 从流式页字节块内解码单个量化簇（16-bit 位置 + Oct8 法线 + u8 局部索引）。 */
export function decodeClusterFromPageBytes(pageBytes, offsetInPage, vertCount, triCount) {
  const bytes = toUint8View(pageBytes);
  const dv = new DataView(bytes.buffer, bytes.byteOffset + offsetInPage, bytes.byteLength - offsetInPage);
  const minX = dv.getFloat32(0, true), minY = dv.getFloat32(4, true), minZ = dv.getFloat32(8, true);
  const extX = dv.getFloat32(12, true), extY = dv.getFloat32(16, true), extZ = dv.getFloat32(20, true);

  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const inv65535 = 1 / 65535;
  let cursor = 24;
  for (let i = 0; i < vertCount; i += 1) {
    const qx = dv.getUint16(cursor, true);
    const qy = dv.getUint16(cursor + 2, true);
    const qz = dv.getUint16(cursor + 4, true);
    const nx = dv.getInt8(cursor + 6);
    const ny = dv.getInt8(cursor + 7);
    cursor += 8;
    const o3 = i * 3;
    positions[o3] = minX + qx * inv65535 * extX;
    positions[o3 + 1] = minY + qy * inv65535 * extY;
    positions[o3 + 2] = minZ + qz * inv65535 * extZ;
    decodeOctNormalI8(nx, ny, normals, o3);
  }

  const idxCount = triCount * 3;
  const indices = new Uint16Array(idxCount);
  const idxBase = bytes.byteOffset + offsetInPage + cursor;
  const rawIdx = new Uint8Array(bytes.buffer, idxBase, idxCount);
  for (let k = 0; k < idxCount; k += 1) indices[k] = rawIdx[k];

  return {
    positions,
    normals,
    indices,
    aabbMin: [minX, minY, minZ],
    aabbExtent: [extX, extY, extZ],
  };
}

/**
 * 纯 JS 内存级多档 Cluster DAG .ftvg 生成器（严格遵守同一 .ftvg 二进制格式；用于无资产回退/单测与实时程序几何）。
 * 接收多档同源网格数组 `lodMeshes = [{ positions, indices, error }]`（从最细 LOD0 到最粗根 LOD）。
 */
export function encodeMultiLodMeshesToFtvg({ lodMeshes = [], pageBudgetBytes = 65536, maxTrisPerCluster = 128 } = {}) {
  if (!lodMeshes.length) throw new Error('lodMeshes must be non-empty');
  const maxVerts = 64;
  const allClusters = [];
  let rootMin = [Infinity, Infinity, Infinity];
  let rootMax = [-Infinity, -Infinity, -Infinity];
  const lod0Pos = lodMeshes[0].positions;
  for (let i = 0; i < lod0Pos.length; i += 3) {
    if (lod0Pos[i] < rootMin[0]) rootMin[0] = lod0Pos[i];
    if (lod0Pos[i + 1] < rootMin[1]) rootMin[1] = lod0Pos[i + 1];
    if (lod0Pos[i + 2] < rootMin[2]) rootMin[2] = lod0Pos[i + 2];
    if (lod0Pos[i] > rootMax[0]) rootMax[0] = lod0Pos[i];
    if (lod0Pos[i + 1] > rootMax[1]) rootMax[1] = lod0Pos[i + 1];
    if (lod0Pos[i + 2] > rootMax[2]) rootMax[2] = lod0Pos[i + 2];
  }
  const rc = [(rootMin[0] + rootMax[0]) * 0.5, (rootMin[1] + rootMax[1]) * 0.5, (rootMin[2] + rootMax[2]) * 0.5];
  const rootR = Math.max(1e-4, Math.hypot(rootMax[0] - rc[0], rootMax[1] - rc[1], rootMax[2] - rc[2]));

  for (let lod = 0; lod < lodMeshes.length; lod += 1) {
    const { positions, indices } = lodMeshes[lod];
    const selfErr = lod === 0 ? 0 : (lodMeshes[lod].error ?? rootR * 0.004 * (2.2 ** lod));
    const parentErr = lod === lodMeshes.length - 1 ? 1e30 : (lodMeshes[lod + 1].error ?? rootR * 0.004 * (2.2 ** (lod + 1)));
    const tCount = Math.floor(indices.length / 3);
    let curMap = new Map(), curPos = [], curIdx = [];

    const flush = () => {
      if (!curIdx.length) return;
      const vCnt = curPos.length / 3;
      const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < curPos.length; i += 3) {
        if (curPos[i] < mn[0]) mn[0] = curPos[i]; if (curPos[i] > mx[0]) mx[0] = curPos[i];
        if (curPos[i + 1] < mn[1]) mn[1] = curPos[i + 1]; if (curPos[i + 1] > mx[1]) mx[1] = curPos[i + 1];
        if (curPos[i + 2] < mn[2]) mn[2] = curPos[i + 2]; if (curPos[i + 2] > mx[2]) mx[2] = curPos[i + 2];
      }
      const cx = (mn[0] + mx[0]) * 0.5, cy = (mn[1] + mx[1]) * 0.5, cz = (mn[2] + mx[2]) * 0.5;
      let r2 = 0;
      const norms = new Float32Array(vCnt * 3);
      for (let i = 0; i < curPos.length; i += 3) {
        const d2 = (curPos[i] - cx) ** 2 + (curPos[i + 1] - cy) ** 2 + (curPos[i + 2] - cz) ** 2;
        if (d2 > r2) r2 = d2;
      }
      let ax = 0, ay = 0, az = 0;
      for (let k = 0; k < curIdx.length; k += 3) {
        const a = curIdx[k] * 3, b = curIdx[k + 1] * 3, c = curIdx[k + 2] * 3;
        const e1x = curPos[b] - curPos[a], e1y = curPos[b + 1] - curPos[a + 1], e1z = curPos[b + 2] - curPos[a + 2];
        const e2x = curPos[c] - curPos[a], e2y = curPos[c + 1] - curPos[a + 1], e2z = curPos[c + 2] - curPos[a + 2];
        const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
        norms[a] += nx; norms[a + 1] += ny; norms[a + 2] += nz;
        norms[b] += nx; norms[b + 1] += ny; norms[b + 2] += nz;
        norms[c] += nx; norms[c + 1] += ny; norms[c + 2] += nz;
        ax += nx; ay += ny; az += nz;
      }
      for (let i = 0; i < norms.length; i += 3) {
        const l = Math.hypot(norms[i], norms[i + 1], norms[i + 2]) || 1;
        norms[i] /= l; norms[i + 1] /= l; norms[i + 2] /= l;
      }
      const al = Math.hypot(ax, ay, az) || 1;
      allClusters.push({
        lod, groupId: lod + 1, selfErr, parentErr,
        aabbMin: mn, aabbMax: mx,
        sphere: [cx, cy, cz, Math.max(1e-4, Math.sqrt(r2))],
        cone: [ax / al, ay / al, az / al, lod >= lodMeshes.length - 1 ? 1.0 : 0.72],
        positions: curPos, normals: norms, indices: curIdx,
      });
      curMap = new Map(); curPos = []; curIdx = [];
    };

    for (let t = 0; t < tCount; t += 1) {
      const g0 = indices[t * 3], g1 = indices[t * 3 + 1], g2 = indices[t * 3 + 2];
      let nv = 0;
      if (!curMap.has(g0)) nv += 1;
      if (!curMap.has(g1) && g1 !== g0) nv += 1;
      if (!curMap.has(g2) && g2 !== g0 && g2 !== g1) nv += 1;
      if (curIdx.length / 3 >= maxTrisPerCluster || curPos.length / 3 + nv > maxVerts) flush();
      for (const vi of [g0, g1, g2]) {
        let li = curMap.get(vi);
        if (li === undefined) {
          li = curPos.length / 3;
          curMap.set(vi, li);
          curPos.push(positions[vi * 3], positions[vi * 3 + 1], positions[vi * 3 + 2]);
        }
        curIdx.push(li);
      }
    }
    flush();
  }

  // 粗到细排序（确保 Page 0 永远装根 LOD 簇）
  allClusters.sort((a, b) => b.lod - a.lod);
  const budget = Math.max(4096, pageBudgetBytes);
  const pages = [];
  const placements = [];
  let curChunks = [], curLen = 0, curStart = 0, curCount = 0, lodMin = 999, lodMax = 0;

  for (let ci = 0; ci < allClusters.length; ci += 1) {
    const c = allClusters[ci];
    const vCnt = c.positions.length / 3;
    const idxPad = (c.indices.length + 3) & ~3;
    const buf = new ArrayBuffer(24 + vCnt * 8 + idxPad);
    const dv = new DataView(buf);
    const u8 = new Uint8Array(buf);
    const ex = Math.max(1e-5, c.aabbMax[0] - c.aabbMin[0]);
    const ey = Math.max(1e-5, c.aabbMax[1] - c.aabbMin[1]);
    const ez = Math.max(1e-5, c.aabbMax[2] - c.aabbMin[2]);
    dv.setFloat32(0, c.aabbMin[0], true); dv.setFloat32(4, c.aabbMin[1], true); dv.setFloat32(8, c.aabbMin[2], true);
    dv.setFloat32(12, ex, true); dv.setFloat32(16, ey, true); dv.setFloat32(20, ez, true);
    let o = 24;
    for (let i = 0; i < vCnt; i += 1) {
      dv.setUint16(o, Math.round(Math.max(0, Math.min(1, (c.positions[i * 3] - c.aabbMin[0]) / ex)) * 65535), true);
      dv.setUint16(o + 2, Math.round(Math.max(0, Math.min(1, (c.positions[i * 3 + 1] - c.aabbMin[1]) / ey)) * 65535), true);
      dv.setUint16(o + 4, Math.round(Math.max(0, Math.min(1, (c.positions[i * 3 + 2] - c.aabbMin[2]) / ez)) * 65535), true);
      const oct = encodeOctNormalI8(c.normals[i * 3], c.normals[i * 3 + 1], c.normals[i * 3 + 2]);
      u8[o + 6] = oct[0]; u8[o + 7] = oct[1];
      o += 8;
    }
    for (let k = 0; k < c.indices.length; k += 1) u8[o + k] = c.indices[k];

    if (curCount > 0 && curLen + u8.byteLength > budget) {
      pages.push({ chunks: curChunks, byteLength: curLen, clusterStart: curStart, clusterCount: curCount, lodMin, lodMax });
      curChunks = []; curLen = 0; curStart = ci; curCount = 0; lodMin = 999; lodMax = 0;
    }
    placements.push({ pageId: pages.length, offsetInPage: curLen });
    curChunks.push(u8); curLen += u8.byteLength; curCount += 1;
    if (c.lod < lodMin) lodMin = c.lod; if (c.lod > lodMax) lodMax = c.lod;
  }
  if (curCount > 0) pages.push({ chunks: curChunks, byteLength: curLen, clusterStart: curStart, clusterCount: curCount, lodMin, lodMax });

  const pageTableOffset = FTVG_HEADER_BYTES;
  const clusterMetaOffset = (pageTableOffset + pages.length * FTVG_PAGE_ENTRY_BYTES + 15) & ~15;
  const pagesDataOffset = (clusterMetaOffset + allClusters.length * FTVG_CLUSTER_META_BYTES + 15) & ~15;
  const totalBytes = pagesDataOffset + pages.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  out[0] = 70; out[1] = 84; out[2] = 86; out[3] = 77; // FTVM
  dv.setUint32(4, FTVG_VERSION, true);
  dv.setUint32(8, allClusters.length, true);
  dv.setUint32(12, lodMeshes.length, true);
  dv.setUint32(16, pages.length, true);
  dv.setUint32(20, lodMeshes.length - 1, true);
  dv.setUint32(24, Math.floor(lodMeshes[0].indices.length / 3), true);
  dv.setUint32(28, budget, true);
  dv.setFloat32(32, rc[0], true); dv.setFloat32(36, rc[1], true); dv.setFloat32(40, rc[2], true); dv.setFloat32(44, rootR, true);
  dv.setUint32(48, pageTableOffset, true); dv.setUint32(52, clusterMetaOffset, true); dv.setUint32(56, pagesDataOffset, true);

  let runOff = pagesDataOffset;
  for (let i = 0; i < pages.length; i += 1) {
    const p = pages[i], o = pageTableOffset + i * FTVG_PAGE_ENTRY_BYTES;
    dv.setUint32(o, runOff, true); dv.setUint32(o + 4, p.byteLength, true);
    dv.setUint32(o + 8, p.clusterStart, true); dv.setUint32(o + 12, p.clusterCount, true);
    dv.setUint32(o + 16, p.lodMin, true); dv.setUint32(o + 20, p.lodMax, true);
    let po = runOff;
    for (const ch of p.chunks) { out.set(ch, po); po += ch.byteLength; }
    runOff += p.byteLength;
  }
  for (let i = 0; i < allClusters.length; i += 1) {
    const c = allClusters[i], pl = placements[i], o = clusterMetaOffset + i * FTVG_CLUSTER_META_BYTES;
    dv.setFloat32(o, c.sphere[0], true); dv.setFloat32(o + 4, c.sphere[1], true); dv.setFloat32(o + 8, c.sphere[2], true); dv.setFloat32(o + 12, c.sphere[3], true);
    dv.setFloat32(o + 16, c.cone[0], true); dv.setFloat32(o + 20, c.cone[1], true); dv.setFloat32(o + 24, c.cone[2], true); dv.setFloat32(o + 28, c.cone[3], true);
    dv.setFloat32(o + 32, c.selfErr, true); dv.setFloat32(o + 36, c.parentErr, true); dv.setFloat32(o + 40, c.lod, true); dv.setFloat32(o + 44, c.groupId, true);
    dv.setUint32(o + 48, pl.pageId, true); dv.setUint32(o + 52, pl.offsetInPage, true);
    dv.setUint32(o + 56, c.positions.length / 3, true); dv.setUint32(o + 60, c.indices.length / 3, true);
  }
  return out;
}
