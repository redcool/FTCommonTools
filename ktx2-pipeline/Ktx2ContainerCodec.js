// Ktx2ContainerCodec.js — 严格符合 Khronos KTX2 v2.0 规范的二进制容器编解码与校验器。
// 支持 12B 标准魔数、80B Header、Level Index、基础 DFD、有序 KVD 元数据与 ZLIB 超压缩往返。

import { deflateSync, inflateSync } from 'node:zlib';

/** Khronos KTX2 v2.0 标准 12 字节文件魔数标识符 */
export const KTX2_IDENTIFIER = new Uint8Array([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** KTX2 文件头固定字节数（12B 魔数 + 68B 头字段） */
export const KTX2_HEADER_BYTE_LENGTH = 80;

/** KTX2 单个 Mip 级别索引条目的固定字节数（3 × uint64） */
export const KTX2_LEVEL_INDEX_ENTRY_BYTES = 24;

/** 常用 Vulkan 格式枚举值（与 Khronos vkFormat 规范严格一致，含 ASTC 4×4 / 6×6 / 8×8） */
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

/** ASTC 块规格查表（每块固定 16 字节 / 128 bit） */
export const ASTC_BLOCK_SPECS_BY_VK_FORMAT = Object.freeze({
  [KTX2_VK_FORMATS.VK_FORMAT_ASTC_4x4_UNORM_BLOCK]: Object.freeze({
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 16,
    bpp: 8.0,
    blockLabel: '4x4',
    srgb: false,
  }),
  [KTX2_VK_FORMATS.VK_FORMAT_ASTC_4x4_SRGB_BLOCK]: Object.freeze({
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 16,
    bpp: 8.0,
    blockLabel: '4x4',
    srgb: true,
  }),
  [KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_UNORM_BLOCK]: Object.freeze({
    blockWidth: 6,
    blockHeight: 6,
    bytesPerBlock: 16,
    bpp: Number((128 / 36).toFixed(2)),
    blockLabel: '6x6',
    srgb: false,
  }),
  [KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_SRGB_BLOCK]: Object.freeze({
    blockWidth: 6,
    blockHeight: 6,
    bytesPerBlock: 16,
    bpp: Number((128 / 36).toFixed(2)),
    blockLabel: '6x6',
    srgb: true,
  }),
  [KTX2_VK_FORMATS.VK_FORMAT_ASTC_8x8_UNORM_BLOCK]: Object.freeze({
    blockWidth: 8,
    blockHeight: 8,
    bytesPerBlock: 16,
    bpp: 2.0,
    blockLabel: '8x8',
    srgb: false,
  }),
  [KTX2_VK_FORMATS.VK_FORMAT_ASTC_8x8_SRGB_BLOCK]: Object.freeze({
    blockWidth: 8,
    blockHeight: 8,
    bytesPerBlock: 16,
    bpp: 2.0,
    blockLabel: '8x8',
    srgb: true,
  }),
});

/**
 * 查询指定 vkFormat 或块规格标签（如 '6x6' / '8x8' / '4x4'）对应的 ASTC 块尺寸与码率规格。
 * @param {number | string} vkFormatOrLabel - Vulkan 格式枚举值或块标签。
 * @returns {{ blockWidth: number, blockHeight: number, bytesPerBlock: number, bpp: number, blockLabel: string, srgb: boolean } | null} ASTC 块规格。
 */
export function getAstcBlockSpec(vkFormatOrLabel) {
  if (typeof vkFormatOrLabel === 'number') {
    return ASTC_BLOCK_SPECS_BY_VK_FORMAT[vkFormatOrLabel] || null;
  }
  const label = String(vkFormatOrLabel || '').trim().toLowerCase();
  if (label === '4x4' || label === 'astc4x4' || label === 'astc_4x4') {
    return ASTC_BLOCK_SPECS_BY_VK_FORMAT[KTX2_VK_FORMATS.VK_FORMAT_ASTC_4x4_UNORM_BLOCK];
  }
  if (label === '6x6' || label === 'astc6x6' || label === 'astc_6x6') {
    return ASTC_BLOCK_SPECS_BY_VK_FORMAT[KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_UNORM_BLOCK];
  }
  if (label === '8x8' || label === 'astc8x8' || label === 'astc_8x8') {
    return ASTC_BLOCK_SPECS_BY_VK_FORMAT[KTX2_VK_FORMATS.VK_FORMAT_ASTC_8x8_UNORM_BLOCK];
  }
  return null;
}

/**
 * 计算单级 Mip（可选多层 Texture2DArray）在指定块压缩尺寸下的精确字节数。
 * @param {number} width - 当前 Mip 宽度。
 * @param {number} height - 当前 Mip 高度。
 * @param {number} blockWidth - 块宽（如 4 / 6 / 8）。
 * @param {number} blockHeight - 块高（如 4 / 6 / 8）。
 * @param {number} [bytesPerBlock=16] - 单块字节数（BC7/BC5/ASTC 均为 16，BC1/ETC2 为 8）。
 * @param {number} [layerCount=1] - 数组层数（Texture2DArray 如 64 帧海面传 64）。
 * @returns {number} 精确字节数。
 */
export function calculateCompressedBlockLevelBytes(
  width,
  height,
  blockWidth,
  blockHeight,
  bytesPerBlock = 16,
  layerCount = 1
) {
  const blocksX = Math.max(1, Math.ceil(Math.max(1, width) / Math.max(1, blockWidth)));
  const blocksY = Math.max(1, Math.ceil(Math.max(1, height) / Math.max(1, blockHeight)));
  const effectiveLayers = Math.max(1, Math.floor(Number(layerCount) || 1));
  return blocksX * blocksY * bytesPerBlock * effectiveLayers;
}

/** Khronos KTX2 超压缩方案枚举值 */
export const KTX2_SUPERCOMPRESSION_SCHEMES = Object.freeze({
  NONE: 0,
  BASIS_LZ: 1,
  ZSTANDARD: 2,
  ZLIB: 3,
});

/** FT_PBR 与离线管线对齐的标准 KVD 必需元数据键名 */
export const FT_REQUIRED_KVD_KEYS = Object.freeze([
  'KTXwriter',
  'ft_profile',
  'ft_channel_layout',
  'ft_color_space',
  'ft_estimated_gpu_bytes_bc7',
  'ft_estimated_gpu_bytes_astc4x4',
  'ft_vram_saving_ratio',
]);

/**
 * 将字节偏移向上对齐到指定字节边界。
 * @param {number} value - 原始字节偏移。
 * @param {number} alignment - 对齐基数（2 的幂）。
 * @returns {number} 对齐后的字节偏移。
 */
function alignUp(value, alignment) {
  const remainder = value % alignment;
  return remainder === 0 ? value : value + (alignment - remainder);
}

/**
 * 将输入 Buffer / ArrayBuffer / TypedArray 统一转换为 Uint8Array 视图。
 * @param {ArrayBuffer | ArrayBufferView} inputBuffer - 输入二进制数据。
 * @returns {Uint8Array} 字节视图。
 */
function toUint8Array(inputBuffer) {
  if (inputBuffer instanceof Uint8Array) {
    return inputBuffer;
  }
  if (ArrayBuffer.isView(inputBuffer)) {
    return new Uint8Array(inputBuffer.buffer, inputBuffer.byteOffset, inputBuffer.byteLength);
  }
  if (inputBuffer instanceof ArrayBuffer) {
    return new Uint8Array(inputBuffer);
  }
  throw new Error('输入必须为 ArrayBuffer 或 TypedArray/Buffer');
}

/**
 * 估算完整 Mip 链（支持多层 Texture2DArray）在各目标硬件格式（RGBA8 / BC7 / BC5 / ASTC 4×4 / ASTC 6×6 / ASTC 8×8 / ETC2 / BC1）下的显存字节开销。
 * 精确对齐 2048² 完整 12 级 Mip 链换算公式：BC7/ASTC 4×4 = 5,592,432 B（5.33 MiB），ASTC 6×6 ≈ 2.38 MiB，ASTC 8×8 ≈ 1.33 MiB。
 * @param {number} width - 第 0 级纹理宽度。
 * @param {number} height - 第 0 级纹理高度。
 * @param {number} levelCount - Mip 级数。
 * @param {object} [options] - 可选配置。
 * @param {'uastc' | 'etc1s'} [options.profile='uastc'] - 编码档位。
 * @param {'rgba_srgb' | 'normal_xy_linear' | 'orm_linear' | 'dual_normal_rg_ba_linear' | 'ocean_array_rgba_linear'} [options.channelLayout='rgba_srgb'] - 通道布局。
 * @param {number} [options.layerCount=1] - Texture2DArray 层数（非数组纹理为 1；64 帧海面为 64）。
 * @returns {{
 *   layerCount: number,
 *   rgba8Bytes: number,
 *   bc7Bytes: number,
 *   bc5Bytes: number,
 *   astc4x4Bytes: number,
 *   astc6x6Bytes: number,
 *   astc8x8Bytes: number,
 *   etc2RgbBytes: number,
 *   bc1Bytes: number,
 *   rgba8MiB: number,
 *   bc7MiB: number,
 *   astc4x4MiB: number,
 *   astc6x6MiB: number,
 *   astc8x8MiB: number,
 *   targetDesktopBytes: number,
 *   targetMobileBytes: number,
 *   vramSavingRatio: number,
 *   vramSavingRatioEtc1s: number
 * }} 显存估算详情。
 */
export function estimateGpuMemoryBudget(width, height, levelCount, options = {}) {
  const safeLevelCount = Math.max(1, levelCount);
  const effectiveLayers = Math.max(1, Math.floor(Number(options.layerCount) || 1));
  const profile = options.profile === 'etc1s' ? 'etc1s' : 'uastc';
  const channelLayout = options.channelLayout || 'rgba_srgb';

  let rgba8Bytes = 0;
  let block16Bytes = 0; // BC7 / BC5 / ASTC 4x4 均为 16 字节每 4×4 块（8 bpp = 1 B/px）
  let astc6x6Bytes = 0; // ASTC 6x6：16 字节每 6×6 块（3.56 bpp）
  let astc8x8Bytes = 0; // ASTC 8x8：16 字节每 8×8 块（2.0 bpp）
  let block8Bytes = 0; // BC1 / ETC2-RGB 为 8 字节每 4×4 块（4 bpp = 0.5 B/px）

  let levelWidth = width;
  let levelHeight = height;
  for (let levelIndex = 0; levelIndex < safeLevelCount; levelIndex += 1) {
    rgba8Bytes += levelWidth * levelHeight * 4 * effectiveLayers;
    block16Bytes += calculateCompressedBlockLevelBytes(levelWidth, levelHeight, 4, 4, 16, effectiveLayers);
    astc6x6Bytes += calculateCompressedBlockLevelBytes(levelWidth, levelHeight, 6, 6, 16, effectiveLayers);
    astc8x8Bytes += calculateCompressedBlockLevelBytes(levelWidth, levelHeight, 8, 8, 16, effectiveLayers);
    block8Bytes += calculateCompressedBlockLevelBytes(levelWidth, levelHeight, 4, 4, 8, effectiveLayers);
    levelWidth = Math.max(1, levelWidth >> 1);
    levelHeight = Math.max(1, levelHeight >> 1);
  }

  const bc7Bytes = block16Bytes;
  const bc5Bytes = block16Bytes;
  const astc4x4Bytes = block16Bytes;
  const etc2RgbBytes = block8Bytes;
  const bc1Bytes = block8Bytes;

  // UASTC：桌面 BC7（法线 BC5）、移动 ASTC 4x4；ETC1S：桌面可转 BC1/BC7、移动可转 ETC2/ASTC
  const targetDesktopBytes = profile === 'etc1s' && channelLayout !== 'normal_xy_linear'
    ? bc1Bytes
    : bc7Bytes;
  const targetMobileBytes = profile === 'etc1s' && channelLayout !== 'normal_xy_linear'
    ? etc2RgbBytes
    : astc4x4Bytes;

  const conservativeCompressedBytes = Math.max(bc7Bytes, astc4x4Bytes);
  const vramSavingRatio = rgba8Bytes > 0
    ? Number(((rgba8Bytes - conservativeCompressedBytes) / rgba8Bytes).toFixed(4))
    : 0;
  const vramSavingRatioEtc1s = rgba8Bytes > 0
    ? Number(((rgba8Bytes - block8Bytes) / rgba8Bytes).toFixed(4))
    : 0;
  const toMiB = (bytes) => Number((bytes / (1024 * 1024)).toFixed(2));

  return {
    layerCount: effectiveLayers,
    rgba8Bytes,
    bc7Bytes,
    bc5Bytes,
    astc4x4Bytes,
    astc6x6Bytes,
    astc8x8Bytes,
    etc2RgbBytes,
    bc1Bytes,
    rgba8MiB: toMiB(rgba8Bytes),
    bc7MiB: toMiB(bc7Bytes),
    astc4x4MiB: toMiB(astc4x4Bytes),
    astc6x6MiB: toMiB(astc6x6Bytes),
    astc8x8MiB: toMiB(astc8x8Bytes),
    targetDesktopBytes,
    targetMobileBytes,
    vramSavingRatio,
    vramSavingRatioEtc1s,
  };
}

/**
 * 构建符合 Khronos Data Format Specification 1.3 的基础数据格式描述符（Basic DFD）。
 * @param {object} descriptor - 格式描述。
 * @param {number} descriptor.vkFormat - Vulkan 格式值。
 * @param {'srgb' | 'linear'} descriptor.colorSpace - 色彩空间。
 * @param {'rgba_srgb' | 'normal_xy_linear' | 'orm_linear'} descriptor.channelLayout - 通道布局。
 * @param {'uastc' | 'etc1s'} descriptor.profile - 编码档位。
 * @returns {Uint8Array} 4 字节对齐的 DFD 节二进制数据。
 */
export function buildBasicDataFormatDescriptor({
  vkFormat = KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB,
  colorSpace = 'srgb',
  channelLayout = 'rgba_srgb',
  profile = 'uastc',
}) {
  const astcSpec = getAstcBlockSpec(vkFormat);
  const isBasisUndefined = vkFormat === KTX2_VK_FORMATS.VK_FORMAT_UNDEFINED;
  const isBlockCompressed = isBasisUndefined || Boolean(astcSpec);
  const isRg8 = !isBlockCompressed && (vkFormat === KTX2_VK_FORMATS.VK_FORMAT_R8G8_UNORM || channelLayout === 'normal_xy_linear');
  const sampleCount = isBlockCompressed ? 1 : (isRg8 ? 2 : 4);
  const descriptorBlockSize = 24 + sampleCount * 16;
  const totalSize = 4 + descriptorBlockSize;

  const buffer = new ArrayBuffer(totalSize);
  const view = new DataView(buffer);

  // DFD 总字节数
  view.setUint32(0, totalSize, true);

  // Basic DFD Header (24 bytes)
  view.setUint32(4, 0, true); // vendorId=0, descriptorType=0 (KHR_DF_KHR_DESCRIPTORTYPE_BASICFORMAT)
  view.setUint32(8, 2 | (descriptorBlockSize << 16), true); // versionNumber=2

  const colorModel = astcSpec
    ? 162 // 162=KHR_DF_MODEL_ASTC
    : (isBasisUndefined
      ? (profile === 'etc1s' ? 163 : 166) // 163=ETC1S, 166=UASTC
      : 1); // 1=KHR_DF_MODEL_RGBSDA
  const effectiveSrgb = astcSpec ? astcSpec.srgb : (colorSpace === 'srgb');
  const colorPrimaries = effectiveSrgb ? 1 : 0; // 1=BT709, 0=UNSPECIFIED
  const transferFunction = effectiveSrgb ? 2 : 1; // 2=SRGB, 1=LINEAR
  const flags = 0;
  view.setUint32(
    12,
    colorModel | (colorPrimaries << 8) | (transferFunction << 16) | (flags << 24),
    true
  );

  // texelBlockDimension0..3（每个字段存储 dim - 1）
  const blockDimXMinusOne = astcSpec ? (astcSpec.blockWidth - 1) : (isBasisUndefined ? 3 : 0);
  const blockDimYMinusOne = astcSpec ? (astcSpec.blockHeight - 1) : (isBasisUndefined ? 3 : 0);
  view.setUint32(16, blockDimXMinusOne | (blockDimYMinusOne << 8), true);

  // bytesPlane0..3 与 bytesPlane4..7
  const bytesPlane0 = astcSpec
    ? astcSpec.bytesPerBlock
    : (isBasisUndefined ? (profile === 'etc1s' ? 0 : 16) : (isRg8 ? 2 : 4));
  view.setUint32(20, bytesPlane0, true);
  view.setUint32(24, 0, true);

  // Sample Descriptors (每项 16 字节)
  if (isBlockCompressed) {
    const sampleOffset = 28;
    const bitLengthMinusOne = astcSpec ? 127 : (profile === 'etc1s' ? 63 : 127);
    const channelType = astcSpec ? 0 : (profile === 'etc1s' ? 0 : 3); // ASTC=0(RGBA block), ETC1S=0, UASTC=3
    view.setUint32(sampleOffset, 0 | (bitLengthMinusOne << 16) | (channelType << 24), true);
    view.setUint32(sampleOffset + 4, 0, true);
    view.setUint32(sampleOffset + 8, 0, true);
    view.setUint32(sampleOffset + 12, 0xffffffff, true);
  } else {
    const channelTypes = isRg8 ? [0, 1] : [0, 1, 2, 15]; // 0=R, 1=G, 2=B, 15=A
    for (let index = 0; index < channelTypes.length; index += 1) {
      const sampleOffset = 28 + index * 16;
      const bitOffset = index * 8;
      const bitLengthMinusOne = 7;
      const channelType = channelTypes[index];
      view.setUint32(sampleOffset, bitOffset | (bitLengthMinusOne << 16) | (channelType << 24), true);
      view.setUint32(sampleOffset + 4, 0, true); // samplePosition0..3
      view.setUint32(sampleOffset + 8, 0, true); // sampleLower
      view.setUint32(sampleOffset + 12, 255, true); // sampleUpper
    }
  }

  return new Uint8Array(buffer);
}

/**
 * 按 Khronos KTX2 §3.9 规范将键值对象编码为按键名字节升序排列的 KVD 二进制段。
 * @param {Record<string, string | number | boolean>} keyValueMap - 元数据键值表。
 * @returns {Uint8Array} KVD 节二进制数据。
 */
export function encodeKeyValueData(keyValueMap) {
  const entries = Object.entries(keyValueMap || {})
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => ({
      keyBytes: Buffer.from(String(key), 'utf8'),
      valueBytes: Buffer.from(`${String(value)}\0`, 'utf8'),
    }))
    .sort((left, right) => Buffer.compare(left.keyBytes, right.keyBytes));

  let totalBytes = 0;
  const serializedEntries = entries.map(({ keyBytes, valueBytes }) => {
    const keyAndValueByteLength = keyBytes.length + 1 + valueBytes.length;
    const paddingLength = (4 - (keyAndValueByteLength % 4)) % 4;
    const recordLength = 4 + keyAndValueByteLength + paddingLength;
    totalBytes += recordLength;
    return { keyBytes, valueBytes, keyAndValueByteLength, recordLength };
  });

  const output = new Uint8Array(totalBytes);
  const view = new DataView(output.buffer);
  let cursor = 0;

  for (const record of serializedEntries) {
    view.setUint32(cursor, record.keyAndValueByteLength, true);
    cursor += 4;
    output.set(record.keyBytes, cursor);
    cursor += record.keyBytes.length;
    output[cursor] = 0x00;
    cursor += 1;
    output.set(record.valueBytes, cursor);
    cursor += record.valueBytes.length;
    cursor = alignUp(cursor, 4);
  }

  return output;
}

/**
 * 解析 KTX2 KVD 二进制段为键值对象。
 * @param {Uint8Array} kvdBytes - KVD 节切片。
 * @returns {Record<string, string>} 解码后的元数据表。
 */
export function decodeKeyValueData(kvdBytes) {
  const result = {};
  const view = new DataView(kvdBytes.buffer, kvdBytes.byteOffset, kvdBytes.byteLength);
  let cursor = 0;

  while (cursor + 4 <= kvdBytes.byteLength) {
    const keyAndValueByteLength = view.getUint32(cursor, true);
    cursor += 4;
    if (keyAndValueByteLength === 0 || cursor + keyAndValueByteLength > kvdBytes.byteLength) {
      throw new Error(`KVD 条目长度越界：offset=${cursor - 4}, length=${keyAndValueByteLength}`);
    }
    const entrySlice = kvdBytes.subarray(cursor, cursor + keyAndValueByteLength);
    const separatorIndex = entrySlice.indexOf(0x00);
    if (separatorIndex <= 0) {
      throw new Error(`KVD 条目缺少键终止符 NUL：offset=${cursor}`);
    }
    const key = Buffer.from(entrySlice.subarray(0, separatorIndex)).toString('utf8');
    let valueEnd = entrySlice.length;
    if (valueEnd > separatorIndex + 1 && entrySlice[valueEnd - 1] === 0x00) {
      valueEnd -= 1;
    }
    const value = Buffer.from(entrySlice.subarray(separatorIndex + 1, valueEnd)).toString('utf8');
    result[key] = value;

    cursor += keyAndValueByteLength;
    cursor = alignUp(cursor, 4);
  }

  return result;
}

/**
 * 将 Mip 级数据与元数据封装为标准 Khronos KTX2 v2.0 二进制容器。
 * 默认按 KTX2 §3.11 流式友好顺序将最小 Mip 排在文件前部，Level Index 按 0..N-1 索引各层。
 * @param {object} options - 封装参数。
 * @param {number} options.pixelWidth - 第 0 级宽度。
 * @param {number} options.pixelHeight - 第 0 级高度。
 * @param {Array<{ data: Uint8Array, uncompressedByteLength?: number }>} options.levels - 从大到小的 Mip 数据数组。
 * @param {number} [options.vkFormat] - Vulkan 格式枚举。
 * @param {number} [options.typeSize=1] - 通道字节大小。
 * @param {number} [options.supercompressionScheme=3] - 超压缩方案（默认 3=ZLIB）。
 * @param {'uastc' | 'etc1s'} [options.profile='uastc'] - 编码档位。
 * @param {'rgba_srgb' | 'normal_xy_linear' | 'orm_linear'} [options.channelLayout='rgba_srgb'] - 通道布局。
 * @param {'srgb' | 'linear'} [options.colorSpace='srgb'] - 色彩空间。
 * @param {string} [options.writer='FTCommonTools/ktx2-pipeline 0.0.1.22'] - KTXwriter 标识。
 * @param {Record<string, string | number | boolean>} [options.extraMetadata] - 附加 KVD 元数据。
 * @param {boolean} [options.alreadyCompressed=false] - 传入的 levels[i].data 是否已完成压缩。
 * @returns {Uint8Array} 完整合法的 KTX2 二进制缓冲。
 */
export function encodeKtx2Container(options) {
  const {
    pixelWidth,
    pixelHeight,
    layerCount = 0,
    levels,
    typeSize = 1,
    supercompressionScheme = KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
    profile = 'uastc',
    channelLayout = 'rgba_srgb',
    colorSpace = channelLayout === 'rgba_srgb' ? 'srgb' : 'linear',
    writer = 'FTCommonTools/ktx2-pipeline 0.0.1.32',
    extraMetadata = {},
    alreadyCompressed = false,
  } = options || {};

  if (!Number.isInteger(pixelWidth) || pixelWidth <= 0 || !Number.isInteger(pixelHeight) || pixelHeight <= 0) {
    throw new Error(`KTX2 纹理尺寸非法：${pixelWidth}x${pixelHeight}`);
  }
  if (!Number.isInteger(layerCount) || layerCount < 0) {
    throw new Error(`KTX2 数组层数 layerCount 非法：${layerCount}`);
  }
  if (!Array.isArray(levels) || levels.length === 0) {
    throw new Error('KTX2 编码至少需要 1 级 Mip 数据');
  }

  const effectiveLayerCount = Math.max(1, layerCount);
  const defaultVkFormat = channelLayout === 'normal_xy_linear'
    ? KTX2_VK_FORMATS.VK_FORMAT_R8G8_UNORM
    : (colorSpace === 'srgb'
      ? KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB
      : KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_UNORM);
  const vkFormat = options.vkFormat !== undefined ? options.vkFormat : defaultVkFormat;
  const astcSpec = getAstcBlockSpec(vkFormat);

  const budget = estimateGpuMemoryBudget(pixelWidth, pixelHeight, levels.length, {
    profile,
    channelLayout,
    layerCount: effectiveLayerCount,
  });

  const kvdBase = {
    KTXwriter: writer,
    ft_profile: profile,
    ft_channel_layout: channelLayout,
    ft_color_space: colorSpace,
    ft_estimated_gpu_bytes_bc7: String(budget.bc7Bytes),
    ft_estimated_gpu_bytes_bc5: String(budget.bc5Bytes),
    ft_estimated_gpu_bytes_astc4x4: String(budget.astc4x4Bytes),
    ft_estimated_gpu_bytes_astc6x6: String(budget.astc6x6Bytes),
    ft_estimated_gpu_bytes_astc8x8: String(budget.astc8x8Bytes),
    ft_estimated_gpu_bytes_rgba8: String(budget.rgba8Bytes),
    ft_vram_saving_ratio: budget.vramSavingRatio.toFixed(4),
  };
  if (layerCount > 0) {
    kvdBase.ft_layer_count = String(layerCount);
  }
  if (astcSpec) {
    kvdBase.ft_astc_block_size = astcSpec.blockLabel;
  }
  const kvdPayload = encodeKeyValueData({
    ...kvdBase,
    ...extraMetadata,
  });

  const dfdPayload = buildBasicDataFormatDescriptor({
    vkFormat,
    colorSpace,
    channelLayout,
    profile,
  });

  // 逐级准备存储负载（支持扁平 data 或按层传入 layers: Uint8Array[]，严守 KTX2 §3.11 逐层等长顺序拼接）
  const preparedLevels = levels.map((levelItem, levelIndex) => {
    let rawBytes;
    if (Array.isArray(levelItem.layers)) {
      if (levelItem.layers.length !== effectiveLayerCount) {
        throw new Error(
          `KTX2 Mip 第 ${levelIndex} 级 layers 数量不匹配：期望 ${effectiveLayerCount}，实际 ${levelItem.layers.length}`
        );
      }
      const layerViews = levelItem.layers.map((layerBuf) => toUint8Array(layerBuf));
      const stride = layerViews[0].byteLength;
      for (let layerIndex = 1; layerIndex < layerViews.length; layerIndex += 1) {
        if (layerViews[layerIndex].byteLength !== stride) {
          throw new Error(
            `KTX2 Mip 第 ${levelIndex} 级第 ${layerIndex} 层字节数不一致：期望 ${stride}，实际 ${layerViews[layerIndex].byteLength}`
          );
        }
      }
      rawBytes = new Uint8Array(stride * layerViews.length);
      for (let layerIndex = 0; layerIndex < layerViews.length; layerIndex += 1) {
        rawBytes.set(layerViews[layerIndex], layerIndex * stride);
      }
    } else {
      rawBytes = toUint8Array(levelItem.data);
      if (layerCount > 1 && rawBytes.byteLength % layerCount !== 0) {
        throw new Error(
          `KTX2 Mip 第 ${levelIndex} 级扁平数据长度 ${rawBytes.byteLength} 不能被 layerCount=${layerCount} 整除`
        );
      }
    }

    const uncompressedByteLength = levelItem.uncompressedByteLength ?? rawBytes.byteLength;
    let storedBytes = rawBytes;
    if (!alreadyCompressed && supercompressionScheme === KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB) {
      storedBytes = new Uint8Array(deflateSync(rawBytes, { level: 6 }));
    }
    return {
      storedBytes,
      uncompressedByteLength,
    };
  });

  const levelIndexByteLength = levels.length * KTX2_LEVEL_INDEX_ENTRY_BYTES;
  const dfdByteOffset = alignUp(KTX2_HEADER_BYTE_LENGTH + levelIndexByteLength, 4);
  const dfdByteLength = dfdPayload.byteLength;
  const kvdByteOffset = alignUp(dfdByteOffset + dfdByteLength, 4);
  const kvdByteLength = kvdPayload.byteLength;

  // 规范 §3.11：在文件中先存放最小 Mip（levelCount - 1），最后存放第 0 级，利于 Mip 渐进流式加载
  let levelCursor = alignUp(kvdByteOffset + kvdByteLength, 16);
  const levelIndexEntries = new Array(levels.length);
  for (let levelIndex = levels.length - 1; levelIndex >= 0; levelIndex -= 1) {
    levelCursor = alignUp(levelCursor, 4);
    const prepared = preparedLevels[levelIndex];
    levelIndexEntries[levelIndex] = {
      byteOffset: levelCursor,
      byteLength: prepared.storedBytes.byteLength,
      uncompressedByteLength: prepared.uncompressedByteLength,
      storedBytes: prepared.storedBytes,
    };
    levelCursor += prepared.storedBytes.byteLength;
  }

  const totalByteLength = levelCursor;
  const outputBuffer = new Uint8Array(totalByteLength);
  const view = new DataView(outputBuffer.buffer);

  // 写入 12B 标准魔数
  outputBuffer.set(KTX2_IDENTIFIER, 0);

  // 写入 68B Header 字段（offset 12..79）
  view.setUint32(12, vkFormat, true);
  view.setUint32(16, typeSize, true);
  view.setUint32(20, pixelWidth, true);
  view.setUint32(24, pixelHeight, true);
  view.setUint32(28, 0, true); // pixelDepth
  view.setUint32(32, layerCount, true); // layerCount（0=普通 2D，>0=Texture2DArray）
  view.setUint32(36, 1, true); // faceCount
  view.setUint32(40, levels.length, true); // levelCount
  view.setUint32(44, supercompressionScheme, true);
  view.setUint32(48, dfdByteOffset, true);
  view.setUint32(52, dfdByteLength, true);
  view.setUint32(56, kvdByteLength > 0 ? kvdByteOffset : 0, true);
  view.setUint32(60, kvdByteLength, true);
  view.setBigUint64(64, 0n, true); // sgdByteOffset
  view.setBigUint64(72, 0n, true); // sgdByteLength

  // 写入 Level Index（offset 80）
  for (let levelIndex = 0; levelIndex < levels.length; levelIndex += 1) {
    const entry = levelIndexEntries[levelIndex];
    const entryOffset = KTX2_HEADER_BYTE_LENGTH + levelIndex * KTX2_LEVEL_INDEX_ENTRY_BYTES;
    view.setBigUint64(entryOffset, BigInt(entry.byteOffset), true);
    view.setBigUint64(entryOffset + 8, BigInt(entry.byteLength), true);
    view.setBigUint64(entryOffset + 16, BigInt(entry.uncompressedByteLength), true);
  }

  // 写入 DFD 与 KVD
  outputBuffer.set(dfdPayload, dfdByteOffset);
  if (kvdByteLength > 0) {
    outputBuffer.set(kvdPayload, kvdByteOffset);
  }

  // 写入各 Mip 级负载
  for (let levelIndex = 0; levelIndex < levels.length; levelIndex += 1) {
    const entry = levelIndexEntries[levelIndex];
    outputBuffer.set(entry.storedBytes, entry.byteOffset);
  }

  return outputBuffer;
}

/**
 * 解析 Khronos KTX2 v2.0 二进制容器。
 * @param {ArrayBuffer | ArrayBufferView} inputBuffer - KTX2 二进制数据。
 * @param {object} [options] - 解析选项。
 * @param {boolean} [options.decompressLevels=false] - 当 supercompressionScheme=ZLIB 时是否自动解压还原各层 Mip。
 * @returns {{
 *   header: object,
 *   dfd: { byteOffset: number, byteLength: number, totalSize: number, colorModel: number, transferFunction: number },
 *   keyValueData: Record<string, string>,
 *   levels: Array<{ levelIndex: number, width: number, height: number, byteOffset: number, byteLength: number, uncompressedByteLength: number, data: Uint8Array, uncompressedData?: Uint8Array }>,
 *   rawByteLength: number
 * }} 解析结果对象。
 */
export function parseKtx2Container(inputBuffer, options = {}) {
  const bytes = toUint8Array(inputBuffer);
  if (bytes.byteLength < KTX2_HEADER_BYTE_LENGTH) {
    throw new Error(`KTX2 数据截断：长度 ${bytes.byteLength} 小于最小文件头 ${KTX2_HEADER_BYTE_LENGTH} 字节`);
  }

  for (let index = 0; index < KTX2_IDENTIFIER.length; index += 1) {
    if (bytes[index] !== KTX2_IDENTIFIER[index]) {
      throw new Error(`非法 KTX2 文件魔数：第 ${index} 字节不匹配`);
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = {
    vkFormat: view.getUint32(12, true),
    typeSize: view.getUint32(16, true),
    pixelWidth: view.getUint32(20, true),
    pixelHeight: view.getUint32(24, true),
    pixelDepth: view.getUint32(28, true),
    layerCount: view.getUint32(32, true),
    faceCount: view.getUint32(36, true),
    levelCount: view.getUint32(40, true),
    supercompressionScheme: view.getUint32(44, true),
    dfdByteOffset: view.getUint32(48, true),
    dfdByteLength: view.getUint32(52, true),
    kvdByteOffset: view.getUint32(56, true),
    kvdByteLength: view.getUint32(60, true),
    sgdByteOffset: Number(view.getBigUint64(64, true)),
    sgdByteLength: Number(view.getBigUint64(72, true)),
  };

  if (header.pixelWidth === 0 || header.pixelHeight === 0) {
    throw new Error(`KTX2 文件头尺寸非法：${header.pixelWidth}x${header.pixelHeight}`);
  }
  const effectiveLevelCount = Math.max(1, header.levelCount);
  const levelIndexEnd = KTX2_HEADER_BYTE_LENGTH + effectiveLevelCount * KTX2_LEVEL_INDEX_ENTRY_BYTES;
  if (levelIndexEnd > bytes.byteLength) {
    throw new Error(`KTX2 Level Index 越界：需要 ${levelIndexEnd} 字节，实际 ${bytes.byteLength} 字节`);
  }

  // 解析 DFD
  if (header.dfdByteLength < 28 || header.dfdByteOffset + header.dfdByteLength > bytes.byteLength) {
    throw new Error(`KTX2 DFD 区块越界或过短：offset=${header.dfdByteOffset}, length=${header.dfdByteLength}`);
  }
  const dfdTotalSize = view.getUint32(header.dfdByteOffset, true);
  const dfdWord2 = view.getUint32(header.dfdByteOffset + 12, true);
  const dfd = {
    byteOffset: header.dfdByteOffset,
    byteLength: header.dfdByteLength,
    totalSize: dfdTotalSize,
    colorModel: dfdWord2 & 0xff,
    colorPrimaries: (dfdWord2 >>> 8) & 0xff,
    transferFunction: (dfdWord2 >>> 16) & 0xff,
  };

  // 解析 KVD
  let keyValueData = {};
  if (header.kvdByteLength > 0) {
    if (header.kvdByteOffset + header.kvdByteLength > bytes.byteLength) {
      throw new Error(`KTX2 KVD 区块越界：offset=${header.kvdByteOffset}, length=${header.kvdByteLength}`);
    }
    const kvdSlice = bytes.subarray(header.kvdByteOffset, header.kvdByteOffset + header.kvdByteLength);
    keyValueData = decodeKeyValueData(kvdSlice);
  }

  // 解析 Level Index 与各层负载
  const levels = [];
  for (let levelIndex = 0; levelIndex < effectiveLevelCount; levelIndex += 1) {
    const entryOffset = KTX2_HEADER_BYTE_LENGTH + levelIndex * KTX2_LEVEL_INDEX_ENTRY_BYTES;
    const byteOffset = Number(view.getBigUint64(entryOffset, true));
    const byteLength = Number(view.getBigUint64(entryOffset + 8, true));
    const uncompressedByteLength = Number(view.getBigUint64(entryOffset + 16, true));
    if (byteOffset + byteLength > bytes.byteLength) {
      throw new Error(
        `KTX2 Mip 第 ${levelIndex} 级数据越界：offset=${byteOffset}, length=${byteLength}, total=${bytes.byteLength}`
      );
    }
    const dataSlice = bytes.subarray(byteOffset, byteOffset + byteLength);
    const levelInfo = {
      levelIndex,
      width: Math.max(1, header.pixelWidth >> levelIndex),
      height: Math.max(1, header.pixelHeight >> levelIndex),
      byteOffset,
      byteLength,
      uncompressedByteLength,
      data: dataSlice,
    };
    if (options.decompressLevels) {
      if (header.supercompressionScheme === KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB) {
        levelInfo.uncompressedData = new Uint8Array(inflateSync(dataSlice));
      } else if (header.supercompressionScheme === KTX2_SUPERCOMPRESSION_SCHEMES.NONE) {
        levelInfo.uncompressedData = dataSlice;
      }
      if (
        header.layerCount > 1 &&
        levelInfo.uncompressedData &&
        levelInfo.uncompressedData.byteLength > 0 &&
        levelInfo.uncompressedData.byteLength % header.layerCount === 0
      ) {
        const layerStride = levelInfo.uncompressedData.byteLength / header.layerCount;
        const slicedLayers = new Array(header.layerCount);
        for (let layerIndex = 0; layerIndex < header.layerCount; layerIndex += 1) {
          const offset = layerIndex * layerStride;
          slicedLayers[layerIndex] = levelInfo.uncompressedData.subarray(offset, offset + layerStride);
        }
        levelInfo.layers = slicedLayers;
      }
    }
    levels.push(levelInfo);
  }

  return {
    header,
    dfd,
    keyValueData,
    levels,
    rawByteLength: bytes.byteLength,
  };
}

/**
 * 校验 KTX2 二进制缓冲的结构完整性、Mip 级数合法性与 FT 标准 KVD 元数据完备性。
 * @param {ArrayBuffer | ArrayBufferView} inputBuffer - 待校验二进制数据。
 * @param {object} [options] - 校验选项。
 * @param {boolean} [options.requireFtMetadata=true] - 是否强制要求包含全部 FT_PBR KVD 元数据键。
 * @returns {{
 *   valid: boolean,
 *   errors: string[],
 *   warnings: string[],
 *   summary: object | null
 * }} 校验结果报告。
 */
export function validateKtx2Buffer(inputBuffer, options = {}) {
  const requireFtMetadata = options.requireFtMetadata !== false;
  const errors = [];
  const warnings = [];

  let parsed = null;
  try {
    parsed = parseKtx2Container(inputBuffer, { decompressLevels: true });
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return { valid: false, errors, warnings, summary: null };
  }

  const { header, dfd, keyValueData, levels } = parsed;
  const maxAllowedLevels = Math.floor(Math.log2(Math.max(header.pixelWidth, header.pixelHeight))) + 1;
  if (header.levelCount < 1 || header.levelCount > maxAllowedLevels) {
    errors.push(`Mip 级数非法：levelCount=${header.levelCount}，合法范围 [1, ${maxAllowedLevels}]`);
  }
  if (dfd.totalSize !== header.dfdByteLength) {
    errors.push(`DFD 长度声明不一致：header=${header.dfdByteLength}, dfd.totalSize=${dfd.totalSize}`);
  }

  // 检查各 Mip 数据区间是否存在重叠或空载
  const sortedRanges = levels
    .map((level) => ({
      levelIndex: level.levelIndex,
      start: level.byteOffset,
      end: level.byteOffset + level.byteLength,
    }))
    .sort((left, right) => left.start - right.start);

  for (let index = 0; index < sortedRanges.length; index += 1) {
    const current = sortedRanges[index];
    if (current.end <= current.start) {
      errors.push(`Mip 第 ${current.levelIndex} 级负载为空`);
    }
    if (index > 0 && current.start < sortedRanges[index - 1].end) {
      errors.push(`Mip 第 ${current.levelIndex} 级与第 ${sortedRanges[index - 1].levelIndex} 级数据区间重叠`);
    }
  }

  // 校验 ZLIB 解压后长度与索引声明一致，且当 layerCount > 1 时各层字节等长可整除
  for (const level of levels) {
    if (
      header.supercompressionScheme === KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB &&
      level.uncompressedData &&
      level.uncompressedByteLength > 0 &&
      level.uncompressedData.byteLength !== level.uncompressedByteLength
    ) {
      errors.push(
        `Mip 第 ${level.levelIndex} 级解压长度不匹配：声明 ${level.uncompressedByteLength}，实际 ${level.uncompressedData.byteLength}`
      );
    }
    if (header.layerCount > 1) {
      const targetLen = level.uncompressedData ? level.uncompressedData.byteLength : level.uncompressedByteLength;
      if (targetLen <= 0 || targetLen % header.layerCount !== 0) {
        errors.push(
          `Mip 第 ${level.levelIndex} 级数组纹理负载长度 ${targetLen} 无法被 layerCount=${header.layerCount} 整除`
        );
      }
    }
  }

  if (requireFtMetadata) {
    for (const requiredKey of FT_REQUIRED_KVD_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(keyValueData, requiredKey) || !keyValueData[requiredKey]) {
        errors.push(`缺少必需的 KVD 元数据键：${requiredKey}`);
      }
    }
    if (keyValueData.ft_profile && !['uastc', 'etc1s'].includes(keyValueData.ft_profile)) {
      errors.push(`非法 ft_profile 值：${keyValueData.ft_profile}`);
    }
    if (
      keyValueData.ft_channel_layout &&
      ![
        'rgba_srgb',
        'normal_xy_linear',
        'orm_linear',
        'dual_normal_rgba_linear',
        'dual_normal_rg_ba_linear',
        'ocean_array_rgba_linear',
      ].includes(keyValueData.ft_channel_layout)
    ) {
      errors.push(`非法 ft_channel_layout 值：${keyValueData.ft_channel_layout}`);
    }
    if (keyValueData.ft_color_space && !['srgb', 'linear'].includes(keyValueData.ft_color_space)) {
      errors.push(`非法 ft_color_space 值：${keyValueData.ft_color_space}`);
    }
  } else if (!keyValueData.KTXwriter) {
    warnings.push('建议在 KVD 中填写 KTXwriter 标识');
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    summary: {
      pixelWidth: header.pixelWidth,
      pixelHeight: header.pixelHeight,
      layerCount: header.layerCount,
      levelCount: header.levelCount,
      vkFormat: header.vkFormat,
      astcBlockSize: getAstcBlockSpec(header.vkFormat)?.blockLabel || keyValueData.ft_astc_block_size || null,
      supercompressionScheme: header.supercompressionScheme,
      rawByteLength: parsed.rawByteLength,
      profile: keyValueData.ft_profile || null,
      channelLayout: keyValueData.ft_channel_layout || null,
      colorSpace: keyValueData.ft_color_space || null,
      vramSavingRatio: keyValueData.ft_vram_saving_ratio ? Number(keyValueData.ft_vram_saving_ratio) : null,
    },
  };
}
