// FtRemoteDebugState.js — 远程设备 Debugger 中继会话状态机（<=220L，零 IO/网络依赖，零跨模块 import）。
// 职责：统一 JSON Envelope 协议处理、设备在线/15s 心跳超时离线状态机、环形日志缓冲与远程指令下发队列。

export function createFtRemoteDebugState(options = {}) {
  const heartbeatTimeoutMs = Math.max(80, Number(options.heartbeatTimeoutMs) || 15000);
  const maxLogEntries = Math.max(20, Math.min(2000, Number(options.maxLogEntries) || 300));
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  const broadcastToHosts = typeof options.onBroadcast === 'function' ? options.onBroadcast : () => {};

  const devices = new Map();
  const consoleRing = [];
  let cmdSeq = 0;

  function serializeDevice(dev) {
    return {
      deviceId: dev.deviceId,
      status: dev.status,
      transport: dev.transport,
      info: dev.info,
      connectedAt: dev.connectedAt,
      lastSeenAt: dev.lastSeenAt,
      latestMetrics: dev.latestMetrics,
      hasHierarchy: Boolean(dev.latestHierarchy),
      hasCapture: Boolean(dev.latestCapture),
      pendingCommandCount: dev.pendingHttpCommands.length,
    };
  }

  function listDevicesSnapshot() {
    return Array.from(devices.values()).map(serializeDevice);
  }

  function ensureDeviceRecord(deviceId, transport = 'ws') {
    const now = nowFn();
    let dev = devices.get(deviceId);
    if (!dev) {
      dev = {
        deviceId,
        status: 'online',
        transport,
        info: { name: deviceId },
        wsConn: null,
        connectedAt: now,
        lastSeenAt: now,
        latestMetrics: null,
        metricsHistory: [],
        latestHierarchy: null,
        latestCapture: null,
        pendingHttpCommands: [],
      };
      devices.set(deviceId, dev);
    } else {
      dev.lastSeenAt = now;
    }
    return dev;
  }

  function touchDeviceHeartbeat(deviceId) {
    const dev = devices.get(deviceId);
    if (dev) dev.lastSeenAt = nowFn();
  }

  function markDeviceSocketClosed(deviceId, wsConn) {
    const dev = devices.get(deviceId);
    if (dev && dev.wsConn === wsConn) {
      dev.wsConn = null;
      dev.status = 'offline';
      broadcastToHosts({ type: 'device_offline', deviceId: dev.deviceId, ts: nowFn(), payload: { reason: 'ws_closed' } });
    }
  }

  function dispatchCommandToDevice(targetDeviceId, rawPayload) {
    const now = nowFn();
    const targetId = String(targetDeviceId || '').trim();
    const dev = devices.get(targetId);
    const commandId = String(rawPayload?.commandId || `cmd_${++cmdSeq}`);
    const cmdEnvelope = {
      type: 'command',
      deviceId: targetId,
      ts: now,
      payload: {
        commandId,
        action: String(rawPayload?.action || rawPayload?.command || 'custom'),
        args: rawPayload?.args !== undefined ? rawPayload.args : rawPayload,
      },
    };
    if (!dev) return { ok: false, commandId, delivered: false, queued: false, error: 'device_not_found' };
    if (dev.wsConn && !dev.wsConn.closed && dev.status === 'online') {
      dev.wsConn.sendJson(cmdEnvelope);
      return { ok: true, commandId, delivered: true, queued: false, transport: 'ws' };
    }
    dev.pendingHttpCommands.push(cmdEnvelope);
    if (dev.pendingHttpCommands.length > 64) dev.pendingHttpCommands.shift();
    return { ok: true, commandId, delivered: false, queued: true, transport: 'http', deviceStatus: dev.status };
  }

  function drainPendingHttpCommands(deviceId) {
    const dev = deviceId ? devices.get(String(deviceId)) : null;
    return dev && dev.pendingHttpCommands.length > 0 ? dev.pendingHttpCommands.splice(0) : [];
  }

  function processEnvelope(envelope, sourceConn = null, transport = 'ws') {
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
      return { ok: false, error: 'invalid_envelope' };
    }
    const now = nowFn();
    const type = String(envelope.type || '').trim();
    const ts = Number.isFinite(Number(envelope.ts)) ? Number(envelope.ts) : now;
    const payload = envelope.payload !== undefined ? envelope.payload : {};
    const deviceId = String(envelope.deviceId || sourceConn?.deviceId || '').trim();

    if (type === 'host_subscribe') {
      if (sourceConn) {
        sourceConn.role = 'host';
        sourceConn.filterDeviceId = payload?.deviceId ? String(payload.deviceId) : '';
        sourceConn.sendJson({
          type: 'device_list',
          ts: now,
          payload: { devices: listDevicesSnapshot(), recentLogs: consoleRing.slice(-80) },
        });
      }
      return { ok: true, role: 'host', devices: listDevicesSnapshot() };
    }
    if (type === 'list_devices') {
      const resp = { type: 'device_list', ts: now, payload: { devices: listDevicesSnapshot() } };
      if (sourceConn) sourceConn.sendJson(resp);
      return { ok: true, ...resp.payload };
    }
    if (type === 'send_command') {
      const targetId = String(envelope.targetDeviceId || payload?.targetDeviceId || deviceId).trim();
      const result = dispatchCommandToDevice(targetId, payload);
      if (sourceConn) sourceConn.sendJson({ type: 'command_dispatched', deviceId: targetId, ts: now, payload: result });
      return result;
    }

    if (!deviceId) return { ok: false, error: 'missing_device_id' };
    const dev = ensureDeviceRecord(deviceId, transport);
    dev.status = 'online';
    dev.transport = transport;
    if (sourceConn) {
      sourceConn.role = 'device';
      sourceConn.deviceId = deviceId;
      dev.wsConn = sourceConn;
    }

    if (type === 'hello') {
      dev.info = { ...(dev.info || {}), ...(payload && typeof payload === 'object' ? payload : {}) };
      dev.connectedAt = now;
      if (sourceConn) sourceConn.sendJson({ type: 'hello_ack', deviceId, ts: now, payload: { status: 'online', heartbeatTimeoutMs } });
      broadcastToHosts({ type: 'device_online', deviceId, ts: now, payload: serializeDevice(dev) });
      return { ok: true, status: 'online' };
    }
    if (type === 'metrics') {
      dev.latestMetrics = payload;
      dev.metricsHistory.push({ ts, ...payload });
      if (dev.metricsHistory.length > 120) dev.metricsHistory.shift();
      broadcastToHosts({ type: 'metrics', deviceId, ts, payload });
      return { ok: true };
    }
    if (type === 'console') {
      const entry = {
        deviceId,
        ts,
        level: String(payload?.level || 'log'),
        message: String(payload?.message ?? ''),
        stack: String(payload?.stack || ''),
        count: Math.max(1, Number(payload?.count) || 1),
      };
      consoleRing.push(entry);
      if (consoleRing.length > maxLogEntries) consoleRing.shift();
      broadcastToHosts({ type: 'console', deviceId, ts, payload: entry });
      return { ok: true };
    }
    if (type === 'hierarchy_snapshot') {
      dev.latestHierarchy = { ts, payload };
      broadcastToHosts({ type: 'hierarchy_snapshot', deviceId, ts, payload });
      return { ok: true };
    }
    if (type === 'capture_frame') {
      dev.latestCapture = { ts, payload };
      broadcastToHosts({ type: 'capture_frame', deviceId, ts, payload });
      return { ok: true };
    }
    if (type === 'command_result') {
      broadcastToHosts({ type: 'command_result', deviceId, ts, payload });
      return { ok: true };
    }
    if (type === 'heartbeat') {
      if (sourceConn) sourceConn.sendJson({ type: 'heartbeat_ack', deviceId, ts: now });
      return { ok: true };
    }
    return { ok: false, error: `unsupported_type:${type}` };
  }

  function sweepStaleDevices() {
    const now = nowFn();
    for (const dev of devices.values()) {
      if (dev.status === 'online' && now - dev.lastSeenAt > heartbeatTimeoutMs) {
        dev.status = 'offline';
        broadcastToHosts({
          type: 'device_offline',
          deviceId: dev.deviceId,
          ts: now,
          payload: { reason: 'heartbeat_timeout', lastSeenAt: dev.lastSeenAt },
        });
      }
    }
  }

  function clear() {
    devices.clear();
    consoleRing.length = 0;
  }

  return {
    devices,
    consoleRing,
    listDevicesSnapshot,
    getDevice: (id) => (devices.has(id) ? serializeDevice(devices.get(id)) : null),
    getLogs: (filterDeviceId = '', limit = maxLogEntries) =>
      (filterDeviceId ? consoleRing.filter((l) => l.deviceId === filterDeviceId) : consoleRing).slice(-limit),
    touchDeviceHeartbeat,
    markDeviceSocketClosed,
    dispatchCommandToDevice,
    drainPendingHttpCommands,
    processEnvelope,
    sweepStaleDevices,
    clear,
  };
}
