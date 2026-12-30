// FtWebSocketCodec.js — 零依赖标准 RFC 6455 WebSocket 握手与流式帧编解码子单元（<=200L，零跨模块 import）。
// 支持 Text / Binary / Ping / Pong / Close 控制帧、客户端掩码编解码、多帧分片重组与单消息字节上限防护。

import { createHash, randomBytes } from 'node:crypto';

export const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const WS_OPCODES = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});

/** 计算 RFC 6455 Sec-WebSocket-Accept 握手响应摘要。 */
export function computeWebSocketAcceptKey(secWebSocketKey) {
  return createHash('sha1')
    .update(`${String(secWebSocketKey || '').trim()}${WS_MAGIC_GUID}`)
    .digest('base64');
}

/** 构造 HTTP 101 WebSocket 升级响应头字节串。 */
export function buildWebSocketUpgradeHeaders(secWebSocketKey, extraHeaders = {}) {
  const accept = computeWebSocketAcceptKey(secWebSocketKey);
  const lines = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
  ];
  for (const [k, v] of Object.entries(extraHeaders || {})) {
    if (v !== undefined && v !== null) lines.push(`${k}: ${String(v).replace(/[\r\n]/g, '')}`);
  }
  lines.push('', '');
  return lines.join('\r\n');
}

/** 编码单个 RFC 6455 WebSocket 帧（服务端发送默认 mask=false，客户端模拟单测可传 mask=true）。 */
export function encodeWebSocketFrame(payload, options = {}) {
  const opcode = (Number(options.opcode ?? WS_OPCODES.TEXT) & 0x0f) >>> 0;
  const finBit = options.fin === false ? 0x00 : 0x80;
  const masked = Boolean(options.mask);
  const body =
    typeof payload === 'string'
      ? Buffer.from(payload, 'utf8')
      : Buffer.isBuffer(payload)
        ? payload
        : Buffer.from(payload || []);
  const len = body.byteLength;

  let headerLen = 2;
  if (len >= 126 && len <= 65535) headerLen = 4;
  else if (len > 65535) headerLen = 10;
  const maskOffset = headerLen;
  if (masked) headerLen += 4;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = finBit | opcode;
  const maskFlag = masked ? 0x80 : 0x00;
  if (len < 126) {
    frame[1] = maskFlag | len;
  } else if (len <= 65535) {
    frame[1] = maskFlag | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = maskFlag | 127;
    const hi = Math.floor(len / 4294967296);
    const lo = len >>> 0;
    frame.writeUInt32BE(hi, 2);
    frame.writeUInt32BE(lo, 6);
  }

  if (masked) {
    const maskKey = Buffer.isBuffer(options.maskingKey) && options.maskingKey.length === 4
      ? options.maskingKey
      : randomBytes(4);
    maskKey.copy(frame, maskOffset, 0, 4);
    for (let i = 0; i < len; i += 1) {
      frame[headerLen + i] = body[i] ^ maskKey[i & 3];
    }
  } else if (len > 0) {
    body.copy(frame, headerLen);
  }
  return frame;
}

/** 构造标准 Close 控制帧（含 2 字节大端状态码与可选 UTF-8 原因）。 */
export function encodeWebSocketCloseFrame(code = 1000, reason = '', mask = false) {
  const reasonBuf = reason ? Buffer.from(String(reason).slice(0, 120), 'utf8') : Buffer.alloc(0);
  const payload = Buffer.allocUnsafe(2 + reasonBuf.byteLength);
  payload.writeUInt16BE(Math.max(1000, Math.min(4999, Number(code) || 1000)), 0);
  if (reasonBuf.byteLength > 0) reasonBuf.copy(payload, 2);
  return encodeWebSocketFrame(payload, { opcode: WS_OPCODES.CLOSE, fin: true, mask });
}

