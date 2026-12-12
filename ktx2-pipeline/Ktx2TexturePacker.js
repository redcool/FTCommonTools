// Ktx2TexturePacker.js — 离线 KTX2 纹理打包器（支持 toktx/basisu 自动探测与无外部工具确定性纯 JS 回退）。
// 内置零依赖 PNG 编解码器；遇到 WebP/JPG 时自动探测本机 ffmpeg 解码；支持批量目录打包、--skip-existing 增量跳过与 ktx2-manifest.json 生成。

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';
import {
  KTX2_SUPERCOMPRESSION_SCHEMES,
  KTX2_VK_FORMATS,
  calculateCompressedBlockLevelBytes,
  encodeKtx2Container,
  estimateGpuMemoryBudget,
  parseKtx2Container,
  validateKtx2Buffer,
} from './Ktx2ContainerCodec.js';
import {
  assertDualNormalTargetFormat,
  encodeTangentNormalRgbToXy,
  generateDualNormalMipChain,
  generateMipChain,
  packDualNormalRgBa,
  verifyNormalXyRoundTrip,
} from './NormalMapXyEncoder.js';

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SUPPORTED_IMAGE_EXTENSIONS = new Set(['.png', '.webp', '.jpg', '.jpeg', '.bmp', '.tga']);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/**
 * 计算字节数组的 IEEE CRC32 校验值（供零依赖 PNG 块编码使用）。
 * @param {Uint8Array} bytes - 输入字节数组。
 * @returns {number} 无符号 32 位 CRC32 值。
 */
function computeCrc32(bytes) {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 计算 PNG Paeth 预测器值。
 * @param {number} left - 左邻字节。
 * @param {number} up - 上邻字节。
 * @param {number} upperLeft - 左上邻字节。
 * @returns {number} 预测字节值。
 */
function paethPredictor(left, up, upperLeft) {
  const estimate = left + up - upperLeft;
  const distLeft = Math.abs(estimate - left);
  const distUp = Math.abs(estimate - up);
  const distUpperLeft = Math.abs(estimate - upperLeft);
  if (distLeft <= distUp && distLeft <= distUpperLeft) return left;
  if (distUp <= distUpperLeft) return up;
  return upperLeft;
}

/**
 * 零依赖纯 JS 解码 8-bit PNG（支持灰度、RGB、调色板索引、灰度+透明、RGBA 与 5 种扫描线滤波）。
 * @param {Uint8Array | Buffer} pngBuffer - PNG 文件字节缓冲。
 * @returns {{ width: number, height: number, rgba: Uint8Array }} 解码后的 RGBA8 像素数据。
 */
export function decodePngBuffer(pngBuffer) {
  const bytes = pngBuffer instanceof Uint8Array
    ? pngBuffer
    : new Uint8Array(pngBuffer.buffer, pngBuffer.byteOffset, pngBuffer.byteLength);

  if (bytes.byteLength < 33) {
    throw new Error('PNG 数据过短，无法解析文件头');
  }
  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (bytes[index] !== PNG_SIGNATURE[index]) {
      throw new Error('非法 PNG 文件签名');
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let cursor = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let palette = null;
  let transparency = null;
  const idatChunks = [];

  while (cursor + 12 <= bytes.byteLength) {
    const chunkLength = view.getUint32(cursor, false);
    const chunkType = String.fromCharCode(
      bytes[cursor + 4],
      bytes[cursor + 5],
      bytes[cursor + 6],
      bytes[cursor + 7]
    );
    const dataStart = cursor + 8;
    const dataEnd = dataStart + chunkLength;
    if (dataEnd + 4 > bytes.byteLength) {
      throw new Error(`PNG 块 ${chunkType} 越界`);
    }

    if (chunkType === 'IHDR') {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      const interlace = bytes[dataStart + 12];
      if (bitDepth !== 8) {
        throw new Error(`当前内置 PNG 解码器仅支持 8-bit 通道，实际 bitDepth=${bitDepth}`);
      }
      if (interlace !== 0) {
        throw new Error('当前内置 PNG 解码器不支持隔行扫描（Adam7）PNG');
      }
    } else if (chunkType === 'PLTE') {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (chunkType === 'tRNS') {
      transparency = bytes.subarray(dataStart, dataEnd);
    } else if (chunkType === 'IDAT') {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (chunkType === 'IEND') {
      break;
    }
    cursor = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || idatChunks.length === 0) {
    throw new Error('PNG 缺少有效 IHDR 或 IDAT 数据块');
  }

  const channelCountByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bytesPerPixel = channelCountByType[colorType];
  if (!bytesPerPixel) {
    throw new Error(`不支持的 PNG colorType=${colorType}`);
  }

  const compressedTotal = idatChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const compressed = new Uint8Array(compressedTotal);
  let copyOffset = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, copyOffset);
    copyOffset += chunk.byteLength;
  }

  const inflated = new Uint8Array(inflateSync(compressed));
  const scanlineStride = width * bytesPerPixel;
  if (inflated.byteLength < height * (scanlineStride + 1)) {
    throw new Error('PNG IDAT 解压后像素字节数不足');
  }

  const reconstructed = new Uint8Array(height * scanlineStride);
  for (let row = 0; row < height; row += 1) {
    const srcRowStart = row * (scanlineStride + 1);
    const filterType = inflated[srcRowStart];
    const dstRowStart = row * scanlineStride;

    for (let col = 0; col < scanlineStride; col += 1) {
      const rawByte = inflated[srcRowStart + 1 + col];
      const left = col >= bytesPerPixel ? reconstructed[dstRowStart + col - bytesPerPixel] : 0;
      const up = row > 0 ? reconstructed[dstRowStart - scanlineStride + col] : 0;
      const upperLeft = row > 0 && col >= bytesPerPixel
        ? reconstructed[dstRowStart - scanlineStride + col - bytesPerPixel]
        : 0;

      let value = rawByte;
      if (filterType === 1) {
        value = (rawByte + left) & 0xff;
      } else if (filterType === 2) {
        value = (rawByte + up) & 0xff;
      } else if (filterType === 3) {
        value = (rawByte + ((left + up) >> 1)) & 0xff;
      } else if (filterType === 4) {
        value = (rawByte + paethPredictor(left, up, upperLeft)) & 0xff;
      } else if (filterType !== 0) {
        throw new Error(`未知 PNG 扫描线滤波类型：${filterType}`);
      }
      reconstructed[dstRowStart + col] = value;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let pixelIndex = 0; pixelIndex < width * height; pixelIndex += 1) {
    const dstOffset = pixelIndex * 4;
    if (colorType === 6) {
      const srcOffset = pixelIndex * 4;
      rgba[dstOffset] = reconstructed[srcOffset];
      rgba[dstOffset + 1] = reconstructed[srcOffset + 1];
      rgba[dstOffset + 2] = reconstructed[srcOffset + 2];
      rgba[dstOffset + 3] = reconstructed[srcOffset + 3];
    } else if (colorType === 2) {
      const srcOffset = pixelIndex * 3;
      rgba[dstOffset] = reconstructed[srcOffset];
      rgba[dstOffset + 1] = reconstructed[srcOffset + 1];
      rgba[dstOffset + 2] = reconstructed[srcOffset + 2];
      rgba[dstOffset + 3] = 255;
    } else if (colorType === 0) {
      const gray = reconstructed[pixelIndex];
      rgba[dstOffset] = gray;
      rgba[dstOffset + 1] = gray;
      rgba[dstOffset + 2] = gray;
      rgba[dstOffset + 3] = 255;
    } else if (colorType === 4) {
      const srcOffset = pixelIndex * 2;
      const gray = reconstructed[srcOffset];
      rgba[dstOffset] = gray;
      rgba[dstOffset + 1] = gray;
      rgba[dstOffset + 2] = gray;
      rgba[dstOffset + 3] = reconstructed[srcOffset + 1];
    } else if (colorType === 3) {
      if (!palette) {
        throw new Error('索引色 PNG 缺少 PLTE 调色板');
      }
      const paletteIndex = reconstructed[pixelIndex];
      rgba[dstOffset] = palette[paletteIndex * 3] ?? 0;
      rgba[dstOffset + 1] = palette[paletteIndex * 3 + 1] ?? 0;
      rgba[dstOffset + 2] = palette[paletteIndex * 3 + 2] ?? 0;
      rgba[dstOffset + 3] = transparency && paletteIndex < transparency.length
        ? transparency[paletteIndex]
        : 255;
    }
  }

  return { width, height, rgba };
}

/**
 * 零依赖纯 JS 将 RGBA8 缓冲编码为标准 8-bit PNG 文件字节数组。
 * @param {Uint8Array | Uint8ClampedArray} rgba - RGBA8 像素数据。
 * @param {number} width - 纹理宽度。
 * @param {number} height - 纹理高度。
 * @returns {Uint8Array} 标准 PNG 二进制数据。
 */
export function encodePngBuffer(rgba, width, height) {
  function makeChunk(chunkType, data) {
    const chunk = new Uint8Array(12 + data.byteLength);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, data.byteLength, false);
    chunk[4] = chunkType.charCodeAt(0);
    chunk[5] = chunkType.charCodeAt(1);
    chunk[6] = chunkType.charCodeAt(2);
    chunk[7] = chunkType.charCodeAt(3);
    chunk.set(data, 8);
    const crc = computeCrc32(chunk.subarray(4, 8 + data.byteLength));
    view.setUint32(8 + data.byteLength, crc, false);
    return chunk;
  }

  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdrData[8] = 8; // bitDepth
  ihdrData[9] = 6; // RGBA
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace

  const scanlineStride = width * 4;
  const rawScanlines = new Uint8Array(height * (scanlineStride + 1));
  for (let row = 0; row < height; row += 1) {
    const dstOffset = row * (scanlineStride + 1);
    rawScanlines[dstOffset] = 0; // Filter None
    const srcOffset = row * scanlineStride;
    rawScanlines.set(rgba.subarray(srcOffset, srcOffset + scanlineStride), dstOffset + 1);
  }

  const idatCompressed = new Uint8Array(deflateSync(rawScanlines, { level: 6 }));
  const ihdrChunk = makeChunk('IHDR', ihdrData);
  const idatChunk = makeChunk('IDAT', idatCompressed);
  const iendChunk = makeChunk('IEND', new Uint8Array(0));

  const output = new Uint8Array(
    PNG_SIGNATURE.byteLength + ihdrChunk.byteLength + idatChunk.byteLength + iendChunk.byteLength
  );
  let cursor = 0;
  output.set(PNG_SIGNATURE, cursor);
  cursor += PNG_SIGNATURE.byteLength;
  output.set(ihdrChunk, cursor);
  cursor += ihdrChunk.byteLength;
  output.set(idatChunk, cursor);
  cursor += idatChunk.byteLength;
  output.set(iendChunk, cursor);
  return output;
}

export const ASTC_BLOCK_OPTIONS = Object.freeze(['4x4', '6x6', '8x8']);

const ASTC_FILE_MAGIC = new Uint8Array([0x13, 0xab, 0xa1, 0x5c]);
const ASTC_HEADER_BYTES = 16;

/**
 * 解析离线原生工具隔离目录（`<studio_root>/tools-bin`）候选搜索列表（零硬编码盘符、零跨模块依赖）。
 * 优先级：显式 options.toolsBinDir > env.FT_TOOLS_BIN_DIR > 相对工作区根 `../tools-bin` > 当前工作目录 `tools-bin`。
 * @param {object} [options] - 可选覆盖参数。
 * @returns {Array<{ dir: string, source: 'env-tools-bin' | 'tools-bin' }>} 去重后的候选目录列表。
 */
export function resolveNativeToolsBinDirectories(options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const candidates = [];
  const seen = new Set();

  const addCandidate = (rawDir, source) => {
    if (!rawDir) return;
    const resolved = path.resolve(rawDir);
    const key = resolved.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ dir: resolved, source });
  };

  if (options.toolsBinDir) {
    addCandidate(options.toolsBinDir, 'tools-bin');
  }
  if (env && env.FT_TOOLS_BIN_DIR) {
    addCandidate(env.FT_TOOLS_BIN_DIR, 'env-tools-bin');
  }

  // FTCommonTools/ktx2-pipeline/Ktx2TexturePacker.js 向上两级为 <studio_root>
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  addCandidate(path.resolve(currentDir, '../..', 'tools-bin'), 'tools-bin');
  addCandidate(path.resolve(cwd, 'tools-bin'), 'tools-bin');

  return candidates;
}

