// EditorSaveEndpoint.js — 仅开发态本机回环的 FTEditor 安全 JSON 原子保存端点（零第三方依赖）。
// 提供：
//   - GET  /__ft-editor/health ：返回写回能力探测与路径白名单；
//   - POST /__ft-editor/save   ：四重护栏（仅 127.0.0.1/::1、严格相对路径白名单、<=2MB + JSON.parse 强校验、同目录 .tmp 原子替换）。
// 本模块既内嵌于 StaticDevServer.js，也可被各游戏工程 tools/dev-server.mjs 直接复用挂载。

import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

export const EDITOR_SAVE_ENDPOINT_PATH = '/__ft-editor/save';
export const EDITOR_HEALTH_ENDPOINT_PATH = '/__ft-editor/health';

/** 默认允许写入的 10 类运行期声明式 JSON 目录前缀白名单（正式包完整保留，含引擎数据驱动配置目录）。 */
export const DEFAULT_RUNTIME_JSON_SAVE_PREFIXES = Object.freeze([
  'content/data/worlds/',
  'content/data/scenes/',
  'content/data/prefabs/',
  'content/data/stories/',
  'content/data/animations/',
  'content/data/vfx/',
  'content/data/weather/',
  'content/data/daytime/',
  'content/data/audio/',
  'content/data/engine-config/',
]);

/** 仅开发态允许写入的编辑器布局目录前缀（正式包 0 KB 强制剥离）。 */
export const DEFAULT_DEV_ONLY_SAVE_PREFIXES = Object.freeze([
  'content/data/editor-layouts/',
]);

/** 默认允许写入的项目相对目录前缀白名单（全 11 前缀：10 类运行期声明式 JSON + 1 类开发期布局预设）。 */
export const DEFAULT_EDITOR_SAVE_PREFIXES = Object.freeze([
  ...DEFAULT_RUNTIME_JSON_SAVE_PREFIXES,
  ...DEFAULT_DEV_ONLY_SAVE_PREFIXES,
]);

/** 默认请求体与 JSON 体积上限（2 MB）。 */
export const DEFAULT_EDITOR_SAVE_MAX_BYTES = 2 * 1024 * 1024;

const RETRYABLE_RENAME_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRY_DELAYS_MILLISECONDS = Object.freeze([15, 25, 35, 45, 50]);

const writeQueueByFilePath = new Map();
let tempFileSequence = 0;

/**
 * 判断远端地址是否为本机回环来源（127.0.0.1 / ::1 / ::ffff:127.0.0.1）。
 * @param {string | undefined | null} remoteAddress - 请求套接字远端地址。
 * @returns {boolean} 属于回环地址返回 true。
 */
export function isLoopbackRemoteAddress(remoteAddress) {
  const normalized = String(remoteAddress || '').trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1'
  );
}

const ALLOWED_LOOPBACK_ORIGIN_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * 判断 HTTP Origin 头是否为允许的本机回环源（无 Origin 头的本机 Node/CLI 请求直接放行）。
 * 严格放行 http://127.0.0.1[:port]、http://localhost[:port]、http://[::1][:port]，拒绝外部域名与 null 源。
 * @param {string | undefined | null} originHeader - 请求头 Origin。
 * @returns {boolean} 允许返回 true。
 */
