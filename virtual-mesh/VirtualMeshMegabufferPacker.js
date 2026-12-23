// VirtualMeshMegabufferPacker.js — VirtualMesh GPU Megabuffer 打包器 + FT_PBR 默认废土材质表 + SH9 昼光预设 + 零 GC 矩阵求逆（FTCommonTools v0.2.2.0 · <=170L）。
// 零 WebGPU/Three.js/DOM 静态依赖，专职把多份 .ftvm v2 资产压缩打包成统一 Megabuffer 与 32B VmMeshMeta（含 rootSphere）。

import {
  parseFtvgHeaderAndTables,
  decodeClusterFromPageBytes,
  FTVM_CLUSTER_META_BYTES,
  FTVM_CLUSTER_META_STRIDE,
} from './FtvmBinaryFormat.js';

/** 8 套高对比度真实世界 FT_PBR 材质（金属/原木/石材/高光塑料/发光陶瓷/沙地/古铜/锈铁，64B/条）。 */
export const DEFAULT_FT_PBR_MATERIALS = [
  { albedo: [0.84, 0.86, 0.90], roughness: 0.20, metallic: 0.95, ao: 0.92, emissive: [0, 0, 0], emissiveStr: 0, pattern: 1, detailScale: 0.55, dust: 0.04 }, // 0 抛光拉丝钢金属
  { albedo: [0.62, 0.40, 0.22], roughness: 0.62, metallic: 0.00, ao: 0.88, emissive: [0, 0, 0], emissiveStr: 0, pattern: 0, detailScale: 0.50, dust: 0.08 }, // 1 暖棕原木板材
  { albedo: [0.58, 0.55, 0.50], roughness: 0.88, metallic: 0.00, ao: 0.86, emissive: [0, 0, 0], emissiveStr: 0, pattern: 2, detailScale: 0.52, dust: 0.16 }, // 2 粗凿花岗岩石材
  { albedo: [0.92, 0.36, 0.12], roughness: 0.16, metallic: 0.00, ao: 0.94, emissive: [0, 0, 0], emissiveStr: 0, pattern: 0, detailScale: 0.45, dust: 0.02 }, // 3 高光工程涂漆塑料
  { albedo: [0.18, 0.22, 0.28], roughness: 0.26, metallic: 0.35, ao: 0.78, emissive: [0.18, 0.88, 1.0], emissiveStr: 2.6, pattern: 4, detailScale: 0.65, dust: 0.03 }, // 4 科幻发光陶瓷
  { albedo: [0.68, 0.56, 0.40], roughness: 0.93, metallic: 0.00, ao: 0.72, emissive: [0, 0, 0], emissiveStr: 0, pattern: 0, detailScale: 0.18, dust: 0.32 }, // 5 荒漠沙砾地形
  { albedo: [0.86, 0.68, 0.38], roughness: 0.28, metallic: 0.90, ao: 0.88, emissive: [0, 0, 0], emissiveStr: 0, pattern: 1, detailScale: 0.48, dust: 0.06 }, // 6 古铜/黄铜金属
  { albedo: [0.46, 0.28, 0.18], roughness: 0.54, metallic: 0.72, ao: 0.90, emissive: [0, 0, 0], emissiveStr: 0, pattern: 1, detailScale: 0.52, dust: 0.14 }, // 7 锈蚀重工铁甲
];

/** 默认晴朗废土白天 SH9 球谐漫射环境探针（9 × vec4<f32>，杜绝死黑阴影，与 FTEngine ShAmbientProbe 同源）。 */
export const DEFAULT_DAYLIGHT_SH9 = new Float32Array([
  0.72, 0.66, 0.60, 0,   0.18, 0.24, 0.32, 0,   0.06, 0.05, 0.04, 0,
  0.09, 0.07, 0.05, 0,   0.04, 0.03, 0.02, 0,   0.02, 0.03, 0.04, 0,
  0.03, 0.04, 0.06, 0,   0.05, 0.04, 0.03, 0,   0.02, 0.02, 0.01, 0,
]);

