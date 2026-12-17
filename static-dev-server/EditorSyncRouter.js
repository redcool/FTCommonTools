// EditorSyncRouter.js — FTCommonTools/static-dev-server 双屏双窗 SSE 实时同步与安全 JSON 写回子单元（<= 240L，零第三方依赖，零跨模块 import）。
// 端点：GET/POST /api/editor/sync（SSE 广播与断连清理）、POST /api/editor/save-json（PM-ARCH31 #2 四道安全铁闸 + 原子落盘）。

import path from 'node:path';
import {
  atomicWriteJsonFile,
  DEFAULT_EDITOR_SAVE_MAX_BYTES,
  isAllowedLoopbackOrigin,
  isCrossSiteFetchRequest,
  isLoopbackRemoteAddress,
} from './EditorSaveEndpoint.js';

export const EDITOR_SYNC_ENDPOINT_PATH = '/api/editor/sync';
export const EDITOR_SAVE_JSON_ENDPOINT_PATH = '/api/editor/save-json';

const LOOPBACK_BIND_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const FORBIDDEN_SAVE_JSON_SEGMENTS = new Set(['vendor', 'node_modules', 'ftengine', 'ftcommontools', '.git']);
const DEFAULT_SYNC_MAX_BODY_BYTES = 512 * 1024;
const SSE_HEARTBEAT_INTERVAL_MS = 25000;

export function isLoopbackBindHost(host) {
  return LOOPBACK_BIND_HOSTS.has(String(host || '').trim().toLowerCase());
}

export function isAllowedLoopbackReferer(refererHeader) {
  if (refererHeader === undefined || refererHeader === null) return true;
  const trimmed = String(refererHeader).trim();
  if (!trimmed) return true;
  try {
    return isAllowedLoopbackOrigin(new URL(trimmed).origin);
  } catch (parseError) {
    return parseError ? false : false;
  }
}

export function validateEditorSaveJsonPath(rawRelativePath, dataRootDirectory, allowedPrefixes = null) {
  if (typeof rawRelativePath !== 'string' || !rawRelativePath.trim()) {
    return { valid: false, reason: '目标路径不能为空' };
  }
  const trimmed = rawRelativePath.trim();
  if (/[\0\r\n]/.test(trimmed)) return { valid: false, reason: '目标路径包含非法控制字符' };
  if (/^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    return { valid: false, reason: '禁止使用绝对路径或盘符路径' };
  }
  const normalizedPath = trimmed.replace(/\\/g, '/');
  if (normalizedPath.includes('//')) return { valid: false, reason: '目标路径包含非法连续斜杠' };
  const segments = normalizedPath.split('/');
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg || seg === '.' || seg === '..') return { valid: false, reason: '禁止路径穿越（.. / . / 空段）' };
    if (FORBIDDEN_SAVE_JSON_SEGMENTS.has(seg.toLowerCase())) return { valid: false, reason: `禁止写入受保护目录：${seg}/` };
  }
  const fileName = segments[segments.length - 1];
  if (!fileName.toLowerCase().endsWith('.json') || fileName.length <= '.json'.length) {
    return { valid: false, reason: '仅允许写入 .json 后缀文件' };
  }
  if (Array.isArray(allowedPrefixes) && allowedPrefixes.length > 0) {
    const matched = allowedPrefixes.some((prefix) => {
      const clean = String(prefix || '').replace(/\\/g, '/').replace(/^\/+/, '');
      const withSlash = clean.endsWith('/') ? clean : `${clean}/`;
      return normalizedPath.startsWith(withSlash) && normalizedPath.length > withSlash.length;
    });
    if (!matched) return { valid: false, reason: '路径不在允许写入的白名单目录内' };
  }
  const resolvedRoot = path.resolve(dataRootDirectory);
  const resolvedPath = path.resolve(resolvedRoot, normalizedPath);
  if (resolvedPath === resolvedRoot || !resolvedPath.startsWith(`${resolvedRoot}${path.sep}`)) {
    return { valid: false, reason: '解析后的目标路径超出项目数据根目录' };
  }
  return { valid: true, normalizedPath, resolvedPath };
}

function buildCorsHeaders(originHeader) {
  const headers = { 'Cache-Control': 'no-store' };
  const raw = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (raw && isAllowedLoopbackOrigin(raw)) {
    headers['Access-Control-Allow-Origin'] = String(raw).trim();
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers.Vary = 'Origin';
  }
  return headers;
}

function writeJson(response, statusCode, payload, originHeader) {
  const buf = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
  response.writeHead(statusCode, { ...buildCorsHeaders(originHeader), 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.byteLength });
  response.end(buf);
}

