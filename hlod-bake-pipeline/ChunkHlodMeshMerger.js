// ChunkHlodMeshMerger.js — 100m 区块静态 HLOD 合并减面与 GLB 2.0 封装主调度器。
// 遵循 SPEC-ENG-KISS-001 规范：编排 GlbStaticMeshCodec 与 SpatialMeshDecimator 纯计算子单元，
// 零外部依赖、零 DOM 依赖、100% 向后兼容重导出既有公开符号。

import {
  DEFAULT_CHUNK_SIZE_METERS,
  DEFAULT_HLOD_RING_RANGE_METERS,
  GLB_CHUNK_TYPE_BIN,
  GLB_CHUNK_TYPE_JSON,
  GLB_MAGIC,
  GLB_VERSION,
  HLOD_MATERIAL_BUCKETS,
  alignUp4,
  composeTransformMatrix4,
  createSubdividedBoxMesh,
  multiplyMatrix4,
  parseGlbStaticMeshes,
  validateGlbBuffer,
} from './GlbStaticMeshCodec.js';
import {
  computeBoundsFromPositions,
  decimateBucketMesh,
  recomputeVertexNormals,
} from './SpatialMeshDecimator.js';

export {
  DEFAULT_CHUNK_SIZE_METERS,
  DEFAULT_HLOD_RING_RANGE_METERS,
  GLB_CHUNK_TYPE_BIN,
  GLB_CHUNK_TYPE_JSON,
  GLB_MAGIC,
  GLB_VERSION,
  HLOD_MATERIAL_BUCKETS,
  composeTransformMatrix4,
  computeBoundsFromPositions,
  createSubdividedBoxMesh,
  decimateBucketMesh,
  multiplyMatrix4,
  parseGlbStaticMeshes,
  recomputeVertexNormals,
  validateGlbBuffer,
};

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
      generator: 'FTCommonTools/hlod-bake-pipeline 0.0.1.40',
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
