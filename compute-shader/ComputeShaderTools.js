// ComputeShaderTools.js — FTCommonTools/compute-shader WebGPU Compute 统一门面与 WebGL2/CPU 诚实降级工具（<= 380L，中层单一真源）。
// 职责：
//   1. 按 kernelId + definesHash 缓存 GPUShaderModule / GPUComputePipeline 与多 @group BindGroup 复用；
//   2. 严格诚实降级：无真实 gpuDevice 或无 commandEncoder/computePass 时绝不假报 mode:'webgpu'，透明执行 cpuFallback；
//   3. 支持单 GPUComputePassEncoder 合批（beginComputeBatch / endComputeBatch 或外部 computePass 复用）与热路径 0 GC。

import {
  DEFAULT_MAX_COMPUTE_WORKGROUPS_PER_DIM,
  COMPUTE_FALLBACK_REASONS,
  computeDispatchDimensions,
  createPingPongStorageBuffer,
} from './ComputeDispatchMathAndBuffers.js';

export {
  DEFAULT_MAX_COMPUTE_WORKGROUPS_PER_DIM,
  COMPUTE_FALLBACK_REASONS,
  computeDispatchDimensions,
  createPingPongStorageBuffer,
};

function isUsableGpuDevice(dev) {
  return Boolean(
    dev &&
      typeof dev.createShaderModule === 'function' &&
      typeof dev.createComputePipeline === 'function'
  );
}

/**
 * 创建 WebGPU Compute 管线与多 @group BindGroup 复用缓存注册表。
 */
