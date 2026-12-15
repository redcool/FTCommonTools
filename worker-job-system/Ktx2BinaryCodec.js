// Ktx2BinaryCodec.js — L1 纯数学零依赖 KTX2 容器解析、RFC 1950/1951 ZLIB 同步解压与源 vkFormat 同构守门单元（FTEngine v0.4.0.0 · 决策 #66）。
// 严守 SPEC-ENG-KISS-001 <= 450L：
//   1. 100% 零 DOM、零 Three.js、零向上 ../ 依赖，同时服务 L1 Worker 内核与 L2 rendering/common/Ktx2HeaderAndFormatGuard.js；
//   2. 完整 RFC 1951 Stored / Fixed Huffman / Dynamic Huffman + RFC 1950 Adler-32 校验，浏览器 ESM / Module Worker / Node 同源零拷贝；
//   3. 源 vkFormat 同构守门：RGBA8 禁截断压缩，原生 ASTC 仅与同尺寸目标块同构才直传，否则安全降级 RGBA8。

export const KTX2_MAGIC_BYTES = Object.freeze([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);
export const KTX2_HEADER_BYTES = 80;
export const KTX2_VK_FORMATS = Object.freeze({
  VK_FORMAT_UNDEFINED: 0,
  VK_FORMAT_R8G8_UNORM: 16,
  VK_FORMAT_R8G8B8A8_UNORM: 37,
  VK_FORMAT_R8G8B8A8_SRGB: 43,
  VK_FORMAT_ASTC_4x4_UNORM_BLOCK: 157,
  VK_FORMAT_ASTC_4x4_SRGB_BLOCK: 158,
  VK_FORMAT_ASTC_6x6_UNORM_BLOCK: 165,
  VK_FORMAT_ASTC_6x6_SRGB_BLOCK: 166,
  VK_FORMAT_ASTC_8x8_UNORM_BLOCK: 171,
  VK_FORMAT_ASTC_8x8_SRGB_BLOCK: 172,
});
export function resolveAstcBlockFromVkFormat(vkFormat) {
  if (vkFormat === KTX2_VK_FORMATS.VK_FORMAT_ASTC_4x4_UNORM_BLOCK || vkFormat === KTX2_VK_FORMATS.VK_FORMAT_ASTC_4x4_SRGB_BLOCK) return '4x4';
  if (vkFormat === KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_UNORM_BLOCK || vkFormat === KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_SRGB_BLOCK) return '6x6';
  if (vkFormat === KTX2_VK_FORMATS.VK_FORMAT_ASTC_8x8_UNORM_BLOCK || vkFormat === KTX2_VK_FORMATS.VK_FORMAT_ASTC_8x8_SRGB_BLOCK) return '8x8';
  return null;
}
const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function buildHuffmanTable(lengths, numSyms) {
  let maxBits = 0;
  const blCount = new Int32Array(16);
  for (let i = 0; i < numSyms; i += 1) {
    const len = lengths[i];
    if (len > 0) {
      blCount[len] += 1;
      if (len > maxBits) maxBits = len;
    }
  }
  if (maxBits === 0) return { table: new Int32Array(1), mask: 0, maxBits: 0 };
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits += 1) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const size = 1 << maxBits;
  const table = new Int32Array(size).fill(-1);
  for (let sym = 0; sym < numSyms; sym += 1) {
    const len = lengths[sym];
    if (len === 0) continue;
    const c = nextCode[len]++;
    let rev = 0;
    for (let b = 0; b < len; b += 1) rev = (rev << 1) | ((c >>> b) & 1);
    const entry = (sym << 5) | len;
    const step = 1 << len;
    for (let idx = rev; idx < size; idx += step) table[idx] = entry;
  }
  return { table, mask: size - 1, maxBits };
}
const FIXED_LIT_LENGTHS = new Uint8Array(288);
for (let i = 0; i <= 143; i += 1) FIXED_LIT_LENGTHS[i] = 8;
for (let i = 144; i <= 255; i += 1) FIXED_LIT_LENGTHS[i] = 9;
for (let i = 256; i <= 279; i += 1) FIXED_LIT_LENGTHS[i] = 7;
for (let i = 280; i <= 287; i += 1) FIXED_LIT_LENGTHS[i] = 8;
const FIXED_DIST_LENGTHS = new Uint8Array(32).fill(5);
const FIXED_LIT_TABLE = buildHuffmanTable(FIXED_LIT_LENGTHS, 288);
const FIXED_DIST_TABLE = buildHuffmanTable(FIXED_DIST_LENGTHS, 32);