export function packMaterialsToFloat32(list) {
  const src = Array.isArray(list) && list.length > 0 ? list : DEFAULT_FT_PBR_MATERIALS;
  const out = new Float32Array(src.length * 16);
  for (let i = 0; i < src.length; i += 1) {
    const m = src[i] || DEFAULT_FT_PBR_MATERIALS[0], o = i * 16;
    const alb = m.albedo || [0.58, 0.55, 0.50], em = m.emissive || [0, 0, 0];
    out[o] = alb[0]; out[o + 1] = alb[1]; out[o + 2] = alb[2]; out[o + 3] = m.roughness ?? 0.75;
    out[o + 4] = m.metallic ?? 0.05; out[o + 5] = m.ao ?? 0.85; out[o + 6] = m.emissiveStr ?? 0; out[o + 7] = m.pattern ?? 0;
    out[o + 8] = em[0]; out[o + 9] = em[1]; out[o + 10] = em[2]; out[o + 11] = m.detailScale ?? 0.35;
    out[o + 12] = m.rimFactor ?? 0.15; out[o + 13] = m.dust ?? 0.22; out[o + 14] = 0; out[o + 15] = 0;
  }
  return out;
}

export function invertMat4Into(m, out) {
  const n11 = m[0], n21 = m[1], n31 = m[2], n41 = m[3], n12 = m[4], n22 = m[5], n32 = m[6], n42 = m[7];
  const n13 = m[8], n23 = m[9], n33 = m[10], n43 = m[11], n14 = m[12], n24 = m[13], n34 = m[14], n44 = m[15];
  const t11 = n23 * n34 * n42 - n24 * n33 * n42 + n24 * n32 * n43 - n22 * n34 * n43 - n23 * n32 * n44 + n22 * n33 * n44;
  const t12 = n14 * n33 * n42 - n13 * n34 * n42 - n14 * n32 * n43 + n12 * n34 * n43 + n13 * n32 * n44 - n12 * n33 * n44;
  const t13 = n13 * n24 * n42 - n14 * n23 * n42 + n14 * n22 * n43 - n12 * n24 * n43 - n13 * n22 * n44 + n12 * n23 * n44;
  const t14 = n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33 + n13 * n22 * n34 - n12 * n23 * n34;
  const det = n11 * t11 + n21 * t12 + n31 * t13 + n41 * t14;
  if (Math.abs(det) < 1e-12) { out.fill(0); out[0] = out[5] = out[10] = out[15] = 1; return out; }
  const inv = 1 / det;
  out[0] = t11 * inv; out[1] = (n24 * n33 * n41 - n23 * n34 * n41 - n24 * n31 * n43 + n21 * n34 * n43 + n23 * n31 * n44 - n21 * n33 * n44) * inv;
  out[2] = (n22 * n34 * n41 - n24 * n32 * n41 + n24 * n31 * n42 - n21 * n34 * n42 - n22 * n31 * n44 + n21 * n32 * n44) * inv;
  out[3] = (n23 * n32 * n41 - n22 * n33 * n41 - n23 * n31 * n42 + n21 * n33 * n42 + n22 * n31 * n43 - n21 * n32 * n43) * inv;
  out[4] = t12 * inv; out[5] = (n13 * n34 * n41 - n14 * n33 * n41 + n14 * n31 * n43 - n11 * n34 * n43 - n13 * n31 * n44 + n11 * n33 * n44) * inv;
  out[6] = (n14 * n32 * n41 - n12 * n34 * n41 - n14 * n31 * n42 + n11 * n34 * n42 + n12 * n31 * n44 - n11 * n32 * n44) * inv;
  out[7] = (n12 * n33 * n41 - n13 * n32 * n41 + n13 * n31 * n42 - n11 * n33 * n42 - n12 * n31 * n43 + n11 * n32 * n43) * inv;
  out[8] = t13 * inv; out[9] = (n14 * n23 * n41 - n13 * n24 * n41 - n14 * n21 * n43 + n11 * n24 * n43 + n13 * n21 * n44 - n11 * n23 * n44) * inv;
  out[10] = (n12 * n24 * n41 - n14 * n22 * n41 + n14 * n21 * n42 - n11 * n24 * n42 - n12 * n21 * n44 + n11 * n22 * n44) * inv;
  out[11] = (n13 * n22 * n41 - n12 * n23 * n41 - n13 * n21 * n42 + n11 * n23 * n42 + n12 * n21 * n43 - n11 * n22 * n43) * inv;
  out[12] = t14 * inv; out[13] = (n13 * n24 * n31 - n14 * n23 * n31 + n14 * n21 * n33 - n11 * n24 * n33 - n13 * n21 * n34 + n11 * n23 * n34) * inv;
  out[14] = (n14 * n22 * n31 - n12 * n24 * n31 - n14 * n21 * n32 + n11 * n24 * n32 + n12 * n21 * n34 - n11 * n22 * n34) * inv;
  out[15] = (n12 * n23 * n31 - n13 * n22 * n31 + n13 * n21 * n32 - n11 * n23 * n32 - n12 * n21 * n33 + n11 * n22 * n33) * inv;
  return out;
}

