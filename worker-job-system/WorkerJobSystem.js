// WorkerJobSystem.js — FTCommonTools/worker-job-system 中层多线程纯 Transferable 作业池调度器（单一真源 <= 400L）。
// 绝对红线：
//   1. 严格仅依赖标准 Transferable ArrayBuffer 归还池（单块 <=4 MiB、总池 <=32 MiB），零 SAB / COOP / COEP 依赖；
//   2. 移动端默认惰性拉起 Worker 且线程上限 <= 2 核防发热降频；
//   3. 成功/抛错/取消三种路径 100% 归还全部 ArrayBuffer 至归还池，Node/file:// 自动回退主线程分片且与 Worker 逐字节一致。

import { runBuiltinTask } from './WorkerJobPoolWorker.js';

export const WORKER_MODES = Object.freeze({ WORKER: 'worker', MAIN_FALLBACK: 'main_fallback' });
export const WORKER_JOB_PRIORITIES = Object.freeze({ CRITICAL: 0, HIGH: 1, NORMAL: 2, LOW: 3 });
export const TRANSFERABLE_POOL_MAX_SINGLE_BYTES = 4 * 1024 * 1024;
export const TRANSFERABLE_POOL_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

export function createAbortToken() {
  let aborted = false;
  let reason = null;
  const listeners = new Set();
  return {
    get aborted() { return aborted; },
    get reason() { return reason; },
    abort(abortReason = 'aborted') {
      if (aborted) return false;
      aborted = true;
      reason = String(abortReason || 'aborted');
      for (const fn of listeners) {
        try { fn(reason); } catch (cbErr) { console.warn('[WorkerJobSystem] abort listener error:', cbErr?.message || cbErr); }
      }
      listeners.clear();
      return true;
    },
    onAbort(fn) {
      if (typeof fn !== 'function') return () => {};
      if (aborted) { fn(reason); return () => {}; }
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

export function createTransferableBufferPool({
  maxBuffersPerBucket = 16,
  maxSingleBufferBytes = TRANSFERABLE_POOL_MAX_SINGLE_BYTES,
  maxTotalPoolBytes = TRANSFERABLE_POOL_MAX_TOTAL_BYTES,
} = {}) {
  const buckets = new Map();
  const singleCap = Math.max(1024, Math.trunc(Number(maxSingleBufferBytes) || TRANSFERABLE_POOL_MAX_SINGLE_BYTES));
  const totalCap = Math.max(singleCap, Math.trunc(Number(maxTotalPoolBytes) || TRANSFERABLE_POOL_MAX_TOTAL_BYTES));
  let acquiredCount = 0; let recycledCount = 0; let allocatedCount = 0;
  let pooledBytes = 0; let oversizedRejectedCount = 0; let totalCapRejectedCount = 0;

  function acquire(byteLength) {
    const size = Math.max(16, Math.ceil(Number(byteLength) || 16));
    acquiredCount += 1;
    const list = buckets.get(size);
    if (list && list.length > 0) {
      recycledCount += 1;
      pooledBytes = Math.max(0, pooledBytes - size);
      return list.pop();
    }
    allocatedCount += 1;
    return new ArrayBuffer(size);
  }

  function release(buffer) {
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0) return false;
    const size = buffer.byteLength;
    if (size > singleCap) { oversizedRejectedCount += 1; return false; }
    if (pooledBytes + size > totalCap) { totalCapRejectedCount += 1; return false; }
    let list = buckets.get(size);
    if (!list) { list = []; buckets.set(size, list); }
    if (list.length >= maxBuffersPerBucket) return false;
    list.push(buffer);
    pooledBytes += size;
    return true;
  }

  function clear() { buckets.clear(); pooledBytes = 0; }

  function getStats() {
    let pooledBuffers = 0;
    for (const list of buckets.values()) pooledBuffers += list.length;
    return {
      acquiredCount, recycledCount, allocatedCount, pooledBuffers, pooledBytes,
      oversizedRejectedCount, totalCapRejectedCount, maxSingleBufferBytes: singleCap, maxTotalPoolBytes: totalCap,
    };
  }

  return { acquire, release, clear, getStats };
}

function detectMobileRuntime(isMobileOption) {
  if (typeof isMobileOption === 'boolean') return isMobileOption;
  const ua = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
  return /Mobi|Android|iPhone|iPad|iPod/i.test(ua);
}

export function createWorkerJobSystem({
  maxWorkers = null,
  forceMainThreadFallback = false,
  workerUrl = null,
  mainThreadSliceBudgetMs = 2.0,
  isMobile = undefined,
  lazyStart = undefined,
  maxSingleBufferBytes = TRANSFERABLE_POOL_MAX_SINGLE_BYTES,
  maxTotalPoolBytes = TRANSFERABLE_POOL_MAX_TOTAL_BYTES,
} = {}) {
  const mobile = detectMobileRuntime(isMobile);
  const hwConcurrency = typeof navigator !== 'undefined' && Number.isFinite(Number(navigator.hardwareConcurrency))
    ? Number(navigator.hardwareConcurrency) : 2;
  const desiredCount = maxWorkers !== null && maxWorkers !== undefined
    ? Math.max(1, Math.min(mobile ? 2 : 8, Math.trunc(Number(maxWorkers) || 1)))
    : Math.max(1, Math.min(mobile ? 2 : 4, hwConcurrency - 1));
  const useLazyStart = lazyStart !== undefined ? Boolean(lazyStart) : mobile;

  const bufferPool = createTransferableBufferPool({ maxSingleBufferBytes, maxTotalPoolBytes });
  const customHandlers = new Map();
  const queue = [];
  const slots = [];

  let workerMode = WORKER_MODES.MAIN_FALLBACK;
  let fallbackReason = 'main_fallback_requested';
  let workersInitialized = false;
  let nextJobId = 1;
  let completedJobs = 0; let canceledJobs = 0; let failedJobs = 0;
  let disposed = false;

  const canTryBrowserWorker =
    !forceMainThreadFallback &&
    typeof Worker === 'function' &&
    typeof window !== 'undefined' &&
    typeof location !== 'undefined' &&
    location.protocol !== 'file:';

  function initWorkersNow() {
    if (workersInitialized || disposed) return;
    workersInitialized = true;
    if (!canTryBrowserWorker) {
      if (!forceMainThreadFallback) fallbackReason = typeof Worker !== 'function' ? 'no_web_worker_api' : 'restricted_origin_or_node';
      return;
    }
    try {
      const scriptUrl = workerUrl || new URL('./WorkerJobPoolWorker.js', import.meta.url);
      for (let i = 0; i < desiredCount; i += 1) {
        const w = new Worker(scriptUrl, { type: 'module' });
        const slot = { worker: w, busy: false, activeJob: null };
        w.onmessage = (ev) => handleWorkerMessage(slot, ev.data);
        w.onerror = (err) => handleWorkerError(slot, err);
        slots.push(slot);
      }
      workerMode = WORKER_MODES.WORKER;
      fallbackReason = null;
    } catch (err) {
      for (const s of slots) {
        try { s.worker.terminate(); } catch (termErr) { console.warn('[WorkerJobSystem] worker rollback terminate error:', termErr?.message || termErr); }
      }
      slots.length = 0;
      workerMode = WORKER_MODES.MAIN_FALLBACK;
      fallbackReason = String(err?.message || 'worker_init_failed');
    }
  }

  if (canTryBrowserWorker && !useLazyStart) initWorkersNow();
  else if (!canTryBrowserWorker && !forceMainThreadFallback) {
    fallbackReason = typeof Worker !== 'function' ? 'no_web_worker_api' : 'restricted_origin_or_node';
  } else if (canTryBrowserWorker && useLazyStart) {
    workerMode = WORKER_MODES.WORKER;
    fallbackReason = null;
  }

  function registerMainFallbackHandler(taskType, handlerFn) {
    if (typeof handlerFn !== 'function') throw new Error('handlerFn 必须为函数');
    customHandlers.set(String(taskType), handlerFn);
  }

  function returnTransferablesToPool(transferables, value = null) {
    const seen = new Set();
    const put = (ab) => {
      if (ab instanceof ArrayBuffer && ab.byteLength > 0 && !seen.has(ab)) {
        seen.add(ab);
        bufferPool.release(ab);
      }
    };
    if (Array.isArray(transferables)) {
      for (let i = 0; i < transferables.length; i += 1) put(transferables[i]);
    }
    if (value && typeof value === 'object') {
      put(value.returnedBuffer); put(value.decodedBuffer); put(value.returnedRawBuffer);
      put(value.packedLevelsBuf); put(value.flowOutBuf); put(value.returnedCostBuf);
      put(value.bvhNodesBuf); put(value.primOrderBuf); put(value.returnedBoundsBuf);
      put(value.heightOutBuf); put(value.splatOutBuf); put(value.noiseOutBuf);
      put(value.visibilityOutBuf); put(value.returnedDepthBuf);
      put(value.posInvMassBuf); put(value.velFlagsBuf); put(value.prevPosRadiusBuf);
      put(value.constraintsBuf); put(value.restLengthsBuf);
    }
  }

  function createAbortError(reason) {
    const err = new Error(`WorkerJob aborted: ${reason || 'aborted'}`);
    err.name = 'AbortError';
    err.aborted = true;
    return err;
  }

  function handleWorkerMessage(slot, msg) {
    const job = slot.activeJob;
    slot.busy = false;
    slot.activeJob = null;
    if (job) {
      if (job.abortToken?.aborted) {
        canceledJobs += 1;
        returnTransferablesToPool(msg?.returnedBuffers, msg?.value);
        job.reject(createAbortError(job.abortToken.reason));
      } else if (msg?.ok) {
        completedJobs += 1;
        job.resolve(msg.value);
      } else {
        failedJobs += 1;
        returnTransferablesToPool(msg?.returnedBuffers, msg?.value);
        job.reject(new Error(msg?.error || 'worker_job_failed'));
      }
    }
    pumpQueue();
  }

  function handleWorkerError(slot, err) {
    const job = slot.activeJob;
    slot.busy = false;
    slot.activeJob = null;
    if (job) {
      failedJobs += 1;
      job.reject(new Error(err?.message || 'worker_runtime_error'));
    }
    pumpQueue();
  }

  let fallbackDrainScheduled = false;
  function scheduleFallbackDrain() {
    if (fallbackDrainScheduled || disposed || queue.length === 0) return;
    fallbackDrainScheduled = true;
    const runner = () => {
      fallbackDrainScheduled = false;
      drainMainThreadSlice(mainThreadSliceBudgetMs);
      if (queue.length > 0 && !disposed) scheduleFallbackDrain();
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(runner);
    else Promise.resolve().then(runner);
  }

  function drainMainThreadSlice(budgetMs = mainThreadSliceBudgetMs) {
    if (disposed) return 0;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let executed = 0;
    while (queue.length > 0) {
      const job = queue.shift();
      if (job.abortToken?.aborted) {
        canceledJobs += 1;
        returnTransferablesToPool(job.transferables);
        job.reject(createAbortError(job.abortToken.reason));
        continue;
      }
      try {
        const customFn = customHandlers.get(job.taskType);
        const result = customFn ? customFn(job.payload, job.abortToken) : runBuiltinTask(job.taskType, job.payload).value;
        if (job.abortToken?.aborted) {
          canceledJobs += 1;
          returnTransferablesToPool(job.transferables, result);
          job.reject(createAbortError(job.abortToken.reason));
        } else {
          completedJobs += 1;
          job.resolve(result);
        }
      } catch (err) {
        failedJobs += 1;
        returnTransferablesToPool(job.transferables);
        job.reject(err);
      }
      executed += 1;
      if (((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) >= budgetMs) break;
    }
    return executed;
  }

  function pumpQueue() {
    if (disposed || queue.length === 0) return;
    if (canTryBrowserWorker && !workersInitialized && !customHandlers.has(queue[0].taskType)) initWorkersNow();
    if (workerMode === WORKER_MODES.WORKER && slots.length > 0) {
      for (let i = 0; i < slots.length && queue.length > 0; i += 1) {
        const slot = slots[i];
        if (slot.busy) continue;
        if (customHandlers.has(queue[0].taskType)) { scheduleFallbackDrain(); continue; }
        const job = queue.shift();
        if (job.abortToken?.aborted) {
          canceledJobs += 1;
          returnTransferablesToPool(job.transferables);
          job.reject(createAbortError(job.abortToken.reason));
          i -= 1;
          continue;
        }
        slot.busy = true;
        slot.activeJob = job;
        slot.worker.postMessage({ jobId: job.id, taskType: job.taskType, payload: job.payload }, job.transferables);
      }
    } else {
      scheduleFallbackDrain();
    }
  }

  function enqueue(taskType, payload = null, { priority = WORKER_JOB_PRIORITIES.NORMAL, transferables = [], abortToken = null } = {}) {
    if (disposed) return Promise.reject(new Error('WorkerJobSystem 已销毁'));
    const cleanTransferables = Array.isArray(transferables)
      ? transferables.filter((b) => b instanceof ArrayBuffer && b.byteLength > 0)
      : [];
    if (abortToken?.aborted) {
      canceledJobs += 1;
      returnTransferablesToPool(cleanTransferables);
      return Promise.reject(createAbortError(abortToken.reason));
    }

    return new Promise((resolve, reject) => {
      const job = {
        id: nextJobId++,
        taskType: String(taskType || 'echo'),
        payload,
        transferables: cleanTransferables,
        priority: Number.isFinite(Number(priority)) ? Number(priority) : WORKER_JOB_PRIORITIES.NORMAL,
        abortToken, resolve, reject, enqueuedAt: Date.now(),
      };
      queue.push(job);
      queue.sort((a, b) => (a.priority - b.priority) || (a.id - b.id));
      if (abortToken && typeof abortToken.onAbort === 'function') {
        abortToken.onAbort((reason) => {
          const idx = queue.indexOf(job);
          if (idx >= 0) {
            queue.splice(idx, 1);
            canceledJobs += 1;
            returnTransferablesToPool(job.transferables);
            job.reject(createAbortError(reason));
          }
        });
      }
      pumpQueue();
    });
  }

  function getDiagnostics() {
    let busyWorkers = 0;
    for (let i = 0; i < slots.length; i += 1) if (slots[i].busy) busyWorkers += 1;
    return {
      workerMode, fallbackReason, usesSharedArrayBuffer: false, isMobile: mobile,
      lazyStart: useLazyStart, workersInitialized, maxWorkers: desiredCount,
      workerCount: slots.length, busyWorkers, queuedJobs: queue.length,
      completedJobs, canceledJobs, failedJobs, bufferPool: bufferPool.getStats(), disposed,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    while (queue.length > 0) {
      const job = queue.shift();
      canceledJobs += 1;
      returnTransferablesToPool(job.transferables);
      job.reject(createAbortError('disposed'));
    }
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      try { slot.worker.terminate(); } catch (termErr) { console.warn('[WorkerJobSystem] worker dispose terminate error:', termErr?.message || termErr); }
      if (slot.activeJob) { canceledJobs += 1; slot.activeJob.reject(createAbortError('disposed')); }
    }
    slots.length = 0;
    customHandlers.clear();
    bufferPool.clear();
  }

  return { bufferPool, registerMainFallbackHandler, enqueue, drainMainThreadSlice, getDiagnostics, dispose };
}
