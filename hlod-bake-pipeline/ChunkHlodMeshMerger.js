// ChunkHlodMeshMerger.js — 100m 区块静态 HLOD 合并、空间网格减面与标准 GLB 2.0 读写纯计算模块。
// 零外部依赖、零 DOM 依赖，确保每个 100m 区块静态网格压降至 <= 2 DrawCall 且三角面压降 >= 60%。

/** 标准 GLB 2.0 二进制魔数（ASCII "glTF" 小端序） */
export const GLB_MAGIC = 0x46546c67;

/** 标准 GLB 2.0 版本号 */
export const GLB_VERSION = 2;

/** GLB JSON 块类型标识（ASCII "JSON"） */
export const GLB_CHUNK_TYPE_JSON = 0x4e4f534a;

/** GLB BIN 块类型标识（ASCII "BIN\0"） */
export const GLB_CHUNK_TYPE_BIN = 0x004e4942;

/** HLOD 材质分桶常量（严格控制单区块 <= 2 DrawCall） */
export const HLOD_MATERIAL_BUCKETS = Object.freeze({
  OPAQUE: 'opaque',
  ALPHA_TEST: 'alphaTest',
});

/** 默认大世界流式区块边长（米） */
export const DEFAULT_CHUNK_SIZE_METERS = 100;

/** 默认中环 HLOD 生效距离区间（米），与 FTEngine ThreeRingStreamingController 对齐 */
export const DEFAULT_HLOD_RING_RANGE_METERS = Object.freeze([200, 800]);

/**
 * 将字节偏移向上对齐到 4 字节边界。
 * @param {number} value - 原始长度。
 * @returns {number} 4 字节对齐后的长度。
 */
function alignUp4(value) {
  return (value + 3) & ~3;
}

/**
 * 统一将 ArrayBuffer 或 TypedArray 转为 Uint8Array。
 * @param {ArrayBuffer | ArrayBufferView} input - 二进制缓冲。
 * @returns {Uint8Array} 字节视图。
 */
function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  throw new Error('输入必须为 ArrayBuffer 或 TypedArray/Buffer');
}

/**
 * 乘法计算两个列主序 4×4 矩阵：result = left * right。
 * @param {Float32Array | number[]} left - 左矩阵。
 * @param {Float32Array | number[]} right - 右矩阵。
 * @returns {Float32Array} 乘积矩阵。
 */
export function multiplyMatrix4(left, right) {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col += 1) {
    const colOffset = col * 4;
    const r0 = right[colOffset];
    const r1 = right[colOffset + 1];
    const r2 = right[colOffset + 2];
    const r3 = right[colOffset + 3];
    out[colOffset] = left[0] * r0 + left[4] * r1 + left[8] * r2 + left[12] * r3;
    out[colOffset + 1] = left[1] * r0 + left[5] * r1 + left[9] * r2 + left[13] * r3;
    out[colOffset + 2] = left[2] * r0 + left[6] * r1 + left[10] * r2 + left[14] * r3;
    out[colOffset + 3] = left[3] * r0 + left[7] * r1 + left[11] * r2 + left[15] * r3;
  }
  return out;
}

/**
 * 将欧拉角（XYZ 弧度）转为单位四元数 [x, y, z, w]。
 * @param {number} rx - X 轴弧度。
 * @param {number} ry - Y 轴弧度。
 * @param {number} rz - Z 轴弧度。
 * @returns {[number, number, number, number]} 四元数。
 */
function eulerXyzToQuaternion(rx, ry, rz) {
  const cx = Math.cos(rx * 0.5);
  const sx = Math.sin(rx * 0.5);
  const cy = Math.cos(ry * 0.5);
  const sy = Math.sin(ry * 0.5);
  const cz = Math.cos(rz * 0.5);
  const sz = Math.sin(rz * 0.5);
  return [
    sx * cy * cz + cx * sy * sz,
    cx * sy * cz - sx * cy * sz,
    cx * cy * sz + sx * sy * cz,
    cx * cy * cz - sx * sy * sz,
  ];
}

/**
 * 由平移、旋转（四元数或欧拉角）与缩放合成列主序 4×4 变换矩阵。
 * @param {object} [transform] - 变换参数或直接传入 16 元素 matrix。
 * @returns {Float32Array} 列主序 4×4 矩阵。
 */
export function composeTransformMatrix4(transform = null) {
  if (!transform) {
    return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  }
  if (Array.isArray(transform) && transform.length === 16) {
    return Float32Array.from(transform);
  }
  if (transform instanceof Float32Array && transform.length === 16) {
    return transform.slice();
  }
  if (transform.matrix && transform.matrix.length === 16) {
    return Float32Array.from(transform.matrix);
  }

  const pos = transform.position || transform.translation || [0, 0, 0];
  const scale = transform.scale || [1, 1, 1];
  let quat = transform.quaternion || transform.rotation || null;
  if (!quat || quat.length !== 4) {
    if (transform.rotationDeg && transform.rotationDeg.length === 3) {
      const degToRad = Math.PI / 180;
      quat = eulerXyzToQuaternion(
        transform.rotationDeg[0] * degToRad,
        transform.rotationDeg[1] * degToRad,
        transform.rotationDeg[2] * degToRad
      );
    } else if (transform.rotationRad && transform.rotationRad.length === 3) {
      quat = eulerXyzToQuaternion(
        transform.rotationRad[0],
        transform.rotationRad[1],
        transform.rotationRad[2]
      );
    } else {
      quat = [0, 0, 0, 1];
    }
  }

  const [qx, qy, qz, qw] = quat;
  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;
  const [sx, sy, sz] = scale;

  return new Float32Array([
    (1 - (yy + zz)) * sx,
    (xy + wz) * sx,
    (xz - wy) * sx,
    0,
    (xy - wz) * sy,
    (1 - (xx + zz)) * sy,
    (yz + wx) * sy,
    0,
    (xz + wy) * sz,
    (yz - wx) * sz,
    (1 - (xx + yy)) * sz,
    0,
    pos[0],
    pos[1],
    pos[2],
    1,
  ]);
}

