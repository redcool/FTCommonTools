// AnimTexturePlayback.js — 骨骼动画贴图播放状态机与实例属性打包器（纯计算，无引擎依赖）。
// 支持：循环/单次定格、平滑 CrossFade、单次播完自动衔接队列动作、严格防跨剪辑串色采样、CPU 骨骼挂点矩阵计算。

import {
  interpolateColumnMajorMatrix,
  sampleBoneMatrixAtCursor,
} from './BoneTextureCodec.js';

const scratchMatrixCurrent = new Float32Array(16);
const scratchMatrixNext = new Float32Array(16);

/**
 * 查找剪辑信息；若名称不存在则抛明确错误。
 */
export function requireClipInfo(atlas, clipName) {
  const clip = atlas.clipMap.get(clipName);
  if (!clip) {
    throw new Error(`未找到动画剪辑: ${clipName}`);
  }
  return clip;
}

/**
 * 根据剪辑范围与播放时间计算严格落在 [startFrame, endFrame] 内的双帧游标。
 * 保证 frameIndexA 和 frameIndexB 永远不会越界采样到相邻剪辑的行。
 */
export function resolveFrameCursor(clip, playTimeSeconds) {
  const startFrame = clip.startFrame;
  const endFrame = clip.endFrame;
  const frameCount = endFrame - startFrame + 1;

  if (frameCount <= 1) {
    return {
      frameIndexA: startFrame,
      frameIndexB: startFrame,
      frameFraction: 0,
      isFinished: !clip.isLooping && playTimeSeconds >= clip.durationSeconds,
    };
  }

  const safeTime = Math.max(0, playTimeSeconds);
  const durationSeconds = clip.durationSeconds > 0 ? clip.durationSeconds : (frameCount - 1) / clip.sampleFrameRate;

  if (clip.isLooping) {
    // 循环剪辑：将 [0, durationSeconds) 映射到 [0, frameCount)，末帧平滑回绕到首帧
    const wrappedTime = durationSeconds > 0 ? safeTime % durationSeconds : 0;
    const exactFrame = (wrappedTime / durationSeconds) * frameCount;
    const baseOffset = Math.floor(exactFrame) % frameCount;
    const nextOffset = (baseOffset + 1) % frameCount;
    const frameFraction = exactFrame - Math.floor(exactFrame);
    return {
      frameIndexA: startFrame + baseOffset,
      frameIndexB: startFrame + nextOffset,
      frameFraction,
      isFinished: false,
    };
  }

  // 单次剪辑：到达末尾后定格在 endFrame
  if (safeTime >= durationSeconds) {
    return {
      frameIndexA: endFrame,
      frameIndexB: endFrame,
      frameFraction: 0,
      isFinished: true,
    };
  }

  const maxOffset = frameCount - 1;
  const exactFrame = (safeTime / durationSeconds) * maxOffset;
  const baseOffset = Math.min(maxOffset, Math.floor(exactFrame));
  const nextOffset = Math.min(maxOffset, baseOffset + 1);
  const frameFraction = exactFrame - baseOffset;
  return {
    frameIndexA: startFrame + baseOffset,
    frameIndexB: startFrame + nextOffset,
    frameFraction,
    isFinished: false,
  };
}

/**
 * 创建单个角色实例的动画播放状态。
 */
export function createPlaybackState(atlas, initialClipName = null, options = {}) {
  const firstClipName = initialClipName || (atlas.clips[0] ? atlas.clips[0].name : null);
  if (!firstClipName) {
    throw new Error('图集中没有任何动画剪辑');
  }
  requireClipInfo(atlas, firstClipName);

  return {
    currentClipName: firstClipName,
    currentPlayTimeSeconds: Math.max(0, Number(options.timeOffsetSeconds || 0)),
    nextClipName: null,
    nextPlayTimeSeconds: 0,
    crossFadeDurationSeconds: 0,
    crossFadeElapsedSeconds: 0,
    crossFadeWeight: 0,
    queuedClipName: options.queuedClipName || null,
    queuedCrossFadeSeconds: Math.max(0, Number(options.queuedCrossFadeSeconds || 0.12)),
    playbackSpeed: options.playbackSpeed !== undefined ? Number(options.playbackSpeed) : 1,
    customEffectWeight: Number(options.customEffectWeight || 0),
    isPlayFinished: false,
  };
}