export function createComputeKernelRegistry(gpuDeviceOrNull = null, options = {}) {
  const labelPrefix = String(options.labelPrefix || 'ft_compute');
  let gpuDevice = gpuDeviceOrNull || null;
  let activeBackend =
    options.backend === 'webgpu' || (options.backend !== 'webgl2' && isUsableGpuDevice(gpuDevice))
      ? 'webgpu'
      : 'webgl2';

  const moduleCache = new Map();
  const pipelineCache = new Map();
  const bindGroupCache = new Map();
  const scratchDims = { skipped: false, x: 0, y: 0, z: 0, totalWorkgroups: 0 };

  let activeBatchPass = null;
  let batchOpenCount = 0;
  let compiledCount = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  let dispatchCount = 0;
  let skippedZeroDispatches = 0;
  let fallbackCount = 0;
  let totalComputeMs = 0;
  let disposed = false;

  function isWebGpuReady() {
    if (disposed || activeBackend !== 'webgpu') return false;
    return isUsableGpuDevice(gpuDevice);
  }

  function endComputeBatch() {
    if (!activeBatchPass) return false;
    const pass = activeBatchPass;
    activeBatchPass = null;
    if (typeof pass.end === 'function') pass.end();
    return true;
  }

  function beginComputeBatch(commandEncoder, batchLabel = `${labelPrefix}_batch`) {
    if (!isWebGpuReady()) return null;
    if (!commandEncoder || typeof commandEncoder.beginComputePass !== 'function') return null;
    if (activeBatchPass) return activeBatchPass;
    activeBatchPass = commandEncoder.beginComputePass({ label: String(batchLabel || `${labelPrefix}_batch`) });
    batchOpenCount += 1;
    return activeBatchPass;
  }

  function setBackend(nextBackend, nextDevice = undefined) {
    if (activeBatchPass) endComputeBatch();
    if (nextDevice !== undefined) {
      if (nextDevice !== gpuDevice) {
        moduleCache.clear();
        pipelineCache.clear();
        bindGroupCache.clear();
      }
      gpuDevice = nextDevice || null;
    }
    activeBackend = nextBackend === 'webgpu' ? 'webgpu' : 'webgl2';
    return activeBackend;
  }

  function makePipelineKey(kernelId, entryPoint, definesHash) {
    return `${String(kernelId)}::${String(entryPoint || 'main')}::${String(definesHash || '')}`;
  }

  function getOrCreatePipeline({ kernelId, wgsl, entryPoint = 'main', definesHash = '', layout = 'auto' }) {
    if (!isUsableGpuDevice(gpuDevice)) return null;
    const key = makePipelineKey(kernelId, entryPoint, definesHash);
    const cached = pipelineCache.get(key);
    if (cached) {
      cacheHits += 1;
      return cached;
    }
    cacheMisses += 1;
    compiledCount += 1;

    let shaderModule = moduleCache.get(wgsl);
    if (!shaderModule) {
      shaderModule = gpuDevice.createShaderModule({
        label: `${labelPrefix}_mod_${kernelId}`,
        code: String(wgsl || ''),
      });
      moduleCache.set(wgsl, shaderModule);
    }
    const pipeline = gpuDevice.createComputePipeline({
      label: `${labelPrefix}_pipe_${kernelId}`,
      layout,
      compute: { module: shaderModule, entryPoint },
    });

    pipelineCache.set(key, pipeline);
    return pipeline;
  }

  function getOrCreateBindGroup(bindGroupKey, pipeline, entries, groupIndex = 0) {
    if (!bindGroupKey) return null;
    const cached = bindGroupCache.get(bindGroupKey);
    if (cached) return cached;
    if (gpuDevice && typeof gpuDevice.createBindGroup === 'function' && Array.isArray(entries)) {
      const layout =
        pipeline && typeof pipeline.getBindGroupLayout === 'function'
          ? pipeline.getBindGroupLayout(groupIndex)
          : undefined;
      const bg = gpuDevice.createBindGroup({
        label: `${labelPrefix}_bg_${bindGroupKey}`,
        layout,
        entries,
      });
      bindGroupCache.set(bindGroupKey, bg);
      return bg;
    }
    return null;
  }

  function invalidateBindGroup(bindGroupKey) {
    if (bindGroupKey === undefined) bindGroupCache.clear();
    else bindGroupCache.delete(bindGroupKey);
  }

  function recordDispatchStats({ skipped = false, fallback = false, durationMs = 0 }) {
    if (skipped) {
      skippedZeroDispatches += 1;
      return;
    }
    if (fallback) fallbackCount += 1;
    else dispatchCount += 1;
    totalComputeMs += Math.max(0, Number(durationMs) || 0);
  }

  function getStats() {
    return {
      backend: activeBackend,
      hasNativeGpuDevice: isUsableGpuDevice(gpuDevice),
      isWebGpuActive: isWebGpuReady(),
      isBatchActive: Boolean(activeBatchPass),
      batchOpenCount,
      compiledCount,
      cachedPipelineCount: pipelineCache.size,
      cachedBindGroupCount: bindGroupCache.size,
      cacheHits,
      cacheMisses,
      dispatchCount,
      skippedZeroDispatches,
      fallbackCount,
      totalComputeMs: Number(totalComputeMs.toFixed(4)),
      disposed,
    };
  }

  function dispose() {
    if (disposed) return;
    if (activeBatchPass) endComputeBatch();
    disposed = true;
    moduleCache.clear();
    pipelineCache.clear();
    bindGroupCache.clear();
    gpuDevice = null;
  }

  return {
    get isWebGpuActive() { return isWebGpuReady(); },
    get backend() { return activeBackend; },
    scratchDims,
    beginComputeBatch,
    endComputeBatch,
    getActiveComputePass: () => activeBatchPass,
    setBackend,
    getOrCreatePipeline,
    getOrCreateBindGroup,
    invalidateBindGroup,
    recordDispatchStats,
    getStats,
    dispose,
  };
}

function bindGroupsToComputePass(pass, registry, pipeline, descriptor) {
  if (typeof pass.setBindGroup !== 'function') return;

  const groups = descriptor.bindGroups;
  if (Array.isArray(groups) && groups.length > 0) {
    for (let i = 0; i < groups.length; i += 1) {
      const item = groups[i];
      if (!item) continue;
      const isDescObj =
        typeof item === 'object' &&
        ('group' in item || 'bindGroup' in item || 'bindGroupKey' in item || 'key' in item || 'entries' in item);
      if (isDescObj) {
        const groupIndex = Number.isInteger(item.index) ? item.index : i;
        const bg =
          item.group ||
          item.bindGroup ||
          (item.bindGroupKey || item.key
            ? registry.getOrCreateBindGroup(
                item.bindGroupKey || item.key,
                pipeline,
                item.entries || item.bindGroupEntries,
                groupIndex
              )
            : null);
        if (bg) pass.setBindGroup(groupIndex, bg);
      } else {
        pass.setBindGroup(i, item);
      }
    }
    return;
  }

  const groupIndex = Number.isInteger(descriptor.bindGroupIndex) ? descriptor.bindGroupIndex : 0;
  const bg =
    descriptor.bindGroup ||
    (descriptor.bindGroupKey
      ? registry.getOrCreateBindGroup(descriptor.bindGroupKey, pipeline, descriptor.bindGroupEntries, groupIndex)
      : null);
  if (bg) pass.setBindGroup(groupIndex, bg);
}