export function inflateRawSync(src, startOffset = 0, expectedSize = 0) {
  const bytes = src instanceof Uint8Array ? src : new Uint8Array(src);
  let bytePos = startOffset;
  let bitBuf = 0;
  let bitCount = 0;
  let out = new Uint8Array(Math.max(256, expectedSize || bytes.byteLength * 3));
  let outPos = 0;

  function ensureCap(extra) {
    if (outPos + extra <= out.length) return;
    let nextLen = out.length * 2;
    while (nextLen < outPos + extra) nextLen *= 2;
    const next = new Uint8Array(nextLen);
    next.set(out.subarray(0, outPos));
    out = next;
  }

  function fillBits(needed) {
    while (bitCount < needed && bytePos < bytes.length) {
      bitBuf |= bytes[bytePos++] << bitCount;
      bitCount += 8;
    }
  }

  function readBits(n) {
    if (n === 0) return 0;
    fillBits(n);
    if (bitCount < n) throw new Error('Unexpected EOF in DEFLATE bitstream');
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return val;
  }

  function decodeSym(ht) {
    if (ht.maxBits <= 0) throw new Error('Empty DEFLATE Huffman table');
    fillBits(ht.maxBits);
    const entry = ht.table[bitBuf & ht.mask];
    if (entry < 0) throw new Error('Invalid DEFLATE Huffman code');
    const len = entry & 31;
    if (len <= 0 || bitCount < len) throw new Error('Truncated DEFLATE Huffman symbol');
    bitBuf >>>= len;
    bitCount -= len;
    return entry >>> 5;
  }

  let isFinal = 0;
  while (!isFinal) {
    isFinal = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      bitBuf = 0;
      bitCount = 0;
      if (bytePos + 4 > bytes.length) throw new Error('Truncated stored DEFLATE block');
      const len = bytes[bytePos] | (bytes[bytePos + 1] << 8);
      const nlen = bytes[bytePos + 2] | (bytes[bytePos + 3] << 8);
      bytePos += 4;
      if ((len ^ 0xffff) !== nlen) throw new Error('Corrupt stored DEFLATE length');
      if (bytePos + len > bytes.length) throw new Error('Truncated stored DEFLATE payload');
      ensureCap(len);
      out.set(bytes.subarray(bytePos, bytePos + len), outPos);
      bytePos += len;
      outPos += len;
    } else if (btype === 1 || btype === 2) {
      let litTable = FIXED_LIT_TABLE;
      let distTable = FIXED_DIST_TABLE;
      if (btype === 2) {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        const clLens = new Uint8Array(19);
        for (let i = 0; i < hclen; i += 1) clLens[CL_ORDER[i]] = readBits(3);
        const clTable = buildHuffmanTable(clLens, 19);
        const allLens = new Uint8Array(hlit + hdist);
        let idx = 0;
        while (idx < hlit + hdist) {
          const sym = decodeSym(clTable);
          if (sym < 16) allLens[idx++] = sym;
          else if (sym === 16) {
            const rep = readBits(2) + 3;
            const prev = idx > 0 ? allLens[idx - 1] : 0;
            for (let r = 0; r < rep && idx < allLens.length; r += 1) allLens[idx++] = prev;
          } else if (sym === 17) idx += readBits(3) + 3;
          else idx += readBits(7) + 11;
        }
        litTable = buildHuffmanTable(allLens.subarray(0, hlit), hlit);
        distTable = buildHuffmanTable(allLens.subarray(hlit, hlit + hdist), hdist);
      }

      while (true) {
        const sym = decodeSym(litTable);
        if (sym < 256) {
          ensureCap(1);
          out[outPos++] = sym;
        } else if (sym === 256) {
          break;
        } else {
          const lenIdx = sym - 257;
          if (lenIdx < 0 || lenIdx >= LEN_BASE.length) throw new Error('Invalid DEFLATE length symbol');
          const length = LEN_BASE[lenIdx] + readBits(LEN_EXTRA[lenIdx]);
          const distSym = decodeSym(distTable);
          if (distSym < 0 || distSym >= DIST_BASE.length) throw new Error('Invalid DEFLATE distance symbol');
          const dist = DIST_BASE[distSym] + readBits(DIST_EXTRA[distSym]);
          if (dist > outPos) throw new Error('DEFLATE distance exceeds output window');
          ensureCap(length);
          for (let k = 0; k < length; k += 1) {
            out[outPos] = out[outPos - dist];
            outPos += 1;
          }
        }
      }
    } else {
      throw new Error(`Unsupported DEFLATE block type: ${btype}`);
    }
  }
  return out.subarray(0, outPos);
}

