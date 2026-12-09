// ChunkHlodBaker.js — 100m 区块静态 HLOD 端到端离线烘焙编排器。
// 串联 ChunkHlodMeshMerger 与同仓 ../ktx2-pipeline/（Ktx2ContainerCodec + NormalMapXyEncoder + Ktx2TexturePacker），
// 为每个区块产出 <= 2 DrawCall 的 .hlod.glb + .hlod.json + 共享低清 etc1s .ktx2，支持 --skip-existing 幂等跳过。

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  KTX2_SUPERCOMPRESSION_SCHEMES,
  KTX2_VK_FORMATS,
  encodeKtx2Container,
  estimateGpuMemoryBudget,
  validateKtx2Buffer,
} from '../ktx2-pipeline/Ktx2ContainerCodec.js';
import { loadTexturePixelsFromFile } from '../ktx2-pipeline/Ktx2TexturePacker.js';
import { generateMipChain, linearToSrgbByte, srgbByteToLinear } from '../ktx2-pipeline/NormalMapXyEncoder.js';
import {
  DEFAULT_CHUNK_SIZE_METERS,
  HLOD_MATERIAL_BUCKETS,
  createSubdividedBoxMesh,
  encodeHlodToGlb,
  mergeAndDecimateChunkMeshes,
  parseGlbStaticMeshes,
  validateGlbBuffer,
} from './ChunkHlodMeshMerger.js';

/**
 * 将十六进制颜色字符串（如 "#6b5442"）解析为 [r, g, b] 字节数组。
 * @param {string | undefined} hexColor - 十六进制颜色。
 * @returns {[number, number, number]} RGB 字节三元组。
 */
function parseHexColorRgb(hexColor) {
  if (typeof hexColor !== 'string') return [124, 118, 110];
  const cleaned = hexColor.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) return [124, 118, 110];
  return [
    parseInt(cleaned.slice(0, 2), 16),
    parseInt(cleaned.slice(2, 4), 16),
    parseInt(cleaned.slice(4, 6), 16),
  ];
}

/**
 * 使用线性化双线性过滤将源 RGBA8 贴图重采样到目标低清分辨率（如 256×256 或 512×512）。
 * @param {Uint8Array} sourceRgba - 源像素缓冲。
 * @param {number} sourceWidth - 源宽度。
 * @param {number} sourceHeight - 源高度。
 * @param {number} targetSize - 目标边长（2 的幂）。
 * @returns {Uint8Array} 重采样后的 RGBA8 像素缓冲。
 */
function resampleSrgbRgbaToSquare(sourceRgba, sourceWidth, sourceHeight, targetSize) {
  const out = new Uint8Array(targetSize * targetSize * 4);
  const scaleX = sourceWidth / targetSize;
  const scaleY = sourceHeight / targetSize;

  for (let y = 0; y < targetSize; y += 1) {
    const srcY0 = Math.min(sourceHeight - 1, Math.floor(y * scaleY));
    const srcY1 = Math.min(sourceHeight - 1, Math.max(srcY0 + 1, Math.floor((y + 1) * scaleY)));
    for (let x = 0; x < targetSize; x += 1) {
      const srcX0 = Math.min(sourceWidth - 1, Math.floor(x * scaleX));
      const srcX1 = Math.min(sourceWidth - 1, Math.max(srcX0 + 1, Math.floor((x + 1) * scaleX)));

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      let sampleCount = 0;
      const stepY = Math.max(1, Math.floor((srcY1 - srcY0) / 2));
      const stepX = Math.max(1, Math.floor((srcX1 - srcX0) / 2));

      for (let sy = srcY0; sy < srcY1; sy += stepY) {
        for (let sx = srcX0; sx < srcX1; sx += stepX) {
          const offset = (sy * sourceWidth + sx) * 4;
          sumR += srgbByteToLinear(sourceRgba[offset]);
          sumG += srgbByteToLinear(sourceRgba[offset + 1]);
          sumB += srgbByteToLinear(sourceRgba[offset + 2]);
          sumA += sourceRgba[offset + 3];
          sampleCount += 1;
        }
      }

      const inv = sampleCount > 0 ? 1 / sampleCount : 1;
      const dstOffset = (y * targetSize + x) * 4;
      out[dstOffset] = linearToSrgbByte(sumR * inv);
      out[dstOffset + 1] = linearToSrgbByte(sumG * inv);
      out[dstOffset + 2] = linearToSrgbByte(sumB * inv);
      out[dstOffset + 3] = Math.round(sumA * inv);
    }
  }
  return out;
}

