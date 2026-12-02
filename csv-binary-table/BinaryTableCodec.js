// 游戏数值表二进制编解码器（FTBT v1 格式，纯计算，零外部依赖）。
// 职责单一：将结构化表（columns + rows）紧凑编码为 Uint8Array 二进制块，
//          并在运行期（浏览器或 Node）高速解码还原为强类型对象数组。
// 二进制布局（小端序 Little-Endian）：
//   [0..3]   魔数 "FTBT"（0x46, 0x54, 0x42, 0x54）
//   [4..5]   版本号 uint16（当前为 1）
//   [6..7]   列数 uint16
//   [8..11]  行数 uint32
//   [字符串池] uint32 字符串数 + 重复去重后的 (uint32 字节长 + UTF-8 字节)
//   [列定义区] 每列 (uint32 列名在字符串池索引 + uint8 类型编码)
//   [行数据区] 按行按列紧凑写入（string/json 存 uint32 池索引；int32/float32 各 4 字节；boolean 1 字节）

import { COLUMN_TYPE, parseCsvTable } from './CsvParser.js';

const MAGIC_BYTES = [0x46, 0x54, 0x42, 0x54];
const FORMAT_VERSION = 1;

const TYPE_TO_CODE = Object.freeze({
  [COLUMN_TYPE.string]: 1,
  [COLUMN_TYPE.int32]: 2,
  [COLUMN_TYPE.float32]: 3,
  [COLUMN_TYPE.boolean]: 4,
  [COLUMN_TYPE.json]: 5,
});

const CODE_TO_TYPE = Object.freeze({
  1: COLUMN_TYPE.string,
  2: COLUMN_TYPE.int32,
  3: COLUMN_TYPE.float32,
  4: COLUMN_TYPE.boolean,
  5: COLUMN_TYPE.json,
});

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * 一步完成 CSV 文本 → FTBT 二进制字节数组的编译。
 * @param {string} csvText - 原始 CSV 文本。
 * @returns {Uint8Array} 紧凑二进制表字节数组。
 */
export function compileCsvToBinary(csvText) {
  const parsedTable = parseCsvTable(csvText);
  return encodeBinaryTable(parsedTable);
}

/**
 * 将结构化数值表编码为 FTBT 二进制 Uint8Array。
 * @param {{ columns: Array<{ name: string, type: string }>, rows: Array<Record<string, unknown>> }} table - 结构化表。
 * @returns {Uint8Array} 二进制表数据。
 */
export function encodeBinaryTable(table) {
  const columns = table.columns;
  const rows = table.rows;

  // 第一步：构建去重字符串池，同时收集列名与所有字符串/JSON 单元格索引。
  /** @type {Map<string, number>} */
  const stringToIndex = new Map();
  /** @type {Uint8Array[]} */
  const encodedStrings = [];

  const internString = rawString => {
    const text = String(rawString ?? '');
    const existing = stringToIndex.get(text);
    if (existing !== undefined) {
      return existing;
    }
    const newIndex = encodedStrings.length;
    stringToIndex.set(text, newIndex);
    encodedStrings.push(textEncoder.encode(text));
    return newIndex;
  };

  const columnDescriptors = columns.map(column => {
    const typeCode = TYPE_TO_CODE[column.type];
    if (!typeCode) {
      throw new RangeError(`不支持的二进制列类型: ${column.type}`);
    }
    return {
      name: column.name,
      type: column.type,
      typeCode,
      nameStringIndex: internString(column.name),
    };
  });

  const encodedRowCells = rows.map(row =>
    columnDescriptors.map(column => {
      const value = row[column.name];
      if (column.type === COLUMN_TYPE.string) {
        return internString(value ?? '');
      }
      if (column.type === COLUMN_TYPE.json) {
        return internString(JSON.stringify(value ?? null));
      }
      return value;
    }),
  );

  // 第二步：预先计算总字节长度，一次分配连续 ArrayBuffer，零中间拷贝。
  let stringPoolByteLength = 4;
  for (const bytes of encodedStrings) {
    stringPoolByteLength += 4 + bytes.byteLength;
  }
  const schemaByteLength = columnDescriptors.length * 5;
  let singleRowByteLength = 0;
  for (const column of columnDescriptors) {
    singleRowByteLength += column.type === COLUMN_TYPE.boolean ? 1 : 4;
  }
  const totalByteLength =
    12 + stringPoolByteLength + schemaByteLength + singleRowByteLength * rows.length;

  const buffer = new ArrayBuffer(totalByteLength);
  const view = new DataView(buffer);
  const outputBytes = new Uint8Array(buffer);
  let byteOffset = 0;

  // 写文件头（12 字节）
  for (let index = 0; index < 4; index += 1) {
    view.setUint8(byteOffset, MAGIC_BYTES[index]);
    byteOffset += 1;
  }
  view.setUint16(byteOffset, FORMAT_VERSION, true);
  byteOffset += 2;
  view.setUint16(byteOffset, columnDescriptors.length, true);
  byteOffset += 2;
  view.setUint32(byteOffset, rows.length, true);
  byteOffset += 4;

  // 写字符串池
  view.setUint32(byteOffset, encodedStrings.length, true);
  byteOffset += 4;
  for (const stringBytes of encodedStrings) {
    view.setUint32(byteOffset, stringBytes.byteLength, true);
    byteOffset += 4;
    outputBytes.set(stringBytes, byteOffset);
    byteOffset += stringBytes.byteLength;
  }

  // 写列模式区
  for (const column of columnDescriptors) {
    view.setUint32(byteOffset, column.nameStringIndex, true);
    byteOffset += 4;
    view.setUint8(byteOffset, column.typeCode);
    byteOffset += 1;
  }

  // 写行数据区
  for (const rowCells of encodedRowCells) {
    for (let columnIndex = 0; columnIndex < columnDescriptors.length; columnIndex += 1) {
      const column = columnDescriptors[columnIndex];
      const cellValue = rowCells[columnIndex];
      if (column.type === COLUMN_TYPE.string || column.type === COLUMN_TYPE.json) {
        view.setUint32(byteOffset, Number(cellValue), true);
        byteOffset += 4;
      } else if (column.type === COLUMN_TYPE.int32) {
        view.setInt32(byteOffset, Number(cellValue) | 0, true);
        byteOffset += 4;
      } else if (column.type === COLUMN_TYPE.float32) {
        view.setFloat32(byteOffset, Number(cellValue), true);
        byteOffset += 4;
      } else if (column.type === COLUMN_TYPE.boolean) {
        view.setUint8(byteOffset, cellValue ? 1 : 0);
        byteOffset += 1;
      }
    }
  }

  return outputBytes;
}