/**
 * 返回当前平台/架构下原生工具的优先文件名列表（astcenc 按 SIMD 指令集优先选择）。
 * @param {'toktx' | 'astcenc' | 'basisu' | 'ffmpeg'} toolId - 工具标识。
 * @returns {string[]} 候选文件名。
 */
function getNativeToolCandidateNames(toolId) {
  const ext = process.platform === 'win32' ? '.exe' : '';
  if (toolId === 'astcenc') {
    if (process.arch === 'arm64') {
      return [`astcenc-neon${ext}`, `astcenc${ext}`];
    }
    if (process.platform === 'darwin') {
      return ['astcenc', 'astcenc-avx2', 'astcenc-sse4.1', 'astcenc-sse2', 'astcenc-neon'];
    }
    return [`astcenc-avx2${ext}`, `astcenc-sse4.1${ext}`, `astcenc-sse2${ext}`, `astcenc${ext}`];
  }
  return [`${toolId}${ext}`];
}

/**
 * 递归枚举工具目录（深度 <= 3）中匹配目标文件名的候选路径。
 * @param {string} rootDir - 搜索根目录。
 * @param {string[]} preferredNames - 按优先级排序的文件名列表。
 * @returns {string[]} 按优先级排序的匹配文件绝对路径。
 */
function findCandidateBinariesInDirectory(rootDir, preferredNames) {
  if (!existsSync(rootDir)) return [];
  const collected = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        collected.push(fullPath);
      }
    }
  };
  walk(rootDir, 0);

  const ordered = [];
  for (const name of preferredNames) {
    const lower = name.toLowerCase();
    for (const filePath of collected) {
      if (path.basename(filePath).toLowerCase() === lower) {
        ordered.push(filePath);
      }
    }
  }
  return ordered;
}

/**
 * 执行指定命令探测是否可用并提取首行版本字符串。
 * @param {string} executablePath - 命令名或绝对路径。
 * @param {string[]} args - 版本参数。
 * @returns {{ ok: boolean, version: string | null }} 探测结果。
 */
function probeExecutableVersion(executablePath, args) {
  const result = spawnSync(executablePath, args, {
    encoding: 'utf8',
    stdio: 'pipe',
    windowsHide: true,
    timeout: 5000,
  });
  if (result.error || result.status !== 0) {
    return { ok: false, version: null };
  }
  const combined = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
  const firstLine = combined.split(/\r?\n/).find((line) => line.trim().length > 0) || 'detected';
  return { ok: true, version: firstLine.trim() };
}

/**
 * 按 env.FT_TOOLS_BIN_DIR -> <studio_root>/tools-bin/ -> 系统 PATH 顺序探测单个原生工具。
 * @param {'toktx' | 'astcenc' | 'basisu' | 'ffmpeg'} toolId - 工具标识。
 * @param {string[]} versionArgs - 版本探测参数。
 * @param {Array<{ dir: string, source: string }>} toolsBinCandidates - tools-bin 候选目录。
 * @param {boolean} [includePath=true] - 是否允许回退探测系统 PATH。
 * @returns {{ available: boolean, executablePath: string | null, version: string | null, source: string | null }} 探测结果。
 */