export function isAllowedLoopbackOrigin(originHeader) {
  if (originHeader === undefined || originHeader === null) return true;
  const trimmed = String(originHeader).trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:') return false;
    return ALLOWED_LOOPBACK_ORIGIN_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * 判断请求是否被浏览器标注为跨站请求（Sec-Fetch-Site: cross-site）。
 * @param {import('node:http').IncomingMessage | { headers?: Record<string, string | string[] | undefined> }} request - HTTP 请求。
 * @returns {boolean} 为跨站请求返回 true。
 */
export function isCrossSiteFetchRequest(request) {
  const rawValue = request?.headers?.['sec-fetch-site'];
  const normalized = String(Array.isArray(rawValue) ? rawValue[0] : rawValue || '')
    .trim()
    .toLowerCase();
  return normalized === 'cross-site';
}

/**
 * 归一化允许写入的相对路径前缀列表。
 * @param {readonly string[] | undefined} allowedPrefixes - 前缀数组。
 * @returns {string[]} 归一化后的 POSIX 前缀列表（均以 / 结尾且不含前导 /）。
 */
function normalizeAllowedPrefixes(allowedPrefixes) {
  const sourceList =
    Array.isArray(allowedPrefixes) && allowedPrefixes.length > 0
      ? allowedPrefixes
      : DEFAULT_EDITOR_SAVE_PREFIXES;
  const result = [];
  for (const item of sourceList) {
    const cleaned = String(item || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    if (!cleaned || cleaned.includes('..')) continue;
    const withTrailingSlash = cleaned.endsWith('/') ? cleaned : `${cleaned}/`;
    if (!result.includes(withTrailingSlash)) {
      result.push(withTrailingSlash);
    }
  }
  return result.length > 0 ? result : [...DEFAULT_EDITOR_SAVE_PREFIXES];
}

/**
 * 严格校验编辑器保存目标相对路径是否处于白名单内且无越界风险。
 * @param {string} rawRelativePath - 请求体传入的相对路径。
 * @param {string} rootDirectory - 项目根目录。
 * @param {readonly string[]} [allowedPrefixes] - 允许前缀列表。
 * @returns {{
 *   valid: boolean,
 *   reason?: string,
 *   normalizedPath?: string,
 *   resolvedPath?: string,
 *   matchedPrefix?: string
 * }} 校验结果。
 */
export function validateEditorSaveRelativePath(
  rawRelativePath,
  rootDirectory,
  allowedPrefixes = DEFAULT_EDITOR_SAVE_PREFIXES
) {
  if (typeof rawRelativePath !== 'string' || !rawRelativePath.trim()) {
    return { valid: false, reason: '目标路径不能为空' };
  }
  const trimmed = rawRelativePath.trim();
  if (/[\0\r\n]/.test(trimmed)) {
    return { valid: false, reason: '目标路径包含非法控制字符' };
  }
  if (/^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    return { valid: false, reason: '禁止使用绝对路径或盘符路径' };
  }

  const normalizedPath = trimmed.replace(/\\/g, '/');
  if (normalizedPath.includes('//')) {
    return { valid: false, reason: '目标路径包含非法连续斜杠' };
  }

  const segments = normalizedPath.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      return { valid: false, reason: '禁止路径穿越（.. / . / 空段）' };
    }
  }

  const fileName = segments[segments.length - 1];
  if (!fileName.toLowerCase().endsWith('.json') || fileName.length <= '.json'.length) {
    return { valid: false, reason: '仅允许保存合法的 .json 文件' };
  }

  const normalizedPrefixes = normalizeAllowedPrefixes(allowedPrefixes);
  const matchedPrefix = normalizedPrefixes.find(
    (prefix) => normalizedPath.startsWith(prefix) && normalizedPath.length > prefix.length
  );
  if (!matchedPrefix) {
    return {
      valid: false,
      reason: `路径不在白名单内，仅允许写入：${normalizedPrefixes.join(' 或 ')}`,
    };
  }

  const resolvedRoot = path.resolve(rootDirectory);
  const resolvedPrefixDirectory = path.resolve(resolvedRoot, matchedPrefix);
  const resolvedPath = path.resolve(resolvedRoot, normalizedPath);

  const withinRoot =
    resolvedPath !== resolvedRoot && resolvedPath.startsWith(`${resolvedRoot}${path.sep}`);
  const withinPrefixDirectory =
    resolvedPath !== resolvedPrefixDirectory &&
    resolvedPath.startsWith(`${resolvedPrefixDirectory}${path.sep}`);

  if (!withinRoot || !withinPrefixDirectory) {
    return { valid: false, reason: '解析后的目标路径超出允许目录范围' };
  }

  return {
    valid: true,
    normalizedPath,
    resolvedPath,
    matchedPrefix,
  };
}

/**
 * 轻量异步延迟工具（供 Windows 原子重命名瞬态锁重试使用）。
 * @param {number} delayMilliseconds - 等待毫秒数。
 * @returns {Promise<void>}
 */
