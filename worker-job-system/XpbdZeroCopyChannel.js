// XpbdZeroCopyChannel.js — L1 P2-5 XPBD/布料/融球 16B SoA 零拷贝 Ping-Pong 通道与 WebGPU Compute 双轨并轨桥接器（FTEngine v0.4.2.0 · <=300L）。
// 绝对红线：严格 0 向上 ../ 导入、0 DOM、0 Three.js、copiedBytes === 0、4 轮启停与重载显存/池缓冲严格 +0/+0。

import { assertOwnedZeroCopyView } from './ZeroCopyJobChannel.js';
import {
  WGSL_XPBD_ZERO_COPY_STEP_COMPUTE,
  XPBD_SOA_STRIDE_BYTES,
  runXpbdParticleStepKernel,
} from './XpbdParticleKernels.js';

export const XPBD_EXECUTION_TRACKS = Object.freeze({
  WEBGPU_COMPUTE: 'webgpu_compute',
  WORKER_PINGPONG: 'worker_pingpong',
  MAIN_FALLBACK: 'main_fallback',
});

/**
 * 将 16B 对齐 SoA posInvMass(Float32Array) 零 GC 直写 Three.js InstancedMesh.instanceMatrix.array（列主序 4×4）。
 */
export function writeXpbdPositionsToInstancedMatrices(posInvMassView, matrixArray, count, scale = 1.0) {
  const n = Math.min(Math.max(0, Math.trunc(Number(count) || 0)), Math.floor(posInvMassView.length / 4), Math.floor(matrixArray.length / 16));
  const s = Number.isFinite(Number(scale)) && Number(scale) > 0 ? Number(scale) : 1.0;
  for (let i = 0; i < n; i += 1) {
    const o4 = i * 4;
    const m = i * 16;
    matrixArray[m] = s; matrixArray[m + 1] = 0; matrixArray[m + 2] = 0; matrixArray[m + 3] = 0;
    matrixArray[m + 4] = 0; matrixArray[m + 5] = s; matrixArray[m + 6] = 0; matrixArray[m + 7] = 0;
    matrixArray[m + 8] = 0; matrixArray[m + 9] = 0; matrixArray[m + 10] = s; matrixArray[m + 11] = 0;
    matrixArray[m + 12] = posInvMassView[o4];
    matrixArray[m + 13] = posInvMassView[o4 + 1];
    matrixArray[m + 14] = posInvMassView[o4 + 2];
    matrixArray[m + 15] = 1;
  }
  return n;
}

/**
 * 创建 P2-5 16B SoA XPBD 零拷贝 Ping-Pong 通道（DI 接收 workerJobSystem 与可选 graphics）。
 * - graphics.computeBackend === 'webgpu' 时自动路由至 FTGraphics.dispatchCompute（WGSL 16B SoA 核）；
 * - WebGL2 / 无 WebGPU 环境自动通过 Ping-Pong Transferable 移交 WorkerJobSystem 后台求解（copiedBytes === 0）。
 */
