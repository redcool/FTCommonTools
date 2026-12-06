// SocketRegistry.js — 面向 WebGL2 / WebGPU 双轨的显式角色挂点注册表、16 字节对齐缓冲与双轨着色器算子。
// 遵循 FTCommonTools 零跨模块 import 与纯逻辑零 DOM/WebGL 依赖纪律，同时提供可选 Three.js 依赖注入适配函数。

import {
  DEFAULT_MAX_GPU_BLEND_CLIPS,
  sampleMultiClipBoneMatrix,
} from './MultiClipBlendTree.js';
import { buildBoneTextureVertexDeclarations } from './ThreeBoneTextureAdapter.js';

const DEGREES_TO_RADIANS = Math.PI / 180;

// WebGPU StorageBuffer 与 WebGL2 UBO 共用的 16 字节对齐常量
export const SOCKET_WORLD_MATRIX_FLOATS = 16;
export const SOCKET_WORLD_MATRIX_STRIDE_BYTES = 64;
export const SOCKET_BINDING_SPEC_FLOATS = 20;
export const SOCKET_BINDING_SPEC_STRIDE_BYTES = 80;

/**
 * 标准人形角色显式挂点规范表（覆盖右手武器、左手装备、背部披风/背包、胸甲核心与头部目镜/天线）。
 * 默认关键词兼容 Synty、Mixamo、RPG Character Mecanim 等主流人形骨架。
 */
export const STANDARD_SOCKET_SPECS = Object.freeze({
  Socket_Hand_R: Object.freeze({
    socketId: 'Socket_Hand_R',
    displayName: '右手武器挂点',
    boneKeywords: Object.freeze(['Hand_R', 'RightHand', 'Wrist_R']),
    offset: Object.freeze([0, 0, 0]),
    rotationDegrees: Object.freeze([0, 0, 0]),
    scale: Object.freeze([1, 1, 1]),
  }),
  Socket_Hand_L: Object.freeze({
    socketId: 'Socket_Hand_L',
    displayName: '左手装备挂点',
    boneKeywords: Object.freeze(['Hand_L', 'LeftHand', 'Wrist_L']),
    offset: Object.freeze([0, 0, 0]),
    rotationDegrees: Object.freeze([0, 0, 0]),
    scale: Object.freeze([1, 1, 1]),
  }),
  Socket_Back: Object.freeze({
    socketId: 'Socket_Back',
    displayName: '背部挂点',
    boneKeywords: Object.freeze(['Spine_03', 'UpperChest', 'Spine_02']),
    offset: Object.freeze([0, 0, 0]),
    rotationDegrees: Object.freeze([0, 0, 0]),
    scale: Object.freeze([1, 1, 1]),
  }),
  Socket_Chest: Object.freeze({
    socketId: 'Socket_Chest',
    displayName: '胸甲核心挂点',
    boneKeywords: Object.freeze(['Spine_02', 'Chest', 'Spine_01']),
    offset: Object.freeze([0, 0, 0]),
    rotationDegrees: Object.freeze([0, 0, 0]),
    scale: Object.freeze([1, 1, 1]),
  }),
  Socket_Head: Object.freeze({
    socketId: 'Socket_Head',
    displayName: '头部挂点',
    boneKeywords: Object.freeze(['Head']),
    offset: Object.freeze([0, 0, 0]),
    rotationDegrees: Object.freeze([0, 0, 0]),
    scale: Object.freeze([1, 1, 1]),
  }),
});

/**
 * 清洗并归一化挂点局部变换参数，防止非法 NaN 或接近零的缩放破坏法线矩阵求逆。
 * @param {object} [rawTransform] - 原始偏移、欧拉角（度）与缩放配置。
 * @returns {{ offset: number[], rotationDegrees: number[], scale: number[] }} 安全的挂点局部变换。
 */
export function normalizeSocketTransform(rawTransform = {}) {
  const safeOffset = Array.isArray(rawTransform.offset) ? rawTransform.offset : [0, 0, 0];
  const safeRotation = Array.isArray(rawTransform.rotationDegrees)
    ? rawTransform.rotationDegrees
    : [0, 0, 0];
  const safeScale = Array.isArray(rawTransform.scale) ? rawTransform.scale : [1, 1, 1];

  const sanitizeFiniteNumber = (value, fallback) => {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
  };
  const sanitizeNonZeroScale = (value) => {
    const numeric = sanitizeFiniteNumber(value, 1);
    return Math.abs(numeric) < 0.001 ? 1 : numeric;
  };

  return {
    offset: [
      sanitizeFiniteNumber(safeOffset[0], 0),
      sanitizeFiniteNumber(safeOffset[1], 0),
      sanitizeFiniteNumber(safeOffset[2], 0),
    ],
    rotationDegrees: [
      sanitizeFiniteNumber(safeRotation[0], 0),
      sanitizeFiniteNumber(safeRotation[1], 0),
      sanitizeFiniteNumber(safeRotation[2], 0),
    ],
    scale: [
      sanitizeNonZeroScale(safeScale[0]),
      sanitizeNonZeroScale(safeScale[1]),
      sanitizeNonZeroScale(safeScale[2]),
    ],
  };
}

