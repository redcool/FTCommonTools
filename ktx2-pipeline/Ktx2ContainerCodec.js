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

/** 常用 Vulkan 格式枚举值（与 Khronos vkFormat 规范严格一致） */
export const KTX2_VK_FORMATS = Object.freeze({
  VK_FORMAT_UNDEFINED: 0,
  VK_FORMAT_R8G8_UNORM: 16,
  VK_FORMAT_R8G8B8A8_UNORM: 37,
  VK_FORMAT_R8G8B8A8_SRGB: 43,
});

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
 * 估算完整 Mip 链在各目标硬件格式（RGBA8 / BC7 / BC5 / ASTC 4×4 / ETC2 / BC1）下的显存字节开销。
 * @param {number} width - 第 0 级纹理宽度。
 * @param {number} height - 第 0 级纹理高度。
 * @param {number} levelCount - Mip 级数。
 * @param {object} [options] - 可选配置。
 * @param {'uastc' | 'etc1s'} [options.profile='uastc'] - 编码档位。
 * @param {'rgba_srgb' | 'normal_xy_linear' | 'orm_linear'} [options.channelLayout='rgba_srgb'] - 通道布局。
 * @returns {{
 *   rgba8Bytes: number,
 *   bc7Bytes: number,
 *   bc5Bytes: number,
 *   astc4x4Bytes: number,
 *   etc2RgbBytes: number,
 *   bc1Bytes: number,
 *   targetDesktopBytes: number,
 *   targetMobileBytes: number,
 *   vramSavingRatio: number,
 *   vramSavingRatioEtc1s: number
 * }} 显存估算详情。
 */