/** 将多份独特 .ftvm v2 二进制打包成单张统一 GPU Megabuffer（含每资产 rootSphere 供 Pass 0 实例级粗剔除）。 */
export function packFtvmAssetsToGpuMegabuffer(ftvmBuffers) {
  const meshRanges = [], allClusters = [];
  let totalVerts = 0, totalIndices = 0, totalLod0Tris = 0;

  for (let a = 0; a < ftvmBuffers.length; a += 1) {
    const raw = ftvmBuffers[a] instanceof Uint8Array ? ftvmBuffers[a] : new Uint8Array(ftvmBuffers[a]);
    const { header, pageTable, clusterMetaF32, clusterMetaU32 } = parseFtvgHeaderAndTables(raw);
    const clusterStart = allClusters.length;
    totalLod0Tris += header.totalLod0Tris;

    let minX = 1e30, minY = 1e30, minZ = 1e30, maxX = -1e30, maxY = -1e30, maxZ = -1e30;
    for (let c = 0; c < header.clusterCount; c += 1) {
      const o = c * FTVM_CLUSTER_META_STRIDE;
      const cx = clusterMetaF32[o], cy = clusterMetaF32[o + 1], cz = clusterMetaF32[o + 2], cr = clusterMetaF32[o + 3];
      if (cx - cr < minX) minX = cx - cr; if (cx + cr > maxX) maxX = cx + cr;
      if (cy - cr < minY) minY = cy - cr; if (cy + cr > maxY) maxY = cy + cr;
      if (cz - cr < minZ) minZ = cz - cr; if (cz + cr > maxZ) maxZ = cz + cr;
      const pEntry = pageTable[clusterMetaU32[o + 12]];
      const dec = decodeClusterFromPageBytes(
        raw.subarray(pEntry.byteOffset, pEntry.byteOffset + pEntry.byteLength),
        clusterMetaU32[o + 13], clusterMetaU32[o + 14], clusterMetaU32[o + 15], header.hasUv
      );
      allClusters.push({
        sphere: [cx, cy, cz, cr],
        cone: [clusterMetaF32[o + 4], clusterMetaF32[o + 5], clusterMetaF32[o + 6], clusterMetaF32[o + 7]],
        selfErr: clusterMetaF32[o + 8], parentErr: clusterMetaF32[o + 9],
        lod: Math.round(clusterMetaF32[o + 10]), groupId: Math.round(clusterMetaF32[o + 11]),
        selfLodSphere: [clusterMetaF32[o + 16], clusterMetaF32[o + 17], clusterMetaF32[o + 18], clusterMetaF32[o + 19]],
        parentLodSphere: [clusterMetaF32[o + 20], clusterMetaF32[o + 21], clusterMetaF32[o + 22], clusterMetaF32[o + 23]],
        firstIndex: totalIndices, indexCount: dec.indices.length, baseVertex: totalVerts, dec,
      });
      totalVerts += clusterMetaU32[o + 14];
      totalIndices += dec.indices.length;
    }
    const rcx = (minX + maxX) * 0.5, rcy = (minY + maxY) * 0.5, rcz = (minZ + maxZ) * 0.5;
    let rRad = 0.5;
    for (let c = clusterStart; c < allClusters.length; c += 1) {
      const sp = allClusters[c].sphere;
      const d = Math.hypot(sp[0] - rcx, sp[1] - rcy, sp[2] - rcz) + sp[3];
      if (d > rRad) rRad = d;
    }
    meshRanges.push({ assetIndex: a, clusterStart, clusterCount: header.clusterCount, lod0Tris: header.totalLod0Tris, rootSphere: [rcx, rcy, rcz, rRad] });
  }

  const meshMetaBuf = new ArrayBuffer(Math.max(1, meshRanges.length) * 32);
  const mmF32 = new Float32Array(meshMetaBuf);
  const mmU32 = new Uint32Array(meshMetaBuf);
  for (let a = 0; a < meshRanges.length; a += 1) {
    const mr = meshRanges[a], o = a * 8;
    mmF32[o] = mr.rootSphere[0]; mmF32[o + 1] = mr.rootSphere[1]; mmF32[o + 2] = mr.rootSphere[2]; mmF32[o + 3] = mr.rootSphere[3];
    mmU32[o + 4] = mr.clusterStart; mmU32[o + 5] = mr.clusterCount; mmU32[o + 6] = a % DEFAULT_FT_PBR_MATERIALS.length; mmU32[o + 7] = mr.lod0Tris;
  }

  const clusterMetaBuf = new ArrayBuffer(Math.max(1, allClusters.length) * FTVM_CLUSTER_META_BYTES);
  const cmF32 = new Float32Array(clusterMetaBuf);
  const cmU32 = new Uint32Array(clusterMetaBuf);
  const vertexData = new Float32Array(Math.max(1, totalVerts) * 8);
  const indexData = new Uint32Array(Math.max(1, totalIndices));

  for (let c = 0; c < allClusters.length; c += 1) {
    const clu = allClusters[c], o = c * FTVM_CLUSTER_META_STRIDE;
    cmF32[o] = clu.sphere[0]; cmF32[o + 1] = clu.sphere[1]; cmF32[o + 2] = clu.sphere[2]; cmF32[o + 3] = clu.sphere[3];
    cmF32[o + 4] = clu.cone[0]; cmF32[o + 5] = clu.cone[1]; cmF32[o + 6] = clu.cone[2]; cmF32[o + 7] = clu.cone[3];
    cmF32[o + 8] = clu.selfErr; cmF32[o + 9] = clu.parentErr; cmF32[o + 10] = clu.lod; cmF32[o + 11] = clu.groupId;
    cmU32[o + 12] = clu.firstIndex; cmU32[o + 13] = clu.indexCount; cmU32[o + 14] = clu.baseVertex; cmU32[o + 15] = clu.lod;
    cmF32[o + 16] = clu.selfLodSphere[0]; cmF32[o + 17] = clu.selfLodSphere[1]; cmF32[o + 18] = clu.selfLodSphere[2]; cmF32[o + 19] = clu.selfLodSphere[3];
    cmF32[o + 20] = clu.parentLodSphere[0]; cmF32[o + 21] = clu.parentLodSphere[1]; cmF32[o + 22] = clu.parentLodSphere[2]; cmF32[o + 23] = clu.parentLodSphere[3];
    const vCnt = clu.dec.positions.length / 3;
    for (let i = 0; i < vCnt; i += 1) {
      const vo = (clu.baseVertex + i) * 8;
      vertexData[vo] = clu.dec.positions[i * 3]; vertexData[vo + 1] = clu.dec.positions[i * 3 + 1]; vertexData[vo + 2] = clu.dec.positions[i * 3 + 2]; vertexData[vo + 3] = clu.dec.uvs[i * 2];
      vertexData[vo + 4] = clu.dec.normals[i * 3]; vertexData[vo + 5] = clu.dec.normals[i * 3 + 1]; vertexData[vo + 6] = clu.dec.normals[i * 3 + 2]; vertexData[vo + 7] = clu.dec.uvs[i * 2 + 1];
    }
    for (let k = 0; k < clu.dec.indices.length; k += 1) indexData[clu.firstIndex + k] = clu.dec.indices[k];
  }
  return {
    meshRanges, clusterCount: allClusters.length, totalVerts, totalIndices, totalLod0Tris,
    meshMetaBytes: new Uint8Array(meshMetaBuf), clusterMetaBytes: new Uint8Array(clusterMetaBuf), vertexData, indexData,
  };
}
