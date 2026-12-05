// AlignedStructBuffer.js — CPU SoA 连续通道 + 16 字节 GPU 对齐块统一内存缓冲区。
// 同一份底层 ArrayBuffer 可零拷贝直传 WebGL2 UBO / InstancedBuffer 与 WebGPU StorageBuffer，并追踪最小脏区段降低上传带宽。

import {
  createAlignedStructLayout,
  verifyStructLayoutAlignment,
} from './AlignedStructLayout.js';

/**
 * 按字段标量类型创建对应的 TypedArray 通道。
 * @param {string} scalarKind - 标量类型（f32 / u32 / i32）。
 * @param {number} elementCount - 元素总数。
 * @returns {Float32Array | Uint32Array | Int32Array} 连续数值数组。
 */
function createTypedChannelArray(scalarKind, elementCount) {
  if (scalarKind === 'u32') {
    return new Uint32Array(elementCount);
  }
  if (scalarKind === 'i32') {
    return new Int32Array(elementCount);
  }
  return new Float32Array(elementCount);
}

/**
 * 创建 16 字节对齐的 CPU SoA + GPU AoS 统一结构缓冲区。
 * @param {{ layout?: object, fields?: Array<{ name: string, type: string }>, capacity: number, alignmentRule?: string, enableSoaMirror?: boolean }} options - 缓冲区配置。
 * @returns {object} AlignedStructBuffer 实例。
 */