/**
 * 为未提供外部源贴图的纯材质色区块生成确定性网格调色板低清图集（每实体分块着色）。
 * @param {Array<{ baseColorHex?: string }>} paletteItems - 实体色彩描述数组。
 * @param {number} textureSize - 目标边长（如 256 或 512）。
 * @returns {{ rgba: Uint8Array, uvRects: Array<[number, number, number, number]> }} 图集像素与每实体 UV 映射区域。
 */
export function buildDeterministicChunkPaletteAtlas(paletteItems, textureSize = 256) {
  const safeSize = Math.max(32, textureSize);
  const count = Math.max(1, paletteItems.length);
  const gridCols = Math.ceil(Math.sqrt(count));
  const cellPixels = Math.max(1, Math.floor(safeSize / gridCols));
  const rgba = new Uint8Array(safeSize * safeSize * 4);
  const uvRects = [];

  // 默认废土混凝土底色
  for (let i = 0; i < safeSize * safeSize; i += 1) {
    rgba[i * 4] = 112;
    rgba[i * 4 + 1] = 106;
    rgba[i * 4 + 2] = 98;
    rgba[i * 4 + 3] = 255;
  }

  for (let index = 0; index < count; index += 1) {
    const col = index % gridCols;
    const row = Math.floor(index / gridCols);
    const x0 = col * cellPixels;
    const y0 = row * cellPixels;
    const x1 = Math.min(safeSize, x0 + cellPixels);
    const y1 = Math.min(safeSize, y0 + cellPixels);
    const [r, g, b] = parseHexColorRgb(paletteItems[index]?.baseColorHex);

    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const edgeDarken = (x === x0 || y === y0 || x === x1 - 1 || y === y1 - 1) ? 0.92 : 1.0;
        const offset = (y * safeSize + x) * 4;
        rgba[offset] = Math.round(r * edgeDarken);
        rgba[offset + 1] = Math.round(g * edgeDarken);
        rgba[offset + 2] = Math.round(b * edgeDarken);
        rgba[offset + 3] = 255;
      }
    }

    // 留 1 像素安全边距避免低级 Mip 跨格渗色
    const inset = cellPixels >= 8 ? 1 / safeSize : 0;
    const u0 = x0 / safeSize + inset;
    const v0 = y0 / safeSize + inset;
    const uSpan = Math.max(1 / safeSize, (x1 - x0) / safeSize - inset * 2);
    const vSpan = Math.max(1 / safeSize, (y1 - y0) / safeSize - inset * 2);
    uvRects.push([u0, v0, uSpan, vSpan]);
  }

  return { rgba, uvRects };
}

/**
 * 为单个 100m 区块打包共享低清 etc1s 档 KTX2 漫反射图集（通过 ktx2-pipeline 容器与 Mip 链编码）。
 * @param {object} options - 图集配置。
 * @param {string} options.chunkKey - 区块键。
 * @param {number} [options.textureSize=256] - 目标边长（256 或 512）。
 * @param {string | null} [options.sourceTexturePath=null] - 可选真实源贴图路径（PNG/WebP/JPG）。
 * @param {Array<{ baseColorHex?: string }>} [options.paletteItems=[]] - 无外部源贴图时的实体色板列表。
 * @returns {Promise<{ ktx2Buffer: Uint8Array, width: number, height: number, levelCount: number, budget: object, uvRects: Array<[number, number, number, number]> | null }>} 编码结果。
 */