/**
 * 读取 glTF 2.0 Accessor 为统一数值数组（Float32Array 或 Uint32Array）。
 * @param {object} gltfJson - 解析后的 glTF JSON。
 * @param {Uint8Array} binBytes - BIN 块字节视图。
 * @param {number} accessorIndex - Accessor 索引。
 * @returns {Float32Array | Uint32Array} 提取的连续紧密数组。
 */
function readGltfAccessor(gltfJson, binBytes, accessorIndex) {
  const accessor = gltfJson.accessors[accessorIndex];
  if (!accessor || accessor.bufferView === undefined) {
    throw new Error(`glTF Accessor ${accessorIndex} 缺失或不含 bufferView`);
  }
  const bufferView = gltfJson.bufferViews[accessor.bufferView];
  const componentCountByType = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
  const componentCount = componentCountByType[accessor.type];
  if (!componentCount) {
    throw new Error(`不支持的 Accessor 类型：${accessor.type}`);
  }
  const bytesPerComponentByType = {
    5120: 1, // BYTE
    5121: 1, // UNSIGNED_BYTE
    5122: 2, // SHORT
    5123: 2, // UNSIGNED_SHORT
    5125: 4, // UNSIGNED_INT
    5126: 4, // FLOAT
  };
  const bytesPerComponent = bytesPerComponentByType[accessor.componentType];
  if (!bytesPerComponent) {
    throw new Error(`不支持的 Accessor componentType：${accessor.componentType}`);
  }

  const baseOffset = (bufferView.byteOffset || 0) + (accessor.byteOffset || 0);
  const elementStride = bufferView.byteStride || componentCount * bytesPerComponent;
  const view = new DataView(binBytes.buffer, binBytes.byteOffset, binBytes.byteLength);
  const totalValues = accessor.count * componentCount;
  const isFloat = accessor.componentType === 5126;
  const output = isFloat ? new Float32Array(totalValues) : new Uint32Array(totalValues);

  for (let elementIndex = 0; elementIndex < accessor.count; elementIndex += 1) {
    const elementByteOffset = baseOffset + elementIndex * elementStride;
    for (let comp = 0; comp < componentCount; comp += 1) {
      const valueOffset = elementByteOffset + comp * bytesPerComponent;
      let val = 0;
      if (accessor.componentType === 5126) val = view.getFloat32(valueOffset, true);
      else if (accessor.componentType === 5125) val = view.getUint32(valueOffset, true);
      else if (accessor.componentType === 5123) val = view.getUint16(valueOffset, true);
      else if (accessor.componentType === 5121) val = view.getUint8(valueOffset);
      else if (accessor.componentType === 5122) val = view.getInt16(valueOffset, true);
      else if (accessor.componentType === 5120) val = view.getInt8(valueOffset);
      output[elementIndex * componentCount + comp] = val;
    }
  }
  return output;
}

/**
 * 解析标准二进制 GLB 2.0 文件中的静态三角形网格（含节点层级世界变换与材质分桶）。
 * @param {ArrayBuffer | ArrayBufferView} glbBuffer - GLB 2.0 二进制数据。
 * @returns {{
 *   primitives: Array<{
 *     positions: Float32Array,
 *     normals: Float32Array | null,
 *     uvs: Float32Array | null,
 *     indices: Uint32Array,
 *     materialBucket: 'opaque' | 'alphaTest'
 *   }>,
 *   gltfJson: object
 * }} 提取的网格列表。
 */