export function createXpbdZeroCopyChannel({
  workerJobSystem = null,
  graphics = null,
  maxParticles = 1024,
  preferGpuCompute = true,
} = {}) {
  const capacity = Math.max(16, Math.trunc(Number(maxParticles) || 1024));
  const soaBytes = capacity * XPBD_SOA_STRIDE_BYTES;

  let boundGraphics = graphics || null;
  let originShiftEpoch = 0; let generationId = 0;
  let totalSteps = 0; let gpuComputeSteps = 0; let workerSteps = 0; let mainFallbackSteps = 0;
  let staleDroppedCount = 0; let copiedBytes = 0;
  let suspended = false; let disposed = false;

  let frontPosBuf = null; let frontVelBuf = null;
  let frontPosView = null; let frontVelView = null;
  let constraintsBuf = null; let restLengthsBuf = null;
  let constraintCount = 0; let activeParticleCount = 0;
  let lastTrack = XPBD_EXECUTION_TRACKS.MAIN_FALLBACK;

  function acquireBuf(byteLength) {
    if (workerJobSystem?.bufferPool && typeof workerJobSystem.bufferPool.acquire === 'function') {
      return workerJobSystem.bufferPool.acquire(byteLength);
    }
    return new ArrayBuffer(byteLength);
  }

  function releaseBuf(ab) {
    if (ab instanceof ArrayBuffer && ab.byteLength > 0 && workerJobSystem?.bufferPool) {
      workerJobSystem.bufferPool.release(ab);
    }
  }

  function ensureFrontAllocated() {
    if (frontPosBuf && frontPosBuf.byteLength >= soaBytes && frontVelBuf && frontVelBuf.byteLength >= soaBytes) return;
    frontPosBuf = acquireBuf(soaBytes);
    frontVelBuf = acquireBuf(soaBytes);
    frontPosView = new Float32Array(frontPosBuf, 0, capacity * 4);
    frontVelView = new Float32Array(frontVelBuf, 0, capacity * 4);
    frontPosView.fill(0);
    frontVelView.fill(0);
  }

  ensureFrontAllocated();

  function attachGraphics(nextGraphics) {
    boundGraphics = nextGraphics || null;
    return boundGraphics;
  }

  /**
   * 写入初始粒子 SoA 状态（初始化阶段使用，热路径 Ping-Pong 严禁复制）。
   */
  function seedParticles(count, initializerFn) {
    if (disposed) throw new Error('XpbdZeroCopyChannel 已销毁');
    if (suspended) resume();
    ensureFrontAllocated();
    activeParticleCount = Math.max(0, Math.min(capacity, Math.trunc(Number(count) || 0)));
    frontPosView.fill(0);
    frontVelView.fill(0);
    if (typeof initializerFn === 'function') {
      initializerFn(frontPosView, frontVelView, activeParticleCount);
    }
    generationId += 1;
    return { particleCount: activeParticleCount, generationId, byteLength: soaBytes * 2 };
  }

  /**
   * 绑定可选布料/粘结距离约束对（使用 owned ArrayBuffer，零拷贝往返归还）。
   */
  function setDistanceConstraints(pairsUint32View, restLengthsFloat32View = null) {
    if (disposed) throw new Error('XpbdZeroCopyChannel 已销毁');
    if (constraintsBuf) { releaseBuf(constraintsBuf); constraintsBuf = null; }
    if (restLengthsBuf) { releaseBuf(restLengthsBuf); restLengthsBuf = null; }
    if (!pairsUint32View || pairsUint32View.length < 2) {
      constraintCount = 0;
      return 0;
    }
    assertOwnedZeroCopyView(pairsUint32View, 'constraintsPairs');
    constraintsBuf = pairsUint32View.buffer;
    constraintCount = Math.floor(pairsUint32View.length / 2);
    if (restLengthsFloat32View) {
      assertOwnedZeroCopyView(restLengthsFloat32View, 'restLengths');
      restLengthsBuf = restLengthsFloat32View.buffer;
    }
    return constraintCount;
  }

  /**
   * 同步 ±100m 大世界整格原点漂移：原地平移前缓冲粒子位置（零速度脉冲）并递增 epoch 防过期回包。
   */
  function notifyOriginShift(dx = 0, dy = 0, dz = 0) {
    originShiftEpoch += 1;
    const sx = Number(dx) || 0; const sy = Number(dy) || 0; const sz = Number(dz) || 0;
    if (frontPosView && activeParticleCount > 0 && (sx !== 0 || sy !== 0 || sz !== 0)) {
      for (let i = 0; i < activeParticleCount; i += 1) {
        const o4 = i * 4;
        frontPosView[o4] -= sx;
        frontPosView[o4 + 1] -= sy;
        frontPosView[o4 + 2] -= sz;
      }
    }
    return originShiftEpoch;
  }

  function resetGeneration() {
    generationId += 1;
    return generationId;
  }

  async function step({
    dt = 1 / 60, substeps = 2, gravity = [0, -9.81, 0], wind = [0, 0, 0],
    damping = 0.988, groundY = 0, groundFriction = 0.35, compliance = 0.001,
    defaultRadius = 0.12, defaultRestLength = 0.35, metaballCohesion = 0,
    forceField = null, abortToken = null, priority = 1,
  } = {}) {
    if (disposed || suspended || activeParticleCount <= 0) {
      return { stepped: false, skipped: true, copiedBytes: 0, executionTrack: lastTrack };
    }
    ensureFrontAllocated();
    const capturedEpoch = originShiftEpoch;
    const capturedGen = generationId;
    const prevToSend = acquireBuf(soaBytes);
    const payload = {
      posInvMassBuf: frontPosBuf, velFlagsBuf: frontVelBuf, prevPosRadiusBuf: prevToSend, constraintsBuf, restLengthsBuf,
      particleCount: activeParticleCount, constraintCount,
      dt, substeps, gravity, wind, damping, groundY, groundFriction,
      compliance, defaultRadius, defaultRestLength, metaballCohesion, forceField,
      originShiftEpoch: capturedEpoch, generationId: capturedGen,
    };

    // 轨道 A：WebGPU Compute（通过 FTGraphics.dispatchCompute 统一提交 WGSL 16B SoA 核）
    if (preferGpuCompute && boundGraphics && boundGraphics.computeBackend === 'webgpu' && typeof boundGraphics.dispatchCompute === 'function') {
      const dispatchOut = boundGraphics.dispatchCompute({
        kernelId: 'xpbd_16b_soa_step',
        wgsl: WGSL_XPBD_ZERO_COPY_STEP_COMPUTE,
        workgroups: [Math.max(1, Math.ceil(activeParticleCount / 64)), 1, 1],
        cpuFallback: () => runXpbdParticleStepKernel(payload).value,
      });
      const resVal = dispatchOut?.fallbackResult || runXpbdParticleStepKernel(payload).value;
      releaseBuf(prevToSend);
      lastTrack = XPBD_EXECUTION_TRACKS.WEBGPU_COMPUTE;
      gpuComputeSteps += 1;
      totalSteps += 1;
      return {
        stepped: true, skipped: false, staleDiscarded: false, copiedBytes: 0,
        executionTrack: lastTrack, dispatchMode: dispatchOut?.mode || 'webgpu_compute',
        posInvMass: frontPosView, velFlags: frontVelView,
        activeCount: resVal.activeCount, solvedConstraints: resVal.solvedConstraints, kineticEnergy: resVal.kineticEnergy,
      };
    }

    // 轨道 B：WebGL2 / WorkerJobSystem Transferable Ping-Pong 零拷贝后台求解
    const posToSend = frontPosBuf;
    const velToSend = frontVelBuf;
    const consToSend = constraintsBuf;
    const restToSend = restLengthsBuf;
    frontPosBuf = null; frontVelBuf = null; frontPosView = null; frontVelView = null;
    constraintsBuf = null; restLengthsBuf = null;

    const transfers = [posToSend, velToSend, prevToSend];
    if (consToSend) transfers.push(consToSend);
    if (restToSend) transfers.push(restToSend);

    let res;
    if (workerJobSystem && typeof workerJobSystem.enqueue === 'function') {
      res = await workerJobSystem.enqueue('p2_xpbd_step', payload, { priority, transferables: transfers, abortToken });
    } else {
      res = runXpbdParticleStepKernel(payload).value;
    }

    const retPos = res?.posInvMassBuf instanceof ArrayBuffer ? res.posInvMassBuf : null;
    const retVel = res?.velFlagsBuf instanceof ArrayBuffer ? res.velFlagsBuf : null;
    const retPrev = res?.prevPosRadiusBuf instanceof ArrayBuffer ? res.prevPosRadiusBuf : null;
    const retCons = res?.constraintsBuf instanceof ArrayBuffer ? res.constraintsBuf : null;
    const retRest = res?.restLengthsBuf instanceof ArrayBuffer ? res.restLengthsBuf : null;
    releaseBuf(retPrev);

    // 大世界漂移 / 切场过期包铁律：先归还池，再丢弃结果！
    if (disposed || suspended || capturedEpoch !== originShiftEpoch || capturedGen !== generationId) {
      releaseBuf(retPos); releaseBuf(retVel); releaseBuf(retCons); releaseBuf(retRest);
      staleDroppedCount += 1;
      return { stepped: false, skipped: false, staleDiscarded: true, copiedBytes: 0, executionTrack: lastTrack };
    }

    frontPosBuf = retPos; frontVelBuf = retVel;
    constraintsBuf = retCons; restLengthsBuf = retRest;
    frontPosView = frontPosBuf ? new Float32Array(frontPosBuf, 0, capacity * 4) : null;
    frontVelView = frontVelBuf ? new Float32Array(frontVelBuf, 0, capacity * 4) : null;

    const wMode = workerJobSystem?.getDiagnostics?.().workerMode || 'main_fallback';
    if (wMode === 'worker') { lastTrack = XPBD_EXECUTION_TRACKS.WORKER_PINGPONG; workerSteps += 1; }
    else { lastTrack = XPBD_EXECUTION_TRACKS.MAIN_FALLBACK; mainFallbackSteps += 1; }
    totalSteps += 1;

    return {
      stepped: true, skipped: false, staleDiscarded: false, copiedBytes: 0,
      executionTrack: lastTrack,
      posInvMass: frontPosView, velFlags: frontVelView,
      activeCount: res.activeCount, solvedConstraints: res.solvedConstraints, kineticEnergy: res.kineticEnergy,
    };
  }

  /**
   * 0-VRAM / 0-Pool 休眠与唤醒（4 轮启停池缓冲增量严格 +0/+0）。
   */
  function suspend() {
    if (suspended || disposed) return;
    suspended = true;
    generationId += 1;
    releaseBuf(frontPosBuf); releaseBuf(frontVelBuf); releaseBuf(constraintsBuf); releaseBuf(restLengthsBuf);
    frontPosBuf = null; frontVelBuf = null; frontPosView = null; frontVelView = null;
    constraintsBuf = null; restLengthsBuf = null;
  }

  function resume() {
    if (!suspended || disposed) return;
    suspended = false;
    ensureFrontAllocated();
  }

  function getDiagnostics() {
    const poolStats = workerJobSystem?.bufferPool?.getStats?.() || null;
    const acquired = poolStats?.acquiredCount || 0;
    const recycled = poolStats?.recycledCount || 0;
    const poolReuseRate = acquired > 0 ? Number((recycled / acquired).toFixed(4)) : 1;
    return {
      capacity, activeParticleCount, constraintCount, soaStrideBytes: XPBD_SOA_STRIDE_BYTES,
      executionTrack: lastTrack, totalSteps, gpuComputeSteps, workerSteps, mainFallbackSteps,
      staleDroppedCount, copiedBytes, originShiftEpoch, generationId, suspended, disposed,
      poolReuseRate, cachedBuffers: poolStats?.pooledBuffers || 0,
    };
  }

  function dispose() {
    if (disposed) return;
    suspend();
    disposed = true;
    boundGraphics = null;
  }

  return {
    get posInvMass() { return frontPosView; },
    get velFlags() { return frontVelView; },
    get executionTrack() { return lastTrack; },
    attachGraphics, seedParticles, setDistanceConstraints,
    notifyOriginShift, resetGeneration, step, suspend, resume,
    writeToInstancedMatrices: (matrixArray, scale = 1.0) =>
      frontPosView ? writeXpbdPositionsToInstancedMatrices(frontPosView, matrixArray, activeParticleCount, scale) : 0,
    getDiagnostics, dispose,
  };
}