/**
 * 立即切换播放指定剪辑（无 CrossFade）。
 */
export function playClip(state, atlas, clipName, options = {}) {
  requireClipInfo(atlas, clipName);
  const forceRestart = Boolean(options.forceRestart);

  if (!forceRestart && state.currentClipName === clipName && state.nextClipName === null) {
    if (options.timeOffsetSeconds !== undefined) {
      state.currentPlayTimeSeconds = Math.max(0, Number(options.timeOffsetSeconds));
      state.isPlayFinished = false;
    }
    if (options.playbackSpeed !== undefined) {
      state.playbackSpeed = Number(options.playbackSpeed);
    }
    if (options.queuedClipName !== undefined) {
      state.queuedClipName = options.queuedClipName;
    }
    return state;
  }

  state.currentClipName = clipName;
  state.currentPlayTimeSeconds = Math.max(0, Number(options.timeOffsetSeconds || 0));
  state.nextClipName = null;
  state.nextPlayTimeSeconds = 0;
  state.crossFadeDurationSeconds = 0;
  state.crossFadeElapsedSeconds = 0;
  state.crossFadeWeight = 0;
  state.isPlayFinished = false;

  if (options.playbackSpeed !== undefined) {
    state.playbackSpeed = Number(options.playbackSpeed);
  }
  if (options.queuedClipName !== undefined) {
    state.queuedClipName = options.queuedClipName;
  }
  if (options.queuedCrossFadeSeconds !== undefined) {
    state.queuedCrossFadeSeconds = Math.max(0, Number(options.queuedCrossFadeSeconds));
  }

  return state;
}

/**
 * 平滑 CrossFade 过渡到目标剪辑。
 */
export function crossFadeToClip(state, atlas, targetClipName, crossFadeDurationSeconds = 0.15, options = {}) {
  requireClipInfo(atlas, targetClipName);

  const fadeDuration = Math.max(0, Number(crossFadeDurationSeconds));
  if (fadeDuration <= 0.0001) {
    return playClip(state, atlas, targetClipName, options);
  }

  const forceRestart = Boolean(options.forceRestart);
  if (!forceRestart) {
    if (state.nextClipName === targetClipName) {
      return state;
    }
    if (state.nextClipName === null && state.currentClipName === targetClipName) {
      return state;
    }
  }

  // 若当前正在过渡中且权重已经超过一半，直接落定到原 nextClip 再开启新过渡
  if (state.nextClipName !== null && state.crossFadeWeight >= 0.5) {
    state.currentClipName = state.nextClipName;
    state.currentPlayTimeSeconds = state.nextPlayTimeSeconds;
  }

  state.nextClipName = targetClipName;
  state.nextPlayTimeSeconds = Math.max(0, Number(options.timeOffsetSeconds || 0));
  state.crossFadeDurationSeconds = fadeDuration;
  state.crossFadeElapsedSeconds = 0;
  state.crossFadeWeight = 0;
  state.isPlayFinished = false;

  if (options.playbackSpeed !== undefined) {
    state.playbackSpeed = Number(options.playbackSpeed);
  }
  if (options.queuedClipName !== undefined) {
    state.queuedClipName = options.queuedClipName;
  }
  if (options.queuedCrossFadeSeconds !== undefined) {
    state.queuedCrossFadeSeconds = Math.max(0, Number(options.queuedCrossFadeSeconds));
  }

  return state;
}

/**
 * 推进单个播放状态的时间步长（固定帧率或可变 deltaSeconds 均可）。
 */