export function parseGlbStaticMeshes(glbBuffer) {
  const bytes = toUint8Array(glbBuffer);
  if (bytes.byteLength < 20) {
    throw new Error('GLB 数据过短，无法读取 12B 文件头');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  const declaredLength = view.getUint32(8, true);

  if (magic !== GLB_MAGIC) {
    throw new Error(`非法 GLB 魔数：0x${magic.toString(16)}`);
  }
  if (version !== GLB_VERSION) {
    throw new Error(`不支持的 GLB 版本：${version}`);
  }
  if (declaredLength > bytes.byteLength) {
    throw new Error(`GLB 数据截断：声明 ${declaredLength} 字节，实际 ${bytes.byteLength} 字节`);
  }

  let cursor = 12;
  let gltfJson = null;
  let binBytes = new Uint8Array(0);
  while (cursor + 8 <= declaredLength) {
    const chunkLength = view.getUint32(cursor, true);
    const chunkType = view.getUint32(cursor + 4, true);
    const chunkStart = cursor + 8;
    const chunkEnd = chunkStart + chunkLength;
    if (chunkEnd > bytes.byteLength) {
      throw new Error(`GLB 块越界：type=0x${chunkType.toString(16)}, end=${chunkEnd}`);
    }
    if (chunkType === GLB_CHUNK_TYPE_JSON) {
      const jsonText = Buffer.from(bytes.subarray(chunkStart, chunkEnd)).toString('utf8').replace(/\0+$/g, '').trim();
      gltfJson = JSON.parse(jsonText);
    } else if (chunkType === GLB_CHUNK_TYPE_BIN) {
      binBytes = bytes.subarray(chunkStart, chunkEnd);
    }
    cursor = chunkEnd;
  }

  if (!gltfJson || !Array.isArray(gltfJson.meshes)) {
    throw new Error('GLB 缺少有效的 JSON 块或 meshes 定义');
  }

  const nodes = gltfJson.nodes || [];
  const materials = gltfJson.materials || [];
  const primitives = [];

  const sceneIndex = gltfJson.scene ?? 0;
  const rootNodeIndices = (gltfJson.scenes && gltfJson.scenes[sceneIndex] && gltfJson.scenes[sceneIndex].nodes)
    ? gltfJson.scenes[sceneIndex].nodes
    : nodes.map((_, idx) => idx);

  function collectMeshWithMatrix(meshIndex, worldMatrix) {
    const mesh = gltfJson.meshes[meshIndex];
    if (!mesh || !Array.isArray(mesh.primitives)) return;
    for (const primitive of mesh.primitives) {
      const mode = primitive.mode ?? 4;
      if (mode !== 4 || primitive.attributes?.POSITION === undefined) continue;
      const rawPositions = readGltfAccessor(gltfJson, binBytes, primitive.attributes.POSITION);
      const vertexCount = rawPositions.length / 3;
      const transformedPositions = new Float32Array(rawPositions.length);

      const m = worldMatrix;
      for (let i = 0; i < vertexCount; i += 1) {
        const px = rawPositions[i * 3];
        const py = rawPositions[i * 3 + 1];
        const pz = rawPositions[i * 3 + 2];
        transformedPositions[i * 3] = m[0] * px + m[4] * py + m[8] * pz + m[12];
        transformedPositions[i * 3 + 1] = m[1] * px + m[5] * py + m[9] * pz + m[13];
        transformedPositions[i * 3 + 2] = m[2] * px + m[6] * py + m[10] * pz + m[14];
      }

      const rawUvs = primitive.attributes.TEXCOORD_0 !== undefined
        ? readGltfAccessor(gltfJson, binBytes, primitive.attributes.TEXCOORD_0)
        : null;
      const rawNormals = primitive.attributes.NORMAL !== undefined
        ? readGltfAccessor(gltfJson, binBytes, primitive.attributes.NORMAL)
        : null;

      let indices;
      if (primitive.indices !== undefined) {
        indices = Uint32Array.from(readGltfAccessor(gltfJson, binBytes, primitive.indices));
      } else {
        indices = new Uint32Array(vertexCount);
        for (let i = 0; i < vertexCount; i += 1) indices[i] = i;
      }

      const material = primitive.material !== undefined ? materials[primitive.material] : null;
      const materialBucket = material && material.alphaMode === 'MASK'
        ? HLOD_MATERIAL_BUCKETS.ALPHA_TEST
        : HLOD_MATERIAL_BUCKETS.OPAQUE;

      primitives.push({
        positions: transformedPositions,
        normals: rawNormals instanceof Float32Array ? rawNormals : null,
        uvs: rawUvs instanceof Float32Array ? rawUvs : null,
        indices,
        materialBucket,
      });
    }
  }

  function traverseNode(nodeIndex, parentMatrix) {
    const node = nodes[nodeIndex];
    if (!node) return;
    const localMatrix = composeTransformMatrix4(node);
    const worldMatrix = multiplyMatrix4(parentMatrix, localMatrix);
    if (node.mesh !== undefined) {
      collectMeshWithMatrix(node.mesh, worldMatrix);
    }
    if (Array.isArray(node.children)) {
      for (const childIndex of node.children) {
        traverseNode(childIndex, worldMatrix);
      }
    }
  }

  const identity = composeTransformMatrix4(null);
  if (nodes.length > 0 && rootNodeIndices.length > 0) {
    for (const rootIdx of rootNodeIndices) {
      traverseNode(rootIdx, identity);
    }
  } else {
    for (let meshIdx = 0; meshIdx < gltfJson.meshes.length; meshIdx += 1) {
      collectMeshWithMatrix(meshIdx, identity);
    }
  }

  return { primitives, gltfJson };
}

/**
 * 校验二进制 GLB 2.0 缓冲的魔数、JSON 结构、网格图元与零 NaN 顶点合法性。
 * @param {ArrayBuffer | ArrayBufferView} glbBuffer - 待校验 GLB 缓冲。
 * @returns {{ valid: boolean, errors: string[], summary: object | null }} 校验报告。
 */
export function validateGlbBuffer(glbBuffer) {
  const errors = [];
  try {
    const { primitives, gltfJson } = parseGlbStaticMeshes(glbBuffer);
    let totalVertices = 0;
    let totalTriangles = 0;
    let nanCount = 0;

    for (const primitive of primitives) {
      totalVertices += primitive.positions.length / 3;
      totalTriangles += Math.floor(primitive.indices.length / 3);
      for (let i = 0; i < primitive.positions.length; i += 1) {
        if (!Number.isFinite(primitive.positions[i])) nanCount += 1;
      }
    }

    if (primitives.length === 0) errors.push('GLB 未包含任何有效三角形图元');
    if (nanCount > 0) errors.push(`GLB 顶点存在 ${nanCount} 个 NaN/Infinity 异常值`);

    return {
      valid: errors.length === 0,
      errors,
      summary: {
        primitiveCount: primitives.length,
        totalVertices,
        totalTriangles,
        materialCount: Array.isArray(gltfJson.materials) ? gltfJson.materials.length : 0,
      },
    };
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return { valid: false, errors, summary: null };
  }
}

/**
 * 生成细分长方体代理网格（供缺省 GLB 的纯场景盒或单元测试快速构造多面体建筑/墙体）。
 * @param {object} options - 盒体尺寸与细分段数。
 * @param {[number, number, number]} [options.size=[10, 4, 8]] - 宽高深（米）。
 * @param {number} [options.segments=4] - 每边细分段数。
 * @param {boolean} [options.pivotBottom=true] - 底部是否贴合 y=0。
 * @returns {{ positions: Float32Array, normals: Float32Array, uvs: Float32Array, indices: Uint32Array }} 网格数据。
 */
export function createSubdividedBoxMesh({ size = [10, 4, 8], segments = 4, pivotBottom = true } = {}) {
  const [sx, sy, sz] = size;
  const seg = Math.max(1, Math.floor(segments));
  const halfX = sx * 0.5;
  const halfZ = sz * 0.5;
  const minY = pivotBottom ? 0 : -sy * 0.5;
  const maxY = pivotBottom ? sy : sy * 0.5;

  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];

  const faces = [
    // +Z 前面
    { origin: [-halfX, minY, halfZ], axisU: [sx, 0, 0], axisV: [0, sy, 0], normal: [0, 0, 1] },
    // -Z 背面
    { origin: [halfX, minY, -halfZ], axisU: [-sx, 0, 0], axisV: [0, sy, 0], normal: [0, 0, -1] },
    // +X 右面
    { origin: [halfX, minY, halfZ], axisU: [0, 0, -sz], axisV: [0, sy, 0], normal: [1, 0, 0] },
    // -X 左面
    { origin: [-halfX, minY, -halfZ], axisU: [0, 0, sz], axisV: [0, sy, 0], normal: [-1, 0, 0] },
    // +Y 顶面
    { origin: [-halfX, maxY, halfZ], axisU: [sx, 0, 0], axisV: [0, 0, -sz], normal: [0, 1, 0] },
    // -Y 底面
    { origin: [-halfX, minY, -halfZ], axisU: [sx, 0, 0], axisV: [0, 0, sz], normal: [0, -1, 0] },
  ];

  for (const face of faces) {
    const baseVertex = positions.length / 3;
    for (let iv = 0; iv <= seg; iv += 1) {
      const v = iv / seg;
      for (let iu = 0; iu <= seg; iu += 1) {
        const u = iu / seg;
        positions.push(
          face.origin[0] + face.axisU[0] * u + face.axisV[0] * v,
          face.origin[1] + face.axisU[1] * u + face.axisV[1] * v,
          face.origin[2] + face.axisU[2] * u + face.axisV[2] * v
        );
        normals.push(face.normal[0], face.normal[1], face.normal[2]);
        uvs.push(u, v);
      }
    }
    const stride = seg + 1;
    for (let iv = 0; iv < seg; iv += 1) {
      for (let iu = 0; iu < seg; iu += 1) {
        const a = baseVertex + iv * stride + iu;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        indices.push(a, b, d, a, d, c);
      }
    }
  }

  return {
    positions: Float32Array.from(positions),
    normals: Float32Array.from(normals),
    uvs: Float32Array.from(uvs),
    indices: Uint32Array.from(indices),
  };
}

