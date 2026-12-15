// ComputeShader.test.mjs — FTCommonTools/compute-shader 独立回归单测（0 派发拦截/诚实降级/单 Pass 合批/Ping-Pong/ShaderLib 拼装）。

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  COMPUTE_FALLBACK_REASONS,
  CS_LIB_WGSL,
  GLSL300_COMMON_LIB,
  composeShaderSource,
  computeDispatchDimensions,
  createComputeKernelRegistry,
  createPingPongStorageBuffer,
  dispatchComputeOrFallback,
  evaluateIgnNoiseCpu,
  evaluateLumaRec709Cpu,
} from './index.js';

test('1. computeDispatchDimensions 防 0 派发与 out 槽零 GC 复用', () => {
  const slot = { skipped: false, x: 0, y: 0, z: 0, totalWorkgroups: 0 };
  const zero = computeDispatchDimensions(0, 1, 1, 64, slot);
  assert.strictEqual(zero, slot);
  assert.equal(zero.skipped, true);
  assert.equal(zero.totalWorkgroups, 0);

  const valid = computeDispatchDimensions(130, 17, 1, [64, 8, 1], slot);
  assert.equal(valid.skipped, false);
  assert.equal(valid.x, 3);
  assert.equal(valid.y, 3);
  assert.equal(valid.z, 1);
  assert.equal(valid.totalWorkgroups, 9);
});

test('2. dispatchComputeOrFallback 无 gpuDevice 诚实降级与真实 WebGPU 单 Pass 多 @group 合批', () => {
  const noDevReg = createComputeKernelRegistry(null, { backend: 'webgpu' });
  assert.equal(noDevReg.isWebGpuActive, false);
  let fallbackRan = false;
  const rFallback = dispatchComputeOrFallback(noDevReg, {
    kernelId: 'k_test',
    dispatchCount: 128,
    cpuFallback: (dims) => { fallbackRan = true; return dims.x; },
  });
  assert.equal(fallbackRan, true);
  assert.equal(rFallback.mode, 'cpu_fallback');
  assert.equal(rFallback.fallbackReason, COMPUTE_FALLBACK_REASONS.MISSING_GPU_DEVICE);
  assert.equal(rFallback.fallbackResult, 2);

  // 真实 mock GPUDevice + 单 Pass 合批 + 多 @group
  let passOpened = 0, passEnded = 0, dispatches = 0;
  const boundIndices = [];
  const mockDevice = {
    createShaderModule: ({ code }) => ({ code }),
    createComputePipeline: ({ compute }) => ({ compute, getBindGroupLayout: (i) => ({ layoutIdx: i }) }),
    createBindGroup: ({ label, layout }) => ({ label, layout }),
  };
  const mockEncoder = {
    beginComputePass: () => {
      passOpened += 1;
      return {
        setPipeline: () => {},
        setBindGroup: (idx) => boundIndices.push(idx),
        dispatchWorkgroups: () => { dispatches += 1; },
        end: () => { passEnded += 1; },
      };
    },
  };
  const reg = createComputeKernelRegistry(mockDevice, { backend: 'webgpu' });
  assert.equal(reg.isWebGpuActive, true);
  reg.beginComputeBatch(mockEncoder);
  const resA = dispatchComputeOrFallback(reg, {
    kernelId: 'k_batch',
    wgsl: '@compute @workgroup_size(64) fn main() {}',
    dispatchCount: 64,
    bindGroups: [
      { index: 0, bindGroupKey: 'g0', entries: [] },
      { index: 1, bindGroupKey: 'g1', entries: [] },
    ],
  });
  const resB = dispatchComputeOrFallback(reg, {
    kernelId: 'k_batch',
    wgsl: '@compute @workgroup_size(64) fn main() {}',
    dispatchCount: 128,
  });
  reg.endComputeBatch();

  assert.equal(resA.mode, 'webgpu');
  assert.equal(resA.batched, true);
  assert.equal(resB.batched, true);
  assert.equal(passOpened, 1);
  assert.equal(passEnded, 1);
  assert.equal(dispatches, 2);
  assert.deepEqual(boundIndices, [0, 1]);
  assert.equal(reg.getStats().compiledCount, 1);
  reg.dispose();
});

test('3. PingPongStorageBuffer 16B 对齐交换释放与 ShaderLib 去重拼装及 CPU 参考算子', () => {
  const pp = createPingPongStorageBuffer(null, 50, 'test_pp');
  assert.equal(pp.byteLengthPerBuffer, 64);
  const a = pp.getReadBuffer();
  const b = pp.getWriteBuffer();
  assert.notStrictEqual(a, b);
  pp.swap();
  assert.strictEqual(pp.getReadBuffer(), b);
  assert.equal(pp.getVramBytes(), 128);
  pp.dispose();
  assert.equal(pp.getVramBytes(), 0);

  const wgsl = composeShaderSource({
    target: 'wgsl',
    modules: ['culling', 'thread', 'culling', 'noise'],
    body: '@compute @workgroup_size(64) fn main() {}',
  });
  assert.ok(wgsl.includes('// [FTShaderLib: thread]'));
  assert.ok(wgsl.includes('// [FTShaderLib: culling]'));
  assert.equal(wgsl.indexOf('// [FTShaderLib: thread]') < wgsl.indexOf('// [FTShaderLib: culling]'), true);
  assert.equal(Object.keys(CS_LIB_WGSL).length, 5);
  assert.equal(Object.keys(GLSL300_COMMON_LIB).length, 3);

  const ign = evaluateIgnNoiseCpu(12, 34);
  assert.ok(ign >= 0 && ign < 1);
  assert.ok(Math.abs(evaluateLumaRec709Cpu(1, 1, 1) - 1) < 1e-6);
});