/**
 * 宿主层统一 Compute 派发与诚实透明降级入口。
 */
export function dispatchComputeOrFallback(registry, descriptor, outResult = null) {
  const result = outResult || {
    mode: 'skipped',
    skipped: false,
    fallbackReason: null,
    batched: false,
    workgroupsX: 0,
    workgroupsY: 0,
    workgroupsZ: 0,
    durationMs: 0,
    fallbackResult: null,
  };

  const count = descriptor?.dispatchCount;
  let cx = 0, cy = 1, cz = 1;
  if (Array.isArray(count)) {
    cx = count[0] ?? 0; cy = count[1] ?? 1; cz = count[2] ?? 1;
  } else {
    cx = count ?? 0;
  }

  const dims = computeDispatchDimensions(
    cx, cy, cz,
    descriptor?.workgroupSize ?? 64,
    registry ? registry.scratchDims : null
  );

  if (dims.skipped) {
    if (registry) registry.recordDispatchStats({ skipped: true });
    result.mode = 'skipped';
    result.skipped = true;
    result.fallbackReason = COMPUTE_FALLBACK_REASONS.NONE;
    result.batched = false;
    result.workgroupsX = 0; result.workgroupsY = 0; result.workgroupsZ = 0;
    result.durationMs = 0;
    result.fallbackResult = null;
    return result;
  }

  const reusedPass =
    descriptor?.computePass ||
    (registry && typeof registry.getActiveComputePass === 'function' ? registry.getActiveComputePass() : null);
  const encoder = descriptor?.commandEncoder || null;
  const hasExecutablePass = Boolean(reusedPass || (encoder && typeof encoder.beginComputePass === 'function'));

  let fallbackReason = COMPUTE_FALLBACK_REASONS.NONE;
  if (descriptor?.forceCpuFallback) fallbackReason = COMPUTE_FALLBACK_REASONS.FORCED_CPU_FALLBACK;
  else if (!registry || registry.backend !== 'webgpu') fallbackReason = COMPUTE_FALLBACK_REASONS.NON_WEBGPU_BACKEND;
  else if (!registry.isWebGpuActive) fallbackReason = COMPUTE_FALLBACK_REASONS.MISSING_GPU_DEVICE;
  else if (!hasExecutablePass) fallbackReason = COMPUTE_FALLBACK_REASONS.MISSING_COMMAND_ENCODER;

  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();

  if (fallbackReason === COMPUTE_FALLBACK_REASONS.NONE) {
    const pipeline = registry.getOrCreatePipeline({
      kernelId: descriptor.kernelId,
      wgsl: descriptor.wgsl,
      entryPoint: descriptor.entryPoint || 'main',
      definesHash: descriptor.definesHash || '',
    });

    if (pipeline) {
      const pass = reusedPass || encoder.beginComputePass({ label: `ft_cpass_${descriptor.kernelId}` });
      pass.setPipeline(pipeline);
      bindGroupsToComputePass(pass, registry, pipeline, descriptor);
      pass.dispatchWorkgroups(dims.x, dims.y, dims.z);
      if (!reusedPass && typeof pass.end === 'function') pass.end();

      const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const durationMs = Math.max(0, t1 - t0);
      registry.recordDispatchStats({ skipped: false, fallback: false, durationMs });

      result.mode = 'webgpu';
      result.skipped = false;
      result.fallbackReason = COMPUTE_FALLBACK_REASONS.NONE;
      result.batched = Boolean(reusedPass);
      result.workgroupsX = dims.x; result.workgroupsY = dims.y; result.workgroupsZ = dims.z;
      result.durationMs = durationMs;
      result.fallbackResult = null;
      return result;
    }
    fallbackReason = COMPUTE_FALLBACK_REASONS.MISSING_GPU_DEVICE;
  }

  let fallbackResult = null;
  if (typeof descriptor?.cpuFallback === 'function') {
    fallbackResult = descriptor.cpuFallback(dims);
  }
  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const durationMs = Math.max(0, t1 - t0);
  if (registry) registry.recordDispatchStats({ skipped: false, fallback: true, durationMs });

  result.mode = 'cpu_fallback';
  result.skipped = false;
  result.fallbackReason = fallbackReason;
  result.batched = false;
  result.workgroupsX = dims.x; result.workgroupsY = dims.y; result.workgroupsZ = dims.z;
  result.durationMs = durationMs;
  result.fallbackResult = fallbackResult;
  return result;
}