/**
 * 计算合并顶点数组的紧密 AABB 与包围球。
 * @param {Float32Array} positions - 顶点位置数组。
 * @returns {{ aabb: { min: number[], max: number[] }, boundingSphere: { center: number[], radius: number } }} 包围体。
 */
function computeBoundsFromPositions(positions) {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  const count = positions.length / 3;
  for (let i = 0; i < count; i += 1) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  if (!Number.isFinite(minX)) {
    return {
      aabb: { min: [0, 0, 0], max: [0, 0, 0] },
      boundingSphere: { center: [0, 0, 0], radius: 0 },
    };
  }

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  let maxRadiusSq = 0;
  for (let i = 0; i < count; i += 1) {
    const dx = positions[i * 3] - cx;
    const dy = positions[i * 3 + 1] - cy;
    const dz = positions[i * 3 + 2] - cz;
    const rSq = dx * dx + dy * dy + dz * dz;
    if (rSq > maxRadiusSq) maxRadiusSq = rSq;
  }

  const round4 = (v) => Number(v.toFixed(4));
  return {
    aabb: {
      min: [round4(minX), round4(minY), round4(minZ)],
      max: [round4(maxX), round4(maxY), round4(maxZ)],
    },
    boundingSphere: {
      center: [round4(cx), round4(cy), round4(cz)],
      radius: round4(Math.sqrt(maxRadiusSq)),
    },
  };
}

/**
 * 基于面法线面积加权重新计算每个顶点的平滑单位法线（零 NaN 兜底）。
 * @param {Float32Array} positions - 顶点位置。
 * @param {Uint32Array} indices - 三角形索引。
 * @returns {Float32Array} 重归一化后的法线数组。
 */
function recomputeVertexNormals(positions, indices) {
  const normals = new Float32Array(positions.length);
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const i0 = indices[t] * 3;
    const i1 = indices[t + 1] * 3;
    const i2 = indices[t + 2] * 3;

    const e1x = positions[i1] - positions[i0];
    const e1y = positions[i1 + 1] - positions[i0 + 1];
    const e1z = positions[i1 + 2] - positions[i0 + 2];
    const e2x = positions[i2] - positions[i0];
    const e2y = positions[i2 + 1] - positions[i0 + 1];
    const e2z = positions[i2 + 2] - positions[i0 + 2];

    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;

    normals[i0] += nx;
    normals[i0 + 1] += ny;
    normals[i0 + 2] += nz;
    normals[i1] += nx;
    normals[i1 + 1] += ny;
    normals[i1 + 2] += nz;
    normals[i2] += nx;
    normals[i2 + 1] += ny;
    normals[i2 + 2] += nz;
  }

  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]);
    if (len > 1e-6) {
      normals[i] /= len;
      normals[i + 1] /= len;
      normals[i + 2] /= len;
    } else {
      normals[i] = 0;
      normals[i + 1] = 1;
      normals[i + 2] = 0;
    }
  }
  return normals;
}

/**
 * 以指定网格步长执行一次确定性顶点聚类减面。
 * @param {Float32Array} positions - 源位置数组。
 * @param {Float32Array} uvs - 源 UV 数组。
 * @param {Uint32Array} indices - 源三角形索引。
 * @param {{ min: number[], max: number[] }} bounds - 源包围盒。
 * @param {number} cellSize - 空间体素聚类边长（米）。
 * @returns {{ positions: Float32Array, uvs: Float32Array, indices: Uint32Array, triangleCount: number }} 聚类结果。
 */