/**
 * 构造列主序 4x4 单位矩阵（对齐 WebGL2 / WebGPU / Three.js 内存布局）。
 * @param {Float32Array} [outputElements] - 可选复用输出数组（长度 16）。
 * @returns {Float32Array} 列主序 4x4 单位矩阵。
 */
export function createIdentityColumnMajorMatrix4(outputElements = new Float32Array(16)) {
  outputElements.fill(0, 0, 16);
  outputElements[0] = 1;
  outputElements[5] = 1;
  outputElements[10] = 1;
  outputElements[15] = 1;
  return outputElements;
}

/**
 * 计算两个列主序 4x4 矩阵乘积（leftMatrix * rightMatrix），允许输出与输入同引用。
 * @param {Float32Array | number[]} leftMatrix - 左乘矩阵。
 * @param {Float32Array | number[]} rightMatrix - 右乘矩阵。
 * @param {Float32Array} [outputElements] - 可选复用输出数组。
 * @returns {Float32Array} 乘积矩阵。
 */
export function multiplyColumnMajorMatrix4(
  leftMatrix,
  rightMatrix,
  outputElements = new Float32Array(16)
) {
  const workingBuffer =
    outputElements === leftMatrix || outputElements === rightMatrix
      ? new Float32Array(16)
      : outputElements;

  for (let columnIndex = 0; columnIndex < 4; columnIndex += 1) {
    const baseOffset = columnIndex * 4;
    const right0 = rightMatrix[baseOffset];
    const right1 = rightMatrix[baseOffset + 1];
    const right2 = rightMatrix[baseOffset + 2];
    const right3 = rightMatrix[baseOffset + 3];

    workingBuffer[baseOffset] =
      leftMatrix[0] * right0 + leftMatrix[4] * right1 + leftMatrix[8] * right2 + leftMatrix[12] * right3;
    workingBuffer[baseOffset + 1] =
      leftMatrix[1] * right0 + leftMatrix[5] * right1 + leftMatrix[9] * right2 + leftMatrix[13] * right3;
    workingBuffer[baseOffset + 2] =
      leftMatrix[2] * right0 + leftMatrix[6] * right1 + leftMatrix[10] * right2 + leftMatrix[14] * right3;
    workingBuffer[baseOffset + 3] =
      leftMatrix[3] * right0 + leftMatrix[7] * right1 + leftMatrix[11] * right2 + leftMatrix[15] * right3;
  }

  if (workingBuffer !== outputElements) {
    outputElements.set(workingBuffer);
  }
  return outputElements;
}

/**
 * 纯数学合成挂点局部列主序 4x4 矩阵（T * Rx * Ry * Rz * S，与 Three.js Euler XYZ 一致）。
 * @param {object} [rawTransform] - 挂点局部变换。
 * @param {Float32Array} [outputElements] - 可选复用输出数组。
 * @returns {Float32Array} 列主序 4x4 局部矩阵。
 */
export function composeSocketLocalMatrixColumnMajor(
  rawTransform = {},
  outputElements = new Float32Array(16)
) {
  const transform = normalizeSocketTransform(rawTransform);
  const radiansX = transform.rotationDegrees[0] * DEGREES_TO_RADIANS;
  const radiansY = transform.rotationDegrees[1] * DEGREES_TO_RADIANS;
  const radiansZ = transform.rotationDegrees[2] * DEGREES_TO_RADIANS;

  const cosX = Math.cos(radiansX);
  const sinX = Math.sin(radiansX);
  const cosY = Math.cos(radiansY);
  const sinY = Math.sin(radiansY);
  const cosZ = Math.cos(radiansZ);
  const sinZ = Math.sin(radiansZ);

  const cosXCosZ = cosX * cosZ;
  const cosXSinZ = cosX * sinZ;
  const sinXCosZ = sinX * cosZ;
  const sinXSinZ = sinX * sinZ;

  const scaleX = transform.scale[0];
  const scaleY = transform.scale[1];
  const scaleZ = transform.scale[2];

  outputElements[0] = cosY * cosZ * scaleX;
  outputElements[1] = (cosXSinZ + sinXCosZ * sinY) * scaleX;
  outputElements[2] = (sinXSinZ - cosXCosZ * sinY) * scaleX;
  outputElements[3] = 0;

  outputElements[4] = -cosY * sinZ * scaleY;
  outputElements[5] = (cosXCosZ - sinXSinZ * sinY) * scaleY;
  outputElements[6] = (sinXCosZ + cosXSinZ * sinY) * scaleY;
  outputElements[7] = 0;

  outputElements[8] = sinY * scaleZ;
  outputElements[9] = -sinX * cosY * scaleZ;
  outputElements[10] = cosX * cosY * scaleZ;
  outputElements[11] = 0;

  outputElements[12] = transform.offset[0];
  outputElements[13] = transform.offset[1];
  outputElements[14] = transform.offset[2];
  outputElements[15] = 1;

  return outputElements;
}

