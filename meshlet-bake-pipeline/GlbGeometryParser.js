// GlbGeometryParser.js — 零依赖 GLB 2.0 静态/蒙皮网格几何体提取器（离线 Node 工具专用）。
// 职责：
//   1. 解析标准 glTF 2.0 Binary (.glb)，严格校验魔数与 JSON/BIN 块边界。
//   2. 按场景层级递归求积节点世界矩阵（支持 matrix 与 TRS），将多节点/多 primitive 合并为统一模型空间三角形流。
//   3. 正确处理交错步幅（byteStride）、非对齐偏移、负缩放镜像（自动翻转绕序）、3×3 逆转置法线变换与材质分桶元数据提取。

import { readFile } from 'node:fs/promises';

const GLB_MAGIC = 0x46546c67; // 'glTF'
const GLB_CHUNK_JSON = 0x4e4f534a; // 'JSON'
const GLB_CHUNK_BIN = 0x004e4942; // 'BIN\0'

const COMPONENT_BYTE_SIZES = Object.freeze({
  5120: 1, // BYTE
  5121: 1, // UNSIGNED_BYTE
  5122: 2, // SHORT
  5123: 2, // UNSIGNED_SHORT
  5125: 4, // UNSIGNED_INT
  5126: 4, // FLOAT
});

const ACCESSOR_TYPE_COUNTS = Object.freeze({
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
});

