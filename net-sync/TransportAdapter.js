// TransportAdapter.js — 可插拔联机传输抽象契约（WebSocket / WebRTC DataChannel）与纯内存确定性 LoopbackTransport 仿真器。
// 严守 FTCommonTools 零跨模块 import、零外部依赖与零端口占用回环测试红线。

export const TRANSPORT_STATES = Object.freeze({
  DISCONNECTED: 'disconnected',
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  CLOSED: 'closed',
});

function sanitizeFiniteNumber(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

// 内置零依赖 Mulberry32 确定性伪随机数生成器（严禁跨模块 import core-math）
function createInternalMulberry32(seed = 1337) {
  let state = (Math.trunc(sanitizeFiniteNumber(seed, 1337)) >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function toUint8Array(data) {
  if (data instanceof Uint8Array) return new Uint8Array(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  }
  return new TextEncoder().encode(String(data ?? ''));
}

/**
 * 校验并包装自定义传输层实现，确保上层联机逻辑与具体传输协议完全解耦。
 */
export function createTransportAdapterContract(adapter) {
  const requiredMethods = ['connect', 'disconnect', 'send', 'onMessage', 'onStateChange', 'getState'];
  for (let i = 0; i < requiredMethods.length; i += 1) {
    const methodName = requiredMethods[i];
    if (!adapter || typeof adapter[methodName] !== 'function') {
      throw new Error(`TransportAdapter 缺少必选方法: ${methodName}`);
    }
  }
  return adapter;
}

/**
 * 标准 WebSocket 适配器（兼容浏览器原生 WebSocket 与 Node 22+ / 注入构造器）。
 */
export function createWebSocketTransportAdapter(url, { createWebSocket = null } = {}) {
  let socket = null;
  let state = TRANSPORT_STATES.DISCONNECTED;
  const messageListeners = new Set();
  const stateListeners = new Set();
  let bytesSent = 0;
  let bytesReceived = 0;

  function setState(nextState) {
    if (state === nextState) return;
    state = nextState;
    for (const fn of stateListeners) fn(state);
  }

  return createTransportAdapterContract({
    protocol: 'websocket',
    connect() {
      if (state === TRANSPORT_STATES.CONNECTED || state === TRANSPORT_STATES.CONNECTING) return;
      setState(TRANSPORT_STATES.CONNECTING);
      const factory = createWebSocket || ((targetUrl) => new WebSocket(targetUrl));
      socket = factory(url);
      socket.binaryType = 'arraybuffer';
      socket.onopen = () => setState(TRANSPORT_STATES.CONNECTED);
      socket.onclose = () => setState(TRANSPORT_STATES.CLOSED);
      socket.onmessage = (event) => {
        const bytes = toUint8Array(event.data);
        bytesReceived += bytes.byteLength;
        for (const fn of messageListeners) fn(bytes);
      };
    },
    disconnect() {
      if (socket) {
        socket.close();
        socket = null;
      }
      setState(TRANSPORT_STATES.CLOSED);
    },
    send(payload) {
      if (!socket || state !== TRANSPORT_STATES.CONNECTED) return false;
      const bytes = toUint8Array(payload);
      socket.send(bytes);
      bytesSent += bytes.byteLength;
      return true;
    },
    onMessage(handler) {
      messageListeners.add(handler);
      return () => messageListeners.delete(handler);
    },
    onStateChange(handler) {
      stateListeners.add(handler);
      return () => stateListeners.delete(handler);
    },
    getState: () => state,
    getMetrics: () => ({ bytesSent, bytesReceived }),
  });
}

/**
 * 标准 WebRTC DataChannel 适配器（适用于 P2P 房主直连低延迟不可靠/有序通道）。
 */
export function createWebRtcDataChannelAdapter(dataChannel) {
  if (!dataChannel || typeof dataChannel.send !== 'function') {
    throw new Error('createWebRtcDataChannelAdapter 需要有效的 RTCDataChannel 实例');
  }
  let state =
    dataChannel.readyState === 'open' ? TRANSPORT_STATES.CONNECTED : TRANSPORT_STATES.CONNECTING;
  const messageListeners = new Set();
  const stateListeners = new Set();
  let bytesSent = 0;
  let bytesReceived = 0;

  function setState(nextState) {
    if (state === nextState) return;
    state = nextState;
    for (const fn of stateListeners) fn(state);
  }

  dataChannel.binaryType = 'arraybuffer';
  dataChannel.onopen = () => setState(TRANSPORT_STATES.CONNECTED);
  dataChannel.onclose = () => setState(TRANSPORT_STATES.CLOSED);
  dataChannel.onmessage = (event) => {
    const bytes = toUint8Array(event.data);
    bytesReceived += bytes.byteLength;
    for (const fn of messageListeners) fn(bytes);
  };

  return createTransportAdapterContract({
    protocol: 'webrtc-datachannel',
    connect() {
      if (dataChannel.readyState === 'open') setState(TRANSPORT_STATES.CONNECTED);
    },
    disconnect() {
      dataChannel.close?.();
      setState(TRANSPORT_STATES.CLOSED);
    },
    send(payload) {
      if (state !== TRANSPORT_STATES.CONNECTED) return false;
      const bytes = toUint8Array(payload);
      dataChannel.send(bytes);
      bytesSent += bytes.byteLength;
      return true;
    },
    onMessage(handler) {
      messageListeners.add(handler);
      return () => messageListeners.delete(handler);
    },
    onStateChange(handler) {
      stateListeners.add(handler);
      return () => stateListeners.delete(handler);
    },
    getState: () => state,
    getMetrics: () => ({ bytesSent, bytesReceived }),
  });
}

/**
 * 创建纯内存确定性双向回环传输对（零端口占用，支持单向延迟、抖动、丢包与重复包压测）。
 */
export function createLoopbackTransportPair({
  latencyMs = 45,
  jitterMs = 15,
  dropRate = 0,
  duplicateRate = 0,
  seed = 1337,
} = {}) {
  const random = createInternalMulberry32(seed);
  const profile = {
    latencyMs: Math.max(0, sanitizeFiniteNumber(latencyMs, 45)),
    jitterMs: Math.max(0, sanitizeFiniteNumber(jitterMs, 15)),
    dropRate: Math.min(1, Math.max(0, sanitizeFiniteNumber(dropRate, 0))),
    duplicateRate: Math.min(1, Math.max(0, sanitizeFiniteNumber(duplicateRate, 0))),
  };

  let simClockMs = 0;
  let deliverySeq = 0;
  const inFlightQueue = [];
  const metrics = {
    packetsSent: 0,
    packetsDelivered: 0,
    packetsDropped: 0,
    packetsDuplicated: 0,
    bytesSent: 0,
    bytesDelivered: 0,
  };

  function createEndpoint(endpointName) {
    let state = TRANSPORT_STATES.DISCONNECTED;
    const messageListeners = new Set();
    const stateListeners = new Set();
    let peerEndpoint = null;

    function setState(next) {
      if (state === next) return;
      state = next;
      for (const fn of stateListeners) fn(state);
    }

    function receiveInternal(bytes) {
      if (state !== TRANSPORT_STATES.CONNECTED) return;
      metrics.packetsDelivered += 1;
      metrics.bytesDelivered += bytes.byteLength;
      for (const fn of messageListeners) {
        fn(new Uint8Array(bytes));
      }
    }

    const endpoint = createTransportAdapterContract({
      protocol: 'loopback',
      endpointName,
      connect() {
        setState(TRANSPORT_STATES.CONNECTED);
      },
      disconnect() {
        setState(TRANSPORT_STATES.CLOSED);
      },
      send(payload) {
        if (state !== TRANSPORT_STATES.CONNECTED || !peerEndpoint) return false;
        const bytes = toUint8Array(payload);
        metrics.packetsSent += 1;
        metrics.bytesSent += bytes.byteLength;

        if (profile.dropRate > 0 && random() < profile.dropRate) {
          metrics.packetsDropped += 1;
          return true;
        }

        const jitterOffset = profile.jitterMs > 0 ? (random() * 2 - 1) * profile.jitterMs : 0;
        const delay = Math.max(0, profile.latencyMs + jitterOffset);
        inFlightQueue.push({
          deliverAtMs: simClockMs + delay,
          order: ++deliverySeq,
          target: peerEndpoint,
          bytes,
        });

        if (profile.duplicateRate > 0 && random() < profile.duplicateRate) {
          metrics.packetsDuplicated += 1;
          inFlightQueue.push({
            deliverAtMs: simClockMs + delay + 5 + random() * 15,
            order: ++deliverySeq,
            target: peerEndpoint,
            bytes: new Uint8Array(bytes),
          });
        }
        return true;
      },
      onMessage(handler) {
        messageListeners.add(handler);
        return () => messageListeners.delete(handler);
      },
      onStateChange(handler) {
        stateListeners.add(handler);
        return () => stateListeners.delete(handler);
      },
      getState: () => state,
      getMetrics: () => ({ ...metrics, inFlightCount: inFlightQueue.length }),
    });

    endpoint._bindPeer = (peer) => {
      peerEndpoint = peer;
    };
    endpoint._receiveInternal = receiveInternal;
    return endpoint;
  }

  const clientTransport = createEndpoint('client');
  const serverTransport = createEndpoint('server');
  clientTransport._bindPeer(serverTransport);
  serverTransport._bindPeer(clientTransport);

  function advanceTime(deltaMs) {
    const dt = Math.max(0, sanitizeFiniteNumber(deltaMs, 0));
    simClockMs += dt;
    inFlightQueue.sort((a, b) => a.deliverAtMs - b.deliverAtMs || a.order - b.order);

    let deliveredThisStep = 0;
    while (inFlightQueue.length > 0 && inFlightQueue[0].deliverAtMs <= simClockMs + 1e-6) {
      const item = inFlightQueue.shift();
      item.target._receiveInternal(item.bytes);
      deliveredThisStep += 1;
    }
    return deliveredThisStep;
  }

  function flushAll() {
    if (inFlightQueue.length === 0) return 0;
    let maxDeliver = simClockMs;
    for (let i = 0; i < inFlightQueue.length; i += 1) {
      if (inFlightQueue[i].deliverAtMs > maxDeliver) maxDeliver = inFlightQueue[i].deliverAtMs;
    }
    return advanceTime(Math.max(0, maxDeliver - simClockMs + 1));
  }

  function setNetworkProfile(nextProfile = {}) {
    if (nextProfile.latencyMs !== undefined) profile.latencyMs = Math.max(0, sanitizeFiniteNumber(nextProfile.latencyMs, profile.latencyMs));
    if (nextProfile.jitterMs !== undefined) profile.jitterMs = Math.max(0, sanitizeFiniteNumber(nextProfile.jitterMs, profile.jitterMs));
    if (nextProfile.dropRate !== undefined) profile.dropRate = Math.min(1, Math.max(0, sanitizeFiniteNumber(nextProfile.dropRate, profile.dropRate)));
    if (nextProfile.duplicateRate !== undefined) profile.duplicateRate = Math.min(1, Math.max(0, sanitizeFiniteNumber(nextProfile.duplicateRate, profile.duplicateRate)));
  }

  return {
    clientTransport,
    serverTransport,
    advanceTime,
    flushAll,
    setNetworkProfile,
    getClockMs: () => simClockMs,
    getMetrics: () => ({ ...metrics, inFlightCount: inFlightQueue.length }),
  };
}
