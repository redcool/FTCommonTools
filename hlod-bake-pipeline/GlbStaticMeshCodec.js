// GlbStaticMeshCodec.js — 标准 GLB 2.0 二进制静态网格解析、完整性校验、列主序 4×4 变换矩阵与细分代理盒纯计算单元。
// 遵循 SPEC-ENG-KISS-001 规范：零外部依赖、零 DOM 依赖、零反向导入调度器、无隐式全局可变状态。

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
export function alignUp4(value) {
  return (value + 3) & ~3;
}

/**
 * 统一将 ArrayBuffer 或 TypedArray 转为 Uint8Array。
 * @param {ArrayBuffer | ArrayBufferView} input - 二进制缓冲。
 * @returns {Uint8Array} 字节视图。
 */
export function toUint8Array(input) {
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
 * @param {object | Float32Array | number[] | null} [transform] - 变换参数或直接传入 16 元素 matrix。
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
 * @param {object} [options] - 盒体尺寸与细分段数。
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