/**
 * 在 BoneTexture 图集骨骼列表中按关键词优先级查找匹配的骨骼索引（精确匹配优先，子串匹配兜底）。
 * @param {{ boneNames?: string[] }} atlas - 骨骼动画图集元数据。
 * @param {readonly string[]} [boneKeywords] - 匹配关键词列表。
 * @returns {number} 匹配到的骨骼索引，未找到返回 -1。
 */
export function resolveSocketBoneIndex(atlas, boneKeywords = []) {
  const boneNames = Array.isArray(atlas?.boneNames) ? atlas.boneNames : [];
  for (const keyword of boneKeywords) {
    const normalizedKeyword = String(keyword).toLowerCase();
    const exactMatchIndex = boneNames.findIndex((name) => name.toLowerCase() === normalizedKeyword);
    if (exactMatchIndex >= 0) {
      return exactMatchIndex;
    }
    const partialMatchIndex = boneNames.findIndex((name) =>
      name.toLowerCase().includes(normalizedKeyword)
    );
    if (partialMatchIndex >= 0) {
      return partialMatchIndex;
    }
  }
  return -1;
}

/**
 * 创建 16 字节对齐的跨后端 SocketMatrixBuffer（同时包含 64B/项世界矩阵缓冲与 80B/项 WebGPU Compute 绑定规格缓冲）。
 * @param {number} socketCapacity - 最大挂点槽位数（正整数）。
 * @returns {object} 挂点矩阵缓冲控制器。
 */
export function createSocketMatrixBuffer(socketCapacity) {
  const safeCapacity = Math.max(1, Math.floor(Number(socketCapacity || 1)));

  // 每个挂点世界矩阵占 1 个 mat4x4<f32> = 64 字节（16 字节整数倍）
  const worldMatrixArrayBuffer = new ArrayBuffer(safeCapacity * SOCKET_WORLD_MATRIX_STRIDE_BYTES);
  const worldMatrixFloat32View = new Float32Array(worldMatrixArrayBuffer);

  // 每个挂点 WebGPU Compute 绑定规格占 80 字节：[actorIndex: u32, boneIndex: i32, pad0: u32, pad1: u32, bakedMatrix: mat4]
  const bindingSpecArrayBuffer = new ArrayBuffer(safeCapacity * SOCKET_BINDING_SPEC_STRIDE_BYTES);
  const bindingSpecFloat32View = new Float32Array(bindingSpecArrayBuffer);
  const bindingSpecUint32View = new Uint32Array(bindingSpecArrayBuffer);
  const bindingSpecInt32View = new Int32Array(bindingSpecArrayBuffer);

  for (let slotIndex = 0; slotIndex < safeCapacity; slotIndex += 1) {
    createIdentityColumnMajorMatrix4(
      worldMatrixFloat32View.subarray(
        slotIndex * SOCKET_WORLD_MATRIX_FLOATS,
        (slotIndex + 1) * SOCKET_WORLD_MATRIX_FLOATS
      )
    );
    bindingSpecInt32View[slotIndex * SOCKET_BINDING_SPEC_FLOATS + 1] = -1;
    createIdentityColumnMajorMatrix4(
      bindingSpecFloat32View.subarray(
        slotIndex * SOCKET_BINDING_SPEC_FLOATS + 4,
        slotIndex * SOCKET_BINDING_SPEC_FLOATS + 20
      )
    );
  }

  function assertValidSlot(slotIndex) {
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= safeCapacity) {
      throw new Error(`挂点槽位越界: ${slotIndex}，合法范围 [0, ${safeCapacity - 1}]`);
    }
  }

  return {
    capacity: safeCapacity,
    worldMatrixStrideBytes: SOCKET_WORLD_MATRIX_STRIDE_BYTES,
    bindingSpecStrideBytes: SOCKET_BINDING_SPEC_STRIDE_BYTES,
    worldMatrixArrayBuffer,
    worldMatrixFloat32View,
    bindingSpecArrayBuffer,
    bindingSpecFloat32View,

    verifyAlignment() {
      const worldAligned =
        worldMatrixArrayBuffer.byteLength % 16 === 0 &&
        SOCKET_WORLD_MATRIX_STRIDE_BYTES % 16 === 0;
      const specAligned =
        bindingSpecArrayBuffer.byteLength % 16 === 0 &&
        SOCKET_BINDING_SPEC_STRIDE_BYTES % 16 === 0;
      return {
        valid: worldAligned && specAligned,
        worldMatrixByteLength: worldMatrixArrayBuffer.byteLength,
        bindingSpecByteLength: bindingSpecArrayBuffer.byteLength,
        worldMatrixStrideBytes: SOCKET_WORLD_MATRIX_STRIDE_BYTES,
        bindingSpecStrideBytes: SOCKET_BINDING_SPEC_STRIDE_BYTES,
      };
    },

    writeWorldMatrix(slotIndex, matrixElements) {
      assertValidSlot(slotIndex);
      const baseOffset = slotIndex * SOCKET_WORLD_MATRIX_FLOATS;
      for (let elementIndex = 0; elementIndex < 16; elementIndex += 1) {
        worldMatrixFloat32View[baseOffset + elementIndex] = matrixElements[elementIndex];
      }
    },

    readWorldMatrix(slotIndex, outputElements = new Float32Array(16)) {
      assertValidSlot(slotIndex);
      const baseOffset = slotIndex * SOCKET_WORLD_MATRIX_FLOATS;
      for (let elementIndex = 0; elementIndex < 16; elementIndex += 1) {
        outputElements[elementIndex] = worldMatrixFloat32View[baseOffset + elementIndex];
      }
      return outputElements;
    },

    writeBindingSpec(slotIndex, actorIndex, boneIndex, bakedMatrixElements) {
      assertValidSlot(slotIndex);
      const baseOffset = slotIndex * SOCKET_BINDING_SPEC_FLOATS;
      bindingSpecUint32View[baseOffset + 0] = Math.max(0, Math.floor(Number(actorIndex || 0)));
      bindingSpecInt32View[baseOffset + 1] = Math.floor(Number(boneIndex));
      bindingSpecUint32View[baseOffset + 2] = 0;
      bindingSpecUint32View[baseOffset + 3] = 0;
      for (let elementIndex = 0; elementIndex < 16; elementIndex += 1) {
        bindingSpecFloat32View[baseOffset + 4 + elementIndex] = bakedMatrixElements[elementIndex];
      }
    },

    getUploadDescriptors(activeSocketCount = safeCapacity) {
      const clampedCount = Math.max(0, Math.min(safeCapacity, Math.floor(Number(activeSocketCount))));
      return {
        activeSocketCount: clampedCount,
        worldMatrixByteLength: clampedCount * SOCKET_WORLD_MATRIX_STRIDE_BYTES,
        worldMatrixSlice: worldMatrixFloat32View.subarray(0, clampedCount * SOCKET_WORLD_MATRIX_FLOATS),
        bindingSpecByteLength: clampedCount * SOCKET_BINDING_SPEC_STRIDE_BYTES,
        bindingSpecSlice: bindingSpecFloat32View.subarray(0, clampedCount * SOCKET_BINDING_SPEC_FLOATS),
      };
    },
  };
}