export function estimateGpuMemoryBudget(width, height, levelCount, options = {}) {
  const safeLevelCount = Math.max(1, levelCount);
  const profile = options.profile === 'etc1s' ? 'etc1s' : 'uastc';
  const channelLayout = options.channelLayout || 'rgba_srgb';

  let rgba8Bytes = 0;
  let block16Bytes = 0; // BC7 / BC5 / ASTC 4x4 均为 16 字节每 4×4 块（8 bpp = 1 B/px）
  let block8Bytes = 0; // BC1 / ETC2-RGB 为 8 字节每 4×4 块（4 bpp = 0.5 B/px）

  let levelWidth = width;
  let levelHeight = height;
  for (let levelIndex = 0; levelIndex < safeLevelCount; levelIndex += 1) {
    rgba8Bytes += levelWidth * levelHeight * 4;
    const blocksX = Math.max(1, Math.ceil(levelWidth / 4));
    const blocksY = Math.max(1, Math.ceil(levelHeight / 4));
    block16Bytes += blocksX * blocksY * 16;
    block8Bytes += blocksX * blocksY * 8;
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

  return {
    rgba8Bytes,
    bc7Bytes,
    bc5Bytes,
    astc4x4Bytes,
    etc2RgbBytes,
    bc1Bytes,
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
  const isBasisUndefined = vkFormat === KTX2_VK_FORMATS.VK_FORMAT_UNDEFINED;
  const isRg8 = vkFormat === KTX2_VK_FORMATS.VK_FORMAT_R8G8_UNORM || channelLayout === 'normal_xy_linear';
  const sampleCount = isBasisUndefined ? 1 : (isRg8 ? 2 : 4);
  const descriptorBlockSize = 24 + sampleCount * 16;
  const totalSize = 4 + descriptorBlockSize;

  const buffer = new ArrayBuffer(totalSize);
  const view = new DataView(buffer);

  // DFD 总字节数
  view.setUint32(0, totalSize, true);

  // Basic DFD Header (24 bytes)
  view.setUint32(4, 0, true); // vendorId=0, descriptorType=0 (KHR_DF_KHR_DESCRIPTORTYPE_BASICFORMAT)
  view.setUint32(8, 2 | (descriptorBlockSize << 16), true); // versionNumber=2

  const colorModel = isBasisUndefined
    ? (profile === 'etc1s' ? 163 : 166) // 163=ETC1S, 166=UASTC
    : 1; // 1=KHR_DF_MODEL_RGBSDA
  const colorPrimaries = colorSpace === 'srgb' ? 1 : 0; // 1=BT709, 0=UNSPECIFIED
  const transferFunction = colorSpace === 'srgb' ? 2 : 1; // 2=SRGB, 1=LINEAR
  const flags = 0;
  view.setUint32(
    12,
    colorModel | (colorPrimaries << 8) | (transferFunction << 16) | (flags << 24),
    true
  );

  // texelBlockDimension0..3（每个字段存储 dim - 1）
  const blockDimMinusOne = isBasisUndefined ? 3 : 0;
  view.setUint32(16, blockDimMinusOne | (blockDimMinusOne << 8), true);

  // bytesPlane0..3 与 bytesPlane4..7
  const bytesPlane0 = isBasisUndefined ? (profile === 'etc1s' ? 0 : 16) : (isRg8 ? 2 : 4);
  view.setUint32(20, bytesPlane0, true);
  view.setUint32(24, 0, true);

  // Sample Descriptors (每项 16 字节)
  if (isBasisUndefined) {
    const sampleOffset = 28;
    const bitLengthMinusOne = profile === 'etc1s' ? 63 : 127;
    const channelType = profile === 'etc1s' ? 0 : 3; // 0=RGB, 3=RGBA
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
    levels,
    typeSize = 1,
    supercompressionScheme = KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
    profile = 'uastc',
    channelLayout = 'rgba_srgb',
    colorSpace = channelLayout === 'rgba_srgb' ? 'srgb' : 'linear',
    writer = 'FTCommonTools/ktx2-pipeline 0.0.1.22',
    extraMetadata = {},
    alreadyCompressed = false,
  } = options || {};

  if (!Number.isInteger(pixelWidth) || pixelWidth <= 0 || !Number.isInteger(pixelHeight) || pixelHeight <= 0) {
    throw new Error(`KTX2 纹理尺寸非法：${pixelWidth}x${pixelHeight}`);
  }
  if (!Array.isArray(levels) || levels.length === 0) {
    throw new Error('KTX2 编码至少需要 1 级 Mip 数据');
  }

  const defaultVkFormat = channelLayout === 'normal_xy_linear'
    ? KTX2_VK_FORMATS.VK_FORMAT_R8G8_UNORM
    : (colorSpace === 'srgb'
      ? KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB
      : KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_UNORM);
  const vkFormat = options.vkFormat !== undefined ? options.vkFormat : defaultVkFormat;

  const budget = estimateGpuMemoryBudget(pixelWidth, pixelHeight, levels.length, {
    profile,
    channelLayout,
  });

  const kvdPayload = encodeKeyValueData({
    KTXwriter: writer,
    ft_profile: profile,
    ft_channel_layout: channelLayout,
    ft_color_space: colorSpace,
    ft_estimated_gpu_bytes_bc7: String(budget.bc7Bytes),
    ft_estimated_gpu_bytes_bc5: String(budget.bc5Bytes),
    ft_estimated_gpu_bytes_astc4x4: String(budget.astc4x4Bytes),
    ft_estimated_gpu_bytes_rgba8: String(budget.rgba8Bytes),
    ft_vram_saving_ratio: budget.vramSavingRatio.toFixed(4),
    ...extraMetadata,
  });

  const dfdPayload = buildBasicDataFormatDescriptor({
    vkFormat,
    colorSpace,
    channelLayout,
    profile,
  });

  // 逐级准备存储负载
  const preparedLevels = levels.map((levelItem) => {
    const rawBytes = toUint8Array(levelItem.data);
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
  view.setUint32(32, 0, true); // layerCount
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

  // 校验 ZLIB 解压后长度与索引声明一致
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
      !['rgba_srgb', 'normal_xy_linear', 'orm_linear'].includes(keyValueData.ft_channel_layout)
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
      levelCount: header.levelCount,
      vkFormat: header.vkFormat,
      supercompressionScheme: header.supercompressionScheme,
      rawByteLength: parsed.rawByteLength,
      profile: keyValueData.ft_profile || null,
      channelLayout: keyValueData.ft_channel_layout || null,
      colorSpace: keyValueData.ft_color_space || null,
      vramSavingRatio: keyValueData.ft_vram_saving_ratio ? Number(keyValueData.ft_vram_saving_ratio) : null,
    },
  };
}