export async function bakeChunkSharedLowResKtx2({
  chunkKey,
  textureSize = 256,
  sourceTexturePath = null,
  paletteItems = [],
}) {
  const safeSize = [64, 128, 256, 512].includes(textureSize) ? textureSize : 256;
  let baseRgba = null;
  let uvRects = null;

  if (sourceTexturePath && existsSync(sourceTexturePath)) {
    const loaded = await loadTexturePixelsFromFile(sourceTexturePath);
    baseRgba = loaded.width === safeSize && loaded.height === safeSize
      ? loaded.rgba
      : resampleSrgbRgbaToSquare(loaded.rgba, loaded.width, loaded.height, safeSize);
  } else {
    const generated = buildDeterministicChunkPaletteAtlas(paletteItems, safeSize);
    baseRgba = generated.rgba;
    uvRects = generated.uvRects;
  }

  const mipChain = generateMipChain(baseRgba, safeSize, safeSize, {
    srgb: true,
    isNormalXy: false,
  });

  const ktx2Levels = mipChain.map((level) => ({
    data: level.rgba,
    uncompressedByteLength: level.rgba.byteLength,
  }));

  const ktx2Buffer = encodeKtx2Container({
    pixelWidth: safeSize,
    pixelHeight: safeSize,
    levels: ktx2Levels,
    vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB,
    typeSize: 1,
    supercompressionScheme: KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
    profile: 'etc1s',
    channelLayout: 'rgba_srgb',
    colorSpace: 'srgb',
    writer: 'FTCommonTools/hlod-bake-pipeline 0.0.1.23',
    extraMetadata: {
      ft_backend: 'js-fallback',
      ft_texture_type: 'albedo',
      ft_hlod_chunk_key: chunkKey,
    },
  });

  const validation = validateKtx2Buffer(ktx2Buffer, { requireFtMetadata: true });
  if (!validation.valid) {
    throw new Error(`区块 ${chunkKey} 低清 KTX2 校验失败：${validation.errors.join('; ')}`);
  }
  if (validation.summary.profile !== 'etc1s') {
    throw new Error(`区块 ${chunkKey} 低清 KTX2 必须为 etc1s 档位，实际 ${validation.summary.profile}`);
  }

  const budget = estimateGpuMemoryBudget(safeSize, safeSize, ktx2Levels.length, {
    profile: 'etc1s',
    channelLayout: 'rgba_srgb',
  });

  return {
    ktx2Buffer,
    width: safeSize,
    height: safeSize,
    levelCount: ktx2Levels.length,
    budget,
    uvRects,
  };
}

/**
 * 解析区块中各静态实体的几何网格（支持读取真实 GLB 文件、内联网格或代理尺寸盒体）。
 * @param {object} chunkConfig - 区块配置。
 * @param {string} baseDir - 相对路径解析基准目录。
 * @param {Array<[number, number, number, number]> | null} uvRects - 可选色板 UV 映射区域。
 * @returns {Promise<{ entities: object[], sourceFiles: string[] }>} 规范化后的实体网格列表。
 */
async function resolveChunkEntityMeshes(chunkConfig, baseDir, uvRects) {
  const resolvedEntities = [];
  const sourceFiles = [];
  const glbCache = new Map();

  const rawEntities = Array.isArray(chunkConfig.entities) ? chunkConfig.entities : [];
  for (let index = 0; index < rawEntities.length; index += 1) {
    const item = rawEntities[index];
    const entityUvRect = uvRects ? uvRects[index] : [0, 0, 1, 1];

    if (item.positions && item.indices) {
      resolvedEntities.push({
        id: item.id || `entity_${index}`,
        positions: item.positions,
        uvs: item.uvs || null,
        indices: item.indices,
        transform: item.transform || null,
        materialBucket: item.materialBucket || HLOD_MATERIAL_BUCKETS.OPAQUE,
        uvRect: entityUvRect,
      });
      continue;
    }

    if (item.glbPath) {
      const fullGlbPath = path.isAbsolute(item.glbPath)
        ? item.glbPath
        : path.resolve(baseDir, item.glbPath);
      sourceFiles.push(fullGlbPath);
      let parsed = glbCache.get(fullGlbPath);
      if (!parsed) {
        const glbBytes = await readFile(fullGlbPath);
        parsed = parseGlbStaticMeshes(glbBytes);
        glbCache.set(fullGlbPath, parsed);
      }
      for (let pIdx = 0; pIdx < parsed.primitives.length; pIdx += 1) {
        const prim = parsed.primitives[pIdx];
        resolvedEntities.push({
          id: `${item.id || `entity_${index}`}_p${pIdx}`,
          positions: prim.positions,
          uvs: prim.uvs,
          indices: prim.indices,
          transform: item.transform || null,
          materialBucket: item.materialBucket || prim.materialBucket,
          uvRect: entityUvRect,
        });
      }
      continue;
    }

    // 兜底代理细分盒体（便于无商业 GLB 环境下纯数据驱动区块测试）
    const box = createSubdividedBoxMesh({
      size: item.size || [8, 4, 8],
      segments: item.segments || 4,
      pivotBottom: item.pivotBottom !== false,
    });
    resolvedEntities.push({
      id: item.id || `proxy_${index}`,
      positions: box.positions,
      uvs: box.uvs,
      indices: box.indices,
      transform: item.transform || null,
      materialBucket: item.materialBucket || HLOD_MATERIAL_BUCKETS.OPAQUE,
      uvRect: entityUvRect,
    });
  }

  return { entities: resolvedEntities, sourceFiles };
}

