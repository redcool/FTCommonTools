// ComputeDispatchMathAndBuffers.js — FTCommonTools/compute-shader 纯工作组维度求解与 Ping-Pong 双缓冲子单元（<= 200L，零跨模块依赖）。

export const DEFAULT_MAX_COMPUTE_WORKGROUPS_PER_DIM = 65535;

export const COMPUTE_FALLBACK_REASONS = Object.freeze({
  NONE: null,
  FORCED_CPU_FALLBACK: 'forced_cpu_fallback',
  NON_WEBGPU_BACKEND: 'non_webgpu_backend',
  MISSING_GPU_DEVICE: 'missing_gpu_device',
  MISSING_COMMAND_ENCODER: 'missing_command_encoder',
});

export function sanitizeFiniteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function ceilDivPositive(numerator, divisor) {
  const n = Math.trunc(sanitizeFiniteNumber(numerator, 0));
  const d = Math.max(1, Math.trunc(sanitizeFiniteNumber(divisor, 1)));
  if (n <= 0) return 0;
  return Math.ceil(n / d);
}

/**
 * 计算 Compute Shader 工作组派发维度（严格防 dispatchWorkgroups(0) 异常，支持 out 零 GC 复用）。
 * @param {number} countX - X 维有效工作项数。
 * @param {number} [countY=1] - Y 维有效工作项数。
 * @param {number} [countZ=1] - Z 维有效工作项数。
 * @param {number | [number, number?, number?]} [workgroupSize=64] - 工作组尺寸（如 64 或 [8, 8, 1]）。
 * @param {object | null} [out=null] - 可选复用输出对象（热路径严格 0 GC）。
 */
export function computeDispatchDimensions(
  countX,
  countY = 1,
  countZ = 1,
  workgroupSize = 64,
  out = null
) {
  const target = out || { skipped: false, x: 0, y: 0, z: 0, totalWorkgroups: 0 };

  const cx = Math.trunc(sanitizeFiniteNumber(countX, 0));
  const cy = Math.trunc(sanitizeFiniteNumber(countY, 1));
  const cz = Math.trunc(sanitizeFiniteNumber(countZ, 1));

  if (cx <= 0 || cy <= 0 || cz <= 0) {
    target.skipped = true;
    target.x = 0;
    target.y = 0;
    target.z = 0;
    target.totalWorkgroups = 0;
    return target;
  }

  let gx = 64;
  let gy = 1;
  let gz = 1;
  if (Array.isArray(workgroupSize)) {
    gx = Math.max(1, Math.trunc(sanitizeFiniteNumber(workgroupSize[0], 64)));
    gy = Math.max(1, Math.trunc(sanitizeFiniteNumber(workgroupSize[1], 1)));
    gz = Math.max(1, Math.trunc(sanitizeFiniteNumber(workgroupSize[2], 1)));
  } else {
    gx = Math.max(1, Math.trunc(sanitizeFiniteNumber(workgroupSize, 64)));
  }

  const wx = Math.min(DEFAULT_MAX_COMPUTE_WORKGROUPS_PER_DIM, ceilDivPositive(cx, gx));
  const wy = Math.min(DEFAULT_MAX_COMPUTE_WORKGROUPS_PER_DIM, ceilDivPositive(cy, gy));
  const wz = Math.min(DEFAULT_MAX_COMPUTE_WORKGROUPS_PER_DIM, ceilDivPositive(cz, gz));

  target.skipped = wx <= 0 || wy <= 0 || wz <= 0;
  target.x = target.skipped ? 0 : wx;
  target.y = target.skipped ? 0 : wy;
  target.z = target.skipped ? 0 : wz;
  target.totalWorkgroups = target.skipped ? 0 : target.x * target.y * target.z;
  return target;
}

/**
 * 创建统一双缓冲（Ping-Pong）存储缓冲封装：WebGPU 走原生 GPUBuffer，非 WebGPU 透明回退为预分配 ArrayBuffer。
 * @param {object | null} gpuDeviceOrNull - GPUDevice 或 null。
 * @param {number} byteLength - 单侧缓冲字节数（自动 16B 向上对齐）。
 * @param {string} [label='ft_ping_pong']
 */
export function createPingPongStorageBuffer(gpuDeviceOrNull, byteLength, label = 'ft_ping_pong') {
  const alignedBytes = Math.max(16, Math.ceil((Number(byteLength) || 16) / 16) * 16);
  const hasGpuCreate = Boolean(gpuDeviceOrNull && typeof gpuDeviceOrNull.createBuffer === 'function');
  const usage =
    typeof GPUBufferUsage !== 'undefined'
      ? GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      : 0x008c;

  const allocOne = (suffix) =>
    hasGpuCreate
      ? gpuDeviceOrNull.createBuffer({
          label: `${label}_${suffix}`,
          size: alignedBytes,
          usage,
        })
      : new ArrayBuffer(alignedBytes);

  let bufA = allocOne('a');
  let bufB = allocOne('b');
  let readIsA = true;
  let swapCount = 0;
  let disposed = false;

  return {
    byteLengthPerBuffer: alignedBytes,
    isGpuBacked: hasGpuCreate,
    getReadBuffer: () => (disposed ? null : readIsA ? bufA : bufB),
    getWriteBuffer: () => (disposed ? null : readIsA ? bufB : bufA),
    swap() {
      if (disposed) return false;
      readIsA = !readIsA;
      swapCount += 1;
      return true;
    },
    getVramBytes: () => (disposed ? 0 : alignedBytes * 2),
    getSwapCount: () => swapCount,
    get isDisposed() {
      return disposed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (bufA && typeof bufA.destroy === 'function') bufA.destroy();
      if (bufB && typeof bufB.destroy === 'function') bufB.destroy();
      bufA = null;
      bufB = null;
    },
  };
}
