// 结构化环形日志记录器。
// 职责单一：以统一 JSON 结构保存关键业务事件与异常记录，避免生产代码散落裸 console.log。
// 不依赖 DOM、浏览器或任何渲染引擎，Node 与浏览器环境通用。

export const LOG_LEVEL = Object.freeze({
  info: 'INFO',
  warn: 'WARN',
  error: 'ERROR',
});

/**
 * 格式化单条结构化日志对象（纯函数，便于直接测试）。
 *
 * @param {object} input - 日志条目入参。
 * @param {string} input.moduleName - 所属模块名称。
 * @param {string} input.level - 日志等级。
 * @param {string} input.eventName - 事件标识。
 * @param {Record<string, unknown>} [input.details] - 结构化附带字段。
 * @param {string} [input.timestamp] - 可选时间戳，默认取当前 ISO 时间。
 * @returns {{ timestamp: string, level: string, module: string, event: string, details: Record<string, unknown> }}
 */
export function formatLogRecord(input) {
  return {
    timestamp: input.timestamp ?? new Date().toISOString(),
    level: String(input.level ?? LOG_LEVEL.info),
    module: String(input.moduleName ?? 'UnknownModule'),
    event: String(input.eventName ?? 'unnamed_event'),
    details: input.details && typeof input.details === 'object' ? { ...input.details } : {},
  };
}

export class StructuredLogger {
  /**
   * 构造结构化日志记录器。
   *
   * @param {string} moduleName - 所属模块名称。
   * @param {{ maximumRecords?: number, silent?: boolean }} [options] - 可选参数。
   */
  constructor(moduleName, options = {}) {
    this.moduleName = String(moduleName || 'UnknownModule');
    this.maximumRecords = Math.max(1, Math.floor(Number(options.maximumRecords) || 200));
    this.silent = Boolean(options.silent);
    /** @type {Array<{ timestamp: string, level: string, module: string, event: string, details: Record<string, unknown> }>} */
    this.records = [];
  }

  /**
   * 写入信息级日志。
   * @param {string} eventName - 事件标识。
   * @param {Record<string, unknown>} [details] - 附带字段。
   * @returns {void}
   */
  info(eventName, details = {}) {
    this.appendRecord(LOG_LEVEL.info, eventName, details);
  }

  /**
   * 写入警告级日志。
   * @param {string} eventName - 事件标识。
   * @param {Record<string, unknown>} [details] - 附带字段。
   * @returns {void}
   */
  warn(eventName, details = {}) {
    this.appendRecord(LOG_LEVEL.warn, eventName, details);
  }

  /**
   * 写入错误级日志。
   * @param {string} eventName - 事件标识。
   * @param {Record<string, unknown>} [details] - 附带字段。
   * @returns {void}
   */
  error(eventName, details = {}) {
    this.appendRecord(LOG_LEVEL.error, eventName, details);
  }

  /**
   * 返回当前缓冲区内保存的日志副本。
   * @returns {Array<{ timestamp: string, level: string, module: string, event: string, details: Record<string, unknown> }>}
   */
  getRecentRecords() {
    return this.records.slice();
  }

  /**
   * 清空内存中的历史日志记录。
   * @returns {void}
   */
  clearRecords() {
    this.records.length = 0;
  }

  /**
   * 内部追加日志并执行环形上限裁剪，防止长时间运行造成内存泄漏。
   * @param {string} level - 日志等级。
   * @param {string} eventName - 事件名称。
   * @param {Record<string, unknown>} details - 附带详情。
   * @returns {void}
   */
  appendRecord(level, eventName, details) {
    const record = formatLogRecord({
      moduleName: this.moduleName,
      level,
      eventName,
      details,
    });
    this.records.push(record);
    if (this.records.length > this.maximumRecords) {
      this.records.shift();
    }
    if (this.silent) {
      return;
    }
    if (level === LOG_LEVEL.error) {
      globalThis.console?.error?.(JSON.stringify(record));
    } else if (level === LOG_LEVEL.warn) {
      globalThis.console?.warn?.(JSON.stringify(record));
    }
  }
}