export function advancePlaybackState(state, atlas, deltaSeconds) {
  const safeDelta = Math.max(0, Number(deltaSeconds || 0));
  const scaledDelta = safeDelta * state.playbackSpeed;

  state.currentPlayTimeSeconds += scaledDelta;

  if (state.nextClipName !== null) {
    state.nextPlayTimeSeconds += scaledDelta;
    state.crossFadeElapsedSeconds += safeDelta;

    if (state.crossFadeDurationSeconds <= 0 || state.crossFadeElapsedSeconds >= state.crossFadeDurationSeconds) {
      state.currentClipName = state.nextClipName;
      state.currentPlayTimeSeconds = state.nextPlayTimeSeconds;
      state.nextClipName = null;
      state.nextPlayTimeSeconds = 0;
      state.crossFadeDurationSeconds = 0;
      state.crossFadeElapsedSeconds = 0;
      state.crossFadeWeight = 0;
    } else {
      state.crossFadeWeight = Math.max(0, Math.min(1, state.crossFadeElapsedSeconds / state.crossFadeDurationSeconds));
    }
  }

  const activeClip = requireClipInfo(atlas, state.currentClipName);
  const cursor = resolveFrameCursor(activeClip, state.currentPlayTimeSeconds);
  state.isPlayFinished = state.nextClipName === null && cursor.isFinished;

  // 单次动作播完后，如有衔接动作则自动过渡过去（例如 Attack -> Idle）
  if (state.isPlayFinished && state.queuedClipName) {
    const queuedName = state.queuedClipName;
    state.queuedClipName = null;
    crossFadeToClip(state, atlas, queuedName, state.queuedCrossFadeSeconds);
  }

  return state.isPlayFinished;
}

/**
 * 将单个实例的当前播放姿态写入 GPU 实例缓冲（每个实例占两个 vec4）。
 * currentAttributeArray: [frameA, frameB, frameFraction, crossFadeWeight]
 * nextAttributeArray:    [nextFrameA, nextFrameB, nextFrameFraction, customEffectWeight]
 */
export function writePlaybackInstanceAttributes(
  state,
  atlas,
  instanceIndex,
  currentAttributeArray,
  nextAttributeArray
) {
  const baseOffset = instanceIndex * 4;
  const currentClip = requireClipInfo(atlas, state.currentClipName);
  const currentCursor = resolveFrameCursor(currentClip, state.currentPlayTimeSeconds);

  currentAttributeArray[baseOffset + 0] = currentCursor.frameIndexA;
  currentAttributeArray[baseOffset + 1] = currentCursor.frameIndexB;
  currentAttributeArray[baseOffset + 2] = currentCursor.frameFraction;
  currentAttributeArray[baseOffset + 3] = state.nextClipName !== null ? state.crossFadeWeight : 0;

  if (state.nextClipName !== null && state.crossFadeWeight > 0) {
    const nextClip = requireClipInfo(atlas, state.nextClipName);
    const nextCursor = resolveFrameCursor(nextClip, state.nextPlayTimeSeconds);
    nextAttributeArray[baseOffset + 0] = nextCursor.frameIndexA;
    nextAttributeArray[baseOffset + 1] = nextCursor.frameIndexB;
    nextAttributeArray[baseOffset + 2] = nextCursor.frameFraction;
    nextAttributeArray[baseOffset + 3] = state.customEffectWeight;
  } else {
    nextAttributeArray[baseOffset + 0] = currentCursor.frameIndexA;
    nextAttributeArray[baseOffset + 1] = currentCursor.frameIndexB;
    nextAttributeArray[baseOffset + 2] = currentCursor.frameFraction;
    nextAttributeArray[baseOffset + 3] = state.customEffectWeight;
  }
}

/**
 * 在 CPU 侧根据播放状态采样指定骨骼的完整混合后蒙皮矩阵（列主序 16 浮点）。
 * 用于武器挂点、特效挂点、以及单元测试验证 GPU/CPU 数值一致性。
 */