/**
 * 创建统一角色挂点注册表（SocketRegistry），管理标准挂点、补偿矩阵、16 字节对齐缓冲与 CPU/GPU 同源求值。
 * @param {object} atlas - BoneTexture 骨骼动画图集。
 * @param {Record<string, object>} [socketSpecMap] - 挂点规格字典（默认使用 5 大标准挂点）。
 * @param {{ boneCompensationMatrices?: Array<Float32Array | { elements: Float32Array }> }} [options] - 可选去缩放逆绑定补偿矩阵表。
 * @returns {object} SocketRegistry 实例。
 */
export function createSocketRegistry(
  atlas,
  socketSpecMap = STANDARD_SOCKET_SPECS,
  options = {}
) {
  const entries = [];
  const entryById = new Map();
  const compensationByBoneIndex = new Map();

  if (Array.isArray(options.boneCompensationMatrices)) {
    for (let boneIndex = 0; boneIndex < options.boneCompensationMatrices.length; boneIndex += 1) {
      const candidate = options.boneCompensationMatrices[boneIndex];
      const elements = candidate?.elements || candidate;
      if (elements && elements.length >= 16) {
        compensationByBoneIndex.set(boneIndex, new Float32Array(elements.slice(0, 16)));
      }
    }
  }

  function recomputeBakedMatrixForEntry(entry) {
    const compensationMatrix = compensationByBoneIndex.get(entry.boneIndex);
    if (compensationMatrix) {
      multiplyColumnMajorMatrix4(
        compensationMatrix,
        entry.localMatrixElements,
        entry.bakedMatrixElements
      );
    } else {
      entry.bakedMatrixElements.set(entry.localMatrixElements);
    }
  }

  function buildSocketEntry(spec, slotIndex) {
    const socketId = String(spec.socketId || '').trim();
    if (!socketId) {
      throw new Error('挂点规格缺少非空 socketId');
    }
    const explicitBoneIndex =
      typeof spec.boneIndex === 'number' && Number.isInteger(spec.boneIndex)
        ? spec.boneIndex
        : -1;
    const resolvedBoneIndex =
      explicitBoneIndex >= 0
        ? explicitBoneIndex
        : resolveSocketBoneIndex(atlas, spec.boneKeywords || []);
    const transform = normalizeSocketTransform(spec);
    const localMatrixElements = composeSocketLocalMatrixColumnMajor(transform);
    const bakedMatrixElements = new Float32Array(16);

    const entry = {
      slotIndex,
      socketId,
      displayName: spec.displayName || socketId,
      boneIndex: resolvedBoneIndex,
      boneName:
        resolvedBoneIndex >= 0 && Array.isArray(atlas?.boneNames)
          ? atlas.boneNames[resolvedBoneIndex] || ''
          : '',
      boneKeywords: [...(spec.boneKeywords || [])],
      transform,
      localMatrixElements,
      bakedMatrixElements,
    };
    recomputeBakedMatrixForEntry(entry);
    return entry;
  }

  for (const spec of Object.values(socketSpecMap)) {
    const entry = buildSocketEntry(spec, entries.length);
    entries.push(entry);
    entryById.set(entry.socketId, entry);
  }

  let socketMatrixBuffer = createSocketMatrixBuffer(Math.max(1, entries.length));
  const scratchBoneSkinMatrix = new Float32Array(16);
  const scratchLocalSocketWorld = new Float32Array(16);
  const scratchFinalSocketWorld = new Float32Array(16);
  const identityWorldMatrix = createIdentityColumnMajorMatrix4();

  function syncBindingSpecsForActor(actorIndex = 0) {
    if (entries.length > socketMatrixBuffer.capacity) {
      socketMatrixBuffer = createSocketMatrixBuffer(entries.length);
    }
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      entry.slotIndex = index;
      socketMatrixBuffer.writeBindingSpec(
        index,
        actorIndex,
        entry.boneIndex,
        entry.bakedMatrixElements
      );
    }
    return socketMatrixBuffer;
  }

  syncBindingSpecsForActor(0);

  return {
    entries,

    getSocketMatrixBuffer() {
      return socketMatrixBuffer;
    },

    getSocket(socketId) {
      return entryById.get(String(socketId)) || null;
    },

    listSockets() {
      return entries.map((entry) => ({
        slotIndex: entry.slotIndex,
        socketId: entry.socketId,
        displayName: entry.displayName,
        boneIndex: entry.boneIndex,
        boneName: entry.boneName,
        transform: {
          offset: [...entry.transform.offset],
          rotationDegrees: [...entry.transform.rotationDegrees],
          scale: [...entry.transform.scale],
        },
      }));
    },

    registerSocket(spec) {
      const socketId = String(spec?.socketId || '').trim();
      if (!socketId) {
        throw new Error('registerSocket 需要合法的 socketId');
      }
      if (entryById.has(socketId)) {
        throw new Error(`挂点已存在，请使用 updateSocketTransform 更新: ${socketId}`);
      }
      const entry = buildSocketEntry(spec, entries.length);
      entries.push(entry);
      entryById.set(socketId, entry);
      syncBindingSpecsForActor(0);
      return entry;
    },

    setBoneCompensationMatrix(boneIndex, matrixElements) {
      if (!Number.isInteger(boneIndex) || boneIndex < 0) {
        throw new Error(`boneIndex 必须为非负整数，收到: ${boneIndex}`);
      }
      const rawElements = matrixElements?.elements || matrixElements;
      if (!rawElements || rawElements.length < 16) {
        throw new Error('setBoneCompensationMatrix 需要长度至少为 16 的列主序矩阵');
      }
      compensationByBoneIndex.set(boneIndex, new Float32Array(rawElements.slice(0, 16)));
      for (const entry of entries) {
        if (entry.boneIndex === boneIndex) {
          recomputeBakedMatrixForEntry(entry);
        }
      }
      syncBindingSpecsForActor(0);
    },

    updateSocketTransform(socketId, nextTransform) {
      const entry = entryById.get(String(socketId));
      if (!entry) {
        return null;
      }
      entry.transform = normalizeSocketTransform({
        ...entry.transform,
        ...nextTransform,
      });
      composeSocketLocalMatrixColumnMajor(entry.transform, entry.localMatrixElements);
      recomputeBakedMatrixForEntry(entry);
      socketMatrixBuffer.writeBindingSpec(
        entry.slotIndex,
        0,
        entry.boneIndex,
        entry.bakedMatrixElements
      );
      return entry;
    },

    packBindingSpecsBuffer(actorIndex = 0) {
      syncBindingSpecsForActor(actorIndex);
      return socketMatrixBuffer.getUploadDescriptors(entries.length);
    },

    /**
     * 使用与 WebGL2 顶点着色器 / WebGPU Compute 完全同源的数学公式：
     *   socketWorld = actorWorld * sampleMultiClipBoneMatrix(boneIndex) * bakedSocketMatrix
     * 在 CPU 侧批量求值全部挂点矩阵并写入 16 字节对齐的 SocketMatrixBuffer。
     */
    evaluateSocketsToBuffer(
      blendState,
      targetAtlas = atlas,
      actorWorldMatrixElements = identityWorldMatrix
    ) {
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        if (entry.boneIndex >= 0) {
          sampleMultiClipBoneMatrix(blendState, targetAtlas, entry.boneIndex, scratchBoneSkinMatrix);
        } else {
          createIdentityColumnMajorMatrix4(scratchBoneSkinMatrix);
        }
        multiplyColumnMajorMatrix4(
          scratchBoneSkinMatrix,
          entry.bakedMatrixElements,
          scratchLocalSocketWorld
        );
        multiplyColumnMajorMatrix4(
          actorWorldMatrixElements,
          scratchLocalSocketWorld,
          scratchFinalSocketWorld
        );
        socketMatrixBuffer.writeWorldMatrix(index, scratchFinalSocketWorld);
      }
      return socketMatrixBuffer.getUploadDescriptors(entries.length);
    },

    exportSpecsJson() {
      const payload = {};
      for (const entry of entries) {
        payload[entry.socketId] = {
          socketId: entry.socketId,
          displayName: entry.displayName,
          boneIndex: entry.boneIndex,
          boneName: entry.boneName,
          offset: [...entry.transform.offset],
          rotationDegrees: [...entry.transform.rotationDegrees],
          scale: [...entry.transform.scale],
        };
      }
      return JSON.stringify(payload, null, 2);
    },
  };
}