/**
 * 烘焙单个 100m 区块的静态 HLOD（输出 .hlod.glb + .hlod.json + 共享低清 etc1s .ktx2）。
 * @param {object} options - 单区块烘焙配置。
 * @param {object} options.chunk - 区块定义对象。
 * @param {string} options.outputDirectory - 输出目录路径。
 * @param {string} [options.baseDirectory] - 解析相对路径的基准目录。
 * @param {number} [options.targetRatio=0.25] - 目标保留面数比例。
 * @param {number} [options.textureSize=256] - 共享低清 KTX2 边长。
 * @param {boolean} [options.skipExisting=false] - 已存在合法产物时增量跳过。
 * @returns {Promise<object>} 单区块烘焙报告。
 */
export async function bakeSingleChunkHlod(options) {
  const { chunk } = options;
  const chunkKey = chunk.chunkKey || 'chunk_0_0';
  const outputDirectory = path.resolve(options.outputDirectory);
  const baseDirectory = path.resolve(options.baseDirectory || process.cwd());
  const targetRatio = options.targetRatio ?? 0.25;
  const textureSize = options.textureSize ?? 256;

  const glbFileName = `${chunkKey}.hlod.glb`;
  const sidecarFileName = `${chunkKey}.hlod.json`;
  const ktx2FileName = `${chunkKey}.albedo.etc1s.ktx2`;

  const glbPath = path.join(outputDirectory, glbFileName);
  const sidecarPath = path.join(outputDirectory, sidecarFileName);
  const ktx2Path = path.join(outputDirectory, ktx2FileName);

  const sourceTexturePath = chunk.sourceTexturePath
    ? (path.isAbsolute(chunk.sourceTexturePath)
      ? chunk.sourceTexturePath
      : path.resolve(baseDirectory, chunk.sourceTexturePath))
    : null;

  if (options.skipExisting && existsSync(glbPath) && existsSync(sidecarPath) && existsSync(ktx2Path)) {
    try {
      const [glbBytes, ktx2Bytes, sidecarText] = await Promise.all([
        readFile(glbPath),
        readFile(ktx2Path),
        readFile(sidecarPath, 'utf8'),
      ]);
      const sidecar = JSON.parse(sidecarText);
      const glbCheck = validateGlbBuffer(glbBytes);
      const ktx2Check = validateKtx2Buffer(ktx2Bytes, { requireFtMetadata: true });
      const configMatches =
        sidecar.chunkKey === chunkKey &&
        sidecar.targetRatio === targetRatio &&
        sidecar.sharedTextureSize === textureSize &&
        ktx2Check.summary?.profile === 'etc1s';

      if (glbCheck.valid && ktx2Check.valid && configMatches) {
        let upToDate = true;
        const outStat = await stat(glbPath);
        if (sourceTexturePath && existsSync(sourceTexturePath)) {
          const texStat = await stat(sourceTexturePath);
          if (texStat.mtimeMs > outStat.mtimeMs) upToDate = false;
        }
        if (upToDate) {
          return {
            ...sidecar,
            glbByteSize: glbBytes.byteLength,
            ktx2ByteSize: ktx2Bytes.byteLength,
            skipped: true,
          };
        }
      }
    } catch {
      // 缓存损坏或配置变更，继续重新烘焙
    }
  }

  await mkdir(outputDirectory, { recursive: true });

  const paletteItems = (chunk.entities || []).map((entity) => ({
    baseColorHex: entity.baseColorHex || entity.material?.baseColorHex || '#747068',
  }));

  const ktx2Result = await bakeChunkSharedLowResKtx2({
    chunkKey,
    textureSize,
    sourceTexturePath,
    paletteItems,
  });

  const { entities } = await resolveChunkEntityMeshes(chunk, baseDirectory, ktx2Result.uvRects);
  const merged = mergeAndDecimateChunkMeshes(
    {
      chunkKey,
      chunkOrigin: chunk.chunkOrigin || [0, 0, 0],
      chunkSizeMeters: chunk.chunkSizeMeters || DEFAULT_CHUNK_SIZE_METERS,
      entities,
    },
    { targetRatio }
  );

  const glbBuffer = encodeHlodToGlb(merged, { sharedTextureKtx2: ktx2FileName });
  const glbCheck = validateGlbBuffer(glbBuffer);
  if (!glbCheck.valid) {
    throw new Error(`区块 ${chunkKey} GLB 校验失败：${glbCheck.errors.join('; ')}`);
  }

  const deterministicHash = createHash('sha256')
    .update(glbBuffer)
    .update(ktx2Result.ktx2Buffer)
    .digest('hex')
    .slice(0, 16);

  const sidecarData = {
    schemaVersion: 1,
    pipeline: 'FTCommonTools/hlod-bake-pipeline',
    version: '0.0.1.23',
    chunkKey: merged.chunkKey,
    chunkCoord: chunk.chunkCoord || [0, 0],
    chunkSizeMeters: merged.chunkSizeMeters,
    chunkOrigin: merged.chunkOrigin,
    tier: 1,
    ringRangeMeters: merged.ringRangeMeters,
    targetRatio,
    sharedTextureSize: textureSize,
    sourceEntityCount: merged.sourceEntityCount,
    sourceDrawCalls: merged.sourceDrawCalls,
    drawCallCount: merged.drawCallCount,
    sourceTriangles: merged.sourceTriangles,
    hlodTriangles: merged.hlodTriangles,
    reductionRatio: merged.reductionRatio,
    aabb: merged.aabb,
    boundingSphere: merged.boundingSphere,
    hlodGlb: glbFileName,
    sharedTextureKtx2: ktx2FileName,
    ktx2Profile: 'etc1s',
    ktx2MipLevels: ktx2Result.levelCount,
    ktx2Budget: {
      rgba8Bytes: ktx2Result.budget.rgba8Bytes,
      bc1Bytes: ktx2Result.budget.bc1Bytes,
      etc2RgbBytes: ktx2Result.budget.etc2RgbBytes,
      bc7Bytes: ktx2Result.budget.bc7Bytes,
      astc4x4Bytes: ktx2Result.budget.astc4x4Bytes,
      vramSavingRatio: ktx2Result.budget.vramSavingRatio,
      vramSavingRatioEtc1s: ktx2Result.budget.vramSavingRatioEtc1s,
    },
    glbByteSize: glbBuffer.byteLength,
    ktx2ByteSize: ktx2Result.ktx2Buffer.byteLength,
    deterministicHash,
  };

  await Promise.all([
    writeFile(glbPath, glbBuffer),
    writeFile(ktx2Path, ktx2Result.ktx2Buffer),
    writeFile(sidecarPath, `${JSON.stringify(sidecarData, null, 2)}\n`, 'utf8'),
  ]);

  return {
    ...sidecarData,
    skipped: false,
  };
}

