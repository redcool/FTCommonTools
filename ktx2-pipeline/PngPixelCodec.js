// PngPixelCodec.js — 零依赖纯 JS 8-bit PNG 编解码器与可选 ffmpeg 非 PNG 像素加载器（ktx2-pipeline 子模块）。

import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const SUPPORTED_IMAGE_EXTENSIONS = new Set(['.png', '.webp', '.jpg', '.jpeg', '.bmp', '.tga']);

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