/**
 * 预计算每根骨骼的去缩放逆绑定补偿矩阵：(boneInverses[i] * bindMatrix)^-1 * diag(1/sx, 1/sy, 1/sz)。
 * 用于抵消 Synty 0.01 厘米骨架缩放，使挂点米制武器与角色手骨严丝合缝、零缩放畸变。
 * @param {object} threeNamespace - 外部注入的 Three.js 命名空间。
 * @param {object} skinnedMesh - Three.js SkinnedMesh。
 * @returns {object[] | null} Matrix4 数组。
 */
export function computeUnscaledBoneSocketCompensationMatrices(threeNamespace, skinnedMesh) {
  if (!skinnedMesh || !skinnedMesh.skeleton) {
    return null;
  }

  const boneInverses = skinnedMesh.skeleton.boneInverses || [];
  const bindMatrix = skinnedMesh.bindMatrix
    ? skinnedMesh.bindMatrix.clone()
    : new threeNamespace.Matrix4();
  const scratchPosition = new threeNamespace.Vector3();
  const scratchQuaternion = new threeNamespace.Quaternion();
  const scratchScale = new threeNamespace.Vector3();
  const inverseScaleMatrix = new threeNamespace.Matrix4();

  return boneInverses.map((boneInverse) => {
    const combinedInverse = new threeNamespace.Matrix4()
      .multiplyMatrices(boneInverse, bindMatrix)
      .invert();

    combinedInverse.decompose(scratchPosition, scratchQuaternion, scratchScale);
    const inverseScaleX = Math.abs(scratchScale.x) > 1e-6 ? 1 / scratchScale.x : 1;
    const inverseScaleY = Math.abs(scratchScale.y) > 1e-6 ? 1 / scratchScale.y : 1;
    const inverseScaleZ = Math.abs(scratchScale.z) > 1e-6 ? 1 / scratchScale.z : 1;

    inverseScaleMatrix.makeScale(inverseScaleX, inverseScaleY, inverseScaleZ);
    return combinedInverse.multiply(inverseScaleMatrix);
  });
}