function computeAdler32(bytes) {
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    s1 = (s1 + bytes[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

export function inflateZlibSync(src, expectedSize = 0) {
  const bytes = src instanceof Uint8Array ? src : new Uint8Array(src);
  if (bytes.byteLength < 6) throw new Error('ZLIB payload too short');
  const cmf = bytes[0];
  const flg = bytes[1];
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0) {
    throw new Error(`Invalid ZLIB header: 0x${cmf.toString(16)}${flg.toString(16)}`);
  }
  const startOff = (flg & 0x20) !== 0 ? 6 : 2;
  const inflated = inflateRawSync(bytes.subarray(0, bytes.byteLength - 4), startOff, expectedSize);
  const tailOff = bytes.byteLength - 4;
  const expectedAdler =
    ((bytes[tailOff] << 24) | (bytes[tailOff + 1] << 16) | (bytes[tailOff + 2] << 8) | bytes[tailOff + 3]) >>> 0;
  const actualAdler = computeAdler32(inflated);
  if (actualAdler !== expectedAdler) {
    throw new Error(`ZLIB Adler-32 mismatch: expected 0x${expectedAdler.toString(16)}, got 0x${actualAdler.toString(16)}`);
  }
  return inflated;
}

export function unpackKtx2LevelPayload(rawSlice, parsedHeader, expectedUncompressedBytes = 0) {
  const sc = Number(parsedHeader?.supercompressionScheme ?? 0);
  const vkFormat = Number(parsedHeader?.vkFormat ?? 0);
  if (sc === 3) {
    const inflated = inflateZlibSync(rawSlice, expectedUncompressedBytes);
    return { ok: true, decompressed: true, supercompressionScheme: 3, bytes: inflated, requiresWasmTranscoder: vkFormat === 0 };
  }
  if (sc === 0) {
    return { ok: true, decompressed: false, supercompressionScheme: 0, bytes: rawSlice, requiresWasmTranscoder: vkFormat === 0 };
  }
  return { ok: false, decompressed: false, supercompressionScheme: sc, bytes: rawSlice, requiresWasmTranscoder: true };
}

const textDecoder = new TextDecoder('utf-8');

function readUint64AsNumber(view, byteOffset) {
  return view.getUint32(byteOffset + 4, true) * 4294967296 + view.getUint32(byteOffset, true);
}

export function parseKtx2HeaderAndMetadata(bufferOrView) {
  const bytes =
    bufferOrView instanceof Uint8Array
      ? bufferOrView
      : ArrayBuffer.isView(bufferOrView)
        ? new Uint8Array(bufferOrView.buffer, bufferOrView.byteOffset, bufferOrView.byteLength)
        : new Uint8Array(bufferOrView);

  if (bytes.byteLength < KTX2_HEADER_BYTES) {
    throw new Error(`KTX2 数据长度不足 80 字节：${bytes.byteLength}`);
  }
  for (let i = 0; i < KTX2_MAGIC_BYTES.length; i += 1) {
    if (bytes[i] !== KTX2_MAGIC_BYTES[i]) {
      throw new Error(`非法 KTX2 魔数（偏移 ${i}：0x${bytes[i].toString(16)}）`);
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vkFormat = view.getUint32(12, true);
  const typeSize = view.getUint32(16, true);
  const pixelWidth = view.getUint32(20, true);
  const pixelHeight = Math.max(1, view.getUint32(24, true));
  const pixelDepth = view.getUint32(28, true);
  const rawLayerCount = view.getUint32(32, true);
  const layerCount = Math.max(1, rawLayerCount);
  const faceCount = Math.max(1, view.getUint32(36, true));
  const levelCount = Math.max(1, view.getUint32(40, true));
  const supercompressionScheme = view.getUint32(44, true);

  const dfdByteOffset = view.getUint32(48, true);
  const dfdByteLength = view.getUint32(52, true);
  const kvdByteOffset = view.getUint32(56, true);
  const kvdByteLength = view.getUint32(60, true);
  const sgdByteOffset = readUint64AsNumber(view, 64);
  const sgdByteLength = readUint64AsNumber(view, 72);

  const levels = [];
  let cursor = KTX2_HEADER_BYTES;
  for (let lv = 0; lv < levelCount; lv += 1) {
    if (cursor + 24 > bytes.byteLength) throw new Error(`KTX2 Level Index 越界（level=${lv}）`);
    levels.push({
      level: lv,
      width: Math.max(1, pixelWidth >> lv),
      height: Math.max(1, pixelHeight >> lv),
      byteOffset: readUint64AsNumber(view, cursor),
      byteLength: readUint64AsNumber(view, cursor + 8),
      uncompressedByteLength: readUint64AsNumber(view, cursor + 16),
    });
    cursor += 24;
  }

  let dfdSummary = null;
  if (dfdByteOffset > 0 && dfdByteLength >= 16 && dfdByteOffset + dfdByteLength <= bytes.byteLength) {
    dfdSummary = {
      totalSize: view.getUint32(dfdByteOffset, true),
      colorModel: bytes[dfdByteOffset + 12],
      colorPrimaries: bytes[dfdByteOffset + 13],
      transferFunction: bytes[dfdByteOffset + 14],
    };
  }

  const kvd = {};
  if (kvdByteOffset > 0 && kvdByteLength > 0 && kvdByteOffset + kvdByteLength <= bytes.byteLength) {
    let kCursor = kvdByteOffset;
    const kEnd = kvdByteOffset + kvdByteLength;
    while (kCursor + 4 <= kEnd) {
      const entryLen = view.getUint32(kCursor, true);
      kCursor += 4;
      if (entryLen === 0 || kCursor + entryLen > kEnd) break;
      const entryBytes = bytes.subarray(kCursor, kCursor + entryLen);
      let nulIdx = -1;
      for (let j = 0; j < entryBytes.length; j += 1) {
        if (entryBytes[j] === 0) {
          nulIdx = j;
          break;
        }
      }
      if (nulIdx > 0) {
        const key = textDecoder.decode(entryBytes.subarray(0, nulIdx));
        let valEnd = entryBytes.length;
        if (valEnd > nulIdx + 1 && entryBytes[valEnd - 1] === 0) valEnd -= 1;
        kvd[key] = textDecoder.decode(entryBytes.subarray(nulIdx + 1, valEnd));
      }
      kCursor += (entryLen + 3) & ~3;
    }
  }

  const astcBlockSize = resolveAstcBlockFromVkFormat(vkFormat) || kvd.ft_astc_block_size || null;
  const kvdLayerCount = Number(kvd.ft_layer_count || 0);
  const effectiveLayerCount = Math.max(layerCount, Number.isFinite(kvdLayerCount) && kvdLayerCount > 0 ? Math.floor(kvdLayerCount) : 1);

  return {
    vkFormat, typeSize, pixelWidth, pixelHeight, pixelDepth, rawLayerCount,
    layerCount: effectiveLayerCount,
    isTextureArray: rawLayerCount > 0 || effectiveLayerCount > 1,
    faceCount, levelCount, supercompressionScheme,
    dfdByteOffset, dfdByteLength, dfdSummary, kvdByteOffset, kvdByteLength, kvd,
    sgdByteOffset, sgdByteLength, levels, astcBlockSize,
    ftProfile: kvd.ft_profile || 'uastc',
    ftChannelLayout: kvd.ft_channel_layout || 'rgba_srgb',
    ftColorSpace: kvd.ft_color_space || (kvd.ft_channel_layout === 'rgba_srgb' ? 'srgb' : 'linear'),
  };
}

/**
 * 源 vkFormat 同构守门（R1-DEF-01 / R3-DEF-02 / 决策 #66 条款 #2）：
 *   - RGBA8 源（vkFormat=37/43）禁截断或标块压缩；
 *   - 原生 ASTC 源仅当目标块精确同构才允许直传，否则安全降级 RGBA8 并标 sourceFormatMismatch: true；
 *   - sc=1/2 且 vkFormat=0 缺外部 WASM 时标记 needWasm: true。
 */
export function evaluateKtx2SourceFormatGuard(parsedHeader, targetFormat, { hasExternalTranscoder = false, isCompressedTarget = true } = {}) {
  const vkFormat = Number(parsedHeader?.vkFormat ?? 0);
  const supercompressionScheme = Number(parsedHeader?.supercompressionScheme ?? 0);
  const isUncompressedRgba8Source =
    vkFormat === KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_UNORM ||
    vkFormat === KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB;
  const nativeAstcBlock = resolveAstcBlockFromVkFormat(vkFormat);
  const targetLower = String(targetFormat || '').toLowerCase();
  const isNativeAstcIsomorphic = Boolean(
    nativeAstcBlock && targetLower.includes('astc') && targetLower.includes(nativeAstcBlock.toLowerCase())
  );
  const sourceFormatMismatch =
    !hasExternalTranscoder &&
    Boolean(isCompressedTarget) &&
    (isUncompressedRgba8Source || (Boolean(nativeAstcBlock) && !isNativeAstcIsomorphic));
  const needWasm =
    !hasExternalTranscoder &&
    vkFormat === 0 &&
    (supercompressionScheme === 1 || supercompressionScheme === 2);
  const effectiveCompressed = Boolean(isCompressedTarget) && !needWasm && !sourceFormatMismatch;

  return {
    vkFormat,
    isUncompressedRgba8Source,
    nativeAstcBlock,
    isNativeAstcIsomorphic,
    sourceFormatMismatch,
    needWasm,
    effectiveCompressed,
    resolvedFormat: effectiveCompressed ? targetFormat : 'rgba8-unorm',
  };
}