function resolveSingleNativeTool(toolId, versionArgs, toolsBinCandidates, includePath = true) {
  const names = getNativeToolCandidateNames(toolId);

  for (const { dir, source } of toolsBinCandidates) {
    const subDir = path.join(dir, toolId);
    const searchOrder = [subDir, dir];
    for (const searchDir of searchOrder) {
      const files = findCandidateBinariesInDirectory(searchDir, names);
      for (const candidatePath of files) {
        const probe = probeExecutableVersion(candidatePath, versionArgs);
        if (probe.ok) {
          return {
            available: true,
            executablePath: candidatePath,
            version: probe.version,
            source,
          };
        }
      }
    }
  }

  if (includePath) {
    for (const name of names) {
      const probe = probeExecutableVersion(name, versionArgs);
      if (probe.ok) {
        return {
          available: true,
          executablePath: name,
          version: probe.version,
          source: 'path',
        };
      }
    }
  }

  return { available: false, executablePath: null, version: null, source: null };
}

/**
 * 探测原生外部 BasisU/KTX2/ASTC 编码工具（toktx / astcenc / basisu）与 ffmpeg。
 * 自动按 env.FT_TOOLS_BIN_DIR -> 相对工作区根 ../tools-bin/ -> 系统 PATH 顺序发现并校验可执行版本。
 * @param {object} [options] - 可选配置（支持 toolsBinDir / env / cwd / includePath）。
 * @returns {{
 *   toktxAvailable: boolean,
 *   toktxPath: string | null,
 *   toktxVersion: string | null,
 *   toktxSource: string | null,
 *   astcencAvailable: boolean,
 *   astcencPath: string | null,
 *   astcencVersion: string | null,
 *   astcencSource: string | null,
 *   basisuAvailable: boolean,
 *   basisuPath: string | null,
 *   ffmpegAvailable: boolean,
 *   ffmpegPath: string | null
 * }} 探测结果。
 */
export function detectExternalKtx2Tools(options = {}) {
  const toolsBinDirs = resolveNativeToolsBinDirectories(options);
  const includePath = options.includePath !== false;

  const toktx = resolveSingleNativeTool('toktx', ['--version'], toolsBinDirs, includePath);
  const astcenc = resolveSingleNativeTool('astcenc', ['-version'], toolsBinDirs, includePath);
  const basisu = resolveSingleNativeTool('basisu', ['-version'], toolsBinDirs, includePath);
  const ffmpeg = resolveSingleNativeTool('ffmpeg', ['-version'], toolsBinDirs, includePath);

  return {
    toktxAvailable: toktx.available,
    toktxPath: toktx.executablePath,
    toktxVersion: toktx.version,
    toktxSource: toktx.source,
    astcencAvailable: astcenc.available,
    astcencPath: astcenc.executablePath,
    astcencVersion: astcenc.version,
    astcencSource: astcenc.source,
    basisuAvailable: basisu.available,
    basisuPath: basisu.executablePath,
    ffmpegAvailable: ffmpeg.available,
    ffmpegPath: ffmpeg.executablePath,
  };
}

/**
 * 根据纹理语义类型与显式参数解析目标移动端 ASTC 块规格（4x4 / 6x6 / 8x8）。
 * - dual_normal 强锁 4x4，遇到 6x6 / 8x8 / bc5 立即抛错；
 * - single normal / orm 默认 4x4；
 * - albedo 默认 4x4（显式传 6x6 或 8x8 时遵循双变体高压缩规范）。
 * @param {string | null | undefined} astcBlock - 显式块规格（'4x4' | '6x6' | '8x8' | null）。
 * @param {'albedo' | 'normal' | 'orm' | 'dual_normal'} textureType - 纹理语义类型。
 * @returns {'4x4' | '6x6' | '8x8'} 合法块规格。
 */
export function resolveAstcBlockSize(astcBlock, textureType) {
  if (textureType === 'dual_normal') {
    assertDualNormalTargetFormat(astcBlock ?? '4x4');
    return '4x4';
  }
  if (astcBlock === null || astcBlock === undefined || astcBlock === '' || astcBlock === 'auto') {
    return '4x4';
  }
  const normalized = String(astcBlock).trim().toLowerCase().replace(/×/g, 'x');
  if (!ASTC_BLOCK_OPTIONS.includes(normalized)) {
    throw new Error(`非法 ASTC 块规格：${astcBlock}（仅支持 4x4 | 6x6 | 8x8）`);
  }
  return normalized;
}

/**
 * 计算桌面端（BasisU/BC）与移动端（ASTC）双变体运行期转码目标标识。
 * @param {'albedo' | 'normal' | 'orm' | 'dual_normal'} textureType - 纹理类型。
 * @param {'4x4' | '6x6' | '8x8'} astcBlock - 移动端 ASTC 块规格。
 * @param {'srgb' | 'linear'} colorSpace - 色彩空间。
 * @returns {{ desktopTarget: string, mobileTarget: string }} 双变体目标标识。
 */
export function resolveDualVariantTargets(textureType, astcBlock, colorSpace) {
  const isSrgb = colorSpace === 'srgb';
  const desktopTarget = textureType === 'normal'
    ? 'bc5-rg'
    : (isSrgb ? 'bc7-srgb' : 'bc7-rgba');
  const mobileTarget = `astc-${astcBlock}-${isSrgb ? 'srgb' : 'rgba'}`;
  return { desktopTarget, mobileTarget };
}

/**
 * 根据纹理文件名语义自动推断 PBR 贴图类型（albedo / normal / orm）。
 * @param {string} filePath - 输入文件名或路径。
 * @returns {'albedo' | 'normal' | 'orm'} 推断类型。
 */
export function inferTextureTypeFromFilename(filePath) {
  const lowerBase = path.basename(filePath, path.extname(filePath)).toLowerCase();
  if (/(^|[_\-.])(normal|norm|nrm|bump|normalmap)([_\-.]|$)/.test(lowerBase)) {
    return 'normal';
  }
  if (/(^|[_\-.])(orm|arm|roughness|metallic|metalrough|occlusion|ao)([_\-.]|$)/.test(lowerBase)) {
    return 'orm';
  }
  return 'albedo';
}

/**
 * 将业务纹理类型映射为标准通道布局与色彩空间契约。
 * @param {'albedo' | 'normal' | 'orm' | 'dual_normal'} textureType - 纹理类型。
 * @returns {{ channelLayout: 'rgba_srgb' | 'normal_xy_linear' | 'orm_linear' | 'dual_normal_rgba_linear', colorSpace: 'srgb' | 'linear', vkFormat: number }} 布局信息。
 */
export function resolveChannelContract(textureType) {
  if (textureType === 'dual_normal') {
    return {
      channelLayout: 'dual_normal_rgba_linear',
      colorSpace: 'linear',
      vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_UNORM,
    };
  }
  if (textureType === 'normal') {
    return {
      channelLayout: 'normal_xy_linear',
      colorSpace: 'linear',
      vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8_UNORM,
    };
  }
  if (textureType === 'orm') {
    return {
      channelLayout: 'orm_linear',
      colorSpace: 'linear',
      vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_UNORM,
    };
  }
  return {
    channelLayout: 'rgba_srgb',
    colorSpace: 'srgb',
    vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB,
  };
}

/**
 * 通过本机 ffmpeg 将 WebP / JPG / BMP / TGA 解码为 RGBA8 原始像素流。
 * @param {string} imagePath - 输入图像路径。
 * @returns {{ width: number, height: number, rgba: Uint8Array }} 解码像素数据。
 */