function runSpatialVertexClusteringPass(positions, uvs, indices, bounds, cellSize) {
  const safeCell = Math.max(1e-4, cellSize);
  const invCell = 1 / safeCell;
  const vertexCount = positions.length / 3;

  // 为每个顶点计算关联面积权重，保证大面轮廓顶点在聚类质心中占主导
  const vertexWeights = new Float32Array(vertexCount);
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const v0 = indices[t];
    const v1 = indices[t + 1];
    const v2 = indices[t + 2];
    const ax = positions[v1 * 3] - positions[v0 * 3];
    const ay = positions[v1 * 3 + 1] - positions[v0 * 3 + 1];
    const az = positions[v1 * 3 + 2] - positions[v0 * 3 + 2];
    const bx = positions[v2 * 3] - positions[v0 * 3];
    const by = positions[v2 * 3 + 1] - positions[v0 * 3 + 1];
    const bz = positions[v2 * 3 + 2] - positions[v0 * 3 + 2];
    const area = 0.5 * Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
    const weight = Math.max(1e-5, area);
    vertexWeights[v0] += weight;
    vertexWeights[v1] += weight;
    vertexWeights[v2] += weight;
  }

  const cellKeyToClusterIndex = new Map();
  const vertexToCluster = new Uint32Array(vertexCount);
  const clusterSumPos = [];
  const clusterSumUv = [];
  const clusterWeightSum = [];

  for (let i = 0; i < vertexCount; i += 1) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    const ix = Math.floor((x - bounds.min[0]) * invCell);
    const iy = Math.floor((y - bounds.min[1]) * invCell);
    const iz = Math.floor((z - bounds.min[2]) * invCell);
    const key = `${ix},${iy},${iz}`;

    let clusterIndex = cellKeyToClusterIndex.get(key);
    if (clusterIndex === undefined) {
      clusterIndex = clusterWeightSum.length;
      cellKeyToClusterIndex.set(key, clusterIndex);
      clusterSumPos.push(0, 0, 0);
      clusterSumUv.push(0, 0);
      clusterWeightSum.push(0);
    }

    vertexToCluster[i] = clusterIndex;
    const w = vertexWeights[i] > 0 ? vertexWeights[i] : 1e-4;
    clusterSumPos[clusterIndex * 3] += x * w;
    clusterSumPos[clusterIndex * 3 + 1] += y * w;
    clusterSumPos[clusterIndex * 3 + 2] += z * w;
    clusterSumUv[clusterIndex * 2] += uvs[i * 2] * w;
    clusterSumUv[clusterIndex * 2 + 1] += uvs[i * 2 + 1] * w;
    clusterWeightSum[clusterIndex] += w;
  }

  const clusterCount = clusterWeightSum.length;
  const clusterPositions = new Float32Array(clusterCount * 3);
  const clusterUvs = new Float32Array(clusterCount * 2);
  for (let c = 0; c < clusterCount; c += 1) {
    const invW = clusterWeightSum[c] > 0 ? 1 / clusterWeightSum[c] : 0;
    clusterPositions[c * 3] = clusterSumPos[c * 3] * invW;
    clusterPositions[c * 3 + 1] = clusterSumPos[c * 3 + 1] * invW;
    clusterPositions[c * 3 + 2] = clusterSumPos[c * 3 + 2] * invW;
    clusterUvs[c * 2] = clusterSumUv[c * 2] * invW;
    clusterUvs[c * 2 + 1] = clusterSumUv[c * 2 + 1] * invW;
  }

  const seenTriangles = new Set();
  const keptIndices = [];
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const c0 = vertexToCluster[indices[t]];
    const c1 = vertexToCluster[indices[t + 1]];
    const c2 = vertexToCluster[indices[t + 2]];
    if (c0 === c1 || c1 === c2 || c2 === c0) continue;

    // 过滤零面积或近退化三角形
    const ax = clusterPositions[c1 * 3] - clusterPositions[c0 * 3];
    const ay = clusterPositions[c1 * 3 + 1] - clusterPositions[c0 * 3 + 1];
    const az = clusterPositions[c1 * 3 + 2] - clusterPositions[c0 * 3 + 2];
    const bx = clusterPositions[c2 * 3] - clusterPositions[c0 * 3];
    const by = clusterPositions[c2 * 3 + 1] - clusterPositions[c0 * 3 + 1];
    const bz = clusterPositions[c2 * 3 + 2] - clusterPositions[c0 * 3 + 2];
    const twiceArea = Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
    if (twiceArea < 1e-6) continue;

    const triKey = `${c0},${c1},${c2}`;
    if (seenTriangles.has(triKey)) continue;
    seenTriangles.add(triKey);
    keptIndices.push(c0, c1, c2);
  }

  // 紧凑重排仅保留被引用顶点
  const oldToNew = new Int32Array(clusterCount).fill(-1);
  const finalPositions = [];
  const finalUvs = [];
  const finalIndices = new Uint32Array(keptIndices.length);
  let nextVertex = 0;

  for (let i = 0; i < keptIndices.length; i += 1) {
    const oldIdx = keptIndices[i];
    let mapped = oldToNew[oldIdx];
    if (mapped === -1) {
      mapped = nextVertex;
      nextVertex += 1;
      oldToNew[oldIdx] = mapped;
      finalPositions.push(
        clusterPositions[oldIdx * 3],
        clusterPositions[oldIdx * 3 + 1],
        clusterPositions[oldIdx * 3 + 2]
      );
      finalUvs.push(clusterUvs[oldIdx * 2], clusterUvs[oldIdx * 2 + 1]);
    }
    finalIndices[i] = mapped;
  }

  return {
    positions: Float32Array.from(finalPositions),
    uvs: Float32Array.from(finalUvs),
    indices: finalIndices,
    triangleCount: finalIndices.length / 3,
  };
}

/**
 * 当空间聚类遇到离散跳变仍有富余面片时，按三角形视觉面积降序确定性裁剪至目标上限，优先保留大轮廓建筑面。
 * @param {Float32Array} positions - 顶点位置。
 * @param {Float32Array} uvs - 顶点 UV。
 * @param {Uint32Array} indices - 三角形索引。
 * @param {number} maxTriangles - 最大保留三角形数。
 * @returns {{ positions: Float32Array, uvs: Float32Array, indices: Uint32Array, triangleCount: number }} 裁剪结果。
 */
function pruneSmallestTrianglesDeterministically(positions, uvs, indices, maxTriangles) {
  const triCount = Math.floor(indices.length / 3);
  if (triCount <= maxTriangles) {
    return { positions, uvs, indices, triangleCount: triCount };
  }
  const scored = [];
  for (let t = 0; t < triCount; t += 1) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    const ax = positions[i1 * 3] - positions[i0 * 3];
    const ay = positions[i1 * 3 + 1] - positions[i0 * 3 + 1];
    const az = positions[i1 * 3 + 2] - positions[i0 * 3 + 2];
    const bx = positions[i2 * 3] - positions[i0 * 3];
    const by = positions[i2 * 3 + 1] - positions[i0 * 3 + 1];
    const bz = positions[i2 * 3 + 2] - positions[i0 * 3 + 2];
    const twiceArea = Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
    scored.push({ t, twiceArea });
  }
  scored.sort((left, right) => right.twiceArea - left.twiceArea || left.t - right.t);

  const selectedIndices = new Uint32Array(maxTriangles * 3);
  const oldToNew = new Int32Array(positions.length / 3).fill(-1);
  const compactPositions = [];
  const compactUvs = [];
  let nextVert = 0;

  for (let k = 0; k < maxTriangles; k += 1) {
    const srcTri = scored[k].t;
    for (let corner = 0; corner < 3; corner += 1) {
      const oldIdx = indices[srcTri * 3 + corner];
      let mapped = oldToNew[oldIdx];
      if (mapped === -1) {
        mapped = nextVert;
        nextVert += 1;
        oldToNew[oldIdx] = mapped;
        compactPositions.push(positions[oldIdx * 3], positions[oldIdx * 3 + 1], positions[oldIdx * 3 + 2]);
        compactUvs.push(uvs[oldIdx * 2], uvs[oldIdx * 2 + 1]);
      }
      selectedIndices[k * 3 + corner] = mapped;
    }
  }

  return {
    positions: Float32Array.from(compactPositions),
    uvs: Float32Array.from(compactUvs),
    indices: selectedIndices,
    triangleCount: maxTriangles,
  };
}