function createIdentityMat4() {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

function multiplyMat4(a, b) {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col += 1) {
    const b0 = b[col * 4 + 0];
    const b1 = b[col * 4 + 1];
    const b2 = b[col * 4 + 2];
    const b3 = b[col * 4 + 3];
    out[col * 4 + 0] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

function composeNodeLocalMat4(node) {
  if (Array.isArray(node?.matrix) && node.matrix.length === 16) {
    return Float32Array.from(node.matrix);
  }
  const t = Array.isArray(node?.translation) ? node.translation : [0, 0, 0];
  const r = Array.isArray(node?.rotation) ? node.rotation : [0, 0, 0, 1];
  const s = Array.isArray(node?.scale) ? node.scale : [1, 1, 1];

  const x = r[0], y = r[1], z = r[2], w = r[3];
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;

  const sx = s[0], sy = s[1], sz = s[2];
  const out = new Float32Array(16);
  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;

  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;

  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;

  out[12] = t[0];
  out[13] = t[1];
  out[14] = t[2];
  out[15] = 1;
  return out;
}

/**
 * 计算 4x4 矩阵左上 3x3 的行列式与逆转置 3x3 法线变换矩阵。
 */
function computeNormalMat3AndDet(m) {
  const a00 = m[0], a01 = m[4], a02 = m[8];
  const a10 = m[1], a11 = m[5], a12 = m[9];
  const a20 = m[2], a21 = m[6], a22 = m[10];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;

  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (Math.abs(det) < 1e-10) {
    return {
      det: 1,
      normalMat: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
    };
  }

  const invDet = 1 / det;
  // 逆转置矩阵的列恰好为伴随矩阵的行乘以 1/det
  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);

  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;

  // 按行存储：[n00, n01, n02, n10, n11, n12, n20, n21, n22]
  return {
    det,
    normalMat: new Float32Array([
      c00 * invDet, c01 * invDet, c02 * invDet,
      c10 * invDet, c11 * invDet, c12 * invDet,
      c20 * invDet, c21 * invDet, c22 * invDet,
    ]),
  };
}

function readComponentValue(dataView, byteOffset, componentType, normalized) {
  switch (componentType) {
    case 5120: {
      const v = dataView.getInt8(byteOffset);
      return normalized ? Math.max(v / 127, -1) : v;
    }
    case 5121: {
      const v = dataView.getUint8(byteOffset);
      return normalized ? v / 255 : v;
    }
    case 5122: {
      const v = dataView.getInt16(byteOffset, true);
      return normalized ? Math.max(v / 32767, -1) : v;
    }
    case 5123: {
      const v = dataView.getUint16(byteOffset, true);
      return normalized ? v / 65535 : v;
    }
    case 5125:
      return dataView.getUint32(byteOffset, true);
    case 5126:
      return dataView.getFloat32(byteOffset, true);
    default:
      throw new Error(`不支持的 glTF accessor componentType: ${componentType}`);
  }
}

function readAccessorValues(gltf, binChunk, accessorIndex, asUint32 = false) {
  const accessor = gltf.accessors?.[accessorIndex];
  if (!accessor) {
    throw new Error(`glTF 缺少 accessor[${accessorIndex}]`);
  }
  const compCount = ACCESSOR_TYPE_COUNTS[accessor.type];
  const compBytes = COMPONENT_BYTE_SIZES[accessor.componentType];
  if (!compCount || !compBytes) {
    throw new Error(`不支持的 accessor 类型: ${accessor.type} / ${accessor.componentType}`);
  }

  const count = accessor.count || 0;
  const out = asUint32 ? new Uint32Array(count * compCount) : new Float32Array(count * compCount);

  if (accessor.bufferView === undefined) {
    return out;
  }

  const bufferView = gltf.bufferViews?.[accessor.bufferView];
  if (!bufferView) {
    throw new Error(`glTF 缺少 bufferView[${accessor.bufferView}]`);
  }

  const baseOffset = (bufferView.byteOffset || 0) + (accessor.byteOffset || 0);
  const elemBytes = compCount * compBytes;
  const stride = bufferView.byteStride || elemBytes;
  const dataView = new DataView(binChunk.buffer, binChunk.byteOffset, binChunk.byteLength);
  const normalized = Boolean(accessor.normalized);

  for (let i = 0; i < count; i += 1) {
    const elemStart = baseOffset + i * stride;
    for (let c = 0; c < compCount; c += 1) {
      out[i * compCount + c] = readComponentValue(
        dataView,
        elemStart + c * compBytes,
        accessor.componentType,
        normalized
      );
    }
  }

  return out;
}

/**
 * 解析二进制 GLB 缓冲区并合并提取统一模型空间几何体数据。
 * @param {ArrayBuffer | Uint8Array | Buffer} binaryInput - GLB 字节流。
 * @returns {object} 包含 positions, normals, uvs, indices 与材质/蒙皮元数据。
 */
export function parseGlbGeometry(binaryInput) {
  const bytes =
    binaryInput instanceof ArrayBuffer
      ? new Uint8Array(binaryInput)
      : ArrayBuffer.isView(binaryInput)
      ? new Uint8Array(binaryInput.buffer, binaryInput.byteOffset, binaryInput.byteLength)
      : null;

  if (!bytes || bytes.byteLength < 20) {
    throw new Error('GLB 文件过短或输入类型无效');
  }

  const headerView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = headerView.getUint32(0, true);
  const version = headerView.getUint32(4, true);
  const declaredLength = headerView.getUint32(8, true);

  if (magic !== GLB_MAGIC) {
    throw new Error(`非法 GLB 魔数: 0x${magic.toString(16)}`);
  }
  if (version !== 2) {
    throw new Error(`仅支持 glTF 2.0 GLB，实测版本: ${version}`);
  }
  if (declaredLength > bytes.byteLength) {
    throw new Error(`GLB 截断：头部声明 ${declaredLength}B，实际仅 ${bytes.byteLength}B`);
  }

  let jsonText = '';
  let binChunk = new Uint8Array(0);
  let offset = 12;

  while (offset + 8 <= declaredLength) {
    const chunkLen = headerView.getUint32(offset, true);
    const chunkType = headerView.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkLen;
    if (chunkEnd > declaredLength) {
      throw new Error('GLB Chunk 超出文件长度');
    }
    if (chunkType === GLB_CHUNK_JSON) {
      jsonText = new TextDecoder('utf-8').decode(bytes.subarray(chunkStart, chunkEnd));
    } else if (chunkType === GLB_CHUNK_BIN) {
      binChunk = bytes.subarray(chunkStart, chunkEnd);
    }
    offset = chunkEnd;
  }

  if (!jsonText) {
    throw new Error('GLB 缺少 JSON Chunk');
  }

  const gltf = JSON.parse(jsonText);
  const meshDrawCalls = [];

  if (Array.isArray(gltf.nodes) && gltf.nodes.length > 0) {
    let rootIndices = [];
    if (Array.isArray(gltf.scenes) && gltf.scenes.length > 0) {
      const activeScene = gltf.scenes[gltf.scene ?? 0] || gltf.scenes[0];
      rootIndices = Array.isArray(activeScene?.nodes) ? activeScene.nodes : [];
    }
    if (rootIndices.length === 0) {
      const childSet = new Set();
      for (const node of gltf.nodes) {
        if (Array.isArray(node.children)) {
          for (const childIdx of node.children) childSet.add(childIdx);
        }
      }
      for (let i = 0; i < gltf.nodes.length; i += 1) {
        if (!childSet.has(i)) rootIndices.push(i);
      }
    }

    const visitNode = (nodeIdx, parentMat) => {
      const node = gltf.nodes[nodeIdx];
      if (!node) return;
      const worldMat = multiplyMat4(parentMat, composeNodeLocalMat4(node));
      if (node.mesh !== undefined && gltf.meshes?.[node.mesh]) {
        meshDrawCalls.push({
          meshIndex: node.mesh,
          worldMatrix: worldMat,
          hasSkin: node.skin !== undefined,
        });
      }
      if (Array.isArray(node.children)) {
        for (const childIdx of node.children) {
          visitNode(childIdx, worldMat);
        }
      }
    };

    const identity = createIdentityMat4();
    for (const rootIdx of rootIndices) {
      visitNode(rootIdx, identity);
    }
  } else if (Array.isArray(gltf.meshes)) {
    const identity = createIdentityMat4();
    for (let i = 0; i < gltf.meshes.length; i += 1) {
      meshDrawCalls.push({ meshIndex: i, worldMatrix: identity, hasSkin: false });
    }
  }

  const mergedPositions = [];
  const mergedNormals = [];
  const mergedUvs = [];
  const mergedIndices = [];

  let anyNormals = false;
  let allHaveNormals = true;
  let anyUvs = false;
  let doubleSided = false;
  let isSkinned = false;
  let hasAlphaMask = false;
  let hasAlphaBlend = false;
  let alphaCutoff = 0.0;
  let primitiveCount = 0;

  for (const call of meshDrawCalls) {
    const mesh = gltf.meshes[call.meshIndex];
    if (!mesh || !Array.isArray(mesh.primitives)) continue;
    if (call.hasSkin) isSkinned = true;

    const wm = call.worldMatrix;
    const { det, normalMat } = computeNormalMat3AndDet(wm);
    const flipWinding = det < 0;

    for (const prim of mesh.primitives) {
      const mode = prim.mode ?? 4;
      if (mode !== 4) continue; // 仅提取 TRIANGLES

      const posAccessor = prim.attributes?.POSITION;
      if (posAccessor === undefined) continue;

      primitiveCount += 1;
      if (prim.attributes?.JOINTS_0 !== undefined || prim.attributes?.WEIGHTS_0 !== undefined) {
        isSkinned = true;
      }

      if (prim.material !== undefined && gltf.materials?.[prim.material]) {
        const mat = gltf.materials[prim.material];
        if (mat.doubleSided) doubleSided = true;
        if (mat.alphaMode === 'MASK') {
          hasAlphaMask = true;
          alphaCutoff = Math.max(alphaCutoff, Number.isFinite(mat.alphaCutoff) ? mat.alphaCutoff : 0.5);
        } else if (mat.alphaMode === 'BLEND') {
          hasAlphaBlend = true;
        }
      }

      const rawPos = readAccessorValues(gltf, binChunk, posAccessor, false);
      const vertCount = Math.floor(rawPos.length / 3);
      if (vertCount === 0) continue;

      const rawNorm =
        prim.attributes?.NORMAL !== undefined
          ? readAccessorValues(gltf, binChunk, prim.attributes.NORMAL, false)
          : null;
      const rawUv =
        prim.attributes?.TEXCOORD_0 !== undefined
          ? readAccessorValues(gltf, binChunk, prim.attributes.TEXCOORD_0, false)
          : null;

      if (rawNorm) {
        anyNormals = true;
      } else {
        allHaveNormals = false;
      }
      if (rawUv) anyUvs = true;

      const baseVertex = mergedPositions.length / 3;
      for (let v = 0; v < vertCount; v += 1) {
        const px = rawPos[v * 3 + 0];
        const py = rawPos[v * 3 + 1];
        const pz = rawPos[v * 3 + 2];

        mergedPositions.push(
          wm[0] * px + wm[4] * py + wm[8] * pz + wm[12],
          wm[1] * px + wm[5] * py + wm[9] * pz + wm[13],
          wm[2] * px + wm[6] * py + wm[10] * pz + wm[14]
        );

        if (rawNorm) {
          const nx = rawNorm[v * 3 + 0];
          const ny = rawNorm[v * 3 + 1];
          const nz = rawNorm[v * 3 + 2];
          const tx = normalMat[0] * nx + normalMat[1] * ny + normalMat[2] * nz;
          const ty = normalMat[3] * nx + normalMat[4] * ny + normalMat[5] * nz;
          const tz = normalMat[6] * nx + normalMat[7] * ny + normalMat[8] * nz;
          const len = Math.hypot(tx, ty, tz);
          if (len > 1e-6) {
            mergedNormals.push(tx / len, ty / len, tz / len);
          } else {
            mergedNormals.push(0, 1, 0);
          }
        } else {
          mergedNormals.push(0, 1, 0);
        }

        if (rawUv) {
          mergedUvs.push(rawUv[v * 2 + 0], rawUv[v * 2 + 1]);
        } else {
          mergedUvs.push(0, 0);
        }
      }

      if (prim.indices !== undefined) {
        const rawIdx = readAccessorValues(gltf, binChunk, prim.indices, true);
        for (let t = 0; t + 2 < rawIdx.length; t += 3) {
          const i0 = baseVertex + rawIdx[t];
          const i1 = baseVertex + rawIdx[t + 1];
          const i2 = baseVertex + rawIdx[t + 2];
          if (flipWinding) {
            mergedIndices.push(i0, i2, i1);
          } else {
            mergedIndices.push(i0, i1, i2);
          }
        }
      } else {
        for (let t = 0; t + 2 < vertCount; t += 3) {
          const i0 = baseVertex + t;
          const i1 = baseVertex + t + 1;
          const i2 = baseVertex + t + 2;
          if (flipWinding) {
            mergedIndices.push(i0, i2, i1);
          } else {
            mergedIndices.push(i0, i1, i2);
          }
        }
      }
    }
  }

  if (mergedPositions.length < 9 || mergedIndices.length < 3) {
    throw new Error('GLB 中未提取到有效三角形网格数据');
  }

  const materialBucket = hasAlphaBlend
    ? 'transparent_wboit'
    : hasAlphaMask
    ? 'alpha_test'
    : 'opaque_pbr';

  return {
    positions: new Float32Array(mergedPositions),
    normals: anyNormals && allHaveNormals ? new Float32Array(mergedNormals) : null,
    uvs: anyUvs ? new Float32Array(mergedUvs) : null,
    indices: new Uint32Array(mergedIndices),
    metadata: {
      primitiveCount,
      vertexCount: mergedPositions.length / 3,
      triangleCount: mergedIndices.length / 3,
      doubleSided,
      isSkinned,
      materialBucket,
      alphaCutoff: hasAlphaMask ? alphaCutoff : 0.0,
    },
  };
}

/**
 * 从磁盘路径异步读取并解析 GLB 几何体。
 * @param {string} glbFilePath - GLB 绝对或相对路径。
 * @returns {Promise<object>} 提取的几何体与元数据。
 */
export async function parseGlbGeometryFromFile(glbFilePath) {
  const fileBuffer = await readFile(glbFilePath);
  return parseGlbGeometry(fileBuffer);
}
