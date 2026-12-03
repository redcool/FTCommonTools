// CsvModuleCompiler.js — 通用 CSV -> 零异步冻结 ESM 数据模块编译器（附带 float32 尾数清洗、竖线数组与键值表归一化）。

import { parseCsvTable } from './CsvParser.js';

/**
 * 消除底层 float32 转换带来的尾数噪声（例如 0.3499999940395355 -> 0.35）。
 * @param {unknown} rawValue - 单元格原始值。
 * @returns {unknown} 清洗后的值。
 */
export function sanitizeFloatPrecision(rawValue) {
  if (typeof rawValue === 'number' && Number.isFinite(rawValue) && !Number.isInteger(rawValue)) {
    return Number(rawValue.toPrecision(6));
  }
  return rawValue;
}

/**
 * 解析竖线分隔数组字段（如 `"a|b|c"` -> `['a', 'b', 'c']`）。
 * @param {unknown} rawValue - 单元格原始值。
 * @returns {string[]} 去除空白后的非空字符串数组。
 */
export function parsePipeDelimitedArray(rawValue) {
  if (Array.isArray(rawValue)) {
    return rawValue.map((entry) => String(entry).trim()).filter(Boolean);
  }
  const trimmedText = String(rawValue ?? '').trim();
  if (!trimmedText) return [];
  return trimmedText.split('|').map((entry) => entry.trim()).filter(Boolean);
}

/**
 * 将包含 `key / value / valueType` 列的表归一化为键值字典对象。
 * @param {Array<Record<string, unknown>>} rows - CSV 解析行数组。
 * @returns {Record<string, unknown>} 键值映射对象。
 */
export function buildKeyValueDictionary(rows) {
  const dictionary = {};
  for (const row of rows) {
    const entryKey = String(row.key ?? '').trim();
    if (!entryKey) continue;
    const valueType = String(row.valueType ?? 'string').trim().toLowerCase();
    const rawValue = row.value;
    if (valueType === 'number') {
      dictionary[entryKey] = sanitizeFloatPrecision(Number(rawValue));
    } else if (valueType === 'boolean') {
      dictionary[entryKey] =
        rawValue === true || String(rawValue).toLowerCase() === 'true' || Number(rawValue) === 1;
    } else if (valueType === 'json') {
      dictionary[entryKey] = typeof rawValue === 'string' ? JSON.parse(rawValue) : rawValue;
    } else {
      dictionary[entryKey] = sanitizeFloatPrecision(rawValue);
    }
  }
  return dictionary;
}

/**
 * 按可选表结构描述解析并规范化单张 CSV 文本。
 * @param {string} csvText - 原始 CSV 文本。
 * @param {object} [schema] - 表规范化选项。
 * @param {boolean} [schema.isKeyValueDictionary] - 是否按 key/value/valueType 字典编译。
 * @param {string[]} [schema.pipeArrayColumns] - 需按竖线拆分为字符串数组的列名。
 * @param {string[]} [schema.jsonColumns] - 需按 JSON 解析的列名（空串回退为 `{}`）。
 * @param {Record<string, number>} [schema.numberDefaults] - 强制转为数字的列及其默认值。
 * @param {string[]} [schema.booleanColumns] - 强制转为布尔值的列名。
 * @param {string[]} [schema.trimmedStringColumns] - 强制转为去空白字符串的列名。
 * @returns {Array<Record<string, unknown>> | Record<string, unknown>} 规范化后的表数据。
 */
export function compileCsvTableWithSchema(csvText, schema = {}) {
  const parsed = parseCsvTable(csvText);
  if (schema.isKeyValueDictionary) {
    return buildKeyValueDictionary(parsed.rows);
  }

  const pipeArrayColumns = schema.pipeArrayColumns || [];
  const jsonColumns = schema.jsonColumns || [];
  const numberDefaults = schema.numberDefaults || {};
  const booleanColumns = schema.booleanColumns || [];
  const trimmedStringColumns = schema.trimmedStringColumns || [];

  return parsed.rows.map((row) => {
    const normalizedRow = {};
    for (const [columnName, cellValue] of Object.entries(row)) {
      normalizedRow[columnName] = sanitizeFloatPrecision(cellValue);
    }
    for (const columnName of pipeArrayColumns) {
      normalizedRow[columnName] = parsePipeDelimitedArray(normalizedRow[columnName]);
    }
    for (const columnName of jsonColumns) {
      if (typeof normalizedRow[columnName] === 'string') {
        const trimmedJson = normalizedRow[columnName].trim();
        normalizedRow[columnName] = trimmedJson ? JSON.parse(trimmedJson) : {};
      }
    }
    for (const [columnName, defaultValue] of Object.entries(numberDefaults)) {
      const rawNumeric = normalizedRow[columnName];
      const numericValue = rawNumeric === '' || rawNumeric === undefined || rawNumeric === null
        ? defaultValue
        : Number(rawNumeric);
      normalizedRow[columnName] = sanitizeFloatPrecision(Number.isFinite(numericValue) ? numericValue : defaultValue);
    }
    for (const columnName of booleanColumns) {
      const rawBool = normalizedRow[columnName];
      normalizedRow[columnName] =
        rawBool === true || String(rawBool).toLowerCase() === 'true' || Number(rawBool) === 1;
    }
    for (const columnName of trimmedStringColumns) {
      normalizedRow[columnName] = String(normalizedRow[columnName] ?? '').trim();
    }
    return normalizedRow;
  });
}

/**
 * 将编译后的多表对象序列化为零异步、只读冻结的 ESM 模块源代码。
 * @param {Record<string, unknown>} compiledTables - 表名到数据的映射对象。
 * @param {object} [options] - 代码生成配置。
 * @param {string} [options.exportName] - 导出常量名，默认 `GAME_DATA_TABLES`。
 * @param {string} [options.bannerComment] - 顶部注释。
 * @returns {string} 可直接写入 `.js` 文件的 ESM 源码。
 */
export function formatCompiledTablesAsEsm(compiledTables, options = {}) {
  const exportName = options.exportName || 'GAME_DATA_TABLES';
  const bannerComment =
    options.bannerComment ||
    '// 自动生成产物，请勿手改。唯一真源位于策划 CSV 数据表。';
  return [
    bannerComment,
    `export const ${exportName} = Object.freeze(${JSON.stringify(compiledTables, null, 2)});`,
    '',
  ].join('\n');
}