/**
 * 将 FTBT 二进制字节数组高速解码为结构化列模式与对象数组。
 * @param {Uint8Array | ArrayBuffer} binaryInput - 二进制表数据。
 * @returns {{ version: number, columns: Array<{ name: string, type: string }>, rows: Array<Record<string, unknown>> }}
 */
export function decodeBinaryTable(binaryInput) {
  const bytes =
    binaryInput instanceof Uint8Array ? binaryInput : new Uint8Array(binaryInput);
  if (bytes.byteLength < 12) {
    throw new RangeError('二进制数值表长度不足，无法读取文件头');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let byteOffset = 0;

  for (let index = 0; index < 4; index += 1) {
    if (view.getUint8(byteOffset) !== MAGIC_BYTES[index]) {
      throw new Error('二进制数值表魔数校验失败（期望 FTBT）');
    }
    byteOffset += 1;
  }

  const version = view.getUint16(byteOffset, true);
  byteOffset += 2;
  if (version !== FORMAT_VERSION) {
    throw new Error(`不支持的二进制数值表版本: ${version}`);
  }

  const columnCount = view.getUint16(byteOffset, true);
  byteOffset += 2;
  const rowCount = view.getUint32(byteOffset, true);
  byteOffset += 4;

  // 读取字符串池
  const stringPoolCount = view.getUint32(byteOffset, true);
  byteOffset += 4;
  /** @type {string[]} */
  const stringPool = [];
  for (let index = 0; index < stringPoolCount; index += 1) {
    const length = view.getUint32(byteOffset, true);
    byteOffset += 4;
    const slice = bytes.subarray(byteOffset, byteOffset + length);
    stringPool.push(textDecoder.decode(slice));
    byteOffset += length;
  }

  // 读取列定义
  const columns = [];
  for (let index = 0; index < columnCount; index += 1) {
    const nameIndex = view.getUint32(byteOffset, true);
    byteOffset += 4;
    const typeCode = view.getUint8(byteOffset);
    byteOffset += 1;
    const typeName = CODE_TO_TYPE[typeCode];
    if (!typeName) {
      throw new Error(`未知二进制列类型编码: ${typeCode}`);
    }
    columns.push({
      name: stringPool[nameIndex],
      type: typeName,
    });
  }

  // 读取全部数据行
  const rows = [];
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    /** @type {Record<string, unknown>} */
    const record = {};
    for (let columnIndex = 0; columnIndex < columnCount; columnIndex += 1) {
      const column = columns[columnIndex];
      if (column.type === COLUMN_TYPE.string) {
        const stringIndex = view.getUint32(byteOffset, true);
        byteOffset += 4;
        record[column.name] = stringPool[stringIndex];
      } else if (column.type === COLUMN_TYPE.json) {
        const stringIndex = view.getUint32(byteOffset, true);
        byteOffset += 4;
        record[column.name] = JSON.parse(stringPool[stringIndex]);
      } else if (column.type === COLUMN_TYPE.int32) {
        record[column.name] = view.getInt32(byteOffset, true);
        byteOffset += 4;
      } else if (column.type === COLUMN_TYPE.float32) {
        // 保留 6 位有效小数规整 float32 尾数误差，便于数值展示与断言。
        const rawFloat = view.getFloat32(byteOffset, true);
        record[column.name] = Number(rawFloat.toPrecision(6));
        byteOffset += 4;
      } else if (column.type === COLUMN_TYPE.boolean) {
        record[column.name] = view.getUint8(byteOffset) === 1;
        byteOffset += 1;
      }
    }
    rows.push(record);
  }

  return { version, columns, rows };
}

/**
 * 将二进制字节数组编码为标准 Base64 字符串（Node 与浏览器通用，用于离线静态嵌入）。
 * @param {Uint8Array} bytes - 二进制字节数组。
 * @returns {string} Base64 字符串。
 */
export function encodeBytesToBase64(bytes) {
  if (typeof Buffer === 'function') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binaryString = '';
  for (let index = 0; index < bytes.byteLength; index += 1) {
    binaryString += String.fromCharCode(bytes[index]);
  }
  return globalThis.btoa(binaryString);
}

/**
 * 将标准 Base64 字符串解码回 Uint8Array（Node 与浏览器通用）。
 * @param {string} base64Text - Base64 文本。
 * @returns {Uint8Array} 二进制字节数组。
 */
export function decodeBase64ToBytes(base64Text) {
  if (typeof Buffer === 'function') {
    const buffer = Buffer.from(base64Text, 'base64');
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }
  const binaryString = globalThis.atob(base64Text);
  const bytes = new Uint8Array(binaryString.length);
  for (let index = 0; index < binaryString.length; index += 1) {
    bytes[index] = binaryString.charCodeAt(index);
  }
  return bytes;
}
