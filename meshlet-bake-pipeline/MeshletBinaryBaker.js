// MeshletBinaryBaker.js — 零跨模块依赖离线 64-Tri Meshlet 预切与 .mlet.bin 编解码校验器。
// 严格 100% 字节级对齐 FTEngine/gpu-driven-render (v0.0.1.8)：
//   - 3D 莫顿码 (30-bit Z-Order) 空间聚类排序
//   - 固定 64-Tri (192 顶角槽位，末尾补退化首顶点三角形)
//   - Ritter 紧致包围球 (+1e-4 防抖 + 动态蒙皮 animPadMeters)
//   - 背面法线锥 (axis, cutoff = sin(halfAngle)，半顶角 >= 85° 或双面/蒙皮置 1.0)
//   - 16B 对齐全局顶点 (48B/vert) + MeshletDescriptor (48B/meshlet) + 32B FTML 头部编码 (.mlet.bin)

export const MESHLET_MAX_TRIANGLES = 64;
export const MESHLET_MAX_VERTICES = 64;
export const MESHLET_FIXED_INDEX_COUNT = MESHLET_MAX_TRIANGLES * 3; // 192

export const MATERIAL_BUCKETS = Object.freeze({
  OPAQUE_PBR: 0,
  ALPHA_TEST: 1,
  TRANSPARENT_WBOIT: 2,
  TRANSPARENT_ALPHA_SORTED: 3,
  TRANSPARENT_ADDITIVE: 4,
});

export const MESHLET_FLAGS = Object.freeze({
  NONE: 0,
  IS_SKINNED: 1 << 0,
  DOUBLE_SIDED: 1 << 1,
  ALPHA_TEST: 1 << 2,
  TRANSPARENT: 1 << 3,
});

export const GPU_LAYOUT_STRIDES = Object.freeze({
  VERTEX_FLOATS: 12,
  VERTEX_BYTES: 48,
  MESHLET_DESCRIPTOR_WORDS: 12,
  MESHLET_DESCRIPTOR_BYTES: 48,
});

export const MESHLET_BINARY_MAGIC = 0x4c4d5446; // 'FTML' (Little-Endian)
export const MESHLET_BINARY_VERSION = 1;

function sanitizeFinite(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function clampScalar(value, minValue, maxValue) {
  if (value < minValue) return minValue;
  if (value > maxValue) return maxValue;
  return value;
}

function alignUp4(byteLength) {
  return (byteLength + 3) & ~3;
}

export function resolveMaterialBucket(bucketOrName) {
  if (typeof bucketOrName === 'number' && Number.isInteger(bucketOrName)) {
    if (bucketOrName >= 0 && bucketOrName <= 4) return bucketOrName;
  }
  const key = String(bucketOrName || '').toLowerCase();
  if (key === 'alpha_test' || key === 'alphatest') return MATERIAL_BUCKETS.ALPHA_TEST;
  if (key === 'transparent_wboit' || key === 'wboit' || key === 'transparent') {
    return MATERIAL_BUCKETS.TRANSPARENT_WBOIT;
  }
  if (key === 'transparent_alpha_sorted' || key === 'alpha_blend' || key === 'sorted_alpha_blend') {
    return MATERIAL_BUCKETS.TRANSPARENT_ALPHA_SORTED;
  }
  if (key === 'transparent_additive' || key === 'additive') {
    return MATERIAL_BUCKETS.TRANSPARENT_ADDITIVE;
  }
  return MATERIAL_BUCKETS.OPAQUE_PBR;
}

function expandBits10(v) {
  let x = v & 0x3ff;
  x = (x | (x << 16)) & 0x030000ff;
  x = (x | (x << 8)) & 0x0300f00f;
  x = (x | (x << 4)) & 0x030c30c3;
  x = (x | (x << 2)) & 0x09249249;
  return x >>> 0;
}

function encodeMorton3D(nx, ny, nz) {
  const ix = Math.min(1023, Math.max(0, Math.floor(nx * 1023)));
  const iy = Math.min(1023, Math.max(0, Math.floor(ny * 1023)));
  const iz = Math.min(1023, Math.max(0, Math.floor(nz * 1023)));
  return ((expandBits10(ix) << 2) | (expandBits10(iy) << 1) | expandBits10(iz)) >>> 0;
}

function computeSmoothVertexNormals(positions, indices) {
  const vertCount = Math.floor(positions.length / 3);
  const normals = new Float32Array(vertCount * 3);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const i0 = indices[i] * 3;
    const i1 = indices[i + 1] * 3;
    const i2 = indices[i + 2] * 3;
    const ax = positions[i1] - positions[i0];
    const ay = positions[i1 + 1] - positions[i0 + 1];
    const az = positions[i1 + 2] - positions[i0 + 2];
    const bx = positions[i2] - positions[i0];
    const by = positions[i2 + 1] - positions[i0 + 1];
    const bz = positions[i2 + 2] - positions[i0 + 2];
    const nx = ay * bz - az * by;
    const ny = az * bx - ax * bz;
    const nz = ax * by - ay * bx;
    normals[i0] += nx; normals[i0 + 1] += ny; normals[i0 + 2] += nz;
    normals[i1] += nx; normals[i1 + 1] += ny; normals[i1 + 2] += nz;
    normals[i2] += nx; normals[i2 + 1] += ny; normals[i2 + 2] += nz;
  }
  for (let v = 0; v < vertCount; v += 1) {
    const base = v * 3;
    const len = Math.hypot(normals[base], normals[base + 1], normals[base + 2]);
    if (len > 1e-6) {
      normals[base] /= len;
      normals[base + 1] /= len;
      normals[base + 2] /= len;
    } else {
      normals[base] = 0;
      normals[base + 1] = 1;
      normals[base + 2] = 0;
    }
  }
  return normals;
}

