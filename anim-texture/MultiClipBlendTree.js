// MultiClipBlendTree.js — 面向 WebGL2 / WebGPU 的 N 动作 GPU BoneTexture 混合树（纯计算，无引擎依赖）。
// 延续 PowerXXX/AnimTexture 思路：把 2 动作 CrossFade 推广为任意 N 动作采样 + 归一化权重混合 + 上下半身骨骼遮罩，
// 同时输出 WebGL2 GLSL 与 WebGPU WGSL 共用的紧凑 vec4 缓冲布局，保证 CPU 挂点与 GPU 蒙皮数学完全一致。

import { sampleBoneMatrixAtCursor } from './BoneTextureCodec.js';
import { requireClipInfo, resolveFrameCursor } from './AnimTexturePlayback.js';

export const DEFAULT_MAX_GPU_BLEND_CLIPS = 8;

const scratchBoneMatrix = new Float32Array(16);
const scratchBaseMatrix = new Float32Array(16);

/**
 * 根据骨骼名称关键字或正则数组构建 [0, 1] 骨骼遮罩（例如仅对上半身脊柱/手臂叠加挥刀或持盾动作）。
 */
export function createBoneMaskFromNames(atlas, nameMatchers, defaultWeight = 0, matchedWeight = 1) {
  const mask = new Float32Array(atlas.boneCount);
  mask.fill(clampUnitWeight(defaultWeight));

  const boneNames = Array.isArray(atlas.boneNames) ? atlas.boneNames : [];
  for (let boneIndex = 0; boneIndex < atlas.boneCount; boneIndex += 1) {
    const boneName = boneNames[boneIndex] || '';
    for (const matcher of nameMatchers) {
      const isMatch =
        matcher instanceof RegExp
          ? matcher.test(boneName)
          : boneName.toLowerCase().includes(String(matcher).toLowerCase());
      if (isMatch) {
        mask[boneIndex] = clampUnitWeight(matchedWeight);
        break;
      }
    }
  }

  return mask;
}

/**
 * 创建多动作 GPU 混合树状态对象。
 */
export function createMultiClipBlendState(atlas, initialLayers = [], options = {}) {
  const maxActiveClips = Math.max(2, Math.min(16, Math.floor(Number(options.maxActiveClips ?? DEFAULT_MAX_GPU_BLEND_CLIPS))));
  const state = {
    maxActiveClips,
    layers: [],
    customEffectWeight: Number(options.customEffectWeight || 0),
  };

  for (const layerSpec of initialLayers) {
    upsertBlendLayer(state, atlas, layerSpec);
  }

  return state;
}

/**
 * 新增或更新混合树中的一个动作层。
 * layerMode:
 *   - 'base'（默认）：参与全身归一化混合（例如 Idle / Walk / Run / Strafe 四向混合）
 *   - 'masked'：按 boneMask 叠加覆盖指定骨骼（例如上半身挥刀 / 举盾 / 受击仰头）
 */
export function upsertBlendLayer(blendState, atlas, layerSpec) {
  requireClipInfo(atlas, layerSpec.clipName);

  const layerId = String(layerSpec.layerId || layerSpec.clipName);
  const existingLayer = blendState.layers.find((entry) => entry.layerId === layerId);

  if (existingLayer) {
    existingLayer.clipName = layerSpec.clipName;
    if (layerSpec.weight !== undefined) {
      existingLayer.weight = Math.max(0, Number(layerSpec.weight));
    }
    if (layerSpec.playbackSpeed !== undefined) {
      existingLayer.playbackSpeed = Number(layerSpec.playbackSpeed);
    }
    if (layerSpec.playTimeSeconds !== undefined) {
      existingLayer.playTimeSeconds = Math.max(0, Number(layerSpec.playTimeSeconds));
    }
    if (layerSpec.layerMode !== undefined) {
      existingLayer.layerMode = layerSpec.layerMode === 'masked' ? 'masked' : 'base';
    }
    if (layerSpec.boneMask !== undefined) {
      existingLayer.boneMask = layerSpec.boneMask;
    }
    return existingLayer;
  }

  const createdLayer = {
    layerId,
    clipName: layerSpec.clipName,
    playTimeSeconds: Math.max(0, Number(layerSpec.playTimeSeconds || 0)),
    playbackSpeed: layerSpec.playbackSpeed !== undefined ? Number(layerSpec.playbackSpeed) : 1,
    weight: Math.max(0, Number(layerSpec.weight ?? 1)),
    layerMode: layerSpec.layerMode === 'masked' ? 'masked' : 'base',
    boneMask: layerSpec.boneMask || null,
    isFinished: false,
  };
  blendState.layers.push(createdLayer);
  return createdLayer;
}