function decodeImageViaFfmpeg(imagePath) {
  const probeResult = spawnSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=s=x:p=0', imagePath],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );
  if (probeResult.error || probeResult.status !== 0) {
    throw new Error(`无法通过 ffprobe 获取非 PNG 图像尺寸：${imagePath}`);
  }
  const match = probeResult.stdout.trim().match(/^(\d+)x(\d+)$/);
  if (!match) {
    throw new Error(`ffprobe 返回非法尺寸：${probeResult.stdout.trim()}`);
  }
  const width = Number(match[1]);
  const height = Number(match[2]);

  const decodeResult = spawnSync(
    'ffmpeg',
    ['-v', 'error', '-i', imagePath, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'],
    { maxBuffer: width * height * 4 + 1024 * 1024, windowsHide: true, timeout: 30000 }
  );
  if (decodeResult.error || decodeResult.status !== 0) {
    throw new Error(`ffmpeg 解码图像失败：${imagePath}`);
  }
  const expectedBytes = width * height * 4;
  if (decodeResult.stdout.byteLength < expectedBytes) {
    throw new Error(`ffmpeg 输出 RGBA 字节不足：期望 ${expectedBytes}，实际 ${decodeResult.stdout.byteLength}`);
  }
  return {
    width,
    height,
    rgba: new Uint8Array(decodeResult.stdout.buffer, decodeResult.stdout.byteOffset, expectedBytes).slice(),
  };
}

/**
 * 加载本地图像文件为 RGBA8 像素（PNG 走零依赖纯 JS 解码，WebP/JPG 走可选 ffmpeg 解码）。
 * @param {string} imagePath - 图像文件路径。
 * @returns {Promise<{ width: number, height: number, rgba: Uint8Array }>} 像素结果。
 */
export async function loadTexturePixelsFromFile(imagePath) {
  const extension = path.extname(imagePath).toLowerCase();
  if (extension === '.png') {
    const fileBytes = await readFile(imagePath);
    return decodePngBuffer(fileBytes);
  }
  if (SUPPORTED_IMAGE_EXTENSIONS.has(extension)) {
    return decodeImageViaFfmpeg(imagePath);
  }
  throw new Error(`不支持的源纹理格式：${extension}`);
}

/**
 * 尝试调用探测到的原生 toktx（优先 tools-bin/toktx/toktx(.exe)，次选 PATH）生成硬件 BasisU（UASTC/ETC1S）KTX2 产物。
 * @param {string} inputPath - 源 PNG 路径。
 * @param {string} outputPath - 目标 KTX2 路径。
 * @param {{ profile: 'uastc' | 'etc1s', textureType: 'albedo' | 'normal' | 'orm', toktxPath?: string | null }} options - 编码参数。
 * @returns {boolean} 成功返回 true。
 */
function tryInvokeExternalToktx(inputPath, outputPath, { profile, textureType, toktxPath }) {
  const executable = toktxPath || 'toktx';
  const args = ['--t2', '--genmipmap'];
  if (profile === 'etc1s') {
    args.push('--encode', 'etc1s', '--qlevel', '128', '--clevel', '2');
  } else {
    args.push('--encode', 'uastc', '--uastc_quality', '2', '--zcmp', '5');
  }

  if (textureType === 'normal') {
    args.push('--assign_oetf', 'linear', '--normal_mode', '--normalize');
  } else if (textureType === 'orm') {
    args.push('--assign_oetf', 'linear');
  } else {
    args.push('--assign_oetf', 'srgb');
  }

  args.push(outputPath, inputPath);
  const result = spawnSync(executable, args, { stdio: 'pipe', windowsHide: true, timeout: 60000 });
  return !result.error && result.status === 0 && existsSync(outputPath);
}

/**
 * 将 ASTC 块规格与色彩空间映射为 Khronos KTX2 Vulkan 格式码。
 * @param {'4x4' | '6x6' | '8x8'} astcBlockSize - 块规格。
 * @param {'srgb' | 'linear'} colorSpace - 色彩空间。
 * @returns {number} Vulkan 格式常量。
 */
function resolveAstcVkFormat(astcBlockSize, colorSpace) {
  const isSrgb = colorSpace === 'srgb';
  if (astcBlockSize === '8x8') {
    return isSrgb
      ? KTX2_VK_FORMATS.VK_FORMAT_ASTC_8x8_SRGB_BLOCK
      : KTX2_VK_FORMATS.VK_FORMAT_ASTC_8x8_UNORM_BLOCK;
  }
  if (astcBlockSize === '6x6') {
    return isSrgb
      ? KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_SRGB_BLOCK
      : KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_UNORM_BLOCK;
  }
  return isSrgb
    ? KTX2_VK_FORMATS.VK_FORMAT_ASTC_4x4_SRGB_BLOCK
    : KTX2_VK_FORMATS.VK_FORMAT_ASTC_4x4_UNORM_BLOCK;
}

/**
 * 使用探测到的原生 ARM astcenc 将已正确降采样（含双法线独立 3D Mip 重归一）的完整 Mip 链编码为真硬件 ASTC 块并封装为 KTX2。
 * @param {object} params - 编码参数。
 * @returns {Promise<{ ktx2Buffer: Uint8Array, vkFormat: number } | null>} 成功返回真实硬件 ASTC KTX2 缓冲，失败返回 null 自动回退纯 JS。
 */
async function tryEncodeMipChainViaAstcenc({
  mipChain,
  width,
  height,
  astcBlockSize,
  colorSpace,
  channelLayout,
  profile,
  textureType,
  desktopTarget,
  mobileTarget,
  astcencPath,
  astcencVersion,
  normalRoundTrip,
  dualNormalRoundTrip,
}) {
  if (!astcencPath) return null;
  const vkFormat = resolveAstcVkFormat(astcBlockSize, colorSpace);
  const modeFlag = colorSpace === 'srgb' ? '-cs' : '-cl';
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ft-astcenc-pack-'));

  try {
    const ktx2Levels = [];
    for (const mip of mipChain) {
      const pngPath = path.join(tempDir, `mip_${mip.levelIndex}.png`);
      const astcPath = path.join(tempDir, `mip_${mip.levelIndex}.astc`);
      await writeFile(pngPath, encodePngBuffer(mip.rgba, mip.width, mip.height));

      const args = [modeFlag, pngPath, astcPath, astcBlockSize, '-medium', '-silent'];
      const res = spawnSync(astcencPath, args, { stdio: 'pipe', windowsHide: true, timeout: 60000 });
      if (res.error || res.status !== 0 || !existsSync(astcPath)) {
        return null;
      }

      const rawAstc = await readFile(astcPath);
      if (rawAstc.byteLength <= ASTC_HEADER_BYTES) {
        return null;
      }
      for (let i = 0; i < ASTC_FILE_MAGIC.length; i += 1) {
        if (rawAstc[i] !== ASTC_FILE_MAGIC[i]) {
          return null;
        }
      }

      const blockPayload = new Uint8Array(
        rawAstc.buffer,
        rawAstc.byteOffset + ASTC_HEADER_BYTES,
        rawAstc.byteLength - ASTC_HEADER_BYTES
      ).slice();
      const expectedBytes = calculateCompressedBlockLevelBytes(mip.width, mip.height, vkFormat);
      if (expectedBytes > 0 && blockPayload.byteLength !== expectedBytes) {
        return null;
      }

      ktx2Levels.push({
        data: blockPayload,
        uncompressedByteLength: blockPayload.byteLength,
      });
    }

    const extraMetadata = {
      ft_backend: 'astcenc',
      ft_encoder_used: 'astcenc',
      ft_encoder_version: astcencVersion || 'astcenc',
      ft_texture_type: textureType,
      ft_astc_block_size: astcBlockSize,
      ft_desktop_target: desktopTarget,
      ft_mobile_target: mobileTarget,
    };
    if (normalRoundTrip) {
      extraMetadata.ft_normal_max_error = normalRoundTrip.maxError.toFixed(6);
      extraMetadata.ft_normal_interior_max_error = normalRoundTrip.interiorMaxError.toFixed(6);
      extraMetadata.ft_normal_rms_error = normalRoundTrip.rmsError.toFixed(6);
    }
    if (dualNormalRoundTrip) {
      extraMetadata.ft_dual_normal_main_rms_error = dualNormalRoundTrip.main.rmsError.toFixed(6);
      extraMetadata.ft_dual_normal_detail_rms_error = dualNormalRoundTrip.detail.rmsError.toFixed(6);
      extraMetadata.ft_dual_normal_main_max_error = dualNormalRoundTrip.main.maxError.toFixed(6);
      extraMetadata.ft_dual_normal_detail_max_error = dualNormalRoundTrip.detail.maxError.toFixed(6);
    }

    const ktx2Buffer = encodeKtx2Container({
      pixelWidth: width,
      pixelHeight: height,
      levels: ktx2Levels,
      vkFormat,
      typeSize: 1,
      supercompressionScheme: KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
      profile,
      channelLayout,
      colorSpace,
      extraMetadata,
    });

    const validation = validateKtx2Buffer(ktx2Buffer, { requireFtMetadata: true });
    if (!validation.valid) {
      return null;
    }
    return { ktx2Buffer, vkFormat };
  } catch {
    return null;
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 使用确定性纯 JS 管线将内存 RGBA8 像素打包为标准 KTX2 二进制缓冲（含完整 Mip 链、线性法线 XY 重归一与 VRAM 预算元数据）。
 * @param {object} params - 打包参数。
 * @param {Uint8Array | Uint8ClampedArray} params.rgba - 源 RGBA8 像素。
 * @param {number} params.width - 纹理宽度。
 * @param {number} params.height - 纹理高度。
 * @param {'uastc' | 'etc1s'} [params.profile='uastc'] - 编码档位。
 * @param {'albedo' | 'normal' | 'orm'} [params.textureType='albedo'] - 纹理语义类型。
 * @param {number | null} [params.maxLevels=null] - 可选最大 Mip 级数。
 * @returns {{
 *   ktx2Buffer: Uint8Array,
 *   width: number,
 *   height: number,
 *   levelCount: number,
 *   profile: 'uastc' | 'etc1s',
 *   textureType: 'albedo' | 'normal' | 'orm',
 *   channelLayout: 'rgba_srgb' | 'normal_xy_linear' | 'orm_linear',
 *   colorSpace: 'srgb' | 'linear',
 *   backend: 'js-fallback',
 *   budget: object,
 *   normalRoundTrip: object | null
 * }} 打包结果。
 */
export function packRgbaPixelsToKtx2Buffer({
  rgba,
  detailRgba = null,
  width,
  height,
  profile = 'uastc',
  textureType = 'albedo',
  astcBlock = null,
  maxLevels = null,
}) {
  const normalizedProfile = profile === 'etc1s' ? 'etc1s' : 'uastc';
  const normalizedType = ['albedo', 'normal', 'orm', 'dual_normal'].includes(textureType)
    ? textureType
    : 'albedo';
  if (normalizedType === 'dual_normal' && normalizedProfile === 'etc1s') {
    assertDualNormalTargetFormat('etc1s');
  }
  const resolvedAstcBlock = resolveAstcBlockSize(astcBlock, normalizedType);
  const { channelLayout, colorSpace, vkFormat } = resolveChannelContract(normalizedType);
  const { desktopTarget, mobileTarget } = resolveDualVariantTargets(
    normalizedType,
    resolvedAstcBlock,
    colorSpace
  );

  let normalRoundTrip = null;
  let dualNormalRoundTrip = null;
  let mipChain;

  if (normalizedType === 'dual_normal') {
    let packedDualRgba = rgba;
    if (detailRgba) {
      const packedDual = packDualNormalRgBa(rgba, detailRgba, width, height, {
        targetFormat: mobileTarget,
      });
      if (!packedDual.passedPrecisionThreshold) {
        throw new Error(
          `RG+BA 双法线往返误差超标：mainRms=${packedDual.mainRoundTrip.rmsError}, detailRms=${packedDual.detailRoundTrip.rmsError}`
        );
      }
      packedDualRgba = packedDual.dualRgba;
      dualNormalRoundTrip = {
        main: packedDual.mainRoundTrip,
        detail: packedDual.detailRoundTrip,
        passed: packedDual.passedPrecisionThreshold,
      };
    }
    mipChain = generateDualNormalMipChain(packedDualRgba, width, height, {
      maxLevels,
      targetFormat: mobileTarget,
    });
  } else {
    if (normalizedType === 'normal') {
      const encodedXy = encodeTangentNormalRgbToXy(rgba, width, height);
      normalRoundTrip = verifyNormalXyRoundTrip(rgba, encodedXy.xyBytes, width, height);
      if (!normalRoundTrip.passed) {
        throw new Error(
          `法线 XY 编码往返误差超标：rmsError=${normalRoundTrip.rmsError}, interiorMaxError=${normalRoundTrip.interiorMaxError}`
        );
      }
    }

    mipChain = generateMipChain(rgba, width, height, {
      srgb: colorSpace === 'srgb',
      isNormalXy: normalizedType === 'normal',
      maxLevels,
    });
  }

  const ktx2Levels = mipChain.map((mipLevel) => {
    const payload = normalizedType === 'normal' ? mipLevel.xyBytes : mipLevel.rgba;
    return {
      data: payload,
      uncompressedByteLength: payload.byteLength,
    };
  });

  const budget = estimateGpuMemoryBudget(width, height, ktx2Levels.length, {
    profile: normalizedProfile,
    channelLayout,
  });

  const extraMetadata = {
    ft_backend: 'js-fallback',
    ft_encoder_used: 'js-fallback',
    ft_encoder_version: 'js-fallback 0.0.1.33',
    ft_texture_type: normalizedType,
    ft_astc_block_size: resolvedAstcBlock,
    ft_desktop_target: desktopTarget,
    ft_mobile_target: mobileTarget,
  };
  if (normalRoundTrip) {
    extraMetadata.ft_normal_max_error = normalRoundTrip.maxError.toFixed(6);
    extraMetadata.ft_normal_interior_max_error = normalRoundTrip.interiorMaxError.toFixed(6);
    extraMetadata.ft_normal_rms_error = normalRoundTrip.rmsError.toFixed(6);
  }
  if (dualNormalRoundTrip) {
    extraMetadata.ft_dual_normal_main_rms_error = dualNormalRoundTrip.main.rmsError.toFixed(6);
    extraMetadata.ft_dual_normal_detail_rms_error = dualNormalRoundTrip.detail.rmsError.toFixed(6);
    extraMetadata.ft_dual_normal_main_max_error = dualNormalRoundTrip.main.maxError.toFixed(6);
    extraMetadata.ft_dual_normal_detail_max_error = dualNormalRoundTrip.detail.maxError.toFixed(6);
  }

  const ktx2Buffer = encodeKtx2Container({
    pixelWidth: width,
    pixelHeight: height,
    levels: ktx2Levels,
    vkFormat,
    typeSize: 1,
    supercompressionScheme: KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
    profile: normalizedProfile,
    channelLayout,
    colorSpace,
    extraMetadata,
  });

  const validation = validateKtx2Buffer(ktx2Buffer, { requireFtMetadata: true });
  if (!validation.valid) {
    throw new Error(`生成的 KTX2 容器校验失败：${validation.errors.join('; ')}`);
  }

  return {
    ktx2Buffer,
    width,
    height,
    levelCount: ktx2Levels.length,
    profile: normalizedProfile,
    textureType: normalizedType,
    channelLayout,
    colorSpace,
    astcBlockSize: resolvedAstcBlock,
    desktopTarget,
    mobileTarget,
    backend: 'js-fallback',
    encoderUsed: 'js-fallback',
    encoderVersion: 'js-fallback 0.0.1.33',
    budget,
    normalRoundTrip,
    dualNormalRoundTrip,
  };
}

/**
 * 打包单个图像文件到目标 .ktx2 文件，支持 --skip-existing 增量跳过与双后端自动切换。
 * @param {object} options - 打包配置。
 * @param {string} options.inputPath - 源图像文件路径。
 * @param {string} options.outputPath - 输出 .ktx2 文件路径。
 * @param {'uastc' | 'etc1s'} [options.profile='uastc'] - 编码档位。
 * @param {'auto' | 'albedo' | 'normal' | 'orm'} [options.textureType='auto'] - 贴图类型。
 * @param {boolean} [options.skipExisting=false] - 目标已存在且元数据和时间戳有效时跳过。
 * @param {boolean} [options.fallbackJs=false] - 强制使用纯 JS 确定性回退打包。
 * @param {{ toktxAvailable: boolean }} [options.toolStatus] - 可选外部工具探测缓存。
 * @returns {Promise<object>} 单文件打包记录。
 */
export async function packTextureFileToKtx2(options) {
  const inputPath = path.resolve(options.inputPath);
  const outputPath = path.resolve(options.outputPath);
  const detailNormalPath = options.detailNormalPath ? path.resolve(options.detailNormalPath) : null;
  const profile = options.profile === 'etc1s' ? 'etc1s' : 'uastc';
  const resolvedType = !options.textureType || options.textureType === 'auto'
    ? (detailNormalPath ? 'dual_normal' : inferTextureTypeFromFilename(inputPath))
    : options.textureType;
  if (resolvedType === 'dual_normal' && profile === 'etc1s') {
    assertDualNormalTargetFormat('etc1s');
  }
  const astcBlockSize = resolveAstcBlockSize(options.astcBlock, resolvedType);
  const contract = resolveChannelContract(resolvedType);
  const { desktopTarget, mobileTarget } = resolveDualVariantTargets(
    resolvedType,
    astcBlockSize,
    contract.colorSpace
  );

  if (options.skipExisting && existsSync(outputPath)) {
    const statPromises = [stat(inputPath), stat(outputPath)];
    if (detailNormalPath && existsSync(detailNormalPath)) {
      statPromises.push(stat(detailNormalPath));
    }
    const [sourceStat, targetStat, detailStat] = await Promise.all(statPromises);
    const latestSourceMtime = detailStat
      ? Math.max(sourceStat.mtimeMs, detailStat.mtimeMs)
      : sourceStat.mtimeMs;
    if (targetStat.mtimeMs >= latestSourceMtime) {
      try {
        const existingBytes = await readFile(outputPath);
        const ftValidation = validateKtx2Buffer(existingBytes, { requireFtMetadata: true });
        const rawValidation = ftValidation.valid
          ? ftValidation
          : validateKtx2Buffer(existingBytes, { requireFtMetadata: false });
        const parsed = parseKtx2Container(existingBytes);
        const isNativeToktxFile = !ftValidation.valid
          && rawValidation.valid
          && /toktx/i.test(parsed.keyValueData.KTXwriter || '')
          && resolvedType !== 'dual_normal'
          && !options.astcBlock;
        const existingAstcBlock = parsed.keyValueData.ft_astc_block_size || '4x4';
        if (
          (ftValidation.valid &&
            ftValidation.summary.profile === profile &&
            ftValidation.summary.channelLayout === contract.channelLayout &&
            existingAstcBlock === astcBlockSize) ||
          isNativeToktxFile
        ) {
          const budget = estimateGpuMemoryBudget(
            parsed.header.pixelWidth,
            parsed.header.pixelHeight,
            parsed.header.levelCount,
            { profile, channelLayout: contract.channelLayout }
          );
          const cachedBackend = parsed.keyValueData.ft_backend || (isNativeToktxFile ? 'toktx' : 'cached');
          const cachedEncoderUsed = parsed.keyValueData.ft_encoder_used || cachedBackend;
          const cachedEncoderVersion = parsed.keyValueData.ft_encoder_version || parsed.keyValueData.KTXwriter || cachedEncoderUsed;
          return {
            inputPath,
            outputPath,
            width: parsed.header.pixelWidth,
            height: parsed.header.pixelHeight,
            levelCount: parsed.header.levelCount,
            profile,
            textureType: resolvedType,
            channelLayout: contract.channelLayout,
            colorSpace: contract.colorSpace,
            astcBlockSize,
            desktopTarget: parsed.keyValueData.ft_desktop_target || desktopTarget,
            mobileTarget: parsed.keyValueData.ft_mobile_target || mobileTarget,
            backend: cachedBackend,
            encoderUsed: cachedEncoderUsed,
            encoderVersion: cachedEncoderVersion,
            fileByteSize: existingBytes.byteLength,
            budget,
            normalMaxReconstructionError: parsed.keyValueData.ft_normal_max_error
              ? Number(parsed.keyValueData.ft_normal_max_error)
              : null,
            normalRmsReconstructionError: parsed.keyValueData.ft_normal_rms_error
              ? Number(parsed.keyValueData.ft_normal_rms_error)
              : null,
            skipped: true,
          };
        }
      } catch {
        // 已存在产物损坏或不符合当前契约，继续重新生成
      }
    }
  }

  await mkdir(path.dirname(outputPath), { recursive: true });
  const tools = options.toolStatus || detectExternalKtx2Tools({ toolsBinDir: options.toolsBinDir });
  const explicitAstcRequested = Boolean(options.astcBlock && options.astcBlock !== 'auto');

  // 路径 A：非双法线且未显式要求原生 ASTC 块编码时，优先调用原生 toktx 生成 BasisU（UASTC/ETC1S）硬件 KTX2
  if (
    !options.fallbackJs &&
    resolvedType !== 'dual_normal' &&
    !explicitAstcRequested &&
    tools.toktxAvailable &&
    path.extname(inputPath).toLowerCase() === '.png'
  ) {
    const toktxOk = tryInvokeExternalToktx(inputPath, outputPath, {
      profile,
      textureType: resolvedType,
      toktxPath: tools.toktxPath,
    });
    if (toktxOk) {
      const ktxBytes = await readFile(outputPath);
      const parsed = parseKtx2Container(ktxBytes);
      const budget = estimateGpuMemoryBudget(
        parsed.header.pixelWidth,
        parsed.header.pixelHeight,
        parsed.header.levelCount,
        { profile, channelLayout: contract.channelLayout }
      );
      return {
        inputPath,
        outputPath,
        width: parsed.header.pixelWidth,
        height: parsed.header.pixelHeight,
        levelCount: parsed.header.levelCount,
        profile,
        textureType: resolvedType,
        channelLayout: contract.channelLayout,
        colorSpace: contract.colorSpace,
        astcBlockSize,
        desktopTarget,
        mobileTarget,
        backend: 'toktx',
        encoderUsed: 'toktx',
        encoderVersion: tools.toktxVersion || parsed.keyValueData.KTXwriter || 'toktx',
        fileByteSize: ktxBytes.byteLength,
        budget,
        normalMaxReconstructionError: null,
        normalRmsReconstructionError: null,
        skipped: false,
      };
    }
  }

  const decoded = await loadTexturePixelsFromFile(inputPath);
  let detailRgba = null;
  if (resolvedType === 'dual_normal' && detailNormalPath) {
    const decodedDetail = await loadTexturePixelsFromFile(detailNormalPath);
    if (decodedDetail.width !== decoded.width || decodedDetail.height !== decoded.height) {
      throw new Error(
        `RG+BA 双法线主法线与细节法线尺寸不一致：main=${decoded.width}x${decoded.height}, detail=${decodedDetail.width}x${decodedDetail.height}`
      );
    }
    detailRgba = decodedDetail.rgba;
  }

  // 路径 B：当探测到原生 astcenc 且未传 --fallback-js，针对显式 --astc-block 4x4|6x6|8x8 或 dual_normal（强锁 4x4 + 独立 3D Mip 重归一）走真硬件 ASTC 块编码
  if (!options.fallbackJs && tools.astcencAvailable && (explicitAstcRequested || resolvedType === 'dual_normal')) {
    let normalRoundTrip = null;
    let dualNormalRoundTrip = null;
    let mipChain = null;

    if (resolvedType === 'dual_normal') {
      let packedDualRgba = decoded.rgba;
      if (detailRgba) {
        const packedDual = packDualNormalRgBa(decoded.rgba, detailRgba, decoded.width, decoded.height, {
          targetFormat: mobileTarget,
        });
        if (!packedDual.passedPrecisionThreshold) {
          throw new Error(
            `RG+BA 双法线往返误差超标：mainRms=${packedDual.mainRoundTrip.rmsError}, detailRms=${packedDual.detailRoundTrip.rmsError}`
          );
        }
        packedDualRgba = packedDual.dualRgba;
        dualNormalRoundTrip = {
          main: packedDual.mainRoundTrip,
          detail: packedDual.detailRoundTrip,
          passed: packedDual.passedPrecisionThreshold,
        };
      }
      mipChain = generateDualNormalMipChain(packedDualRgba, decoded.width, decoded.height, {
        targetFormat: mobileTarget,
      });
    } else {
      if (resolvedType === 'normal') {
        const encodedXy = encodeTangentNormalRgbToXy(decoded.rgba, decoded.width, decoded.height);
        normalRoundTrip = verifyNormalXyRoundTrip(decoded.rgba, encodedXy.xyBytes, decoded.width, decoded.height);
        if (!normalRoundTrip.passed) {
          throw new Error(
            `法线 XY 编码往返误差超标：rmsError=${normalRoundTrip.rmsError}, interiorMaxError=${normalRoundTrip.interiorMaxError}`
          );
        }
      }
      mipChain = generateMipChain(decoded.rgba, decoded.width, decoded.height, {
        srgb: contract.colorSpace === 'srgb',
        isNormalXy: resolvedType === 'normal',
      });
    }

    const astcResult = await tryEncodeMipChainViaAstcenc({
      mipChain,
      width: decoded.width,
      height: decoded.height,
      astcBlockSize,
      colorSpace: contract.colorSpace,
      channelLayout: contract.channelLayout,
      profile,
      textureType: resolvedType,
      desktopTarget,
      mobileTarget,
      astcencPath: tools.astcencPath,
      astcencVersion: tools.astcencVersion,
      normalRoundTrip,
      dualNormalRoundTrip,
    });

    if (astcResult) {
      await writeFile(outputPath, astcResult.ktx2Buffer);
      const budget = estimateGpuMemoryBudget(decoded.width, decoded.height, mipChain.length, {
        profile,
        channelLayout: contract.channelLayout,
      });
      return {
        inputPath,
        outputPath,
        width: decoded.width,
        height: decoded.height,
        levelCount: mipChain.length,
        profile,
        textureType: resolvedType,
        channelLayout: contract.channelLayout,
        colorSpace: contract.colorSpace,
        astcBlockSize,
        desktopTarget,
        mobileTarget,
        backend: 'astcenc',
        encoderUsed: 'astcenc',
        encoderVersion: tools.astcencVersion || 'astcenc',
        fileByteSize: astcResult.ktx2Buffer.byteLength,
        budget,
        normalMaxReconstructionError: normalRoundTrip
          ? normalRoundTrip.maxError
          : (dualNormalRoundTrip ? dualNormalRoundTrip.main.maxError : null),
        normalRmsReconstructionError: normalRoundTrip
          ? normalRoundTrip.rmsError
          : (dualNormalRoundTrip ? dualNormalRoundTrip.main.rmsError : null),
        dualNormalDetailRmsError: dualNormalRoundTrip ? dualNormalRoundTrip.detail.rmsError : null,
        skipped: false,
      };
    }
  }

  // 路径 C：未检测到原生工具、显式 --fallback-js 或原生调用失败时，100% 透明回退纯 JS ZLIB 确定性容器
  const packed = packRgbaPixelsToKtx2Buffer({
    rgba: decoded.rgba,
    detailRgba,
    width: decoded.width,
    height: decoded.height,
    profile,
    textureType: resolvedType,
    astcBlock: astcBlockSize,
  });
  await writeFile(outputPath, packed.ktx2Buffer);

  return {
    inputPath,
    outputPath,
    width: packed.width,
    height: packed.height,
    levelCount: packed.levelCount,
    profile: packed.profile,
    textureType: packed.textureType,
    channelLayout: packed.channelLayout,
    colorSpace: packed.colorSpace,
    astcBlockSize: packed.astcBlockSize,
    desktopTarget: packed.desktopTarget,
    mobileTarget: packed.mobileTarget,
    backend: packed.backend,
    encoderUsed: packed.encoderUsed,
    encoderVersion: packed.encoderVersion,
    fileByteSize: packed.ktx2Buffer.byteLength,
    budget: packed.budget,
    normalMaxReconstructionError: packed.normalRoundTrip
      ? packed.normalRoundTrip.maxError
      : (packed.dualNormalRoundTrip ? packed.dualNormalRoundTrip.main.maxError : null),
    normalRmsReconstructionError: packed.normalRoundTrip
      ? packed.normalRoundTrip.rmsError
      : (packed.dualNormalRoundTrip ? packed.dualNormalRoundTrip.main.rmsError : null),
    dualNormalDetailRmsError: packed.dualNormalRoundTrip ? packed.dualNormalRoundTrip.detail.rmsError : null,
    skipped: false,
  };
}

/**
 * 递归扫描目录中支持的源纹理文件，并按相对路径排序保证确定性输出。
 * @param {string} rootDirectory - 源目录路径。
 * @returns {Promise<string[]>} 排序后的绝对文件路径列表。
 */
async function collectTextureFilesRecursively(rootDirectory) {
  const results = [];
  async function walk(currentDirectory) {
    const entries = await readdir(currentDirectory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(currentDirectory, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && SUPPORTED_IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        results.push(fullPath);
      }
    }
  }
  await walk(rootDirectory);
  return results;
}

/**
 * 生成可复用的 ktx2-manifest.json 结构（全部采用相对 POSIX 路径，不含任何本机盘符）。
 * @param {object[]} records - 单文件打包记录列表。
 * @param {string} baseOutputDirectory - 清单基准目录（用于计算相对路径）。
 * @param {object} [meta] - 附加清单元信息。
 * @returns {object} 可序列化清单对象。
 */
export function buildKtx2Manifest(records, baseOutputDirectory, meta = {}) {
  const resolvedBase = path.resolve(baseOutputDirectory);
  let totalRgba8Bytes = 0;
  let totalBc7Bytes = 0;
  let totalAstc4x4Bytes = 0;
  let totalAstc6x6Bytes = 0;
  let totalAstc8x8Bytes = 0;
  let totalEtc2RgbBytes = 0;
  let totalDiskBytes = 0;
  let packedCount = 0;
  let skippedCount = 0;
  const encodersUsed = {};

  const entries = records.map((record) => {
    totalRgba8Bytes += record.budget.rgba8Bytes;
    totalBc7Bytes += record.budget.bc7Bytes;
    totalAstc4x4Bytes += record.budget.astc4x4Bytes;
    totalAstc6x6Bytes += record.budget.astc6x6Bytes ?? record.budget.astc4x4Bytes;
    totalAstc8x8Bytes += record.budget.astc8x8Bytes ?? record.budget.astc4x4Bytes;
    totalEtc2RgbBytes += record.budget.etc2RgbBytes;
    totalDiskBytes += record.fileByteSize;
    if (record.skipped) skippedCount += 1;
    else packedCount += 1;

    const encoderUsed = record.encoderUsed || record.backend || 'js-fallback';
    const encoderVersion = record.encoderVersion || encoderUsed;
    encodersUsed[encoderUsed] = (encodersUsed[encoderUsed] || 0) + 1;

    const relativeOutput = path.relative(resolvedBase, record.outputPath).replace(/\\/g, '/');
    const astcBlockSize = record.astcBlockSize || '4x4';
    const desktopTarget = record.desktopTarget || (record.textureType === 'normal' ? 'bc5-rg' : 'bc7-rgba');
    const mobileTarget = record.mobileTarget || `astc-${astcBlockSize}-${record.colorSpace === 'srgb' ? 'srgb' : 'rgba'}`;
    return {
      id: path.basename(record.outputPath, '.ktx2'),
      file: relativeOutput,
      sourceFileName: path.basename(record.inputPath),
      width: record.width,
      height: record.height,
      levelCount: record.levelCount,
      profile: record.profile,
      textureType: record.textureType,
      channelLayout: record.channelLayout,
      colorSpace: record.colorSpace,
      astcBlockSize,
      variants: {
        desktopBasis: {
          file: relativeOutput,
          targetFormat: desktopTarget,
          estimatedGpuBytes: record.textureType === 'normal' ? record.budget.bc5Bytes : record.budget.bc7Bytes,
        },
        mobileAstc: {
          file: relativeOutput,
          blockSize: astcBlockSize,
          targetFormat: mobileTarget,
          estimatedGpuBytes: astcBlockSize === '8x8'
            ? (record.budget.astc8x8Bytes ?? record.budget.astc4x4Bytes)
            : (astcBlockSize === '6x6'
              ? (record.budget.astc6x6Bytes ?? record.budget.astc4x4Bytes)
              : record.budget.astc4x4Bytes),
        },
      },
      backend: record.backend,
      encoderUsed,
      encoderVersion,
      fileByteSize: record.fileByteSize,
      estimatedGpuBytesRgba8: record.budget.rgba8Bytes,
      estimatedGpuBytesBc7: record.budget.bc7Bytes,
      estimatedGpuBytesBc5: record.budget.bc5Bytes,
      estimatedGpuBytesAstc4x4: record.budget.astc4x4Bytes,
      estimatedGpuBytesAstc6x6: record.budget.astc6x6Bytes ?? record.budget.astc4x4Bytes,
      estimatedGpuBytesAstc8x8: record.budget.astc8x8Bytes ?? record.budget.astc4x4Bytes,
      estimatedGpuBytesEtc2Rgb: record.budget.etc2RgbBytes,
      vramSavingRatio: record.budget.vramSavingRatio,
      normalMaxReconstructionError: record.normalMaxReconstructionError,
      normalRmsReconstructionError: record.normalRmsReconstructionError ?? null,
      dualNormalDetailRmsError: record.dualNormalDetailRmsError ?? null,
      skipped: record.skipped,
    };
  });

  const conservativeCompressedBytes = Math.max(totalBc7Bytes, totalAstc4x4Bytes);
  const overallVramSavingRatio = totalRgba8Bytes > 0
    ? Number(((totalRgba8Bytes - conservativeCompressedBytes) / totalRgba8Bytes).toFixed(4))
    : 0;

  return {
    schemaVersion: 2,
    pipeline: 'FTCommonTools/ktx2-pipeline',
    version: '0.0.1.33',
    generatedAt: meta.generatedAt || new Date().toISOString(),
    summary: {
      totalTextures: entries.length,
      packedCount,
      skippedCount,
      encodersUsed,
      totalDiskBytes,
      totalRgba8Bytes,
      totalBc7Bytes,
      totalAstc4x4Bytes,
      totalAstc6x6Bytes,
      totalAstc8x8Bytes,
      totalEtc2RgbBytes,
      overallVramSavingRatio,
    },
    entries,
  };
}

/**
 * 批量打包目录（或单文件）内的纹理到 KTX2，并按需落盘 ktx2-manifest.json。
 * @param {object} options - 批处理参数。
 * @param {string} options.input - 输入文件或目录路径。
 * @param {string} options.output - 输出文件或目录路径。
 * @param {'uastc' | 'etc1s'} [options.profile='uastc'] - 编码档位。
 * @param {'auto' | 'albedo' | 'normal' | 'orm'} [options.textureType='auto'] - 纹理类型。
 * @param {boolean} [options.skipExisting=false] - 增量跳过开关。
 * @param {boolean} [options.fallbackJs=false] - 强制纯 JS 回退。
 * @param {string | null} [options.manifestPath=null] - 清单输出路径（目录模式下默认输出至 `<output>/ktx2-manifest.json`）。
 * @returns {Promise<{ manifest: object, manifestPath: string | null, records: object[] }>} 批处理结果。
 */
export async function packTexturesBatch(options) {
  const resolvedInput = path.resolve(options.input);
  const inputStat = await stat(resolvedInput);
  const toolStatus = options.fallbackJs
    ? {
        toktxAvailable: false,
        toktxPath: null,
        toktxVersion: null,
        toktxSource: null,
        basisuAvailable: false,
        basisuPath: null,
        astcencAvailable: false,
        astcencPath: null,
        astcencVersion: null,
        astcencSource: null,
        ffmpegAvailable: false,
        ffmpegPath: null,
      }
    : detectExternalKtx2Tools({ toolsBinDir: options.toolsBinDir });

  const records = [];
  let manifestDirectory = '';
  let targetManifestPath = options.manifestPath ? path.resolve(options.manifestPath) : null;

  if (inputStat.isFile()) {
    const resolvedOutput = options.output.toLowerCase().endsWith('.ktx2')
      ? path.resolve(options.output)
      : path.join(path.resolve(options.output), `${path.basename(resolvedInput, path.extname(resolvedInput))}.ktx2`);
    manifestDirectory = path.dirname(resolvedOutput);
    const record = await packTextureFileToKtx2({
      inputPath: resolvedInput,
      detailNormalPath: options.detailNormalPath || null,
      outputPath: resolvedOutput,
      profile: options.profile || 'uastc',
      textureType: options.textureType || 'auto',
      astcBlock: options.astcBlock || null,
      skipExisting: Boolean(options.skipExisting),
      fallbackJs: Boolean(options.fallbackJs),
      toolStatus,
    });
    records.push(record);
  } else if (inputStat.isDirectory()) {
    const resolvedOutputDir = path.resolve(options.output);
    manifestDirectory = resolvedOutputDir;
    if (!targetManifestPath) {
      targetManifestPath = path.join(resolvedOutputDir, 'ktx2-manifest.json');
    }
    const files = await collectTextureFilesRecursively(resolvedInput);
    for (const filePath of files) {
      const relativeFile = path.relative(resolvedInput, filePath);
      const parsedRel = path.parse(relativeFile);
      const outputPath = path.join(resolvedOutputDir, parsedRel.dir, `${parsedRel.name}.ktx2`);
      const record = await packTextureFileToKtx2({
        inputPath: filePath,
        outputPath,
        profile: options.profile || 'uastc',
        textureType: options.textureType || 'auto',
        astcBlock: options.astcBlock || null,
        skipExisting: Boolean(options.skipExisting),
        fallbackJs: Boolean(options.fallbackJs),
        toolStatus,
      });
      records.push(record);
    }
  } else {
    throw new Error(`输入路径既不是文件也不是目录：${resolvedInput}`);
  }

  const manifest = buildKtx2Manifest(records, manifestDirectory);
  if (targetManifestPath) {
    await mkdir(path.dirname(targetManifestPath), { recursive: true });
    await writeFile(targetManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }

  return {
    manifest,
    manifestPath: targetManifestPath,
    records,
  };
}