function delayAsync(delayMilliseconds) {
  return new Promise((resolve) => setTimeout(resolve, delayMilliseconds));
}

/**
 * 带 Windows EPERM/EBUSY/EACCES 重试的原子重命名。
 * @param {string} tempFilePath - 同目录临时文件路径。
 * @param {string} targetFilePath - 目标文件路径。
 * @param {(sourcePath: string, destinationPath: string) => Promise<void>} [renameImplementation] - 可注入重命名实现（便于单测）。
 * @returns {Promise<void>}
 */
export async function renameWithWindowsRetry(
  tempFilePath,
  targetFilePath,
  renameImplementation = rename
) {
  let lastError = null;
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MILLISECONDS.length; attempt += 1) {
    try {
      await renameImplementation(tempFilePath, targetFilePath);
      return;
    } catch (error) {
      lastError = error;
      if (
        !RETRYABLE_RENAME_ERROR_CODES.has(error?.code) ||
        attempt >= RENAME_RETRY_DELAYS_MILLISECONDS.length
      ) {
        throw error;
      }
      await delayAsync(RENAME_RETRY_DELAYS_MILLISECONDS[attempt]);
    }
  }
  throw lastError;
}

/**
 * 按目标路径串行化执行同目录 .tmp 原子替换写入，防止半写损坏 JSON。
 * @param {string} targetFilePath - 绝对目标文件路径。
 * @param {string} formattedJsonText - 已校验并格式化后的 UTF-8 JSON 字符串。
 * @param {object} [options] - 可选钩子（用于测试重试行为）。
 * @param {(sourcePath: string, destinationPath: string) => Promise<void>} [options.renameImplementation] - 可注入 rename 实现。
 * @returns {Promise<{ bytes: number }>} 写入字节数。
 */
export function atomicWriteJsonFile(targetFilePath, formattedJsonText, options = {}) {
  const resolvedTargetPath = path.resolve(targetFilePath);
  const queueKey = process.platform === 'win32' ? resolvedTargetPath.toLowerCase() : resolvedTargetPath;
  const previousPromise = writeQueueByFilePath.get(queueKey) || Promise.resolve();

  const currentOperation = previousPromise.then(async () => {
    const parentDirectory = path.dirname(resolvedTargetPath);
    await mkdir(parentDirectory, { recursive: true });

    tempFileSequence += 1;
    const tempFilePath = `${resolvedTargetPath}.${process.pid}.${tempFileSequence}.tmp`;
    const byteLength = Buffer.byteLength(formattedJsonText, 'utf8');

    try {
      await writeFile(tempFilePath, formattedJsonText, 'utf8');
      await renameWithWindowsRetry(tempFilePath, resolvedTargetPath, options.renameImplementation);
      return { bytes: byteLength };
    } catch (error) {
      try {
        await unlink(tempFilePath);
      } catch {
        // 仅清理本次自建 .tmp，若尚未生成或已移除则忽略
      }
      throw error;
    }
  });

  const queueTail = currentOperation.catch(() => {}).finally(() => {
    if (writeQueueByFilePath.get(queueKey) === queueTail) {
      writeQueueByFilePath.delete(queueKey);
    }
  });
  writeQueueByFilePath.set(queueKey, queueTail);

  return currentOperation;
}

/**
 * 读取 HTTP 请求体并执行严格字节上限保护。
 * @param {import('node:http').IncomingMessage} request - HTTP 请求。
 * @param {number} maxBodyBytes - 允许最大字节数。
 * @returns {Promise<{ ok: boolean, statusCode?: number, text?: string, error?: string }>} 读取结果。
 */
function readRequestBodyWithLimit(request, maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let exceeded = false;

    request.on('data', (chunk) => {
      if (exceeded) return;
      const bufferChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += bufferChunk.byteLength;
      if (totalBytes > maxBodyBytes) {
        exceeded = true;
        resolve({
          ok: false,
          statusCode: 413,
          error: `请求体超过大小上限（最大 ${maxBodyBytes} 字节）`,
        });
        return;
      }
      chunks.push(bufferChunk);
    });

    request.on('end', () => {
      if (exceeded) return;
      resolve({
        ok: true,
        text: Buffer.concat(chunks).toString('utf8'),
      });
    });

    request.on('error', (error) => {
      if (exceeded) return;
      reject(error);
    });
  });
}