function readUtf8Body(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0, exceeded = false;
    request.on('data', (chunk) => {
      if (exceeded) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        exceeded = true;
        resolve({ ok: false, statusCode: 413, error: `请求体超过大小上限（${maxBytes} 字节）` });
        return;
      }
      chunks.push(buf);
    });
    request.on('end', () => { if (!exceeded) resolve({ ok: true, text: Buffer.concat(chunks).toString('utf8') }); });
    request.on('error', (error) => { if (!exceeded) reject(error); });
  });
}

function checkLoopbackAndCsrf(request, resolveRemoteAddress, requireLoopbackHost, boundHost) {
  if (requireLoopbackHost && !isLoopbackBindHost(boundHost)) {
    return { ok: false, error: 'forbidden_non_loopback_host', message: '安全拒绝：JSON 写回仅允许绑定 127.0.0.1 本地回环运行' };
  }
  if (!isLoopbackRemoteAddress(resolveRemoteAddress(request))) {
    return { ok: false, error: 'forbidden_non_loopback', message: '安全拒绝：仅允许本机回环地址（127.0.0.1 / ::1）访问' };
  }
  if (isCrossSiteFetchRequest(request)) {
    return { ok: false, error: 'forbidden_cross_site_request', message: '安全拒绝：拦截跨站请求（Sec-Fetch-Site: cross-site）' };
  }
  const origin = request?.headers?.origin, originText = Array.isArray(origin) ? origin[0] : origin;
  if (origin !== undefined && !isAllowedLoopbackOrigin(originText)) {
    return { ok: false, error: 'forbidden_origin', message: '安全拒绝：非法跨域 Origin（仅允许本机回环同源访问）' };
  }
  const referer = request?.headers?.referer, refererText = Array.isArray(referer) ? referer[0] : referer;
  if (referer !== undefined && !isAllowedLoopbackReferer(refererText)) {
    return { ok: false, error: 'forbidden_referer', message: '安全拒绝：非法跨域 Referer（仅允许本机回环同源访问）' };
  }
  return { ok: true, originText };
}

