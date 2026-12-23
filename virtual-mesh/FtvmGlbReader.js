// FtvmGlbReader.js — 零依赖轻量 GLB 2.0 静态网格几何读取器（专供 ft-vm-bake.mjs 独立烘焙 CLI 直接吃 .glb 资产，FTCommonTools v0.2.3.0 · <=120L）。
// 严守零跨模块 import（不引入 hlod-bake-pipeline），支持任意多 Primitive GLB 合并为单一 Indexed Triangle List 供 Cluster DAG 烘焙。

const GLB_MAGIC = 0x46546c67; // 'glTF'
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

const COMP_BYTES = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COUNT = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

function readAccessorTyped(json, bin, accIdx) {
  const acc = json.accessors?.[accIdx];
  if (!acc) return null;
  const bv = json.bufferViews?.[acc.bufferView];
  if (!bv) return null;
  const compCount = TYPE_COUNT[acc.type] || 1;
  const compBytes = COMP_BYTES[acc.componentType] || 4;
  const baseOff = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const stride = bv.byteStride || (compCount * compBytes);
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const out = acc.componentType === 5126 ? new Float32Array(acc.count * compCount) : new Uint32Array(acc.count * compCount);
  for (let i = 0; i < acc.count; i += 1) {
    const rowOff = baseOff + i * stride;
    for (let k = 0; k < compCount; k += 1) {
      const p = rowOff + k * compBytes;
      let val = 0;
      if (acc.componentType === 5126) val = dv.getFloat32(p, true);
      else if (acc.componentType === 5125) val = dv.getUint32(p, true);
      else if (acc.componentType === 5123) val = dv.getUint16(p, true);
      else if (acc.componentType === 5121) val = dv.getUint8(p);
      else if (acc.componentType === 5122) val = dv.getInt16(p, true);
      out[i * compCount + k] = val;
    }
  }
  return out;
}

/** 从 GLB 2.0 二进制缓冲提取合并后的 { positions: Float32Array, indices: Uint32Array }。 */
export function extractMergedMeshFromGlb(glbBytes) {
  const u8 = glbBytes instanceof Uint8Array ? glbBytes : new Uint8Array(glbBytes);
  if (u8.byteLength < 20) throw new Error('GLB 文件过短（<20B）');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, true) !== GLB_MAGIC) throw new Error('非合法 GLB 2.0 魔数');
  let offset = 12, json = null, bin = null;
  while (offset + 8 <= u8.byteLength) {
    const len = dv.getUint32(offset, true);
    const typ = dv.getUint32(offset + 4, true);
    offset += 8;
    if (typ === CHUNK_JSON) json = JSON.parse(new TextDecoder().decode(u8.subarray(offset, offset + len)));
    else if (typ === CHUNK_BIN) bin = u8.subarray(offset, offset + len);
    offset += len;
  }
  if (!json || !bin) throw new Error('GLB 缺少 JSON 或 BIN 块');

  const posOut = [], uvOut = [], idxOut = [];
  let hasUv = false;
  for (const mesh of json.meshes || []) {
    for (const prim of mesh.primitives || []) {
      if (prim.mode != null && prim.mode !== 4) continue; // 仅三角形列表
      const pos = readAccessorTyped(json, bin, prim.attributes?.POSITION);
      if (!pos || pos.length < 9) continue;
      const vCnt = pos.length / 3;
      const uv = prim.attributes?.TEXCOORD_0 != null ? readAccessorTyped(json, bin, prim.attributes.TEXCOORD_0) : null;
      if (uv && uv.length >= vCnt * 2) hasUv = true;
      const baseVert = posOut.length / 3;
      for (let i = 0; i < pos.length; i += 1) posOut.push(pos[i]);
      for (let i = 0; i < vCnt; i += 1) {
        if (uv && i * 2 + 1 < uv.length) uvOut.push(uv[i * 2], uv[i * 2 + 1]);
        else uvOut.push(pos[i * 3] * 0.25, pos[i * 3 + 2] * 0.25);
      }
      if (prim.indices != null) {
        const idx = readAccessorTyped(json, bin, prim.indices);
        for (let k = 0; k < idx.length; k += 1) idxOut.push(baseVert + idx[k]);
      } else {
        for (let k = 0; k < vCnt; k += 1) idxOut.push(baseVert + k);
      }
    }
  }
  if (idxOut.length < 3) throw new Error('GLB 中未发现有效三角面几何');
  return { positions: new Float32Array(posOut), indices: new Uint32Array(idxOut), uvs: hasUv ? new Float32Array(uvOut) : null };
}
