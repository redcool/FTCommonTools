// WorkerJobSystem.test.mjs — FTCommonTools/worker-job-system 独立单测（Transferable 归还池/try-finally 防泄漏/Ping-Pong 零拷贝/Worker 零 bare specifier）。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  WORKER_MODES,
  createAbortToken,
  createWorkerJobSystem,
  createXpbdZeroCopyChannel,
  createZeroCopyJobChannel,
  handleWorkerJobMessage,
} from './index.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));

test('1. WorkerJobPoolWorker 严守零 bare specifier 与 try/finally 异常归还全部 ArrayBuffer', () => {
  const src = fs.readFileSync(path.join(DIR, 'WorkerJobPoolWorker.js'), 'utf8');
  assert.equal(/from\s+['"][^.\/]/.test(src), false, 'Module Worker 严禁 bare specifier');

  const ab = new ArrayBuffer(64);
  let captured = null;
  handleWorkerJobMessage({ jobId: 9, taskType: 'nonexistent_task', payload: { buffer: ab } }, (reply, transfers) => {
    captured = { reply, transfers };
  });
  assert.equal(captured.reply.ok, false);
  assert.equal(captured.transfers.length, 1);
  assert.strictEqual(captured.transfers[0], ab);
});

test('2. Transferable 池零拷贝复用、AbortToken 取消归还与 ZeroCopyJobChannel 漂移防倒灌', async () => {
  const pool = createWorkerJobSystem({ maxWorkers: 2, forceMainThreadFallback: true });
  assert.equal(pool.getDiagnostics().workerMode, WORKER_MODES.MAIN_FALLBACK);

  const buf1 = pool.bufferPool.acquire(16);
  new Float32Array(buf1).set([2, 4, 6, 8]);
  const res = await pool.enqueue('sum_float32', { buffer: buf1 }, { transferables: [buf1] });
  assert.equal(res.sum, 20);
  pool.bufferPool.release(res.returnedBuffer);
  assert.strictEqual(pool.bufferPool.acquire(16), buf1);

  const token = createAbortToken();
  token.abort('cancel_test');
  const buf2 = pool.bufferPool.acquire(32);
  await assert.rejects(() => pool.enqueue('echo', { buffer: buf2 }, { transferables: [buf2], abortToken: token }), /aborted/);

  const ch = createZeroCopyJobChannel({ workerJobSystem: pool, noCommercialMode: true });
  const sc = await ch.dispatchZeroCopy({ taskType: 'echo', assetUrl: '/shared-assets/a.ktx2', buffers: [] });
  assert.equal(sc.shortCircuited, true);

  const xpbd = createXpbdZeroCopyChannel({ workerJobSystem: pool, maxParticles: 64 });
  xpbd.seedParticles(64, (p) => { for (let i = 0; i < 64; i += 1) { p[i * 4 + 1] = 2.0; p[i * 4 + 3] = 1.0; } });
  const stepRes = await xpbd.step({ dt: 1 / 60, substeps: 2 });
  assert.equal(stepRes.stepped, true);
  assert.equal(stepRes.copiedBytes, 0);

  xpbd.dispose();
  pool.dispose();
});