/**
 * 输出带 no-store 的标准 JSON 响应。
 * @param {import('node:http').ServerResponse} response - HTTP 响应对象。
 * @param {number} statusCode - HTTP 状态码。
 * @param {Record<string, unknown>} payload - JSON 载荷对象。
 * @param {boolean} [isHeadMethod] - 是否为 HEAD 请求。
 */
function sendJsonResponse(response, statusCode, payload, isHeadMethod = false) {
  const jsonBuffer = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': jsonBuffer.byteLength,
    'Cache-Control': 'no-store',
  });
  response.end(isHeadMethod ? undefined : jsonBuffer);
}

/**
 * 创建可挂载到任意本地开发服务器的 FTEditor 安全保存与健康探测处理器。
 * @param {object} options - 配置项。
 * @param {string} options.rootDirectory - 项目根目录。
 * @param {boolean} [options.enableEditorSave] - 是否启用写入能力（默认 false，生产/只读态必须关闭）。
 * @param {readonly string[]} [options.allowedPrefixes] - 允许写入的相对目录前缀白名单。
 * @param {number} [options.maxBodyBytes] - 请求体体积上限（默认 2 MB）。
 * @param {(request: import('node:http').IncomingMessage) => string} [options.resolveRemoteAddress] - 可选远端地址解析器（供单测注入非回环场景）。
 * @returns {(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse, pathname?: string) => Promise<boolean>} 请求处理函数；命中端点并已响应返回 true，否则返回 false。
 */
