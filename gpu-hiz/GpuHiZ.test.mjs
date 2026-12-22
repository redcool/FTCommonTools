// GpuHiZ.test.mjs — FTCommonTools/gpu-hiz 全链路单测（CPU 保守 Hi-Z + Two-Phase + WebGPU WGSL + 4 轮 +0/+0）。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  projectSphereToScreenBounds,
  createHiZOcclusionPyramid,
  createTwoPhaseOcclusionTracker,
  WGSL_HIZ_DEPTH_TO_R32_COMPUTE,
  WGSL_HIZ_DOWNSAMPLE_COMPUTE,
  WGSL_HIZ_CLEAR_COMPUTE,
  createWebGpuHiZPyramid,
} from './index.js';

test('TC-HIZ-01: 保守 2×2 Max-Depth Hi-Z 正确遮挡墙后球体且绝不误剔墙前可见球体', () => {
  const hiZ = createHiZOcclusionPyramid(128, 64, { depthBias: 0.0005 });
  hiZ.stampOccluderRectUv(0.25, 0.75, 0.25, 0.75, 0.3);
  hiZ.buildMipChain();
  const idVp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const proj = projectSphereToScreenBounds({ x: 0, y: 0, z: 0.5 }, 0.05, idVp, true);
  assert.equal(proj.valid, true);
  assert.equal(hiZ.testSphereOccluded({ x: 0, y: 0, z: 0.6 }, 0.05, idVp, true).occluded, true);
  assert.equal(hiZ.testSphereOccluded({ x: 0, y: 0, z: 0.1 }, 0.05, idVp, true).occluded, false);
  const tracker = createTwoPhaseOcclusionTracker();
  tracker.beginPhase1();
  tracker.recordPhase1Occluded('b0', 3, 7);
  tracker.recordPhase2Recovered(1);
  assert.equal(tracker.getStats().netOccludedCount, 0);
});

test('TC-HIZ-02: WebGPU Hi-Z 三件套 WGSL 契约完备且 4 轮创建/销毁显存严格 +0/+0', () => {
  for (const wgsl of [WGSL_HIZ_DEPTH_TO_R32_COMPUTE, WGSL_HIZ_DOWNSAMPLE_COMPUTE, WGSL_HIZ_CLEAR_COMPUTE]) {
    assert.ok(wgsl.includes('@compute') && wgsl.includes('textureStore'));
  }
  let texDelta = 0, bufDelta = 0;
  globalThis.GPUTextureUsage = globalThis.GPUTextureUsage || { TEXTURE_BINDING: 4, STORAGE_BINDING: 8 };
  globalThis.GPUBufferUsage = globalThis.GPUBufferUsage || { UNIFORM: 64, COPY_DST: 8 };
  const mockDevice = {
    createShaderModule: (o) => o,
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createTexture: () => { texDelta += 1; return { createView: () => ({}), destroy: () => { texDelta -= 1; } }; },
    createBuffer: () => { bufDelta += 1; return { destroy: () => { bufDelta -= 1; } }; },
    createBindGroup: (o) => o,
    queue: { writeBuffer: () => {} },
  };
  const mockEnc = {
    beginComputePass: () => ({ setPipeline: () => {}, setBindGroup: () => {}, dispatchWorkgroups: () => {}, end: () => {} }),
  };
  for (let r = 0; r < 4; r += 1) {
    const pyr = createWebGpuHiZPyramid({ device: mockDevice });
    pyr.ensureSize(1280, 800);
    pyr.clearToFar(mockEnc);
    pyr.buildFromDepth(mockEnc, { id: 'depth' }, 1280, 800);
    assert.ok(pyr.getDims().mipCount >= 8);
    pyr.dispose();
  }
  assert.equal(texDelta, 0);
  assert.equal(bufDelta, 0);
});