/**
 * 对单个合并后的材质桶网格执行自适应确定性减面，保证达到目标压降率并重算法线。
 * @param {{ positions: Float32Array, uvs: Float32Array, indices: Uint32Array }} bucketMesh - 源合并桶网格。
 * @param {object} [options] - 减面配置。
 * @param {number} [options.targetRatio=0.25] - 目标保留面数比例（如 0.25 表示压降 75%）。
 * @returns {{
 *   positions: Float32Array,
 *   normals: Float32Array,
 *   uvs: Float32Array,
 *   indices: Uint32Array,
 *   sourceTriangles: number,
 *   hlodTriangles: number,
 *   chosenCellSize: number
 * }} 减面后网格。
 */
export function decimateBucketMesh(bucketMesh, options = {}) {
  const sourceTriangles = Math.floor(bucketMesh.indices.length / 3);
  if (sourceTriangles === 0) {
    return {
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      uvs: new Float32Array(0),
      indices: new Uint32Array(0),
      sourceTriangles: 0,
      hlodTriangles: 0,
      chosenCellSize: 0,
    };
  }

  const targetRatio = Math.min(0.95, Math.max(0.05, options.targetRatio ?? 0.25));
  const maxAllowedRatio = Math.min(0.4, Math.max(targetRatio * 1.25, targetRatio));
  const targetTriangles = Math.max(4, Math.floor(sourceTriangles * targetRatio));
  const maxAllowedTriangles = Math.max(4, Math.floor(sourceTriangles * maxAllowedRatio));

  const { aabb } = computeBoundsFromPositions(bucketMesh.positions);
  const extentX = Math.max(0.01, aabb.max[0] - aabb.min[0]);
  const extentY = Math.max(0.01, aabb.max[1] - aabb.min[1]);
  const extentZ = Math.max(0.01, aabb.max[2] - aabb.min[2]);
  const maxExtent = Math.max(extentX, extentY, extentZ);

  let lowCell = maxExtent / 1024;
  let highCell = maxExtent / 3;
  let bestCandidate = null;
  let bestCell = lowCell;

  for (let iteration = 0; iteration < 12; iteration += 1) {
    const midCell = (lowCell + highCell) * 0.5;
    const result = runSpatialVertexClusteringPass(
      bucketMesh.positions,
      bucketMesh.uvs,
      bucketMesh.indices,
      aabb,
      midCell
    );

    if (result.triangleCount >= 4) {
      if (
        !bestCandidate ||
        Math.abs(result.triangleCount - targetTriangles) <
          Math.abs(bestCandidate.triangleCount - targetTriangles)
      ) {
        bestCandidate = result;
        bestCell = midCell;
      }
    }

    if (result.triangleCount > targetTriangles) {
      lowCell = midCell;
    } else {
      highCell = midCell;
    }
  }

  let selected = bestCandidate;
  if (!selected || selected.triangleCount === 0) {
    selected = {
      positions: bucketMesh.positions,
      uvs: bucketMesh.uvs,
      indices: bucketMesh.indices,
      triangleCount: sourceTriangles,
    };
  }

  // 若聚类步长离散导致面数略高于硬门禁上限（例如需保证 >=60% 降面），再以大面优先确定性精剪
  if (sourceTriangles >= 12 && selected.triangleCount > maxAllowedTriangles) {
    selected = pruneSmallestTrianglesDeterministically(
      selected.positions,
      selected.uvs,
      selected.indices,
      Math.max(targetTriangles, Math.min(maxAllowedTriangles, selected.triangleCount))
    );
  }

  const normals = recomputeVertexNormals(selected.positions, selected.indices);
  return {
    positions: selected.positions,
    normals,
    uvs: selected.uvs,
    indices: selected.indices,
    sourceTriangles,
    hlodTriangles: selected.triangleCount,
    chosenCellSize: Number(bestCell.toFixed(4)),
  };
}

/**
 * 将 100m 区块内全部静态实体的几何网格变换到区块局部原点，按 opaque/alphaTest 分桶合并并减面。
 * @param {object} chunkInput - 区块输入描述。
 * @param {string} chunkInput.chunkKey - 区块键（如 "chunk_0_0"）。
 * @param {[number, number, number]} [chunkInput.chunkOrigin=[0, 0, 0]] - 区块局部原点（世界坐标）。
 * @param {number} [chunkInput.chunkSizeMeters=100] - 区块边长（米）。
 * @param {Array<{
 *   id: string,
 *   positions: Float32Array | number[],
 *   uvs?: Float32Array | number[] | null,
 *   indices: Uint32Array | number[],
 *   transform?: object | Float32Array | number[] | null,
 *   materialBucket?: 'opaque' | 'alphaTest',
 *   uvRect?: [number, number, number, number]
 * }>} chunkInput.entities - 区块内静态实体网格数组。
 * @param {object} [options] - 合并与减面参数。
 * @param {number} [options.targetRatio=0.25] - 目标保留面数比例。
 * @returns {object} 合并减面后的区块 HLOD 结构。
 */