/**
 * 设置某一层的目标混合权重。
 */
export function setBlendLayerWeight(blendState, layerId, targetWeight) {
  const layer = blendState.layers.find((entry) => entry.layerId === layerId);
  if (!layer) {
    return false;
  }
  layer.weight = Math.max(0, Number(targetWeight || 0));
  return true;
}

/**
 * 推进混合树全部活跃层的时间游标。
 */
export function advanceMultiClipBlendState(blendState, atlas, deltaSeconds) {
  const safeDelta = Math.max(0, Number(deltaSeconds || 0));
  for (const layer of blendState.layers) {
    if (layer.weight <= 0.0001) {
      continue;
    }
    layer.playTimeSeconds += safeDelta * layer.playbackSpeed;
    const clip = requireClipInfo(atlas, layer.clipName);
    const cursor = resolveFrameCursor(clip, layer.playTimeSeconds);
    layer.isFinished = cursor.isFinished;
  }
  return blendState;
}

/**
 * 计算当前帧参与混合的有效动作列表（自动剔除零权重、按权重排序截断至 maxActiveClips 并归一化 base 层权重）。
 */
export function resolveActiveBlendEntries(blendState, atlas) {
  const activeBaseLayers = [];
  const activeMaskedLayers = [];

  for (const layer of blendState.layers) {
    if (layer.weight <= 0.0001) {
      continue;
    }
    const clip = requireClipInfo(atlas, layer.clipName);
    const cursor = resolveFrameCursor(clip, layer.playTimeSeconds);
    const entry = {
      layerId: layer.layerId,
      clipName: layer.clipName,
      layerMode: layer.layerMode,
      rawWeight: layer.weight,
      normalizedWeight: 0,
      boneMask: layer.boneMask,
      frameIndexA: cursor.frameIndexA,
      frameIndexB: cursor.frameIndexB,
      frameFraction: cursor.frameFraction,
    };

    if (layer.layerMode === 'masked' && layer.boneMask) {
      entry.normalizedWeight = clampUnitWeight(layer.weight);
      activeMaskedLayers.push(entry);
    } else {
      activeBaseLayers.push(entry);
    }
  }

  // 当 base 层超过上限时优先保留权重最高的剪辑，避免 GPU 采样预算失控
  activeBaseLayers.sort((first, second) => second.rawWeight - first.rawWeight);
  const maxBaseSlots = Math.max(1, blendState.maxActiveClips - activeMaskedLayers.length);
  const selectedBaseLayers = activeBaseLayers.slice(0, maxBaseSlots);

  let baseWeightSum = 0;
  for (const entry of selectedBaseLayers) {
    baseWeightSum += entry.rawWeight;
  }

  if (baseWeightSum > 0) {
    for (const entry of selectedBaseLayers) {
      entry.normalizedWeight = entry.rawWeight / baseWeightSum;
    }
  }

  const remainingSlots = Math.max(0, blendState.maxActiveClips - selectedBaseLayers.length);
  const selectedMaskedLayers = activeMaskedLayers.slice(0, remainingSlots);

  return {
    baseEntries: selectedBaseLayers,
    maskedEntries: selectedMaskedLayers,
  };
}

/**
 * 将 N 动作混合采样游标与权重打包为 GPU 统一 vec4 缓冲：
 * 每个槽位 4 个 float：[frameIndexA, frameIndexB, frameFraction, normalizedWeight]。
 * 可直接送入 WebGL2 uniform vec4[] 或 WebGPU StorageBuffer。
 */
export function packMultiClipBlendBuffer(
  blendState,
  atlas,
  outputFloatArray = new Float32Array(blendState.maxActiveClips * 4)
) {
  outputFloatArray.fill(0);
  const { baseEntries, maskedEntries } = resolveActiveBlendEntries(blendState, atlas);
  const combinedEntries = [...baseEntries, ...maskedEntries];

  const writeCount = Math.min(blendState.maxActiveClips, combinedEntries.length);
  for (let slotIndex = 0; slotIndex < writeCount; slotIndex += 1) {
    const entry = combinedEntries[slotIndex];
    const baseOffset = slotIndex * 4;
    outputFloatArray[baseOffset + 0] = entry.frameIndexA;
    outputFloatArray[baseOffset + 1] = entry.frameIndexB;
    outputFloatArray[baseOffset + 2] = entry.frameFraction;
    outputFloatArray[baseOffset + 3] = entry.normalizedWeight;
  }

  return {
    activeClipCount: writeCount,
    baseClipCount: baseEntries.length,
    maskedClipCount: maskedEntries.length,
    buffer: outputFloatArray,
  };
}

