// FtRemoteDebugHub.js — 纯 Node 零依赖远程设备 Debugger 中继 Hub（<=320L，零第三方 ws 依赖，零跨模块 import）。
// 支持标准 RFC 6455 WebSocket（/__ft_debug_ws）+ HTTP JSON / SSE 降级双通道（/__ft_debug/*）、
// 会话 Token 校验、15s 心跳超时离线标记、4MB 消息体防护、环形日志缓冲与优雅 dispose() 零端口/定时器泄漏。

import { randomBytes } from 'node:crypto';
import { createFtRemoteDebugState } from './FtRemoteDebugState.js';
import {
  buildWebSocketUpgradeHeaders,
  createWebSocketFrameReceiver,
  encodeWebSocketCloseFrame,
  encodeWebSocketFrame,
  WS_OPCODES,
} from './FtWebSocketCodec.js';

export const FT_DEBUG_WS_PATH = '/__ft_debug_ws';
export const FT_DEBUG_HTTP_PREFIX = '/__ft_debug';
export const DEFAULT_DEBUG_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
export const DEFAULT_DEBUG_HEARTBEAT_TIMEOUT_MS = 15000;
export const DEFAULT_DEBUG_RING_LOG_LIMIT = 300;

function isLoopbackAddress(addr) {
  const clean = String(addr || '').trim().toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1' || clean === 'localhost';
}

function buildDebugCorsHeaders(originHeader) {
  const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  return {
    'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': origin ? String(origin).trim() : '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Ft-Debug-Token', Vary: 'Origin',
  };
}

function writeDebugJson(response, statusCode, payload, originHeader) {
  const buf = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
  response.writeHead(statusCode, { ...buildDebugCorsHeaders(originHeader), 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(buf.byteLength) });
  response.end(buf);
}

function readUtf8BodyLimited(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0, exceeded = false;
    request.on('data', (chunk) => {
      if (exceeded) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        exceeded = true;
        resolve({ ok: false, statusCode: 413, error: `消息体超过上限（${maxBytes} 字节）` });
        return;
      }
      chunks.push(buf);
    });
    request.on('end', () => { if (!exceeded) resolve({ ok: true, text: Buffer.concat(chunks).toString('utf8') }); });
    request.on('error', (err) => { if (!exceeded) reject(err); });
  });
}