/**
 * 生成 WebGL2 GLSL 单骨骼 GPU 直驱挂点顶点着色器片段（SteamDeck 保底路径）。
 * 挂点武器网格共享角色的 uBoneAnimationTexture 与 uMultiClipBlendSlots，零 CPU decompose、零帧差漂浮。
 * @param {number} [maxActiveClips] - 最大并发混合动作数（2~16）。
 * @returns {string} GLSL 顶点着色器辅助代码片段。
 */
export function buildGpuSocketVertexGlslSnippet(maxActiveClips = DEFAULT_MAX_GPU_BLEND_CLIPS) {
  const safeMaxClips = Math.max(2, Math.min(16, Math.floor(Number(maxActiveClips))));
  return `
#define FT_MAX_SOCKET_BLEND_CLIPS ${safeMaxClips}
uniform vec4 uMultiClipBlendSlots[FT_MAX_SOCKET_BLEND_CLIPS];
uniform int uMultiClipActiveCount;
uniform float uSocketBoneIndex;
uniform mat4 uSocketBakedMatrix;

void evaluateGpuSocketTransform(
  vec3 sourcePosition,
  vec3 sourceNormal,
  out vec3 socketSkinnedPosition,
  out vec3 socketSkinnedNormal
) {
  vec4 bindSpacePosition = uSocketBakedMatrix * vec4(sourcePosition, 1.0);
  vec3 bindSpaceNormal = normalize(mat3(uSocketBakedMatrix) * sourceNormal);

  vec4 blendedRow0 = vec4(0.0);
  vec4 blendedRow1 = vec4(0.0);
  vec4 blendedRow2 = vec4(0.0);
  float totalWeight = 0.0;

  for (int clipSlot = 0; clipSlot < FT_MAX_SOCKET_BLEND_CLIPS; clipSlot++) {
    if (clipSlot >= uMultiClipActiveCount) {
      break;
    }
    vec4 slotData = uMultiClipBlendSlots[clipSlot];
    float clipWeight = slotData.w;
    if (clipWeight <= 0.0001) {
      continue;
    }
    vec4 row0, row1, row2;
    sampleInterpolatedBoneRows(uSocketBoneIndex, slotData.x, slotData.y, slotData.z, row0, row1, row2);
    blendedRow0 += row0 * clipWeight;
    blendedRow1 += row1 * clipWeight;
    blendedRow2 += row2 * clipWeight;
    totalWeight += clipWeight;
  }

  if (totalWeight > 0.0001) {
    float inverseWeight = 1.0 / totalWeight;
    blendedRow0 *= inverseWeight;
    blendedRow1 *= inverseWeight;
    blendedRow2 *= inverseWeight;
    socketSkinnedPosition = vec3(
      dot(blendedRow0, bindSpacePosition),
      dot(blendedRow1, bindSpacePosition),
      dot(blendedRow2, bindSpacePosition)
    );
    socketSkinnedNormal = normalize(vec3(
      dot(blendedRow0.xyz, bindSpaceNormal),
      dot(blendedRow1.xyz, bindSpaceNormal),
      dot(blendedRow2.xyz, bindSpaceNormal)
    ));
  } else {
    socketSkinnedPosition = bindSpacePosition.xyz;
    socketSkinnedNormal = bindSpaceNormal;
  }
}
`;
}

