// Excel 兼容 CSV 解析与导出模块（纯计算，无 DOM 与引擎依赖）。
// 职责单一：解析带 UTF-8 BOM、双引号转义、类型声明行与中文注释行的 CSV 文本，
//          以及将结构化表数据导出为 Windows Excel 双击不乱码的 UTF-8 BOM CSV 文本。

export const COLUMN_TYPE = Object.freeze({
  string: 'string',
  int32: 'int32',
  float32: 'float32',
  boolean: 'boolean',
  json: 'json',
});

const VALID_TYPE_SET = new Set(Object.values(COLUMN_TYPE));

/**
 * 将 CSV 文本解析为列模式（columns）与强类型记录数组（rows）。
 * 支持规则：
 * - 自动去除 UTF-8 BOM（\uFEFF）。
 * - 首行为英文字段名。
 * - 若第二行全部是合法类型名（string/int32/float32/boolean/json），则视为显式类型行；否则自动推断类型。
 * - 以 # 开头的行视为中文说明/注释行并自动跳过。
 *
 * @param {string} csvText - 原始 CSV 文本。
 * @returns {{ columns: Array<{ name: string, type: string }>, rows: Array<Record<string, unknown>> }}
 */
export function parseCsvTable(csvText) {
  const cleanedText = String(csvText ?? '').replace(/^\uFEFF/, '');
  const rawMatrix = splitCsvIntoMatrix(cleanedText);
  const effectiveRows = rawMatrix.filter(row => {
    if (row.length === 0) {
      return false;
    }
    const firstCell = row[0].trim();
    if (firstCell.startsWith('#')) {
      return false;
    }
    return row.some(cell => cell.trim() !== '');
  });

  if (effectiveRows.length === 0) {
    throw new Error('CSV 内容为空，缺少表头行');
  }

  const headerNames = effectiveRows[0].map(cell => cell.trim());
  if (headerNames.some(name => name.length === 0)) {
    throw new Error('CSV 表头存在空列名');
  }

  let dataStartIndex = 1;
  /** @type {string[]} */
  let columnTypes;

  if (effectiveRows.length >= 2 && isExplicitTypeRow(effectiveRows[1], headerNames.length)) {
    columnTypes = effectiveRows[1].map(cell => cell.trim().toLowerCase());
    dataStartIndex = 2;
  } else {
    columnTypes = inferColumnTypes(effectiveRows.slice(1), headerNames.length);
  }

  const columns = headerNames.map((name, columnIndex) => ({
    name,
    type: columnTypes[columnIndex],
  }));

  const rows = [];
  for (let rowIndex = dataStartIndex; rowIndex < effectiveRows.length; rowIndex += 1) {
    const rawRow = effectiveRows[rowIndex];
    /** @type {Record<string, unknown>} */
    const record = {};
    for (let columnIndex = 0; columnIndex < columns.length; columnIndex += 1) {
      const column = columns[columnIndex];
      const rawCell = rawRow[columnIndex] ?? '';
      record[column.name] = convertCellValue(rawCell, column.type, column.name, rowIndex + 1);
    }
    rows.push(record);
  }

  return { columns, rows };
}

/**
 * 将列模式、中文注释行与记录数组格式化为 Excel 直接可打开的 UTF-8 BOM CSV 文本。
 *
 * @param {{
 *   columns: Array<{ name: string, type: string, commentZh?: string }>,
 *   rows: Array<Record<string, unknown>>
 * }} table - 结构化表对象。
 * @returns {string} 带 UTF-8 BOM 与 CRLF 换行的 CSV 文本。
 */
export function formatCsvTable(table) {
  const lines = [];
  lines.push(table.columns.map(column => escapeCsvCell(column.name)).join(','));
  lines.push(table.columns.map(column => escapeCsvCell(column.type)).join(','));

  const hasComments = table.columns.some(column => Boolean(column.commentZh));
  if (hasComments) {
    lines.push(
      table.columns
        .map((column, index) => {
          const text = column.commentZh ?? '';
          return escapeCsvCell(index === 0 ? `#${text}` : text);
        })
        .join(','),
    );
  }

  for (const row of table.rows) {
    const cells = table.columns.map(column => {
      const value = row[column.name];
      if (column.type === COLUMN_TYPE.json) {
        return escapeCsvCell(JSON.stringify(value ?? null));
      }
      if (value === null || value === undefined) {
        return '';
      }
      return escapeCsvCell(String(value));
    });
    lines.push(cells.join(','));
  }

  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/**
 * 按 RFC 4180 规则将 CSV 文本拆分为二维字符串矩阵（正确处理引号内逗号、引号转义与换行）。
 * @param {string} text - 去除 BOM 后的文本。
 * @returns {string[][]} 二维单元格数组。
 */
function splitCsvIntoMatrix(text) {
  /** @type {string[][]} */
  const matrix = [];
  /** @type {string[]} */
  let currentRow = [];
  let currentCell = '';
  let insideQuotes = false;

  for (let characterIndex = 0; characterIndex < text.length; characterIndex += 1) {
    const character = text[characterIndex];
    const nextCharacter = text[characterIndex + 1];

    if (insideQuotes) {
      if (character === '"' && nextCharacter === '"') {
        currentCell += '"';
        characterIndex += 1;
      } else if (character === '"') {
        insideQuotes = false;
      } else {
        currentCell += character;
      }
      continue;
    }

    if (character === '"') {
      insideQuotes = true;
    } else if (character === ',') {
      currentRow.push(currentCell);
      currentCell = '';
    } else if (character === '\r' && nextCharacter === '\n') {
      currentRow.push(currentCell);
      matrix.push(currentRow);
      currentRow = [];
      currentCell = '';
      characterIndex += 1;
    } else if (character === '\n' || character === '\r') {
      currentRow.push(currentCell);
      matrix.push(currentRow);
      currentRow = [];
      currentCell = '';
    } else {
      currentCell += character;
    }
  }

  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell);
    matrix.push(currentRow);
  }
  return matrix;
}