export function mergeAndDecimateChunkMeshes(chunkInput, options = {}) {
  const chunkKey = chunkInput.chunkKey || 'chunk_0_0';
  const chunkOrigin = chunkInput.chunkOrigin || [0, 0, 0];
  const chunkSizeMeters = chunkInput.chunkSizeMeters || DEFAULT_CHUNK_SIZE_METERS;
  const entities = Array.isArray(chunkInput.entities) ? chunkInput.entities : [];

  if (entities.length === 0) {
    throw new Error(`区块 ${chunkKey} 缺少可合并的静态实体网格`);
  }

  const rawBuckets = {
    [HLOD_MATERIAL_BUCKETS.OPAQUE]: { positions: [], uvs: [], indices: [], sourceDrawCalls: 0 },
    [HLOD_MATERIAL_BUCKETS.ALPHA_TEST]: { positions: [], uvs: [], indices: [], sourceDrawCalls: 0 },
  };

  let totalSourceTriangles = 0;
  let totalSourceDrawCalls = 0;

  for (const entity of entities) {
    const bucketName = entity.materialBucket === HLOD_MATERIAL_BUCKETS.ALPHA_TEST
      ? HLOD_MATERIAL_BUCKETS.ALPHA_TEST
      : HLOD_MATERIAL_BUCKETS.OPAQUE;
    const bucket = rawBuckets[bucketName];

    const srcPositions = entity.positions instanceof Float32Array
      ? entity.positions
      : Float32Array.from(entity.positions || []);
    const vertexCount = Math.floor(srcPositions.length / 3);
    if (vertexCount === 0) continue;

    const srcUvs = entity.uvs && entity.uvs.length >= vertexCount * 2
      ? (entity.uvs instanceof Float32Array ? entity.uvs : Float32Array.from(entity.uvs))
      : null;
    const srcIndices = entity.indices instanceof Uint32Array
      ? entity.indices
      : Uint32Array.from(entity.indices || []);
    if (srcIndices.length < 3) continue;

    const matrix = composeTransformMatrix4(entity.transform);
    const baseVertex = bucket.positions.length / 3;
    const uvRect = entity.uvRect || [0, 0, 1, 1]; // [u0, v0, uScale, vScale]

    for (let i = 0; i < vertexCount; i += 1) {
      const px = srcPositions[i * 3];
      const py = srcPositions[i * 3 + 1];
      const pz = srcPositions[i * 3 + 2];
      const wx = matrix[0] * px + matrix[4] * py + matrix[8] * pz + matrix[12];
      const wy = matrix[1] * px + matrix[5] * py + matrix[9] * pz + matrix[13];
      const wz = matrix[2] * px + matrix[6] * py + matrix[10] * pz + matrix[14];
      // 归入区块局部原点，彻底免疫 100m 整格漂移
      bucket.positions.push(wx - chunkOrigin[0], wy - chunkOrigin[1], wz - chunkOrigin[2]);

      const rawU = srcUvs ? srcUvs[i * 2] : 0.5;
      const rawV = srcUvs ? srcUvs[i * 2 + 1] : 0.5;
      const wrappedU = ((rawU % 1) + 1) % 1;
      const wrappedV = ((rawV % 1) + 1) % 1;
      bucket.uvs.push(uvRect[0] + wrappedU * uvRect[2], uvRect[1] + wrappedV * uvRect[3]);
    }

    let validTriangles = 0;
    for (let t = 0; t + 2 < srcIndices.length; t += 3) {
      const i0 = srcIndices[t];
      const i1 = srcIndices[t + 1];
      const i2 = srcIndices[t + 2];
      if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) continue;
      if (i0 === i1 || i1 === i2 || i2 === i0) continue;
      bucket.indices.push(baseVertex + i0, baseVertex + i1, baseVertex + i2);
      validTriangles += 1;
    }

    if (validTriangles > 0) {
      totalSourceTriangles += validTriangles;
      totalSourceDrawCalls += 1;
      bucket.sourceDrawCalls += 1;
    }
  }

  const decimatedBuckets = [];
  const allFinalPositions = [];
  let totalHlodTriangles = 0;

  for (const bucketName of [HLOD_MATERIAL_BUCKETS.OPAQUE, HLOD_MATERIAL_BUCKETS.ALPHA_TEST]) {
    const raw = rawBuckets[bucketName];
    if (raw.indices.length === 0) continue;
    const decimated = decimateBucketMesh(
      {
        positions: Float32Array.from(raw.positions),
        uvs: Float32Array.from(raw.uvs),
        indices: Uint32Array.from(raw.indices),
      },
      options
    );
    if (decimated.hlodTriangles === 0) continue;
    decimatedBuckets.push({
      materialBucket: bucketName,
      ...decimated,
    });
    totalHlodTriangles += decimated.hlodTriangles;
    for (let i = 0; i < decimated.positions.length; i += 1) {
      allFinalPositions.push(decimated.positions[i]);
    }
  }

  const { aabb, boundingSphere } = computeBoundsFromPositions(Float32Array.from(allFinalPositions));
  const reductionRatio = totalSourceTriangles > 0
    ? Number(((totalSourceTriangles - totalHlodTriangles) / totalSourceTriangles).toFixed(4))
    : 0;

  return {
    chunkKey,
    chunkOrigin,
    chunkSizeMeters,
    tier: 1,
    ringRangeMeters: [...DEFAULT_HLOD_RING_RANGE_METERS],
    sourceEntityCount: entities.length,
    sourceDrawCalls: totalSourceDrawCalls,
    drawCallCount: decimatedBuckets.length,
    sourceTriangles: totalSourceTriangles,
    hlodTriangles: totalHlodTriangles,
    reductionRatio,
    aabb,
    boundingSphere,
    buckets: decimatedBuckets,
  };
}

/**
 * 将合并减面后的区块 HLOD 网格封装为严格合法的标准 GLB 2.0 二进制缓冲（<= 2 DrawCall）。
 * @param {object} mergedChunk - mergeAndDecimateChunkMeshes 输出对象。
 * @param {object} [options] - 可选附带元数据。
 * @param {string | null} [options.sharedTextureKtx2=null] - 关联的区块共享低清 KTX2 相对路径。
 * @returns {Uint8Array} 标准二进制 GLB 2.0 缓冲。
 */