/**
 * 生成 WebGPU WGSL Compute Shader 批量挂点矩阵求值算子（高配端千人持械 1 DrawCall 零 CPU 回读通道）。
 * 绑定结构 SocketBindingSpec 步长严格为 80 字节，输出 outSocketWorldMatrices 步长严格为 64 字节。
 * @param {number} [maxActiveClips] - 最大并发混合动作数（2~16）。
 * @returns {string} 完整 WGSL @compute 着色器源码。
 */
export function buildGpuSocketComputeWgslSnippet(maxActiveClips = DEFAULT_MAX_GPU_BLEND_CLIPS) {
  const safeMaxClips = Math.max(2, Math.min(16, Math.floor(Number(maxActiveClips))));
  return `// FTCommonTools/anim-texture/SocketRegistry — WebGPU WGSL Compute 批量挂点求值算子
// 数学公式与 WebGL2 evaluateGpuSocketTransform 及 CPU evaluateSocketsToBuffer 严格同源。

const FT_MAX_SOCKET_BLEND_CLIPS: u32 = ${safeMaxClips}u;

struct BlendClipSlot {
  frameIndexA: f32,
  frameIndexB: f32,
  frameFraction: f32,
  normalizedWeight: f32,
};

struct ActorBlendInstance {
  worldMatrix: mat4x4<f32>,
  activeClipCount: u32,
  padding0: u32,
  padding1: u32,
  padding2: u32,
  slots: array<BlendClipSlot, FT_MAX_SOCKET_BLEND_CLIPS>,
};

struct SocketBindingSpec {
  actorIndex: u32,
  boneIndex: i32,
  padding0: u32,
  padding1: u32,
  socketBakedMatrix: mat4x4<f32>,
};

@group(0) @binding(0) var boneAnimTexture: texture_2d<f32>;
@group(0) @binding(1) var<storage, read> actorInstances: array<ActorBlendInstance>;
@group(0) @binding(2) var<storage, read> socketSpecs: array<SocketBindingSpec>;
@group(0) @binding(3) var<storage, read_write> outSocketWorldMatrices: array<mat4x4<f32>>;

fn loadBoneRow(boneIndex: i32, frameRow: i32, rowOffset: i32) -> vec4<f32> {
  return textureLoad(boneAnimTexture, vec2<i32>(boneIndex * 3 + rowOffset, frameRow), 0);
}

@compute @workgroup_size(64)
fn computeCharacterSockets(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let socketFlatIndex = globalId.x;
  if (socketFlatIndex >= arrayLength(&socketSpecs)) {
    return;
  }

  let spec = socketSpecs[socketFlatIndex];
  let actor = actorInstances[spec.actorIndex];

  if (spec.boneIndex < 0) {
    outSocketWorldMatrices[socketFlatIndex] = actor.worldMatrix * spec.socketBakedMatrix;
    return;
  }

  var blendedRow0 = vec4<f32>(0.0);
  var blendedRow1 = vec4<f32>(0.0);
  var blendedRow2 = vec4<f32>(0.0);
  var weightSum: f32 = 0.0;

  for (var clipSlot: u32 = 0u; clipSlot < FT_MAX_SOCKET_BLEND_CLIPS; clipSlot = clipSlot + 1u) {
    if (clipSlot >= actor.activeClipCount) {
      break;
    }
    let slot = actor.slots[clipSlot];
    if (slot.normalizedWeight <= 0.0001) {
      continue;
    }
    let frameA = i32(slot.frameIndexA);
    let frameB = i32(slot.frameIndexB);
    let sampledRow0 = mix(loadBoneRow(spec.boneIndex, frameA, 0), loadBoneRow(spec.boneIndex, frameB, 0), slot.frameFraction);
    let sampledRow1 = mix(loadBoneRow(spec.boneIndex, frameA, 1), loadBoneRow(spec.boneIndex, frameB, 1), slot.frameFraction);
    let sampledRow2 = mix(loadBoneRow(spec.boneIndex, frameA, 2), loadBoneRow(spec.boneIndex, frameB, 2), slot.frameFraction);
    blendedRow0 = blendedRow0 + sampledRow0 * slot.normalizedWeight;
    blendedRow1 = blendedRow1 + sampledRow1 * slot.normalizedWeight;
    blendedRow2 = blendedRow2 + sampledRow2 * slot.normalizedWeight;
    weightSum = weightSum + slot.normalizedWeight;
  }

  let inverseWeight = select(1.0, 1.0 / weightSum, weightSum > 0.0001);
  let row0 = blendedRow0 * inverseWeight;
  let row1 = blendedRow1 * inverseWeight;
  let row2 = blendedRow2 * inverseWeight;

  // 将 3 行仿射矩阵还原为 WGSL 列主序 mat4x4<f32>
  let skinMatrix = mat4x4<f32>(
    vec4<f32>(row0.x, row1.x, row2.x, 0.0),
    vec4<f32>(row0.y, row1.y, row2.y, 0.0),
    vec4<f32>(row0.z, row1.z, row2.z, 0.0),
    vec4<f32>(row0.w, row1.w, row2.w, 1.0)
  );

  outSocketWorldMatrices[socketFlatIndex] = actor.worldMatrix * skinMatrix * spec.socketBakedMatrix;
}`;
}