export function samplePlaybackBoneMatrix(
  state,
  atlas,
  boneIndex,
  outputMatrixElements = new Float32Array(16)
) {
  const currentClip = requireClipInfo(atlas, state.currentClipName);
  const currentCursor = resolveFrameCursor(currentClip, state.currentPlayTimeSeconds);

  if (state.nextClipName === null || state.crossFadeWeight <= 0.0001) {
    return sampleBoneMatrixAtCursor(
      atlas,
      boneIndex,
      currentCursor.frameIndexA,
      currentCursor.frameIndexB,
      currentCursor.frameFraction,
      outputMatrixElements
    );
  }

  sampleBoneMatrixAtCursor(
    atlas,
    boneIndex,
    currentCursor.frameIndexA,
    currentCursor.frameIndexB,
    currentCursor.frameFraction,
    scratchMatrixCurrent
  );

  const nextClip = requireClipInfo(atlas, state.nextClipName);
  const nextCursor = resolveFrameCursor(nextClip, state.nextPlayTimeSeconds);
  sampleBoneMatrixAtCursor(
    atlas,
    boneIndex,
    nextCursor.frameIndexA,
    nextCursor.frameIndexB,
    nextCursor.frameFraction,
    scratchMatrixNext
  );

  return interpolateColumnMajorMatrix(
    scratchMatrixCurrent,
    scratchMatrixNext,
    state.crossFadeWeight,
    outputMatrixElements
  );
}

/**
 * 在 CPU 侧用最多 4 根骨骼权重对单个局部顶点与法线执行线性蒙皮（与 GPU 着色器公式一致）。
 *
 * @param {object} state - 实例动画播放状态。
 * @param {object} atlas - 骨骼动画贴图图集对象。
 * @param {number[]} localPosition - 局部空间顶点坐标 `[x, y, z]`。
 * @param {number[] | null} localNormal - 局部空间法线向量 `[x, y, z]`，可为 null。
 * @param {number[]} skinIndices - 4 个骨骼索引。
 * @param {number[]} skinWeights - 4 个骨骼权重。
 * @returns {{ position: number[], normal: number[] | null }} 蒙皮后的局部坐标与法线。
 */
export function evaluateCpuSkinnedVertex(
  state,
  atlas,
  localPosition,
  localNormal,
  skinIndices,
  skinWeights
) {
  let outputPositionX = 0;
  let outputPositionY = 0;
  let outputPositionZ = 0;
  let outputNormalX = 0;
  let outputNormalY = 0;
  let outputNormalZ = 0;

  const boneMatrix = new Float32Array(16);
  for (let slotIndex = 0; slotIndex < 4; slotIndex += 1) {
    const boneWeight = skinWeights[slotIndex];
    if (boneWeight <= 0) {
      continue;
    }
    const boneIndex = skinIndices[slotIndex];
    samplePlaybackBoneMatrix(state, atlas, boneIndex, boneMatrix);

    const positionX = localPosition[0];
    const positionY = localPosition[1];
    const positionZ = localPosition[2];
    outputPositionX += (boneMatrix[0] * positionX + boneMatrix[4] * positionY + boneMatrix[8] * positionZ + boneMatrix[12]) * boneWeight;
    outputPositionY += (boneMatrix[1] * positionX + boneMatrix[5] * positionY + boneMatrix[9] * positionZ + boneMatrix[13]) * boneWeight;
    outputPositionZ += (boneMatrix[2] * positionX + boneMatrix[6] * positionY + boneMatrix[10] * positionZ + boneMatrix[14]) * boneWeight;

    if (localNormal) {
      const normalX = localNormal[0];
      const normalY = localNormal[1];
      const normalZ = localNormal[2];
      outputNormalX += (boneMatrix[0] * normalX + boneMatrix[4] * normalY + boneMatrix[8] * normalZ) * boneWeight;
      outputNormalY += (boneMatrix[1] * normalX + boneMatrix[5] * normalY + boneMatrix[9] * normalZ) * boneWeight;
      outputNormalZ += (boneMatrix[2] * normalX + boneMatrix[6] * normalY + boneMatrix[10] * normalZ) * boneWeight;
    }
  }

  return {
    position: [outputPositionX, outputPositionY, outputPositionZ],
    normal: localNormal ? [outputNormalX, outputNormalY, outputNormalZ] : null,
  };
}
