// Ktx2TexturePacker.js — 离线 KTX2 纹理打包器（支持 toktx/basisu 自动探测与无外部工具确定性纯 JS 回退）。
// 内置零依赖 PNG 编解码器；遇到 WebP/JPG 时自动探测本机 ffmpeg 解码；支持批量目录打包、--skip-existing 增量跳过与 ktx2-manifest.json 生成。

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import {
  KTX2_SUPERCOMPRESSION_SCHEMES,
  KTX2_VK_FORMATS,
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

/**
 * 探测本机 PATH 中是否安装外部 BasisU/KTX2/ASTC 编码工具（toktx / basisu / astcenc）与 ffmpeg。
 * @returns {{ toktxAvailable: boolean, basisuAvailable: boolean, astcencAvailable: boolean, ffmpegAvailable: boolean }} 探测结果。
 */
export function detectExternalKtx2Tools() {
  const probeCommand = (commandName, args) => {
    const result = spawnSync(commandName, args, {
      stdio: 'pipe',
      windowsHide: true,
      timeout: 5000,
    });
    return !result.error && result.status === 0;
  };
  return {
    toktxAvailable: probeCommand('toktx', ['--version']),
    basisuAvailable: probeCommand('basisu', ['-version']),
    astcencAvailable: probeCommand('astcenc', ['-version']),
    ffmpegAvailable: probeCommand('ffmpeg', ['-version']),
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
 * 尝试调用本机 toktx 生成硬件 BasisU（UASTC/ETC1S）KTX2 产物。
 * @param {string} inputPath - 源 PNG 路径。
 * @param {string} outputPath - 目标 KTX2 路径。
 * @param {{ profile: 'uastc' | 'etc1s', textureType: 'albedo' | 'normal' | 'orm' }} options - 编码参数。
 * @returns {boolean} 成功返回 true。
 */
function tryInvokeExternalToktx(inputPath, outputPath, { profile, textureType }) {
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
  const result = spawnSync('toktx', args, { stdio: 'pipe', windowsHide: true, timeout: 60000 });
  return !result.error && result.status === 0 && existsSync(outputPath);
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
        const validation = validateKtx2Buffer(existingBytes, { requireFtMetadata: true });
        const parsed = parseKtx2Container(existingBytes);
        const existingAstcBlock = parsed.keyValueData.ft_astc_block_size || '4x4';
        if (
          validation.valid &&
          validation.summary.profile === profile &&
          validation.summary.channelLayout === contract.channelLayout &&
          existingAstcBlock === astcBlockSize
        ) {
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
            desktopTarget: parsed.keyValueData.ft_desktop_target || desktopTarget,
            mobileTarget: parsed.keyValueData.ft_mobile_target || mobileTarget,
            backend: parsed.keyValueData.ft_backend || 'cached',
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
  const tools = options.toolStatus || detectExternalKtx2Tools();

  if (
    !options.fallbackJs &&
    resolvedType !== 'dual_normal' &&
    astcBlockSize === '4x4' &&
    tools.toktxAvailable &&
    path.extname(inputPath).toLowerCase() === '.png'
  ) {
    const toktxOk = tryInvokeExternalToktx(inputPath, outputPath, {
      profile,
      textureType: resolvedType,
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
    version: '0.0.1.32',
    generatedAt: meta.generatedAt || new Date().toISOString(),
    summary: {
      totalTextures: entries.length,
      packedCount,
      skippedCount,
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
    ? { toktxAvailable: false, basisuAvailable: false, astcencAvailable: false, ffmpegAvailable: false }
    : detectExternalKtx2Tools();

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