/**
 * 为 Three.js 材质注入 WebGL2 GPU 直驱挂点着色器（自动兼容常规 PBR 材质与 MeshDepthMaterial 阴影通道）。
 * @param {object} threeNamespace - 外部注入的 Three.js 命名空间。
 * @param {object} material - 目标材质实例。
 * @param {object} actorUniformBag - 角色共享的 uBoneAnimationTexture / uMultiClipBlendSlots uniform 集合。
 * @param {object} socketUniformBag - 挂点专属的 uSocketBoneIndex / uSocketBakedMatrix uniform 集合。
 * @param {{ maxActiveClips?: number }} [options] - 注入配置。
 * @returns {object} 修改后的材质引用。
 */
export function patchMaterialWithGpuSocketAttachment(
  threeNamespace,
  material,
  actorUniformBag,
  socketUniformBag,
  options = {}
) {
  const maxActiveClips = Math.max(
    2,
    Math.min(16, Math.floor(Number(options.maxActiveClips ?? DEFAULT_MAX_GPU_BLEND_CLIPS)))
  );
  const isDepthOnlyMaterial = Boolean(
    material.isMeshDepthMaterial || material.isMeshDistanceMaterial
  );

  material.customProgramCacheKey = () =>
    `ft_gpu_socket_attach_${maxActiveClips}_${isDepthOnlyMaterial ? 'depth' : 'color'}`;

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, actorUniformBag, socketUniformBag);

    const declarations = `
${buildBoneTextureVertexDeclarations()}
${buildGpuSocketVertexGlslSnippet(maxActiveClips)}
`;
    shader.vertexShader = shader.vertexShader.replace(
      '#include <common>',
      `#include <common>\n${declarations}`
    );

    if (!isDepthOnlyMaterial && shader.vertexShader.includes('#include <beginnormal_vertex>')) {
      shader.vertexShader = shader.vertexShader.replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
        vec3 gpuSocketPosition;
        vec3 gpuSocketNormal;
        evaluateGpuSocketTransform(position, objectNormal, gpuSocketPosition, gpuSocketNormal);
        objectNormal = gpuSocketNormal;`
      );
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        transformed = gpuSocketPosition;`
      );
    } else {
      // Three.js MeshDepthMaterial 将 beginnormal_vertex 包在 USE_DISPLACEMENTMAP 宏内，必须在 begin_vertex 单段求值
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vec3 gpuSocketPosition;
        vec3 gpuSocketNormal;
        evaluateGpuSocketTransform(position, vec3(0.0, 1.0, 0.0), gpuSocketPosition, gpuSocketNormal);
        transformed = gpuSocketPosition;`
      );
    }
  };

  material.needsUpdate = true;
  return material;
}