export function createEditorSaveHandler(options) {
  const rootDirectory = path.resolve(options.rootDirectory);
  const saveEnabled = Boolean(options.enableEditorSave);
  const allowedPrefixes = normalizeAllowedPrefixes(options.allowedPrefixes);
  const maxBodyBytes =
    Number.isFinite(Number(options.maxBodyBytes)) && Number(options.maxBodyBytes) > 0
      ? Math.floor(Number(options.maxBodyBytes))
      : DEFAULT_EDITOR_SAVE_MAX_BYTES;
  const resolveRemoteAddress =
    typeof options.resolveRemoteAddress === 'function'
      ? options.resolveRemoteAddress
      : (request) => request?.socket?.remoteAddress || '';

  return async function handleEditorSaveRequest(request, response, preParsedPathname) {
    const pathname =
      typeof preParsedPathname === 'string'
        ? preParsedPathname
        : new URL(request.url || '/', 'http://127.0.0.1').pathname;

    if (pathname !== EDITOR_HEALTH_ENDPOINT_PATH && pathname !== EDITOR_SAVE_ENDPOINT_PATH) {
      return false;
    }

    const remoteAddress = resolveRemoteAddress(request);
    if (!isLoopbackRemoteAddress(remoteAddress)) {
      sendJsonResponse(response, 403, {
        ok: false,
        error: 'forbidden_non_loopback',
        message: '安全拒绝：FTEditor 本地端点仅允许回环地址（127.0.0.1 / ::1）访问',
      });
      return true;
    }

    if (isCrossSiteFetchRequest(request)) {
      sendJsonResponse(response, 403, {
        ok: false,
        error: 'forbidden_cross_site_request',
        message: '安全拒绝：禁止跨站请求（Sec-Fetch-Site: cross-site）访问本机开发端点',
      });
      return true;
    }

    const originHeader = request?.headers?.origin;
    if (originHeader !== undefined && !isAllowedLoopbackOrigin(Array.isArray(originHeader) ? originHeader[0] : originHeader)) {
      sendJsonResponse(response, 403, {
        ok: false,
        error: 'forbidden_origin',
        message: '安全拒绝：Origin 非法或非本机回环源（仅允许 http://127.0.0.1 / localhost / [::1]）',
      });
      return true;
    }

    const method = String(request.method || 'GET').toUpperCase();

    if (pathname === EDITOR_HEALTH_ENDPOINT_PATH) {
      if (method !== 'GET' && method !== 'HEAD') {
        response.setHeader('Allow', 'GET, HEAD');
        sendJsonResponse(response, 405, {
          ok: false,
          error: 'method_not_allowed',
          message: '健康探测端点仅支持 GET / HEAD',
        });
        return true;
      }
      sendJsonResponse(
        response,
        200,
        {
          ok: true,
          saveEnabled,
          allowedPrefixes,
          maxBodyBytes,
        },
        method === 'HEAD'
      );
      return true;
    }

    // POST /__ft-editor/save
    if (method !== 'POST') {
      response.setHeader('Allow', 'POST');
      sendJsonResponse(response, 405, {
        ok: false,
        error: 'method_not_allowed',
        message: '保存端点仅支持 POST',
      });
      return true;
    }

    if (!saveEnabled) {
      sendJsonResponse(response, 403, {
        ok: false,
        error: 'editor_save_disabled',
        message: '当前服务器未开启开发态编辑保存（需传入 enableEditorSave 或 --enable-editor-save）',
      });
      return true;
    }

    const bodyResult = await readRequestBodyWithLimit(request, maxBodyBytes);
    if (!bodyResult.ok) {
      sendJsonResponse(response, bodyResult.statusCode || 413, {
        ok: false,
        error: 'payload_too_large',
        maxBodyBytes,
        message: bodyResult.error,
      });
      return true;
    }

    let requestPayload = null;
    try {
      requestPayload = JSON.parse(bodyResult.text || '');
    } catch (error) {
      sendJsonResponse(response, 400, {
        ok: false,
        error: 'invalid_request_json',
        message: `请求体不是合法 JSON：${error.message}`,
      });
      return true;
    }

    if (!requestPayload || typeof requestPayload !== 'object' || Array.isArray(requestPayload)) {
      sendJsonResponse(response, 400, {
        ok: false,
        error: 'invalid_request_payload',
        message: '请求体必须为 JSON 对象（含 path 与 content 字段）',
      });
      return true;
    }

    const rawTargetPath =
      requestPayload.path !== undefined ? requestPayload.path : requestPayload.targetPath;
    const pathValidation = validateEditorSaveRelativePath(
      rawTargetPath,
      rootDirectory,
      allowedPrefixes
    );
    if (!pathValidation.valid) {
      sendJsonResponse(response, 403, {
        ok: false,
        error: 'forbidden_path',
        message: pathValidation.reason,
        allowedPrefixes,
      });
      return true;
    }

    const rawContent =
      requestPayload.content !== undefined ? requestPayload.content : requestPayload.data;
    if (rawContent === undefined) {
      sendJsonResponse(response, 400, {
        ok: false,
        error: 'missing_content',
        message: '请求体缺少 content（或 data）字段',
      });
      return true;
    }

    let parsedJsonContent = rawContent;
    if (typeof rawContent === 'string') {
      try {
        parsedJsonContent = JSON.parse(rawContent);
      } catch (error) {
        sendJsonResponse(response, 400, {
          ok: false,
          error: 'invalid_json_content',
          message: `待保存内容不是合法 JSON：${error.message}`,
        });
        return true;
      }
    }

    const formattedJsonText = `${JSON.stringify(parsedJsonContent, null, 2)}\n`;
    if (Buffer.byteLength(formattedJsonText, 'utf8') > maxBodyBytes) {
      sendJsonResponse(response, 413, {
        ok: false,
        error: 'payload_too_large',
        maxBodyBytes,
        message: `格式化后的 JSON 超过大小上限（最大 ${maxBodyBytes} 字节）`,
      });
      return true;
    }

    try {
      const writeResult = await atomicWriteJsonFile(pathValidation.resolvedPath, formattedJsonText);
      sendJsonResponse(response, 200, {
        ok: true,
        path: pathValidation.normalizedPath,
        bytes: writeResult.bytes,
        savedAt: new Date().toISOString(),
      });
    } catch (error) {
      sendJsonResponse(response, 500, {
        ok: false,
        error: 'atomic_write_failed',
        message: `原子写入失败：${error.message}`,
      });
    }
    return true;
  };
}