/** 创建远程设备 Debugger 中继 Hub 实例。 */
export function createFtRemoteDebugHub(options = {}) {
  const wsPath = String(options.wsPath || FT_DEBUG_WS_PATH);
  const httpPrefix = String(options.httpPrefix || FT_DEBUG_HTTP_PREFIX).replace(/\/+$/, '');
  const hasExplicitToken = typeof options.sessionToken === 'string' && options.sessionToken.trim().length > 0;
  const sessionToken = hasExplicitToken ? options.sessionToken.trim() : `ftdbg_${randomBytes(12).toString('hex')}`;
  const requireToken = options.requireToken !== undefined ? Boolean(options.requireToken) : hasExplicitToken;
  const maxPayloadBytes = Math.max(4096, Number(options.maxPayloadBytes) || DEFAULT_DEBUG_MAX_PAYLOAD_BYTES);
  const heartbeatTimeoutMs = Math.max(80, Number(options.heartbeatTimeoutMs) || DEFAULT_DEBUG_HEARTBEAT_TIMEOUT_MS);
  const sweepIntervalMs = Math.max(30, Math.min(5000, Number(options.sweepIntervalMs) || Math.floor(heartbeatTimeoutMs / 3)));
  const maxLogEntries = Math.max(20, Math.min(2000, Number(options.maxLogEntries) || DEFAULT_DEBUG_RING_LOG_LIMIT));
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();

  const wsConnections = new Set();
  const sseHosts = new Set();
  const attachedServers = new Map();
  let connSeq = 0, disposed = false;

  const checkTokenValid = (candidateToken) => {
    const clean = String(candidateToken ?? '').trim();
    return clean ? clean === sessionToken : !requireToken;
  };

  function broadcastToHosts(envelope) {
    const jsonText = JSON.stringify(envelope);
    const wsFrame = encodeWebSocketFrame(jsonText, { opcode: WS_OPCODES.TEXT });
    for (const conn of Array.from(wsConnections)) {
      if (conn.role !== 'host' || conn.closed) continue;
      if (conn.filterDeviceId && envelope.deviceId && conn.filterDeviceId !== envelope.deviceId) continue;
      conn.sendRawFrame(wsFrame);
    }
    const sseChunk = `event: ${String(envelope.type || 'message').replace(/[\r\n]/g, '')}\ndata: ${jsonText}\n\n`;
    for (const sse of Array.from(sseHosts)) {
      if (sse.response.writableEnded || sse.response.destroyed) { sseHosts.delete(sse); continue; }
      try { sse.response.write(sseChunk); }
      catch (sseErr) { if (sseErr) sseHosts.delete(sse); }
    }
  }

  const state = createFtRemoteDebugState({
    heartbeatTimeoutMs,
    maxLogEntries,
    nowFn,
    onBroadcast: broadcastToHosts,
  });

  function sweepHeartbeats() {
    if (disposed) return;
    const pingFrame = encodeWebSocketFrame('hb', { opcode: WS_OPCODES.PING });
    for (const conn of Array.from(wsConnections)) {
      if (!conn.closed) conn.sendRawFrame(pingFrame);
    }
    state.sweepStaleDevices();
  }

  const sweepTimer = setInterval(sweepHeartbeats, sweepIntervalMs);
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

  function handleUpgrade(request, socket, head) {
    if (disposed) return false;
    const reqUrl = new URL(request.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== wsPath) return false;

    const upgradeHdr = String(request.headers?.upgrade || '').toLowerCase();
    const wsKey = request.headers?.['sec-websocket-key'];
    if (upgradeHdr !== 'websocket' || !wsKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }

    const urlToken = reqUrl.searchParams.get('token') || request.headers?.['x-ft-debug-token'] || '';
    if (urlToken && urlToken !== sessionToken) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }

    if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
    socket.write(buildWebSocketUpgradeHeaders(wsKey));

    const conn = {
      id: `ws_${++connSeq}`,
      socket,
      role: 'unknown',
      deviceId: null,
      filterDeviceId: '',
      authenticated: urlToken ? urlToken === sessionToken : !requireToken,
      closed: false,
      sendRawFrame(frameBuf) {
        if (this.closed || socket.destroyed || !socket.writable) return;
        try { socket.write(frameBuf); }
        catch (writeErr) { if (writeErr) this.cleanup(); }
      },
      sendJson(obj) {
        this.sendRawFrame(encodeWebSocketFrame(JSON.stringify(obj), { opcode: WS_OPCODES.TEXT }));
      },
      closeWithCode(code = 1000, reason = '') {
        if (this.closed) return;
        this.sendRawFrame(encodeWebSocketCloseFrame(code, reason));
        this.cleanup();
        socket.end();
      },
      cleanup() {
        if (this.closed) return;
        this.closed = true;
        wsConnections.delete(this);
        if (this.role === 'device' && this.deviceId) state.markDeviceSocketClosed(this.deviceId, this);
      },
    };
    wsConnections.add(conn);

    const receiver = createWebSocketFrameReceiver({
      maxPayloadBytes,
      requireClientMask: true,
      onPing: (payload) => {
        if (conn.deviceId) state.touchDeviceHeartbeat(conn.deviceId);
        conn.sendRawFrame(encodeWebSocketFrame(payload, { opcode: WS_OPCODES.PONG }));
      },
      onPong: () => { if (conn.deviceId) state.touchDeviceHeartbeat(conn.deviceId); },
      onClose: (code) => conn.closeWithCode(code),
      onProtocolError: (code, msg) => conn.closeWithCode(code, msg),
      onMessage: ({ opcode, data }) => {
        if (opcode !== WS_OPCODES.TEXT && opcode !== WS_OPCODES.BINARY) return;
        let parsed;
        try { parsed = JSON.parse(data.toString('utf8')); }
        catch (jsonErr) {
          conn.sendJson({ type: 'error', ts: nowFn(), payload: { error: 'invalid_json', detail: jsonErr.message } });
          return;
        }
        const msgToken = parsed?.sessionToken;
        if (!conn.authenticated || (msgToken !== undefined && msgToken !== '' && msgToken !== sessionToken)) {
          if (!checkTokenValid(msgToken)) {
            conn.sendJson({ type: 'error', ts: nowFn(), payload: { error: 'unauthorized_token' } });
            conn.closeWithCode(1008, 'Unauthorized token');
            return;
          }
          conn.authenticated = true;
        }
        state.processEnvelope(parsed, conn, 'ws');
      },
    });

    socket.on('data', (chunk) => receiver.pushChunk(chunk));
    socket.on('close', () => conn.cleanup());
    socket.on('end', () => conn.cleanup());
    socket.on('error', () => conn.cleanup());
    if (head && head.byteLength > 0) receiver.pushChunk(head);
    return true;
  }

  async function handleHttpRequest(request, response, preParsedUrl) {
    if (disposed) return false;
    const reqUrl = preParsedUrl instanceof URL ? preParsedUrl : new URL(request.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    if (pathname !== httpPrefix && !pathname.startsWith(`${httpPrefix}/`)) return false;

    const method = String(request.method || 'GET').toUpperCase();
    const originHdr = request.headers?.origin;
    if (method === 'OPTIONS') { response.writeHead(204, buildDebugCorsHeaders(originHdr)); response.end(); return true; }

    const queryToken = reqUrl.searchParams.get('token') || request.headers?.['x-ft-debug-token'] || '';
    const isLoopback = isLoopbackAddress(request?.socket?.remoteAddress || '');

    if (pathname === `${httpPrefix}/info` && method === 'GET') {
      const hostCount = Array.from(wsConnections).filter((c) => c.role === 'host').length + sseHosts.size;
      writeDebugJson(response, 200, {
        ok: true, wsPath, httpPrefix, requireToken,
        sessionToken: isLoopback || (queryToken && queryToken === sessionToken) ? sessionToken : undefined,
        maxPayloadBytes, heartbeatTimeoutMs, deviceCount: state.devices.size, hostCount,
      }, originHdr);
      return true;
    }
    if (!checkTokenValid(queryToken) && !(method === 'POST' && !queryToken)) {
      writeDebugJson(response, 401, { ok: false, error: 'unauthorized_token' }, originHdr);
      return true;
    }
    if (pathname === `${httpPrefix}/devices` && method === 'GET') {
      writeDebugJson(response, 200, { ok: true, devices: state.listDevicesSnapshot() }, originHdr);
      return true;
    }
    if (pathname === `${httpPrefix}/logs` && method === 'GET') {
      const filterDev = reqUrl.searchParams.get('deviceId') || '';
      const limit = Math.max(1, Math.min(maxLogEntries, Number(reqUrl.searchParams.get('limit')) || 100));
      writeDebugJson(response, 200, { ok: true, logs: state.getLogs(filterDev, limit) }, originHdr);
      return true;
    }
    if (pathname === `${httpPrefix}/events` && method === 'GET') {
      response.writeHead(200, { ...buildDebugCorsHeaders(originHdr), 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
      const sse = { id: `sse_${++connSeq}`, response };
      sseHosts.add(sse);
      const cleanup = () => sseHosts.delete(sse);
      request.on('close', cleanup); response.on('close', cleanup); response.on('error', cleanup);
      response.write(`event: device_list\ndata: ${JSON.stringify({ type: 'device_list', ts: nowFn(), payload: { devices: state.listDevicesSnapshot(), recentLogs: state.getLogs('', 50) } })}\n\n`);
      return true;
    }
    if ((pathname === `${httpPrefix}/ingest` || pathname === `${httpPrefix}/command`) && method === 'POST') {
      const body = await readUtf8BodyLimited(request, maxPayloadBytes);
      if (!body.ok) { writeDebugJson(response, body.statusCode || 413, { ok: false, error: 'payload_too_large', message: body.error }, originHdr); return true; }
      let parsed;
      try { parsed = JSON.parse(body.text || '{}'); }
      catch (parseErr) { writeDebugJson(response, 400, { ok: false, error: 'invalid_json', detail: parseErr.message }, originHdr); return true; }
      if (!checkTokenValid(queryToken || parsed?.sessionToken || '')) {
        writeDebugJson(response, 401, { ok: false, error: 'unauthorized_token' }, originHdr);
        return true;
      }
      if (pathname === `${httpPrefix}/command`) {
        writeDebugJson(response, 200, state.dispatchCommandToDevice(parsed.targetDeviceId || parsed.deviceId, parsed.payload || parsed), originHdr);
        return true;
      }
      const res = state.processEnvelope(parsed, null, 'http');
      writeDebugJson(response, res.ok ? 200 : 400, { ...res, commands: state.drainPendingHttpCommands(parsed.deviceId) }, originHdr);
      return true;
    }
    writeDebugJson(response, 405, { ok: false, error: 'method_not_allowed' }, originHdr);
    return true;
  }

  function attachToServer(httpServer) {
    if (!httpServer || attachedServers.has(httpServer)) return;
    const listener = (req, socket, head) => { handleUpgrade(req, socket, head); };
    httpServer.on('upgrade', listener);
    attachedServers.set(httpServer, listener);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearInterval(sweepTimer);
    for (const [srv, listener] of attachedServers.entries()) srv.removeListener('upgrade', listener);
    attachedServers.clear();
    for (const conn of Array.from(wsConnections)) {
      conn.cleanup();
      if (!conn.socket.destroyed) conn.socket.destroy();
    }
    wsConnections.clear();
    for (const sse of Array.from(sseHosts)) {
      if (!sse.response.writableEnded) sse.response.end();
    }
    sseHosts.clear();
    state.clear();
  }

  return {
    wsPath, httpPrefix, sessionToken, requireToken,
    handleUpgrade, handleHttpRequest, attachToServer,
    processEnvelope: state.processEnvelope,
    dispatchCommandToDevice: state.dispatchCommandToDevice,
    listDevicesSnapshot: state.listDevicesSnapshot,
    getDevice: state.getDevice,
    getLogs: state.getLogs,
    sweepHeartbeats,
    dispose,
  };
}