/**
 * 在 CPU 侧精确求值 N 动作混合 + 骨骼遮罩覆盖后的列主序 4x4 蒙皮矩阵。
 * 数学公式与 GPU 多动作混合着色器一一对应，供武器挂点与自动化单测校验使用。
 */
export function sampleMultiClipBoneMatrix(
  blendState,
  atlas,
  boneIndex,
  outputMatrixElements = new Float32Array(16)
) {
  const { baseEntries, maskedEntries } = resolveActiveBlendEntries(blendState, atlas);

  if (baseEntries.length === 0 && maskedEntries.length === 0) {
    setIdentityColumnMajorMatrix(outputMatrixElements);
    return outputMatrixElements;
  }

  scratchBaseMatrix.fill(0);
  if (baseEntries.length > 0) {
    for (const entry of baseEntries) {
      sampleBoneMatrixAtCursor(
        atlas,
        boneIndex,
        entry.frameIndexA,
        entry.frameIndexB,
        entry.frameFraction,
        scratchBoneMatrix
      );
      const weight = entry.normalizedWeight;
      for (let elementIndex = 0; elementIndex < 16; elementIndex += 1) {
        scratchBaseMatrix[elementIndex] += scratchBoneMatrix[elementIndex] * weight;
      }
    }
  } else {
    setIdentityColumnMajorMatrix(scratchBaseMatrix);
  }

  for (let elementIndex = 0; elementIndex < 16; elementIndex += 1) {
    outputMatrixElements[elementIndex] = scratchBaseMatrix[elementIndex];
  }

  // 叠加骨骼遮罩层（例如上半身挥刀覆盖腿部奔跑中的脊柱与双臂骨骼）
  for (const entry of maskedEntries) {
    const boneMaskWeight =
      entry.boneMask && boneIndex < entry.boneMask.length ? entry.boneMask[boneIndex] : 0;
    const effectiveAlpha = clampUnitWeight(entry.normalizedWeight * boneMaskWeight);
    if (effectiveAlpha <= 0.0001) {
      continue;
    }

    sampleBoneMatrixAtCursor(
      atlas,
      boneIndex,
      entry.frameIndexA,
      entry.frameIndexB,
      entry.frameFraction,
      scratchBoneMatrix
    );

    const inverseAlpha = 1 - effectiveAlpha;
    for (let elementIndex = 0; elementIndex < 16; elementIndex += 1) {
      outputMatrixElements[elementIndex] =
        outputMatrixElements[elementIndex] * inverseAlpha +
        scratchBoneMatrix[elementIndex] * effectiveAlpha;
    }
  }

  return outputMatrixElements;
}

/**
 * 生成 WebGL2 GLSL 的 N 动作 GPU 混合采样函数片段（配合 uBoneAnimationTexture 使用）。
 */
export function buildMultiClipBlendGlslSnippet(maxActiveClips = DEFAULT_MAX_GPU_BLEND_CLIPS) {
  const safeMaxClips = Math.max(2, Math.min(16, Math.floor(Number(maxActiveClips))));
  return `
#define FT_MAX_BLEND_CLIPS ${safeMaxClips}
uniform vec4 uMultiClipBlendSlots[FT_MAX_BLEND_CLIPS];
uniform int uMultiClipActiveCount;

void evaluateMultiClipSkinning(
  vec3 sourcePosition,
  vec3 sourceNormal,
  vec4 boneIndices,
  vec4 boneWeights,
  out vec3 blendedPosition,
  out vec3 blendedNormal
) {
  blendedPosition = vec3(0.0);
  blendedNormal = vec3(0.0);
  float totalWeight = 0.0;

  for (int clipSlot = 0; clipSlot < FT_MAX_BLEND_CLIPS; clipSlot++) {
    if (clipSlot >= uMultiClipActiveCount) {
      break;
    }
    vec4 slotData = uMultiClipBlendSlots[clipSlot];
    float clipWeight = slotData.w;
    if (clipWeight <= 0.0001) {
      continue;
    }
    vec3 clipPosition;
    vec3 clipNormal;
    evaluateClipSkinning(
      sourcePosition,
      sourceNormal,
      boneIndices,
      boneWeights,
      slotData.xyz,
      clipPosition,
      clipNormal
    );
    blendedPosition += clipPosition * clipWeight;
    blendedNormal += clipNormal * clipWeight;
    totalWeight += clipWeight;
  }

  if (totalWeight > 0.0001) {
    float inverseWeight = 1.0 / totalWeight;
    blendedPosition *= inverseWeight;
    blendedNormal = normalize(blendedNormal * inverseWeight);
  } else {
    blendedPosition = sourcePosition;
    blendedNormal = sourceNormal;
  }
}
`;
}

