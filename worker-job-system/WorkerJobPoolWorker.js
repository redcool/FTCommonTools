// WorkerJobPoolWorker.js — FTCommonTools/worker-job-system 纯相对路径 Module Worker 宿主脚本（单一真源，0 bare specifier）。
// 绝对红线：
//   1. 100% 纯相对路径 ESM，严禁任何 bare specifier（浏览器 Module Worker 不继承 HTML importmap）；
//   2. 严格基于标准 Transferable 零拷贝归还缓冲，无需 COOP / COEP 响应头；
//   3. try / finally 强制保证成功、抛错、取消三种路径 100% 归还全部输入与输出 ArrayBuffer，杜绝池泄漏！

import { BUILTIN_COMPUTE_KERNELS } from './BuiltinComputeKernels.js';
import { SPATIAL_AND_CULLING_KERNELS } from './SpatialAndCullingKernels.js';
import { XPBD_PARTICLE_KERNELS } from './XpbdParticleKernels.js';

/**
 * 收集 payload 中全部非空 ArrayBuffer，确保异常/取消路径 100% 零拷贝归还。
 */
export function collectPayloadTransferables(payload) {
  const out = [];
  const seen = new Set();
  if (!payload || typeof payload !== 'object') return out;

  const pushIfValid = (candidate) => {
    const ab =
      candidate instanceof ArrayBuffer
        ? candidate
        : ArrayBuffer.isView(candidate)
          ? candidate.buffer
          : null;
    if (ab && ab.byteLength > 0 && !seen.has(ab)) {
      seen.add(ab);
      out.push(ab);
    }
  };

  pushIfValid(payload);
  for (const val of Object.values(payload)) {
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i += 1) pushIfValid(val[i]);
    } else {
      pushIfValid(val);
    }
  }
  return out;
}

export function runBuiltinTask(taskType, payload) {
  if (taskType === 'echo') {
    return { value: payload, transferables: [] };
  }
  if (taskType === 'sum_float32') {
    const buf = payload?.buffer instanceof ArrayBuffer ? payload.buffer : null;
    if (!buf) return { value: { sum: 0, count: 0 }, transferables: [] };
    const view = new Float32Array(buf);
    let sum = 0;
    for (let i = 0; i < view.length; i += 1) sum += view[i];
    return { value: { sum, count: view.length, returnedBuffer: buf }, transferables: [buf] };
  }
  if (taskType === 'transform_float32') {
    const buf = payload?.buffer instanceof ArrayBuffer ? payload.buffer : null;
    const scale = Number.isFinite(Number(payload?.scale)) ? Number(payload.scale) : 1.0;
    const bias = Number.isFinite(Number(payload?.bias)) ? Number(payload.bias) : 0.0;
    if (!buf) return { value: { count: 0, returnedBuffer: null }, transferables: [] };
    const view = new Float32Array(buf);
    for (let i = 0; i < view.length; i += 1) view[i] = view[i] * scale + bias;
    return { value: { count: view.length, returnedBuffer: buf }, transferables: [buf] };
  }
  if (taskType === 'decode_asset_bytes') {
    const buf = payload?.buffer instanceof ArrayBuffer ? payload.buffer : null;
    const byteLength = buf ? buf.byteLength : 0;
    let checksum = 2166136261 >>> 0;
    if (buf) {
      const bytes = new Uint8Array(buf);
      for (let i = 0; i < bytes.length; i += 1) {
        checksum ^= bytes[i];
        checksum = Math.imul(checksum, 16777619) >>> 0;
      }
    }
    return {
      value: { assetId: payload?.assetId || '', byteLength, checksum, decodedBuffer: buf },
      transferables: buf ? [buf] : [],
    };
  }
  if (Object.prototype.hasOwnProperty.call(BUILTIN_COMPUTE_KERNELS, taskType)) {
    return BUILTIN_COMPUTE_KERNELS[taskType](payload);
  }
  if (Object.prototype.hasOwnProperty.call(SPATIAL_AND_CULLING_KERNELS, taskType)) {
    return SPATIAL_AND_CULLING_KERNELS[taskType](payload);
  }
  if (Object.prototype.hasOwnProperty.call(XPBD_PARTICLE_KERNELS, taskType)) {
    return XPBD_PARTICLE_KERNELS[taskType](payload);
  }
  throw new Error(`Unknown worker taskType: ${taskType}`);
}

/**
 * 带 try / finally 100% 归还全部 ArrayBuffer 的统一消息分发器（供真 Worker 与无头单测共用）。
 */
export function handleWorkerJobMessage(msg, postReplyFn) {
  const { jobId, taskType, payload } = msg || {};
  const inputBuffers = collectPayloadTransferables(payload);
  let reply = null;
  let returnTransfers = inputBuffers;

  try {
    const { value, transferables } = runBuiltinTask(taskType, payload);
    const merged = [];
    const seen = new Set();
    const srcLists = [Array.isArray(transferables) ? transferables : [], inputBuffers];
    for (let li = 0; li < srcLists.length; li += 1) {
      const list = srcLists[li];
      for (let i = 0; i < list.length; i += 1) {
        const ab = list[i];
        if (ab instanceof ArrayBuffer && ab.byteLength > 0 && !seen.has(ab)) {
          seen.add(ab);
          merged.push(ab);
        }
      }
    }
    returnTransfers = merged;
    reply = { jobId, ok: true, value, returnedBuffers: returnTransfers };
  } catch (err) {
    // 抛错路径仍强制通过 finally 归还 100% 输入缓冲，防止池泄漏
    returnTransfers = inputBuffers.filter((ab) => ab instanceof ArrayBuffer && ab.byteLength > 0);
    reply = {
      jobId,
      ok: false,
      error: String(err?.message || err),
      returnedBuffers: returnTransfers,
    };
  } finally {
    if (reply && typeof postReplyFn === 'function') {
      postReplyFn(reply, returnTransfers);
    }
  }
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof window === 'undefined') {
  self.onmessage = (event) => {
    handleWorkerJobMessage(event?.data, (reply, transfers) => {
      self.postMessage(reply, transfers);
    });
  };
}