function computeBoundingSphereFromVertexIndices(positions, uniqueVertexIndices, extraRadiusPad = 0) {
  if (uniqueVertexIndices.length === 0) {
    return { x: 0, y: 0, z: 0, radius: Math.max(0.01, extraRadiusPad) };
  }

  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;

  for (let i = 0; i < uniqueVertexIndices.length; i += 1) {
    const b = uniqueVertexIndices[i] * 3;
    const x = positions[b];
    const y = positions[b + 1];
    const z = positions[b + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  let cx = (minX + maxX) * 0.5;
  let cy = (minY + maxY) * 0.5;
  let cz = (minZ + maxZ) * 0.5;
  let radiusSq = 0;

  for (let i = 0; i < uniqueVertexIndices.length; i += 1) {
    const b = uniqueVertexIndices[i] * 3;
    const dx = positions[b] - cx;
    const dy = positions[b + 1] - cy;
    const dz = positions[b + 2] - cz;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > radiusSq) radiusSq = d2;
  }

  let radius = Math.sqrt(radiusSq);
  for (let i = 0; i < uniqueVertexIndices.length; i += 1) {
    const b = uniqueVertexIndices[i] * 3;
    const dx = positions[b] - cx;
    const dy = positions[b + 1] - cy;
    const dz = positions[b + 2] - cz;
    const dist = Math.hypot(dx, dy, dz);
    if (dist > radius && dist > 1e-6) {
      const nextRadius = (radius + dist) * 0.5;
      const shift = (nextRadius - radius) / dist;
      cx += dx * shift;
      cy += dy * shift;
      cz += dz * shift;
      radius = nextRadius;
    }
  }

  return {
    x: cx,
    y: cy,
    z: cz,
    radius: radius + 1e-4 + Math.max(0, extraRadiusPad),
  };
}

function computeBackfaceNormalCone(faceNormals, disableConeCulling) {
  if (disableConeCulling || faceNormals.length === 0) {
    return { x: 0, y: 1, z: 0, cutoff: 1.0 };
  }

  let ax = 0;
  let ay = 0;
  let az = 0;
  for (let i = 0; i < faceNormals.length; i += 1) {
    ax += faceNormals[i].x;
    ay += faceNormals[i].y;
    az += faceNormals[i].z;
  }
  const axisLen = Math.hypot(ax, ay, az);
  if (axisLen < 1e-5) {
    return { x: 0, y: 1, z: 0, cutoff: 1.0 };
  }
  ax /= axisLen;
  ay /= axisLen;
  az /= axisLen;

  let minDot = 1.0;
  for (let i = 0; i < faceNormals.length; i += 1) {
    const n = faceNormals[i];
    const d = ax * n.x + ay * n.y + az * n.z;
    if (d < minDot) minDot = d;
  }

  if (minDot <= 0.0872) {
    return { x: ax, y: ay, z: az, cutoff: 1.0 };
  }

  const sinHalfAngle = Math.sqrt(Math.max(0, 1 - minDot * minDot));
  return {
    x: ax,
    y: ay,
    z: az,
    cutoff: clampScalar(sinHalfAngle, 0, 1),
  };
}

/**
 * 构建 64-Tri Meshlet 资产（与 FTEngine/gpu-driven-render/MeshletBuilder.js 逐字节等价）。
 */
export function buildMeshletsFromGeometry(geometryInput, options = {}) {
  const positions =
    geometryInput?.positions || geometryInput?.attributes?.position?.array || null;
  if (!positions || positions.length < 9) {
    throw new Error('buildMeshletsFromGeometry 需要至少 1 个三角形的 positions 数据');
  }

  const vertexCount = Math.floor(positions.length / 3);
  const rawIndices =
    geometryInput?.indices ||
    geometryInput?.index?.array ||
    (() => {
      const seq = new Uint32Array(vertexCount);
      for (let i = 0; i < vertexCount; i += 1) seq[i] = i;
      return seq;
    })();

  const triangleCount = Math.floor(rawIndices.length / 3);
  if (triangleCount <= 0) {
    throw new Error('buildMeshletsFromGeometry 三角形数量必须 > 0');
  }

  const normals =
    geometryInput?.normals ||
    geometryInput?.attributes?.normal?.array ||
    computeSmoothVertexNormals(positions, rawIndices);
  const uvs = geometryInput?.uvs || geometryInput?.attributes?.uv?.array || null;

  const materialBucket = resolveMaterialBucket(options.materialBucket ?? MATERIAL_BUCKETS.OPAQUE_PBR);
  const alphaCutoff = clampScalar(
    sanitizeFinite(
      options.alphaCutoff,
      materialBucket === MATERIAL_BUCKETS.ALPHA_TEST ? 0.5 : 0.0
    ),
    0,
    1
  );
  const materialId = Math.max(0, Math.floor(sanitizeFinite(options.materialId, 0)));
  const isSkinned = Boolean(options.isSkinned);
  const doubleSided = Boolean(options.doubleSided);
  const animPadMeters = isSkinned ? Math.max(0, sanitizeFinite(options.animPadMeters, 0.45)) : 0;
  const maxTris = clampScalar(
    Math.floor(sanitizeFinite(options.maxTrianglesPerMeshlet, MESHLET_MAX_TRIANGLES)),
    4,
    MESHLET_MAX_TRIANGLES
  );
  const normalAwareClustering = Boolean(options.normalAwareClustering) && !isSkinned && !doubleSided;

  let flags = MESHLET_FLAGS.NONE;
  if (isSkinned) flags |= MESHLET_FLAGS.IS_SKINNED;
  if (doubleSided) flags |= MESHLET_FLAGS.DOUBLE_SIDED;
  if (materialBucket === MATERIAL_BUCKETS.ALPHA_TEST) flags |= MESHLET_FLAGS.ALPHA_TEST;
  if (materialBucket >= MATERIAL_BUCKETS.TRANSPARENT_WBOIT) flags |= MESHLET_FLAGS.TRANSPARENT;

  let minCx = Infinity, maxCx = -Infinity;
  let minCy = Infinity, maxCy = -Infinity;
  let minCz = Infinity, maxCz = -Infinity;
  const triCentroids = new Float32Array(triangleCount * 3);

  for (let t = 0; t < triangleCount; t += 1) {
    const i0 = rawIndices[t * 3] * 3;
    const i1 = rawIndices[t * 3 + 1] * 3;
    const i2 = rawIndices[t * 3 + 2] * 3;
    const cx = (positions[i0] + positions[i1] + positions[i2]) / 3;
    const cy = (positions[i0 + 1] + positions[i1 + 1] + positions[i2 + 1]) / 3;
    const cz = (positions[i0 + 2] + positions[i1 + 2] + positions[i2 + 2]) / 3;
    triCentroids[t * 3] = cx;
    triCentroids[t * 3 + 1] = cy;
    triCentroids[t * 3 + 2] = cz;
    if (cx < minCx) minCx = cx; if (cx > maxCx) maxCx = cx;
    if (cy < minCy) minCy = cy; if (cy > maxCy) maxCy = cy;
    if (cz < minCz) minCz = cz; if (cz > maxCz) maxCz = cz;
  }

  const spanX = Math.max(1e-5, maxCx - minCx);
  const spanY = Math.max(1e-5, maxCy - minCy);
  const spanZ = Math.max(1e-5, maxCz - minCz);

  const sortedTriOrder = new Array(triangleCount);
  for (let t = 0; t < triangleCount; t += 1) {
    const nx = (triCentroids[t * 3] - minCx) / spanX;
    const ny = (triCentroids[t * 3 + 1] - minCy) / spanY;
    const nz = (triCentroids[t * 3 + 2] - minCz) / spanZ;
    let normalBucket = 0;
    if (normalAwareClustering) {
      const i0 = rawIndices[t * 3] * 3;
      const i1 = rawIndices[t * 3 + 1] * 3;
      const i2 = rawIndices[t * 3 + 2] * 3;
      const e1x = positions[i1] - positions[i0];
      const e1y = positions[i1 + 1] - positions[i0 + 1];
      const e1z = positions[i1 + 2] - positions[i0 + 2];
      const e2x = positions[i2] - positions[i0];
      const e2y = positions[i2 + 1] - positions[i0 + 1];
      const e2z = positions[i2 + 2] - positions[i0 + 2];
      const fnx = e1y * e2z - e1z * e2y;
      const fny = e1z * e2x - e1x * e2z;
      const fnz = e1x * e2y - e1y * e2x;
      const ax = Math.abs(fnx);
      const ay = Math.abs(fny);
      const az = Math.abs(fnz);
      if (ax >= ay && ax >= az) normalBucket = fnx >= 0 ? 0 : 1;
      else if (ay >= ax && ay >= az) normalBucket = fny >= 0 ? 2 : 3;
      else normalBucket = fnz >= 0 ? 4 : 5;
    }
    sortedTriOrder[t] = { triIndex: t, normalBucket, morton: encodeMorton3D(nx, ny, nz) };
  }
  if (normalAwareClustering) {
    sortedTriOrder.sort(
      (a, b) => a.normalBucket - b.normalBucket || a.morton - b.morton || a.triIndex - b.triIndex
    );
  } else {
    sortedTriOrder.sort((a, b) => a.morton - b.morton || a.triIndex - b.triIndex);
  }

  // 构建待切分的 Meshlet 连续三角形区间（常规模式整段均分；法线聚类模式在桶边界断块，确保每个 Meshlet 法线高度同向）
  const meshletRanges = [];
  if (normalAwareClustering) {
    let cursor = 0;
    while (cursor < triangleCount) {
      const bucket = sortedTriOrder[cursor].normalBucket;
      let bucketEnd = cursor + 1;
      while (bucketEnd < triangleCount && sortedTriOrder[bucketEnd].normalBucket === bucket) {
        bucketEnd += 1;
      }
      for (let start = cursor; start < bucketEnd; start += maxTris) {
        meshletRanges.push({ start, end: Math.min(bucketEnd, start + maxTris) });
      }
      cursor = bucketEnd;
    }
  } else {
    for (let start = 0; start < triangleCount; start += maxTris) {
      meshletRanges.push({ start, end: Math.min(triangleCount, start + maxTris) });
    }
  }

  const vertexData = new Float32Array(vertexCount * GPU_LAYOUT_STRIDES.VERTEX_FLOATS);
  for (let v = 0; v < vertexCount; v += 1) {
    const dst = v * GPU_LAYOUT_STRIDES.VERTEX_FLOATS;
    const p = v * 3;
    vertexData[dst + 0] = positions[p];
    vertexData[dst + 1] = positions[p + 1];
    vertexData[dst + 2] = positions[p + 2];
    vertexData[dst + 3] = 0;
    vertexData[dst + 4] = normals[p] ?? 0;
    vertexData[dst + 5] = normals[p + 1] ?? 1;
    vertexData[dst + 6] = normals[p + 2] ?? 0;
    vertexData[dst + 7] = 0;
    vertexData[dst + 8] = uvs ? uvs[v * 2] ?? 0 : 0;
    vertexData[dst + 9] = uvs ? uvs[v * 2 + 1] ?? 0 : 0;
    vertexData[dst + 10] = materialId;
    vertexData[dst + 11] = alphaCutoff;
  }

  const meshletCount = meshletRanges.length;
  const indexData = new Uint32Array(meshletCount * MESHLET_FIXED_INDEX_COUNT);
  const descBuffer = new ArrayBuffer(meshletCount * GPU_LAYOUT_STRIDES.MESHLET_DESCRIPTOR_BYTES);
  const descriptorWords = new Uint32Array(descBuffer);
  const descriptorFloats = new Float32Array(descBuffer);
  const meshlets = [];

  const disableConeCulling = isSkinned || doubleSided;

  for (let m = 0; m < meshletCount; m += 1) {
    const startTri = meshletRanges[m].start;
    const endTri = meshletRanges[m].end;
    const triCountInBlock = endTri - startTri;
    const indexOffset = m * MESHLET_FIXED_INDEX_COUNT;

    const uniqueVertSet = new Set();
    const faceNormals = [];

    for (let k = 0; k < triCountInBlock; k += 1) {
      const origTri = sortedTriOrder[startTri + k].triIndex;
      const v0 = rawIndices[origTri * 3];
      const v1 = rawIndices[origTri * 3 + 1];
      const v2 = rawIndices[origTri * 3 + 2];

      indexData[indexOffset + k * 3 + 0] = v0;
      indexData[indexOffset + k * 3 + 1] = v1;
      indexData[indexOffset + k * 3 + 2] = v2;

      uniqueVertSet.add(v0);
      uniqueVertSet.add(v1);
      uniqueVertSet.add(v2);

      const p0 = v0 * 3, p1 = v1 * 3, p2 = v2 * 3;
      const e1x = positions[p1] - positions[p0];
      const e1y = positions[p1 + 1] - positions[p0 + 1];
      const e1z = positions[p1 + 2] - positions[p0 + 2];
      const e2x = positions[p2] - positions[p0];
      const e2y = positions[p2 + 1] - positions[p0 + 1];
      const e2z = positions[p2 + 2] - positions[p0 + 2];
      const fnx = e1y * e2z - e1z * e2y;
      const fny = e1z * e2x - e1x * e2z;
      const fnz = e1x * e2y - e1y * e2x;
      const flen = Math.hypot(fnx, fny, fnz);
      if (flen > 1e-8) {
        faceNormals.push({ x: fnx / flen, y: fny / flen, z: fnz / flen });
      }
    }

    const padVertex = triCountInBlock > 0 ? indexData[indexOffset] : 0;
    for (let k = triCountInBlock; k < MESHLET_MAX_TRIANGLES; k += 1) {
      indexData[indexOffset + k * 3 + 0] = padVertex;
      indexData[indexOffset + k * 3 + 1] = padVertex;
      indexData[indexOffset + k * 3 + 2] = padVertex;
    }

    const boundSphere = computeBoundingSphereFromVertexIndices(
      positions,
      Array.from(uniqueVertSet),
      animPadMeters
    );
    const cone = computeBackfaceNormalCone(faceNormals, disableConeCulling);

    const descBase = m * GPU_LAYOUT_STRIDES.MESHLET_DESCRIPTOR_WORDS;
    descriptorFloats[descBase + 0] = boundSphere.x;
    descriptorFloats[descBase + 1] = boundSphere.y;
    descriptorFloats[descBase + 2] = boundSphere.z;
    descriptorFloats[descBase + 3] = boundSphere.radius;
    descriptorFloats[descBase + 4] = cone.x;
    descriptorFloats[descBase + 5] = cone.y;
    descriptorFloats[descBase + 6] = cone.z;
    descriptorFloats[descBase + 7] = cone.cutoff;
    descriptorWords[descBase + 8] = 0;
    descriptorWords[descBase + 9] = indexOffset;
    descriptorWords[descBase + 10] = triCountInBlock;
    descriptorWords[descBase + 11] = flags;

    meshlets.push({
      boundSphere,
      cone,
      vertexOffset: 0,
      indexOffset,
      triCount: triCountInBlock,
      flags,
    });
  }

  return {
    vertexCount,
    triangleCount,
    meshletCount,
    materialBucket,
    flags,
    vertexData,
    indexData,
    descriptorWords,
    descriptorFloats,
    meshlets,
  };
}

/**
 * 编码为 .mlet.bin 二进制字节流（32B FTML 头部 + 16B 对齐缓冲）。
 */
export function encodeMeshletAssetBinary(meshletAsset) {
  if (!meshletAsset || !meshletAsset.vertexData || !meshletAsset.indexData || !meshletAsset.descriptorWords) {
    throw new Error('encodeMeshletAssetBinary 需要完整的 meshletAsset');
  }

  const headerBytes = 32;
  const vertexBytes = meshletAsset.vertexData.byteLength;
  const indexBytes = meshletAsset.indexData.byteLength;
  const descBytes = meshletAsset.descriptorWords.byteLength;
  const totalBytes = alignUp4(headerBytes + vertexBytes + indexBytes + descBytes);

  const buffer = new ArrayBuffer(totalBytes);
  const header = new Uint32Array(buffer, 0, 8);
  header[0] = MESHLET_BINARY_MAGIC;
  header[1] = MESHLET_BINARY_VERSION;
  header[2] = meshletAsset.vertexCount >>> 0;
  header[3] = meshletAsset.indexData.length >>> 0;
  header[4] = meshletAsset.meshletCount >>> 0;
  header[5] = meshletAsset.triangleCount >>> 0;
  header[6] = resolveMaterialBucket(meshletAsset.materialBucket) >>> 0;
  header[7] = (meshletAsset.flags || 0) >>> 0;

  let offset = headerBytes;
  new Uint8Array(buffer, offset, vertexBytes).set(
    new Uint8Array(meshletAsset.vertexData.buffer, meshletAsset.vertexData.byteOffset, vertexBytes)
  );
  offset += vertexBytes;

  new Uint8Array(buffer, offset, indexBytes).set(
    new Uint8Array(meshletAsset.indexData.buffer, meshletAsset.indexData.byteOffset, indexBytes)
  );
  offset += indexBytes;

  new Uint8Array(buffer, offset, descBytes).set(
    new Uint8Array(
      meshletAsset.descriptorWords.buffer,
      meshletAsset.descriptorWords.byteOffset,
      descBytes
    )
  );

  return buffer;
}

/**
 * 解码 .mlet.bin 二进制字节流并还原标准 meshletAsset。
 */
export function decodeMeshletAssetBinary(binaryInput) {
  const bytes =
    binaryInput instanceof ArrayBuffer
      ? new Uint8Array(binaryInput)
      : ArrayBuffer.isView(binaryInput)
      ? new Uint8Array(binaryInput.buffer, binaryInput.byteOffset, binaryInput.byteLength)
      : null;

  if (!bytes || bytes.byteLength < 32) {
    throw new Error('decodeMeshletAssetBinary 输入字节流无效或过短');
  }

  const alignedCopy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(alignedCopy).set(bytes);

  const header = new Uint32Array(alignedCopy, 0, 8);
  if (header[0] !== MESHLET_BINARY_MAGIC) {
    throw new Error(`非法 .mlet.bin 魔数: 0x${header[0].toString(16)}`);
  }
  if (header[1] !== MESHLET_BINARY_VERSION) {
    throw new Error(`不支持的 .mlet.bin 版本号: ${header[1]}`);
  }

  const vertexCount = header[2];
  const indexCount = header[3];
  const meshletCount = header[4];
  const triangleCount = header[5];
  const materialBucket = header[6];
  const flags = header[7];

  const vertexBytes = vertexCount * GPU_LAYOUT_STRIDES.VERTEX_BYTES;
  const indexBytes = indexCount * 4;
  const descBytes = meshletCount * GPU_LAYOUT_STRIDES.MESHLET_DESCRIPTOR_BYTES;
  const expectedMinBytes = 32 + vertexBytes + indexBytes + descBytes;
  if (alignedCopy.byteLength < expectedMinBytes) {
    throw new Error(`.mlet.bin 数据截断：期望至少 ${expectedMinBytes}B，实测 ${alignedCopy.byteLength}B`);
  }

  let offset = 32;
  const vertexData = new Float32Array(alignedCopy, offset, vertexCount * GPU_LAYOUT_STRIDES.VERTEX_FLOATS);
  offset += vertexBytes;
  const indexData = new Uint32Array(alignedCopy, offset, indexCount);
  offset += indexBytes;
  const descriptorWords = new Uint32Array(
    alignedCopy,
    offset,
    meshletCount * GPU_LAYOUT_STRIDES.MESHLET_DESCRIPTOR_WORDS
  );
  const descriptorFloats = new Float32Array(
    alignedCopy,
    offset,
    meshletCount * GPU_LAYOUT_STRIDES.MESHLET_DESCRIPTOR_WORDS
  );

  const meshlets = [];
  for (let i = 0; i < meshletCount; i += 1) {
    const base = i * GPU_LAYOUT_STRIDES.MESHLET_DESCRIPTOR_WORDS;
    meshlets.push({
      boundSphere: {
        x: descriptorFloats[base + 0],
        y: descriptorFloats[base + 1],
        z: descriptorFloats[base + 2],
        radius: descriptorFloats[base + 3],
      },
      cone: {
        x: descriptorFloats[base + 4],
        y: descriptorFloats[base + 5],
        z: descriptorFloats[base + 6],
        cutoff: descriptorFloats[base + 7],
      },
      vertexOffset: descriptorWords[base + 8],
      indexOffset: descriptorWords[base + 9],
      triCount: descriptorWords[base + 10],
      flags: descriptorWords[base + 11],
    });
  }

  return {
    vertexCount,
    triangleCount,
    meshletCount,
    materialBucket,
    flags,
    vertexData,
    indexData,
    descriptorWords,
    descriptorFloats,
    meshlets,
  };
}

export const decodeMeshletBinary = decodeMeshletAssetBinary;

/**
 * 强校验已解包/构建的 Meshlet 资产：零漏面、索引不越界、包围球有限且全覆盖顶点、背面法线锥有限且合法。
 * @param {object} asset - meshletAsset。
 * @returns {{ ok: boolean, errors: string[], totalTris: number, cullableConeCount: number }}
 */
export function validateMeshletAsset(asset) {
  const errors = [];
  if (!asset) {
    return { ok: false, errors: ['asset 为空'], totalTris: 0, cullableConeCount: 0 };
  }

  if (asset.meshletCount !== asset.meshlets.length) {
    errors.push(`meshletCount (${asset.meshletCount}) 与 meshlets.length (${asset.meshlets.length}) 不一致`);
  }
  if (asset.indexData.length !== asset.meshletCount * MESHLET_FIXED_INDEX_COUNT) {
    errors.push(`indexData 长度 (${asset.indexData.length}) 未按固定 192 槽位对齐`);
  }

  let totalTris = 0;
  let cullableConeCount = 0;

  for (let m = 0; m < asset.meshlets.length; m += 1) {
    const mlet = asset.meshlets[m];
    totalTris += mlet.triCount;

    if (mlet.triCount <= 0 || mlet.triCount > MESHLET_MAX_TRIANGLES) {
      errors.push(`meshlet[${m}] triCount=${mlet.triCount} 超出 [1, 64]`);
    }

    const { x, y, z, radius } = mlet.boundSphere;
    if (![x, y, z, radius].every(Number.isFinite) || radius <= 0) {
      errors.push(`meshlet[${m}] 包围球非法: (${x}, ${y}, ${z}, r=${radius})`);
    }

    const { x: cx, y: cy, z: cz, cutoff } = mlet.cone;
    const axisLen = Math.hypot(cx, cy, cz);
    if (![cx, cy, cz, cutoff].every(Number.isFinite) || cutoff < 0 || cutoff > 1.0001 || Math.abs(axisLen - 1) > 1e-2) {
      errors.push(`meshlet[${m}] 背面法线锥非法: axis=(${cx},${cy},${cz}) len=${axisLen} cutoff=${cutoff}`);
    }
    if (cutoff < 0.999) cullableConeCount += 1;

    // 校验所有有效三角形顶点索引不越界且完全落入包围球内
    for (let k = 0; k < mlet.triCount * 3; k += 1) {
      const vIdx = asset.indexData[mlet.indexOffset + k];
      if (vIdx >= asset.vertexCount) {
        errors.push(`meshlet[${m}] 顶点索引越界: ${vIdx} >= ${asset.vertexCount}`);
        break;
      }
      const vBase = vIdx * GPU_LAYOUT_STRIDES.VERTEX_FLOATS;
      const vx = asset.vertexData[vBase + 0];
      const vy = asset.vertexData[vBase + 1];
      const vz = asset.vertexData[vBase + 2];
      const dist = Math.hypot(vx - x, vy - y, vz - z);
      if (dist > radius + 1e-3) {
        errors.push(`meshlet[${m}] 顶点 ${vIdx} 超出包围球 (${dist.toFixed(5)} > ${radius.toFixed(5)})`);
        break;
      }
    }
  }

  if (totalTris !== asset.triangleCount) {
    errors.push(`总三角形数不一致（漏面/多面）：sum=${totalTris} !== declared=${asset.triangleCount}`);
  }

  return {
    ok: errors.length === 0,
    errors,
    totalTris,
    cullableConeCount,
  };
}