/**
 * 判断某一行是否全部由合法列类型关键字组成。
 * @param {string[]} row - 候选行。
 * @param {number} expectedColumnCount - 表头列数。
 * @returns {boolean}
 */
function isExplicitTypeRow(row, expectedColumnCount) {
  if (row.length < expectedColumnCount) {
    return false;
  }
  for (let index = 0; index < expectedColumnCount; index += 1) {
    if (!VALID_TYPE_SET.has(row[index].trim().toLowerCase())) {
      return false;
    }
  }
  return true;
}

/**
 * 当 CSV 未提供显式类型行时，根据全部数据值自动推断每列类型。
 * @param {string[][]} dataRows - 数据行矩阵。
 * @param {number} columnCount - 列数。
 * @returns {string[]} 推断出的类型数组。
 */
function inferColumnTypes(dataRows, columnCount) {
  /** @type {string[]} */
  const inferred = [];
  for (let columnIndex = 0; columnIndex < columnCount; columnIndex += 1) {
    const nonEmptyValues = dataRows
      .map(row => (row[columnIndex] ?? '').trim())
      .filter(value => value.length > 0);

    if (nonEmptyValues.length === 0) {
      inferred.push(COLUMN_TYPE.string);
      continue;
    }
    const allBooleans = nonEmptyValues.every(value =>
      ['true', 'false'].includes(value.toLowerCase()),
    );
    if (allBooleans) {
      inferred.push(COLUMN_TYPE.boolean);
      continue;
    }
    const allIntegers = nonEmptyValues.every(value => /^-?\d+$/.test(value));
    if (allIntegers) {
      inferred.push(COLUMN_TYPE.int32);
      continue;
    }
    const allNumbers = nonEmptyValues.every(value => Number.isFinite(Number(value)));
    if (allNumbers) {
      inferred.push(COLUMN_TYPE.float32);
      continue;
    }
    inferred.push(COLUMN_TYPE.string);
  }
  return inferred;
}

/**
 * 按列类型将单个单元格文本转换为强类型 JS 值。
 * @param {string} rawCell - 原始单元格文本。
 * @param {string} columnType - 目标列类型。
 * @param {string} columnName - 列名（用于报错定位）。
 * @param {number} humanRowNumber - 行号（用于报错定位）。
 * @returns {unknown} 转换后的值。
 */
function convertCellValue(rawCell, columnType, columnName, humanRowNumber) {
  const trimmed = rawCell.trim();
  if (columnType === COLUMN_TYPE.string) {
    return rawCell;
  }
  if (columnType === COLUMN_TYPE.boolean) {
    if (trimmed === '' || trimmed.toLowerCase() === 'false' || trimmed === '0') {
      return false;
    }
    if (trimmed.toLowerCase() === 'true' || trimmed === '1') {
      return true;
    }
    throw new TypeError(`第 ${humanRowNumber} 行列 ${columnName} 不是合法布尔值: ${rawCell}`);
  }
  if (columnType === COLUMN_TYPE.int32) {
    if (trimmed === '') {
      return 0;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed)) {
      throw new TypeError(`第 ${humanRowNumber} 行列 ${columnName} 不是合法整数: ${rawCell}`);
    }
    return parsed | 0;
  }
  if (columnType === COLUMN_TYPE.float32) {
    if (trimmed === '') {
      return 0;
    }
    const parsed = Number.parseFloat(trimmed);
    if (!Number.isFinite(parsed)) {
      throw new TypeError(`第 ${humanRowNumber} 行列 ${columnName} 不是合法浮点数: ${rawCell}`);
    }
    return Math.fround(parsed);
  }
  if (columnType === COLUMN_TYPE.json) {
    if (trimmed === '') {
      return null;
    }
    try {
      return JSON.parse(trimmed);
    } catch (error) {
      throw new TypeError(
        `第 ${humanRowNumber} 行列 ${columnName} JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return rawCell;
}

/**
 * 对包含逗号、引号或换行的单元格做 RFC 4180 引号转义。
 * @param {string} text - 单元格原始字符串。
 * @returns {string} 转义后的单元格文本。
 */
function escapeCsvCell(text) {
  if (text.includes(',') || text.includes('"') || text.includes('\n') || text.includes('\r')) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}