/**
 * 生成 WebGPU WGSL 的 N 动作 BoneTexture 混合函数片段，供未来 Compute/Vertex GPU 驱动管线直接复用。
 */
export function buildMultiClipBlendWgslSnippet(maxActiveClips = DEFAULT_MAX_GPU_BLEND_CLIPS) {
  const safeMaxClips = Math.max(2, Math.min(16, Math.floor(Number(maxActiveClips))));
  return `
// FTCommonTools/anim-texture — WebGPU WGSL N-Clip BoneTexture 混合采样算子
const FT_MAX_BLEND_CLIPS: u32 = ${safeMaxClips}u;

struct BlendClipSlot {
  frameIndexA: f32,
  frameIndexB: f32,
  frameFraction: f32,
  normalizedWeight: f32,
};

fn sampleBoneRowWgsl(
  boneTexture: texture_2d<f32>,
  boneIndex: i32,
  frameRow: i32,
  rowOffset: i32
) -> vec4<f32> {
  return textureLoad(boneTexture, vec2<i32>(boneIndex * 3 + rowOffset, frameRow), 0);
}

fn sampleBlendedBoneRowsWgsl(
  boneTexture: texture_2d<f32>,
  boneIndex: i32,
  activeClipCount: u32,
  slots: array<BlendClipSlot, FT_MAX_BLEND_CLIPS>
) -> mat3x4<f32> {
  var accumRow0 = vec4<f32>(0.0);
  var accumRow1 = vec4<f32>(0.0);
  var accumRow2 = vec4<f32>(0.0);
  var weightSum: f32 = 0.0;

  for (var clipSlot: u32 = 0u; clipSlot < FT_MAX_BLEND_CLIPS; clipSlot = clipSlot + 1u) {
    if (clipSlot >= activeClipCount) {
      break;
    }
    let slot = slots[clipSlot];
    if (slot.normalizedWeight <= 0.0001) {
      continue;
    }
    let frameA = i32(slot.frameIndexA);
    let frameB = i32(slot.frameIndexB);
    let row0 = mix(
      sampleBoneRowWgsl(boneTexture, boneIndex, frameA, 0),
      sampleBoneRowWgsl(boneTexture, boneIndex, frameB, 0),
      slot.frameFraction
    );
    let row1 = mix(
      sampleBoneRowWgsl(boneTexture, boneIndex, frameA, 1),
      sampleBoneRowWgsl(boneTexture, boneIndex, frameB, 1),
      slot.frameFraction
    );
    let row2 = mix(
      sampleBoneRowWgsl(boneTexture, boneIndex, frameA, 2),
      sampleBoneRowWgsl(boneTexture, boneIndex, frameB, 2),
      slot.frameFraction
    );
    accumRow0 = accumRow0 + row0 * slot.normalizedWeight;
    accumRow1 = accumRow1 + row1 * slot.normalizedWeight;
    accumRow2 = accumRow2 + row2 * slot.normalizedWeight;
    weightSum = weightSum + slot.normalizedWeight;
  }

  let invWeight = select(1.0, 1.0 / weightSum, weightSum > 0.0001);
  return mat3x4<f32>(accumRow0 * invWeight, accumRow1 * invWeight, accumRow2 * invWeight);
}
`;
}

function clampUnitWeight(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return 0;
  }
  return Math.max(0, Math.min(1, numeric));
}

function setIdentityColumnMajorMatrix(elements) {
  elements.fill(0);
  elements[0] = 1;
  elements[5] = 1;
  elements[10] = 1;
  elements[15] = 1;
}