/** 创建流式 RFC 6455 帧解码器（支持 TCP 粘包/半包、分片 CONTINUATION 重组、控制帧穿插与大小上限拦截）。 */
export function createWebSocketFrameReceiver(options = {}) {
  const maxPayloadBytes = Math.max(1024, Number(options.maxPayloadBytes) || 4 * 1024 * 1024);
  const requireClientMask = Boolean(options.requireClientMask);
  let buffer = Buffer.alloc(0);
  let fragOpcode = null;
  let fragChunks = [];
  let fragTotalBytes = 0;
  let halted = false;

  function fail(code, message) {
    if (halted) return;
    halted = true;
    buffer = Buffer.alloc(0);
    fragChunks = [];
    if (typeof options.onProtocolError === 'function') options.onProtocolError(code, message);
  }

  function pushChunk(chunk) {
    if (halted || !chunk || chunk.byteLength === 0) return;
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buffer.byteLength + incoming.byteLength > maxPayloadBytes + 65536) {
      fail(1009, `WebSocket 接收缓冲超出上限（${maxPayloadBytes} 字节）`);
      return;
    }
    buffer = buffer.byteLength === 0 ? incoming : Buffer.concat([buffer, incoming]);

    while (!halted && buffer.byteLength >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      if (rsv !== 0) { fail(1002, 'RSV 扩展位必须为 0'); return; }
      if (requireClientMask && !masked) { fail(1002, '客户端 WebSocket 帧必须携带掩码'); return; }
      if (opcode >= 0x8 && (!fin || len7 > 125)) { fail(1002, '非法控制帧（禁止分片或超 125 字节）'); return; }

      let offset = 2;
      let payloadLen = len7;
      if (len7 === 126) {
        if (buffer.byteLength < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len7 === 127) {
        if (buffer.byteLength < 10) return;
        const hi = buffer.readUInt32BE(2);
        const lo = buffer.readUInt32BE(6);
        if (hi > 0x1fffff) { fail(1009, '帧长溢出'); return; }
        payloadLen = hi * 4294967296 + lo;
        offset = 10;
      }

      if (payloadLen > maxPayloadBytes || (opcode === WS_OPCODES.CONTINUATION && fragTotalBytes + payloadLen > maxPayloadBytes)) {
        fail(1009, `单消息负载超过上限（${maxPayloadBytes} 字节）`);
        return;
      }
      const totalFrameBytes = offset + (masked ? 4 : 0) + payloadLen;
      if (buffer.byteLength < totalFrameBytes) return;

      let maskKey = null;
      if (masked) {
        maskKey = buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
      if (masked && maskKey) {
        for (let i = 0; i < payload.byteLength; i += 1) payload[i] ^= maskKey[i & 3];
      }
      buffer = buffer.subarray(totalFrameBytes);

      if (opcode === WS_OPCODES.PING) {
        if (typeof options.onPing === 'function') options.onPing(payload);
      } else if (opcode === WS_OPCODES.PONG) {
        if (typeof options.onPong === 'function') options.onPong(payload);
      } else if (opcode === WS_OPCODES.CLOSE) {
        const closeCode = payload.byteLength >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.byteLength > 2 ? payload.subarray(2).toString('utf8') : '';
        halted = true;
        if (typeof options.onClose === 'function') options.onClose(closeCode, reason);
        return;
      } else if (opcode === WS_OPCODES.TEXT || opcode === WS_OPCODES.BINARY) {
        if (fragOpcode !== null) { fail(1002, '分片消息未结束前收到新数据帧'); return; }
        if (fin) {
          if (typeof options.onMessage === 'function') options.onMessage({ opcode, data: payload });
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
          fragTotalBytes = payload.byteLength;
        }
      } else if (opcode === WS_OPCODES.CONTINUATION) {
        if (fragOpcode === null) { fail(1002, '收到孤立的 Continuation 帧'); return; }
        fragChunks.push(payload);
        fragTotalBytes += payload.byteLength;
        if (fin) {
          const full = Buffer.concat(fragChunks, fragTotalBytes);
          const doneOpcode = fragOpcode;
          fragOpcode = null;
          fragChunks = [];
          fragTotalBytes = 0;
          if (typeof options.onMessage === 'function') options.onMessage({ opcode: doneOpcode, data: full });
        }
      } else {
        fail(1002, `未知 WebSocket opcode: ${opcode}`);
        return;
      }
    }
  }

  return { pushChunk };
}