/**
 * 批量烘焙多个 100m 区块静态 HLOD，并输出相对 POSIX 路径的 hlod-manifest.json。
 * @param {object} options - 批处理参数。
 * @param {string | null} [options.manifestPath] - 输入区块清单 JSON 路径。
 * @param {object[] | null} [options.chunks] - 直接传入的区块数组（与 manifestPath 二选一）。
 * @param {string} options.outputDirectory - 输出目录。
 * @param {string} [options.baseDirectory] - 解析相对路径基准目录。
 * @param {number} [options.targetRatio=0.25] - 目标保留面数比例。
 * @param {number} [options.textureSize=256] - 共享低清 KTX2 边长。
 * @param {boolean} [options.skipExisting=false] - 增量跳过开关。
 * @returns {Promise<{ manifest: object, outputManifestPath: string, records: object[] }>} 批处理结果。
 */
export async function bakeChunksHlodBatch(options) {
  const outputDirectory = path.resolve(options.outputDirectory);
  let baseDirectory = options.baseDirectory ? path.resolve(options.baseDirectory) : process.cwd();
  let chunks = options.chunks || null;

  if (!chunks) {
    if (!options.manifestPath) {
      throw new Error('必须提供 manifestPath 或 chunks 数组');
    }
    const resolvedManifestPath = path.resolve(options.manifestPath);
    baseDirectory = options.baseDirectory
      ? path.resolve(options.baseDirectory)
      : path.dirname(resolvedManifestPath);
    const rawJson = JSON.parse(await readFile(resolvedManifestPath, 'utf8'));
    chunks = Array.isArray(rawJson) ? rawJson : rawJson.chunks;
    if (!Array.isArray(chunks) || chunks.length === 0) {
      throw new Error('输入清单中未包含有效的 chunks 数组');
    }
  }

  const sortedChunks = [...chunks].sort((left, right) =>
    String(left.chunkKey || '').localeCompare(String(right.chunkKey || ''))
  );

  const records = [];
  for (const chunk of sortedChunks) {
    const record = await bakeSingleChunkHlod({
      chunk,
      outputDirectory,
      baseDirectory,
      targetRatio: options.targetRatio ?? 0.25,
      textureSize: options.textureSize ?? 256,
      skipExisting: Boolean(options.skipExisting),
    });
    records.push(record);
  }

  let totalSourceDrawCalls = 0;
  let totalHlodDrawCalls = 0;
  let totalSourceTriangles = 0;
  let totalHlodTriangles = 0;
  let totalGlbBytes = 0;
  let totalKtx2DiskBytes = 0;
  let totalKtx2Etc2Bytes = 0;
  let totalKtx2Rgba8Bytes = 0;
  let bakedCount = 0;
  let skippedCount = 0;

  for (const record of records) {
    totalSourceDrawCalls += record.sourceDrawCalls;
    totalHlodDrawCalls += record.drawCallCount;
    totalSourceTriangles += record.sourceTriangles;
    totalHlodTriangles += record.hlodTriangles;
    totalGlbBytes += record.glbByteSize;
    totalKtx2DiskBytes += record.ktx2ByteSize;
    totalKtx2Etc2Bytes += record.ktx2Budget.etc2RgbBytes;
    totalKtx2Rgba8Bytes += record.ktx2Budget.rgba8Bytes;
    if (record.skipped) skippedCount += 1;
    else bakedCount += 1;
  }

  const overallReductionRatio = totalSourceTriangles > 0
    ? Number(((totalSourceTriangles - totalHlodTriangles) / totalSourceTriangles).toFixed(4))
    : 0;
  const drawCallReductionRatio = totalSourceDrawCalls > 0
    ? Number(((totalSourceDrawCalls - totalHlodDrawCalls) / totalSourceDrawCalls).toFixed(4))
    : 0;

  const manifest = {
    schemaVersion: 1,
    pipeline: 'FTCommonTools/hlod-bake-pipeline',
    version: '0.0.1.23',
    generatedAt: new Date().toISOString(),
    summary: {
      totalChunks: records.length,
      bakedCount,
      skippedCount,
      totalSourceDrawCalls,
      totalHlodDrawCalls,
      drawCallReductionRatio,
      totalSourceTriangles,
      totalHlodTriangles,
      overallReductionRatio,
      totalGlbBytes,
      totalKtx2DiskBytes,
      totalKtx2Rgba8Bytes,
      totalKtx2Etc2Bytes,
    },
    chunks: records.map((record) => ({
      chunkKey: record.chunkKey,
      chunkCoord: record.chunkCoord,
      tier: record.tier,
      ringRangeMeters: record.ringRangeMeters,
      hlodGlb: record.hlodGlb,
      sidecarJson: `${record.chunkKey}.hlod.json`,
      sharedTextureKtx2: record.sharedTextureKtx2,
      ktx2Profile: record.ktx2Profile,
      sourceDrawCalls: record.sourceDrawCalls,
      drawCallCount: record.drawCallCount,
      sourceTriangles: record.sourceTriangles,
      hlodTriangles: record.hlodTriangles,
      reductionRatio: record.reductionRatio,
      aabb: record.aabb,
      boundingSphere: record.boundingSphere,
      glbByteSize: record.glbByteSize,
      ktx2ByteSize: record.ktx2ByteSize,
      deterministicHash: record.deterministicHash,
      skipped: record.skipped,
    })),
  };

  const outputManifestPath = path.join(outputDirectory, 'hlod-manifest.json');
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(outputManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return {
    manifest,
    outputManifestPath,
    records,
  };
}