export function createAlignedStructBuffer(options) {
  if (!options || typeof options !== 'object') {
    throw new Error('createAlignedStructBuffer 需要传入配置对象');
  }

  const layout =
    options.layout ||
    createAlignedStructLayout(options.fields, {
      alignmentRule: options.alignmentRule,
    });
  const alignmentReport = verifyStructLayoutAlignment(layout);
  if (!alignmentReport.valid) {
    throw new Error(`结构体布局对齐自检失败: ${alignmentReport.issues.join('; ')}`);
  }

  let capacity = Math.floor(Number(options.capacity));
  if (!Number.isInteger(capacity) || capacity <= 0) {
    throw new Error(`capacity 必须为正整数，收到: ${options.capacity}`);
  }

  const enableSoaMirror = options.enableSoaMirror !== false;
  let activeCount = 0;
  let isDisposed = false;

  // 脏实例区间采用闭区间 [dirtyStartInstance, dirtyEndInstance]，-1 表示当前无待上传脏数据
  let dirtyStartInstance = -1;
  let dirtyEndInstance = -1;

  let gpuByteBuffer = new ArrayBuffer(capacity * layout.strideBytes);
  let gpuFloat32View = new Float32Array(gpuByteBuffer);
  let gpuUint32View = new Uint32Array(gpuByteBuffer);
  let gpuInt32View = new Int32Array(gpuByteBuffer);

  /** @type {Map<string, Float32Array | Uint32Array | Int32Array>} */
  const soaChannelMap = new Map();
  if (enableSoaMirror) {
    for (const field of layout.fields) {
      soaChannelMap.set(
        field.name,
        createTypedChannelArray(field.scalarKind, capacity * field.componentCount)
      );
    }
  }

  function assertNotDisposed() {
    if (isDisposed) {
      throw new Error('AlignedStructBuffer 已销毁，禁止继续读写');
    }
  }

  function assertValidInstanceIndex(instanceIndex) {
    if (!Number.isInteger(instanceIndex) || instanceIndex < 0 || instanceIndex >= capacity) {
      throw new Error(`instanceIndex 越界: ${instanceIndex}，合法范围 [0, ${capacity - 1}]`);
    }
  }

  function resolveFieldOrThrow(fieldName) {
    const field = layout.fieldByName.get(fieldName);
    if (!field) {
      throw new Error(`未知结构体字段名: "${String(fieldName)}"`);
    }
    return field;
  }

  function resolveGpuViewForField(field) {
    if (field.scalarKind === 'u32') return gpuUint32View;
    if (field.scalarKind === 'i32') return gpuInt32View;
    return gpuFloat32View;
  }

  function markDirtyRange(startInstance, endInstance) {
    if (startInstance > endInstance) {
      return;
    }
    if (dirtyStartInstance === -1) {
      dirtyStartInstance = startInstance;
      dirtyEndInstance = endInstance;
      return;
    }
    if (startInstance < dirtyStartInstance) dirtyStartInstance = startInstance;
    if (endInstance > dirtyEndInstance) dirtyEndInstance = endInstance;
  }

  /**
   * 向指定实例的指定字段写入值（同时更新 GPU 对齐缓冲与可选 SoA 镜像通道）。
   * @param {number} instanceIndex - 实例索引。
   * @param {string} fieldName - 字段名称。
   * @param {number | ArrayLike<number>} valueOrArray - 标量或长度匹配的数组/TypedArray。
   */
  function setFieldValues(instanceIndex, fieldName, valueOrArray) {
    assertNotDisposed();
    assertValidInstanceIndex(instanceIndex);
    const field = resolveFieldOrThrow(fieldName);
    const gpuView = resolveGpuViewForField(field);
    const gpuBaseOffset = instanceIndex * layout.strideElements + field.elementOffset;
    const soaChannel = enableSoaMirror ? soaChannelMap.get(field.name) : null;
    const soaBaseOffset = instanceIndex * field.componentCount;

    if (field.componentCount === 1 && typeof valueOrArray === 'number') {
      gpuView[gpuBaseOffset] = valueOrArray;
      if (soaChannel) {
        soaChannel[soaBaseOffset] = valueOrArray;
      }
    } else {
      if (!valueOrArray || typeof valueOrArray.length !== 'number') {
        throw new Error(`字段 "${field.name}" 需要长度为 ${field.componentCount} 的数组`);
      }
      if (valueOrArray.length < field.componentCount) {
        throw new Error(
          `字段 "${field.name}" 长度不足：期望 ${field.componentCount}，收到 ${valueOrArray.length}`
        );
      }
      for (let componentIndex = 0; componentIndex < field.componentCount; componentIndex += 1) {
        const componentValue = valueOrArray[componentIndex];
        gpuView[gpuBaseOffset + componentIndex] = componentValue;
        if (soaChannel) {
          soaChannel[soaBaseOffset + componentIndex] = componentValue;
        }
      }
    }

    if (instanceIndex + 1 > activeCount) {
      activeCount = instanceIndex + 1;
    }
    markDirtyRange(instanceIndex, instanceIndex);
  }

  /**
   * 从 GPU 对齐缓冲读取指定实例的指定字段值。
   * @param {number} instanceIndex - 实例索引。
   * @param {string} fieldName - 字段名称。
   * @param {Float32Array | Uint32Array | Int32Array | number[]} [outputArray] - 向量/矩阵字段可选复用输出数组。
   * @returns {number | Float32Array | Uint32Array | Int32Array | number[]} 标量值或向量数组。
   */
  function getFieldValues(instanceIndex, fieldName, outputArray = null) {
    assertNotDisposed();
    assertValidInstanceIndex(instanceIndex);
    const field = resolveFieldOrThrow(fieldName);
    const gpuView = resolveGpuViewForField(field);
    const gpuBaseOffset = instanceIndex * layout.strideElements + field.elementOffset;

    if (field.componentCount === 1 && !outputArray) {
      return gpuView[gpuBaseOffset];
    }

    const targetArray =
      outputArray || createTypedChannelArray(field.scalarKind, field.componentCount);
    for (let componentIndex = 0; componentIndex < field.componentCount; componentIndex += 1) {
      targetArray[componentIndex] = gpuView[gpuBaseOffset + componentIndex];
    }
    return targetArray;
  }

  /**
   * 批量写入一条实例记录（按 recordObject 中的字段名写入）。
   * @param {number} instanceIndex - 实例索引。
   * @param {Record<string, number | ArrayLike<number>>} recordObject - 字段键值对。
   */
  function writeRecord(instanceIndex, recordObject) {
    assertNotDisposed();
    assertValidInstanceIndex(instanceIndex);
    for (const [fieldName, fieldValue] of Object.entries(recordObject)) {
      setFieldValues(instanceIndex, fieldName, fieldValue);
    }
  }

  /**
   * 读出指定实例的完整字段字典。
   * @param {number} instanceIndex - 实例索引。
   * @returns {Record<string, number | Float32Array | Uint32Array | Int32Array>} 实例字段快照。
   */
  function readRecord(instanceIndex) {
    assertNotDisposed();
    assertValidInstanceIndex(instanceIndex);
    const snapshot = {};
    for (const field of layout.fields) {
      snapshot[field.name] = getFieldValues(instanceIndex, field.name);
    }
    return snapshot;
  }

  /**
   * 获取指定字段的 CPU SoA 连续 TypedArray 通道（适合物理/AI 批量线性扫描更新）。
   * @param {string} fieldName - 字段名称。
   * @returns {Float32Array | Uint32Array | Int32Array} SoA 通道视图。
   */
  function getSoaChannel(fieldName) {
    assertNotDisposed();
    if (!enableSoaMirror) {
      throw new Error('当前缓冲未启用 SoA 镜像通道（enableSoaMirror = false）');
    }
    resolveFieldOrThrow(fieldName);
    return soaChannelMap.get(fieldName);
  }

  /**
   * 将 CPU SoA 通道指定实例区间 [startInstance, endInstanceExclusive) 批量打包写入 16 字节对齐 GPU 缓冲。
   * @param {number} [startInstance=0] - 起始实例索引（包含）。
   * @param {number} [endInstanceExclusive=activeCount] - 结束实例索引（不包含）。
   */
  function syncSoaToGpuBuffer(startInstance = 0, endInstanceExclusive = activeCount) {
    assertNotDisposed();
    if (!enableSoaMirror) {
      throw new Error('当前缓冲未启用 SoA 镜像通道，无法执行 syncSoaToGpuBuffer');
    }
    const clampedStart = Math.max(0, Math.floor(startInstance));
    const clampedEnd = Math.min(capacity, Math.floor(endInstanceExclusive));
    if (clampedStart >= clampedEnd) {
      return;
    }

    const strideElements = layout.strideElements;
    for (const field of layout.fields) {
      const soaChannel = soaChannelMap.get(field.name);
      const gpuView = resolveGpuViewForField(field);
      const componentCount = field.componentCount;
      const fieldElementOffset = field.elementOffset;

      if (componentCount === 1) {
        for (let instanceIndex = clampedStart; instanceIndex < clampedEnd; instanceIndex += 1) {
          gpuView[instanceIndex * strideElements + fieldElementOffset] = soaChannel[instanceIndex];
        }
      } else {
        for (let instanceIndex = clampedStart; instanceIndex < clampedEnd; instanceIndex += 1) {
          const gpuBase = instanceIndex * strideElements + fieldElementOffset;
          const soaBase = instanceIndex * componentCount;
          for (let componentIndex = 0; componentIndex < componentCount; componentIndex += 1) {
            gpuView[gpuBase + componentIndex] = soaChannel[soaBase + componentIndex];
          }
        }
      }
    }

    if (clampedEnd > activeCount) {
      activeCount = clampedEnd;
    }
    markDirtyRange(clampedStart, clampedEnd - 1);
  }

  /**
   * 将 GPU 对齐缓冲指定实例区间反向同步到 CPU SoA 通道。
   * @param {number} [startInstance=0] - 起始实例索引（包含）。
   * @param {number} [endInstanceExclusive=activeCount] - 结束实例索引（不包含）。
   */
  function syncGpuBufferToSoa(startInstance = 0, endInstanceExclusive = activeCount) {
    assertNotDisposed();
    if (!enableSoaMirror) {
      throw new Error('当前缓冲未启用 SoA 镜像通道，无法执行 syncGpuBufferToSoa');
    }
    const clampedStart = Math.max(0, Math.floor(startInstance));
    const clampedEnd = Math.min(capacity, Math.floor(endInstanceExclusive));
    if (clampedStart >= clampedEnd) {
      return;
    }

    const strideElements = layout.strideElements;
    for (const field of layout.fields) {
      const soaChannel = soaChannelMap.get(field.name);
      const gpuView = resolveGpuViewForField(field);
      const componentCount = field.componentCount;
      const fieldElementOffset = field.elementOffset;

      for (let instanceIndex = clampedStart; instanceIndex < clampedEnd; instanceIndex += 1) {
        const gpuBase = instanceIndex * strideElements + fieldElementOffset;
        const soaBase = instanceIndex * componentCount;
        for (let componentIndex = 0; componentIndex < componentCount; componentIndex += 1) {
          soaChannel[soaBase + componentIndex] = gpuView[gpuBase + componentIndex];
        }
      }
    }
  }

  /**
   * 设置活跃实例数量（不超过当前容量）。
   * @param {number} nextActiveCount - 新的活跃实例数量。
   */
  function setActiveCount(nextActiveCount) {
    assertNotDisposed();
    const normalizedCount = Math.floor(Number(nextActiveCount));
    if (!Number.isInteger(normalizedCount) || normalizedCount < 0 || normalizedCount > capacity) {
      throw new Error(`activeCount 越界: ${nextActiveCount}，合法范围 [0, ${capacity}]`);
    }
    activeCount = normalizedCount;
  }

  /**
   * 获取面向 WebGL2 (gl.bufferSubData / InstancedBuffer) 与 WebGPU (queue.writeBuffer) 的零拷贝脏区段上传描述。
   * @returns {{ hasDirtyRange: boolean, dirtyStartInstance: number, dirtyEndInstance: number, byteOffset: number, byteLength: number, elementOffset: number, elementLength: number, dirtyFloat32Slice: Float32Array | null, activeFloat32View: Float32Array, fullFloat32View: Float32Array, fullArrayBuffer: ArrayBuffer }} 上传描述符。
   */
  function getUploadDescriptor() {
    assertNotDisposed();
    const activeFloat32View = gpuFloat32View.subarray(0, activeCount * layout.strideElements);
    if (dirtyStartInstance === -1) {
      return {
        hasDirtyRange: false,
        dirtyStartInstance: -1,
        dirtyEndInstance: -1,
        byteOffset: 0,
        byteLength: 0,
        elementOffset: 0,
        elementLength: 0,
        dirtyFloat32Slice: null,
        activeFloat32View,
        fullFloat32View: gpuFloat32View,
        fullArrayBuffer: gpuByteBuffer,
      };
    }

    const dirtyInstanceCount = dirtyEndInstance - dirtyStartInstance + 1;
    const byteOffset = dirtyStartInstance * layout.strideBytes;
    const byteLength = dirtyInstanceCount * layout.strideBytes;
    const elementOffset = dirtyStartInstance * layout.strideElements;
    const elementLength = dirtyInstanceCount * layout.strideElements;

    return {
      hasDirtyRange: true,
      dirtyStartInstance,
      dirtyEndInstance,
      byteOffset,
      byteLength,
      elementOffset,
      elementLength,
      // subarray 创建零拷贝视图，直接传入 WebGL2 bufferSubData 或 WebGPU queue.writeBuffer
      dirtyFloat32Slice: gpuFloat32View.subarray(elementOffset, elementOffset + elementLength),
      activeFloat32View,
      fullFloat32View: gpuFloat32View,
      fullArrayBuffer: gpuByteBuffer,
    };
  }

  /**
   * 在 GPU 上传完成后清空脏标记。
   */
  function clearDirtyRange() {
    assertNotDisposed();
    dirtyStartInstance = -1;
    dirtyEndInstance = -1;
  }

  /**
   * 调整缓冲区容量并无损迁移现有有效数据。
   * @param {number} nextCapacity - 新的最大容量（正整数）。
   */
  function resize(nextCapacity) {
    assertNotDisposed();
    const normalizedCapacity = Math.floor(Number(nextCapacity));
    if (!Number.isInteger(normalizedCapacity) || normalizedCapacity <= 0) {
      throw new Error(`resize 容量必须为正整数，收到: ${nextCapacity}`);
    }
    if (normalizedCapacity === capacity) {
      return;
    }

    const preservedInstances = Math.min(activeCount, normalizedCapacity);
    const nextByteBuffer = new ArrayBuffer(normalizedCapacity * layout.strideBytes);
    const nextFloat32View = new Float32Array(nextByteBuffer);
    if (preservedInstances > 0) {
      nextFloat32View.set(gpuFloat32View.subarray(0, preservedInstances * layout.strideElements));
    }

    gpuByteBuffer = nextByteBuffer;
    gpuFloat32View = nextFloat32View;
    gpuUint32View = new Uint32Array(gpuByteBuffer);
    gpuInt32View = new Int32Array(gpuByteBuffer);

    if (enableSoaMirror) {
      for (const field of layout.fields) {
        const previousChannel = soaChannelMap.get(field.name);
        const nextChannel = createTypedChannelArray(
          field.scalarKind,
          normalizedCapacity * field.componentCount
        );
        if (preservedInstances > 0) {
          nextChannel.set(previousChannel.subarray(0, preservedInstances * field.componentCount));
        }
        soaChannelMap.set(field.name, nextChannel);
      }
    }

    capacity = normalizedCapacity;
    activeCount = preservedInstances;
    if (activeCount > 0) {
      dirtyStartInstance = 0;
      dirtyEndInstance = activeCount - 1;
    } else {
      dirtyStartInstance = -1;
      dirtyEndInstance = -1;
    }
  }

  /**
   * 释放底层视图引用并标记已销毁。
   */
  function dispose() {
    if (isDisposed) {
      return;
    }
    isDisposed = true;
    activeCount = 0;
    dirtyStartInstance = -1;
    dirtyEndInstance = -1;
    soaChannelMap.clear();
    gpuByteBuffer = new ArrayBuffer(0);
    gpuFloat32View = new Float32Array(gpuByteBuffer);
    gpuUint32View = new Uint32Array(gpuByteBuffer);
    gpuInt32View = new Int32Array(gpuByteBuffer);
  }

  return {
    layout,
    getLayout: () => layout,
    getAlignmentReport: () => alignmentReport,
    getCapacity: () => capacity,
    getActiveCount: () => activeCount,
    getTotalByteLength: () => capacity * layout.strideBytes,
    isDisposed: () => isDisposed,
    setActiveCount,
    setFieldValues,
    getFieldValues,
    writeRecord,
    readRecord,
    getSoaChannel,
    syncSoaToGpuBuffer,
    syncGpuBufferToSoa,
    getUploadDescriptor,
    clearDirtyRange,
    resize,
    dispose,
  };
}