export function encodeHlodToGlb(mergedChunk, options = {}) {
  if (!mergedChunk || !Array.isArray(mergedChunk.buckets) || mergedChunk.buckets.length === 0) {
    throw new Error('HLOD 合并结果为空，无法编码为 GLB 2.0');
  }
  if (mergedChunk.buckets.length > 2) {
    throw new Error(`HLOD 材质桶数量超限：期望 <= 2，实际 ${mergedChunk.buckets.length}`);
  }

  const binChunks = [];
  let binCursor = 0;
  const bufferViews = [];
  const accessors = [];
  const materials = [];
  const primitives = [];

  function appendBinaryChunk(typedArray, target) {
    const rawBytes = new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength);
    const alignedOffset = alignUp4(binCursor);
    const padBefore = alignedOffset - binCursor;
    if (padBefore > 0) {
      binChunks.push(new Uint8Array(padBefore));
      binCursor = alignedOffset;
    }
    const byteOffset = binCursor;
    binChunks.push(rawBytes.slice());
    binCursor += rawBytes.byteLength;

    const bufferViewIndex = bufferViews.length;
    const bv = {
      buffer: 0,
      byteOffset,
      byteLength: rawBytes.byteLength,
    };
    if (target) bv.target = target;
    bufferViews.push(bv);
    return bufferViewIndex;
  }

  for (let bucketIndex = 0; bucketIndex < mergedChunk.buckets.length; bucketIndex += 1) {
    const bucket = mergedChunk.buckets[bucketIndex];
    const vertexCount = bucket.positions.length / 3;
    const { aabb } = computeBoundsFromPositions(bucket.positions);

    const posBv = appendBinaryChunk(bucket.positions, 34962); // ARRAY_BUFFER
    const posAccessor = accessors.length;
    accessors.push({
      bufferView: posBv,
      componentType: 5126,
      count: vertexCount,
      type: 'VEC3',
      min: aabb.min,
      max: aabb.max,
    });

    const normBv = appendBinaryChunk(bucket.normals, 34962);
    const normAccessor = accessors.length;
    accessors.push({
      bufferView: normBv,
      componentType: 5126,
      count: vertexCount,
      type: 'VEC3',
    });

    const uvBv = appendBinaryChunk(bucket.uvs, 34962);
    const uvAccessor = accessors.length;
    accessors.push({
      bufferView: uvBv,
      componentType: 5126,
      count: vertexCount,
      type: 'VEC2',
    });

    const useUint16 = vertexCount <= 65535;
    const indexArray = useUint16 ? Uint16Array.from(bucket.indices) : bucket.indices;
    const idxBv = appendBinaryChunk(indexArray, 34963); // ELEMENT_ARRAY_BUFFER
    const idxAccessor = accessors.length;
    accessors.push({
      bufferView: idxBv,
      componentType: useUint16 ? 5123 : 5125,
      count: indexArray.length,
      type: 'SCALAR',
    });

    const isAlphaTest = bucket.materialBucket === HLOD_MATERIAL_BUCKETS.ALPHA_TEST;
    const materialIndex = materials.length;
    materials.push({
      name: `FT_HLOD_${mergedChunk.chunkKey}_${bucket.materialBucket}`,
      pbrMetallicRoughness: {
        baseColorFactor: [1, 1, 1, 1],
        metallicFactor: 0.15,
        roughnessFactor: 0.85,
      },
      alphaMode: isAlphaTest ? 'MASK' : 'OPAQUE',
      ...(isAlphaTest ? { alphaCutoff: 0.5, doubleSided: true } : { doubleSided: false }),
      extras: {
        materialBucket: bucket.materialBucket,
        sharedTextureKtx2: options.sharedTextureKtx2 || null,
      },
    });

    primitives.push({
      attributes: {
        POSITION: posAccessor,
        NORMAL: normAccessor,
        TEXCOORD_0: uvAccessor,
      },
      indices: idxAccessor,
      material: materialIndex,
      mode: 4,
    });
  }

  const alignedBinLength = alignUp4(binCursor);
  if (alignedBinLength > binCursor) {
    binChunks.push(new Uint8Array(alignedBinLength - binCursor));
    binCursor = alignedBinLength;
  }

  const gltfJson = {
    asset: {
      version: '2.0',
      generator: 'FTCommonTools/hlod-bake-pipeline 0.0.1.23',
    },
    scene: 0,
    scenes: [{ name: `HLOD_${mergedChunk.chunkKey}`, nodes: [0] }],
    nodes: [
      {
        name: `HLOD_${mergedChunk.chunkKey}`,
        mesh: 0,
        extras: {
          ftHlod: {
            chunkKey: mergedChunk.chunkKey,
            tier: mergedChunk.tier,
            ringRangeMeters: mergedChunk.ringRangeMeters,
            drawCallCount: mergedChunk.drawCallCount,
            sourceTriangles: mergedChunk.sourceTriangles,
            hlodTriangles: mergedChunk.hlodTriangles,
            reductionRatio: mergedChunk.reductionRatio,
            aabb: mergedChunk.aabb,
            boundingSphere: mergedChunk.boundingSphere,
            sharedTextureKtx2: options.sharedTextureKtx2 || null,
          },
        },
      },
    ],
    meshes: [{ name: `Mesh_HLOD_${mergedChunk.chunkKey}`, primitives }],
    materials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: alignedBinLength }],
  };

  const jsonRaw = Buffer.from(JSON.stringify(gltfJson), 'utf8');
  const jsonPaddedLength = alignUp4(jsonRaw.byteLength);
  const jsonPadded = new Uint8Array(jsonPaddedLength);
  jsonPadded.fill(0x20); // JSON 块尾部必须用空格 0x20 对齐
  jsonPadded.set(jsonRaw, 0);

  const totalLength = 12 + 8 + jsonPaddedLength + 8 + alignedBinLength;
  const output = new Uint8Array(totalLength);
  const view = new DataView(output.buffer);

  // GLB Header (12 bytes)
  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, GLB_VERSION, true);
  view.setUint32(8, totalLength, true);

  // JSON Chunk
  view.setUint32(12, jsonPaddedLength, true);
  view.setUint32(16, GLB_CHUNK_TYPE_JSON, true);
  output.set(jsonPadded, 20);

  // BIN Chunk
  const binHeaderOffset = 20 + jsonPaddedLength;
  view.setUint32(binHeaderOffset, alignedBinLength, true);
  view.setUint32(binHeaderOffset + 4, GLB_CHUNK_TYPE_BIN, true);

  let writeCursor = binHeaderOffset + 8;
  for (const piece of binChunks) {
    output.set(piece, writeCursor);
    writeCursor += piece.byteLength;
  }

  return output;
}