export function createEditorSyncRouter(options) {
  const dataRootDirectory = path.resolve(options.editorDataRoot || options.rootDirectory);
  const boundHost = String(options.host || '127.0.0.1');
  const saveEnabled = Boolean(options.enableEditorSave) && isLoopbackBindHost(boundHost);
  const allowedPrefixes = Array.isArray(options.editorSaveJsonAllowedPrefixes) ? options.editorSaveJsonAllowedPrefixes : null;
  const maxSaveBytes = Number(options.maxBodyBytes) > 0 ? Math.floor(Number(options.maxBodyBytes)) : DEFAULT_EDITOR_SAVE_MAX_BYTES;
  const resolveRemoteAddress = typeof options.resolveRemoteAddress === 'function' ? options.resolveRemoteAddress : (req) => req?.socket?.remoteAddress || '';
  const sseClients = new Set();
  let clientSequence = 0;

  function removeClient(client) {
    if (!sseClients.delete(client)) return;
    if (client.heartbeatTimer) { clearInterval(client.heartbeatTimer); client.heartbeatTimer = null; }
  }
  function closeAllClients() {
    for (const client of Array.from(sseClients)) { removeClient(client); if (!client.response.writableEnded) client.response.end(); }
  }

  async function handleSaveJson(request, response, originText) {
    if (!saveEnabled) return writeJson(response, 403, { ok: false, error: 'editor_save_disabled', message: '未开启开发态 JSON 写回或处于只读/生产模式' }, originText);
    const body = await readUtf8Body(request, maxSaveBytes);
    if (!body.ok) return writeJson(response, body.statusCode || 413, { ok: false, error: 'payload_too_large', message: body.error }, originText);
    let payload;
    try { payload = JSON.parse(body.text || ''); }
    catch (parseError) { return writeJson(response, 400, { ok: false, error: 'invalid_request_json', message: `请求体不是合法 JSON：${parseError.message}` }, originText); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return writeJson(response, 400, { ok: false, error: 'invalid_request_payload', message: '请求体必须为 JSON 对象（含 path 与 data/content）' }, originText);
    }
    const validation = validateEditorSaveJsonPath(payload.path !== undefined ? payload.path : payload.targetPath, dataRootDirectory, allowedPrefixes);
    if (!validation.valid) return writeJson(response, 403, { ok: false, error: 'forbidden_path', message: validation.reason }, originText);
    const rawContent = payload.data !== undefined ? payload.data : payload.content;
    if (rawContent === undefined) return writeJson(response, 400, { ok: false, error: 'missing_content', message: '请求体缺少 data 或 content 字段' }, originText);
    let parsedContent = rawContent;
    if (typeof rawContent === 'string') {
      try { parsedContent = JSON.parse(rawContent); }
      catch (contentError) { return writeJson(response, 400, { ok: false, error: 'invalid_json_content', message: `待写回内容不是合法 JSON：${contentError.message}` }, originText); }
    }
    const formattedText = `${JSON.stringify(parsedContent, null, 2)}\n`;
    if (Buffer.byteLength(formattedText, 'utf8') > maxSaveBytes) {
      return writeJson(response, 413, { ok: false, error: 'payload_too_large', message: `格式化后 JSON 超过上限（${maxSaveBytes} 字节）` }, originText);
    }
    try {
      const result = await atomicWriteJsonFile(validation.resolvedPath, formattedText);
      return writeJson(response, 200, { ok: true, path: validation.normalizedPath, bytes: result.bytes, savedAt: new Date().toISOString() }, originText);
    } catch (writeError) {
      return writeJson(response, 500, { ok: false, error: 'atomic_write_failed', message: `原子落盘失败：${writeError.message}` }, originText);
    }
  }

  async function handleRequest(request, response, preParsedUrl) {
    const reqUrl = preParsedUrl instanceof URL ? preParsedUrl : new URL(request.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    if (pathname !== EDITOR_SYNC_ENDPOINT_PATH && pathname !== EDITOR_SAVE_JSON_ENDPOINT_PATH) return false;
    const isSavePath = pathname === EDITOR_SAVE_JSON_ENDPOINT_PATH;
    const guard = checkLoopbackAndCsrf(request, resolveRemoteAddress, isSavePath, boundHost);
    if (!guard.ok) { writeJson(response, 403, { ok: false, error: guard.error, message: guard.message }); return true; }

    const method = String(request.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') { response.writeHead(204, buildCorsHeaders(guard.originText)); response.end(); return true; }

    if (pathname === EDITOR_SYNC_ENDPOINT_PATH && method === 'GET') {
      const clientId = reqUrl.searchParams.get('clientId') || `client_${++clientSequence}`;
      const role = reqUrl.searchParams.get('role') || 'unknown';
      response.writeHead(200, { ...buildCorsHeaders(guard.originText), 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      const client = { id: clientId, role, response, heartbeatTimer: null };
      sseClients.add(client);
      client.heartbeatTimer = setInterval(() => {
        if (response.writableEnded || response.destroyed) { removeClient(client); return; }
        response.write(': heartbeat\n\n');
      }, SSE_HEARTBEAT_INTERVAL_MS);
      if (typeof client.heartbeatTimer.unref === 'function') client.heartbeatTimer.unref();
      const onDisconnect = () => removeClient(client);
      request.on('close', onDisconnect); response.on('close', onDisconnect); response.on('error', onDisconnect);
      response.write(`event: connected\ndata: ${JSON.stringify({ clientId, role, activeClients: sseClients.size })}\n\n`);
      return true;
    }

    if (pathname === EDITOR_SYNC_ENDPOINT_PATH && method === 'POST') {
      const body = await readUtf8Body(request, DEFAULT_SYNC_MAX_BODY_BYTES);
      if (!body.ok) { writeJson(response, body.statusCode || 413, { ok: false, error: 'payload_too_large', message: body.error }, guard.originText); return true; }
      let message;
      try { message = JSON.parse(body.text || ''); }
      catch (parseError) { writeJson(response, 400, { ok: false, error: 'invalid_json', message: `同步事件不是合法 JSON：${parseError.message}` }, guard.originText); return true; }
      if (!message || typeof message !== 'object' || Array.isArray(message)) { writeJson(response, 400, { ok: false, error: 'invalid_payload', message: '同步事件必须为 JSON 对象' }, guard.originText); return true; }
      const eventName = String(message.type || 'sync').replace(/[\r\n]/g, '') || 'sync';
      const frame = `event: ${eventName}\ndata: ${JSON.stringify(message)}\n\n`;
      let delivered = 0;
      for (const client of Array.from(sseClients)) {
        if (message.senderId && client.id === message.senderId && message.echo !== true) continue;
        try { client.response.write(frame); delivered += 1; }
        catch (writeError) { removeClient(client); client.response.destroy(writeError); }
      }
      writeJson(response, 200, { ok: true, delivered, activeClients: sseClients.size }, guard.originText);
      return true;
    }

    if (isSavePath && method === 'POST') { await handleSaveJson(request, response, guard.originText); return true; }
    response.setHeader('Allow', isSavePath ? 'POST, OPTIONS' : 'GET, POST, OPTIONS');
    writeJson(response, 405, { ok: false, error: 'method_not_allowed', message: '不支持的 HTTP 方法' }, guard.originText);
    return true;
  }

  return { handleRequest, closeAllClients, getClientCount: () => sseClients.size };
}
