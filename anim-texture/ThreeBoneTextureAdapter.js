// ThreeBoneTextureAdapter.js — Three.js 骨骼动画贴图适配层（零直接 import，通过 threeNamespace 注入）。
// 职责：
//   1. 运行期从 Three.js SkinnedMesh + AnimationClip[] 现烘骨骼贴图图集
//   2. 创建 WebGL2 兼容性拉满的 DataTexture（NearestFilter + 显式帧间线性插值）
//   3. 通过 onBeforeCompile 给 MeshStandardMaterial / MeshDepthMaterial 注入 GPU 骨骼蒙皮着色器
//   4. 提供 InstancedAnimCrowd，单 DrawCall 渲染数百至上千个独立动画实例并支持挂点矩阵查询

import {
  FLOATS_PER_BONE,
  createBoneTextureAtlas,
  writeColumnMajorMatrixToAtlas,
} from './BoneTextureCodec.js';
import {
  advancePlaybackState,
  createPlaybackState,
  crossFadeToClip,
  playClip,
  samplePlaybackBoneMatrix,
  writePlaybackInstanceAttributes,
} from './AnimTexturePlayback.js';
import {
  probeHalfFloatTextureSupport,
  resolveBoneTexturePrecision,
} from './SharedBoneTexturePool.js';

/**
 * 构建注入到 Three.js 顶点着色器的 GLSL 辅助函数（声明段）。
 */
export function buildBoneTextureVertexDeclarations() {
  return `
uniform sampler2D uBoneAnimationTexture;
uniform vec2 uBoneAnimationTextureSize;
attribute vec4 aAnimationCurrent;
attribute vec4 aAnimationNext;
varying float vCustomEffectWeight;

void sampleBoneAffineRows(float boneIndex, float frameRow, out vec4 row0, out vec4 row1, out vec4 row2) {
  float inverseWidth = 1.0 / uBoneAnimationTextureSize.x;
  float inverseHeight = 1.0 / uBoneAnimationTextureSize.y;
  float vCoordinate = (frameRow + 0.5) * inverseHeight;
  float baseU = (boneIndex * 3.0 + 0.5) * inverseWidth;
  row0 = texture2D(uBoneAnimationTexture, vec2(baseU, vCoordinate));
  row1 = texture2D(uBoneAnimationTexture, vec2(baseU + inverseWidth, vCoordinate));
  row2 = texture2D(uBoneAnimationTexture, vec2(baseU + inverseWidth * 2.0, vCoordinate));
}

void sampleInterpolatedBoneRows(
  float boneIndex,
  float frameIndexA,
  float frameIndexB,
  float frameFraction,
  out vec4 row0,
  out vec4 row1,
  out vec4 row2
) {
  vec4 rowA0, rowA1, rowA2;
  sampleBoneAffineRows(boneIndex, frameIndexA, rowA0, rowA1, rowA2);
  if (frameFraction <= 0.0001 || abs(frameIndexA - frameIndexB) < 0.5) {
    row0 = rowA0;
    row1 = rowA1;
    row2 = rowA2;
    return;
  }
  vec4 rowB0, rowB1, rowB2;
  sampleBoneAffineRows(boneIndex, frameIndexB, rowB0, rowB1, rowB2);
  row0 = mix(rowA0, rowB0, frameFraction);
  row1 = mix(rowA1, rowB1, frameFraction);
  row2 = mix(rowA2, rowB2, frameFraction);
}

void evaluateClipSkinning(
  vec3 sourcePosition,
  vec3 sourceNormal,
  vec4 boneIndices,
  vec4 boneWeights,
  vec3 frameCursor,
  out vec3 skinnedPosition,
  out vec3 skinnedNormal
) {
  vec4 homogeneousPosition = vec4(sourcePosition, 1.0);
  skinnedPosition = vec3(0.0);
  skinnedNormal = vec3(0.0);

  vec4 row0, row1, row2;

  if (boneWeights.x > 0.0) {
    sampleInterpolatedBoneRows(boneIndices.x, frameCursor.x, frameCursor.y, frameCursor.z, row0, row1, row2);
    skinnedPosition += vec3(dot(row0, homogeneousPosition), dot(row1, homogeneousPosition), dot(row2, homogeneousPosition)) * boneWeights.x;
    skinnedNormal += vec3(dot(row0.xyz, sourceNormal), dot(row1.xyz, sourceNormal), dot(row2.xyz, sourceNormal)) * boneWeights.x;
  }
  if (boneWeights.y > 0.0) {
    sampleInterpolatedBoneRows(boneIndices.y, frameCursor.x, frameCursor.y, frameCursor.z, row0, row1, row2);
    skinnedPosition += vec3(dot(row0, homogeneousPosition), dot(row1, homogeneousPosition), dot(row2, homogeneousPosition)) * boneWeights.y;
    skinnedNormal += vec3(dot(row0.xyz, sourceNormal), dot(row1.xyz, sourceNormal), dot(row2.xyz, sourceNormal)) * boneWeights.y;
  }
  if (boneWeights.z > 0.0) {
    sampleInterpolatedBoneRows(boneIndices.z, frameCursor.x, frameCursor.y, frameCursor.z, row0, row1, row2);
    skinnedPosition += vec3(dot(row0, homogeneousPosition), dot(row1, homogeneousPosition), dot(row2, homogeneousPosition)) * boneWeights.z;
    skinnedNormal += vec3(dot(row0.xyz, sourceNormal), dot(row1.xyz, sourceNormal), dot(row2.xyz, sourceNormal)) * boneWeights.z;
  }
  if (boneWeights.w > 0.0) {
    sampleInterpolatedBoneRows(boneIndices.w, frameCursor.x, frameCursor.y, frameCursor.z, row0, row1, row2);
    skinnedPosition += vec3(dot(row0, homogeneousPosition), dot(row1, homogeneousPosition), dot(row2, homogeneousPosition)) * boneWeights.w;
    skinnedNormal += vec3(dot(row0.xyz, sourceNormal), dot(row1.xyz, sourceNormal), dot(row2.xyz, sourceNormal)) * boneWeights.w;
  }
}
`;
}

/**
 * 从 Three.js SkinnedMesh 与动画剪辑数组实时烘焙骨骼动画图集。
 * 烘焙公式：meshRootInverse * bone.matrixWorld * boneInverses[i]
 * 确保即使节点根节点存在缩放/旋转，烘焙结果也在网格局部空间内完全精确。
 */
export function bakeBoneTextureFromThreeSkinnedMesh(
  threeNamespace,
  skinnedMesh,
  animationClips,
  options = {}
) {
  const sampleFrameRate = Number(options.sampleFrameRate || 30);
  const loopingClipSet = options.nonLoopingClipNames
    ? new Set(options.nonLoopingClipNames)
    : new Set();

  if (!skinnedMesh || !skinnedMesh.skeleton) {
    throw new Error('需要有效的 Three.js SkinnedMesh 及其 skeleton');
  }
  if (!Array.isArray(animationClips) || animationClips.length === 0) {
    throw new Error('至少需要提供 1 个动画剪辑才能烘焙骨骼贴图');
  }

  const skeleton = skinnedMesh.skeleton;
  const bones = skeleton.bones;
  const boneInverses = skeleton.boneInverses;
  const boneCount = bones.length;
  const boneNames = bones.map((bone, index) => bone.name || `bone_${index}`);

  // 估算骨架最大跨度（米），供 precision='auto' 识别 71 骨 6.8m 机甲等大跨度骨架自动选 float32 防微颤
  let maxSpanMeters = Number(options.maxSpanMeters || 0);
  if (!(maxSpanMeters > 0) && bones.length > 1) {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < bones.length; i += 1) {
      const e = bones[i]?.matrixWorld?.elements;
      if (!e) continue;
      if (e[12] < minX) minX = e[12]; if (e[12] > maxX) maxX = e[12];
      if (e[13] < minY) minY = e[13]; if (e[13] > maxY) maxY = e[13];
      if (e[14] < minZ) minZ = e[14]; if (e[14] > maxZ) maxZ = e[14];
    }
    if (Number.isFinite(minX)) {
      maxSpanMeters = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
    }
  }
  const halfFloatProbe = (options.renderer || options.gl || options.gpuDevice || options.capabilities)
    ? probeHalfFloatTextureSupport(options)
    : null;
  const precisionDecision = resolveBoneTexturePrecision({
    precision: options.precision || 'auto',
    boneCount,
    maxSpanMeters,
    halfFloatProbe,
  });
  const precision = precisionDecision.precision;

  // 寻找动画驱动根节点（包含骨骼与网格的最近公共祖先或根场景对象）
  const animationRoot = options.animationRoot || skinnedMesh.parent || skinnedMesh;
  const mixer = new threeNamespace.AnimationMixer(animationRoot);

  // 先计算每个剪辑的真实有效时间窗（兼容非 0 起始帧的外部 glTF，避免首段空等定格）与帧范围
  const clipLayouts = [];
  let totalFrames = 0;
  for (const clip of animationClips) {
    let minTrackTime = Infinity;
    let maxTrackTime = -Infinity;
    if (Array.isArray(clip.tracks)) {
      for (const track of clip.tracks) {
        if (track?.times && track.times.length > 0) {
          const firstTime = Number(track.times[0]);
          const lastTime = Number(track.times[track.times.length - 1]);
          if (firstTime < minTrackTime) minTrackTime = firstTime;
          if (lastTime > maxTrackTime) maxTrackTime = lastTime;
        }
      }
    }
    const clipStartTimeSeconds = Number.isFinite(minTrackTime) && minTrackTime > 0 ? minTrackTime : 0;
    const rawEndTimeSeconds = Number.isFinite(maxTrackTime) && maxTrackTime > clipStartTimeSeconds
      ? maxTrackTime
      : Math.max(clipStartTimeSeconds, Number(clip.duration || 0));
    const durationSeconds = Math.max(0, rawEndTimeSeconds - clipStartTimeSeconds);

    const isLooping = options.isLoopingPredicate
      ? Boolean(options.isLoopingPredicate(clip))
      : !loopingClipSet.has(clip.name);
    // 循环剪辑仅采样 [startTime, endTime) 内的 frameCount 帧（不重复烘焙与首帧同姿态的末帧），
    // 消除末帧回绕到首帧时“原地停顿 1 帧”的步态卡顿；单次剪辑保留末帧用于精确静止定格。
    const frameCount = isLooping
      ? Math.max(1, Math.round(durationSeconds * sampleFrameRate))
      : Math.max(1, Math.round(durationSeconds * sampleFrameRate) + 1);

    clipLayouts.push({
      clip,
      name: clip.name,
      startFrame: totalFrames,
      endFrame: totalFrames + frameCount - 1,
      frameCount,
      clipStartTimeSeconds,
      durationSeconds,
      sampleFrameRate,
      isLooping,
    });
    totalFrames += frameCount;
  }

  const floatData = new Float32Array(boneCount * totalFrames * FLOATS_PER_BONE);
  const rootWorldInverse = new threeNamespace.Matrix4();
  const boneInRootMatrix = new threeNamespace.Matrix4();
  const bindInverseTimesBind = new threeNamespace.Matrix4();
  const finalSkinMatrix = new threeNamespace.Matrix4();

  // 预先更新一次矩阵，取标准 glTF/Three.js 蒙皮公式所需的 bindMatrix
  animationRoot.updateMatrixWorld(true);
  const bindMatrix = skinnedMesh.bindMatrix
    ? skinnedMesh.bindMatrix.clone()
    : new threeNamespace.Matrix4();

  for (const layout of clipLayouts) {
    mixer.stopAllAction();
    const action = mixer.clipAction(layout.clip);
    action.reset();
    // 单次剪辑强制 LoopOnce + clampWhenFinished，防止采样末帧（t = duration）时回绕跳回第 0 帧
    if (!layout.isLooping && threeNamespace.LoopOnce !== undefined) {
      action.setLoop(threeNamespace.LoopOnce, 1);
      action.clampWhenFinished = true;
    } else if (threeNamespace.LoopRepeat !== undefined) {
      action.setLoop(threeNamespace.LoopRepeat, Infinity);
      action.clampWhenFinished = false;
    }
    action.play();

    const stepDivisor = layout.isLooping
      ? Math.max(1, layout.frameCount)
      : Math.max(1, layout.frameCount - 1);
    for (let localFrame = 0; localFrame < layout.frameCount; localFrame += 1) {
      const relativeSampleTime =
        layout.frameCount > 1 ? (localFrame / stepDivisor) * layout.durationSeconds : 0;
      const sampleTimeSeconds = layout.clipStartTimeSeconds + relativeSampleTime;
      mixer.setTime(sampleTimeSeconds);
      animationRoot.updateMatrixWorld(true);

      // 标准蒙皮到 animationRoot 局部空间：
      //   finalSkinMatrix = rootWorldInverse * bone.matrixWorld * boneInverses[i] * bindMatrix
      // 可自动抵消 FBX/glTF Armature 上常见的 0.01 厘米缩放与 X 轴 90° 旋转，使输出顶点直接位于 Y-up 米制空间
      rootWorldInverse.copy(animationRoot.matrixWorld).invert();
      const globalFrameIndex = layout.startFrame + localFrame;

      for (let boneIndex = 0; boneIndex < boneCount; boneIndex += 1) {
        boneInRootMatrix.multiplyMatrices(rootWorldInverse, bones[boneIndex].matrixWorld);
        bindInverseTimesBind.multiplyMatrices(boneInverses[boneIndex], bindMatrix);
        finalSkinMatrix.multiplyMatrices(boneInRootMatrix, bindInverseTimesBind);
        writeColumnMajorMatrixToAtlas(
          floatData,
          boneCount,
          globalFrameIndex,
          boneIndex,
          finalSkinMatrix.elements
        );
      }
    }
  }

  mixer.stopAllAction();

  return createBoneTextureAtlas({
    boneCount,
    totalFrames,
    sampleFrameRate,
    precision,
    boneNames,
    clips: clipLayouts.map((layout) => ({
      name: layout.name,
      startFrame: layout.startFrame,
      endFrame: layout.endFrame,
      durationSeconds: layout.durationSeconds,
      sampleFrameRate: layout.sampleFrameRate,
      isLooping: layout.isLooping,
    })),
    floatData,
  });
}

/**
 * 从已烘焙的图集创建 Three.js DataTexture（根治仅检查 HalfFloatType 常量的假探测漏洞）。
 * 强制使用 NearestFilter + 关闭 mipmap/flipY，并写入真实硬件探测依据。
 */
export function createBoneDataTexture(threeNamespace, atlas, options = {}) {
  const probe = probeHalfFloatTextureSupport({
    renderer: options.renderer || null,
    gl: options.gl || null,
    gpuDevice: options.gpuDevice || null,
    capabilities: options.capabilities || null,
  });
  const precisionDecision = resolveBoneTexturePrecision({
    precision: options.precision || atlas.precision || 'auto',
    boneCount: atlas.boneCount,
    maxSpanMeters: options.maxSpanMeters || 0,
    halfFloatProbe: probe,
  });
  const useHalfFloat =
    precisionDecision.precision === 'float16' &&
    probe.supported === true &&
    Boolean(atlas.halfData) &&
    threeNamespace.HalfFloatType !== undefined;
  const textureData = useHalfFloat ? atlas.halfData : atlas.floatData;
  const textureType = useHalfFloat ? threeNamespace.HalfFloatType : threeNamespace.FloatType;

  const dataTexture = new threeNamespace.DataTexture(
    textureData,
    atlas.textureWidth,
    atlas.textureHeight,
    threeNamespace.RGBAFormat,
    textureType
  );
  dataTexture.minFilter = threeNamespace.NearestFilter;
  dataTexture.magFilter = threeNamespace.NearestFilter;
  dataTexture.generateMipmaps = false;
  dataTexture.flipY = false;
  dataTexture.wrapS = threeNamespace.ClampToEdgeWrapping;
  dataTexture.wrapT = threeNamespace.ClampToEdgeWrapping;
  dataTexture.userData = {
    ...(dataTexture.userData || {}),
    ftPrecision: useHalfFloat ? 'float16' : 'float32',
    ftPrecisionReason: precisionDecision.reason,
    ftHalfFloatProbe: probe,
  };
  dataTexture.needsUpdate = true;
  return dataTexture;
}

/**
 * 给任意 Three.js 材质（Standard / Lambert / Basic / Depth）注入 BoneTexture 顶点蒙皮逻辑。
 */
export function patchMaterialWithBoneTexture(
  threeNamespace,
  material,
  boneDataTexture,
  atlas,
  options = {}
) {
  const isDepthMaterial = Boolean(options.isDepthMaterial);
  const enableHitFlash = options.enableHitFlash !== false && !isDepthMaterial;
  const hitFlashColor = options.hitFlashColor || [1.0, 0.85, 0.65];

  const previousOnBeforeCompile = material.onBeforeCompile;
  material.customProgramCacheKey = () =>
    `ft_bone_anim_tex_${isDepthMaterial ? 'depth' : 'color'}_${enableHitFlash ? 'flash' : 'plain'}`;

  material.onBeforeCompile = (shader, renderer) => {
    if (typeof previousOnBeforeCompile === 'function') {
      previousOnBeforeCompile.call(material, shader, renderer);
    }

    shader.uniforms.uBoneAnimationTexture = { value: boneDataTexture };
    shader.uniforms.uBoneAnimationTextureSize = {
      value: new threeNamespace.Vector2(atlas.textureWidth, atlas.textureHeight),
    };

    const skinAttributeDecls = `
attribute vec4 skinIndex;
attribute vec4 skinWeight;
${buildBoneTextureVertexDeclarations()}
`;

    shader.vertexShader = shader.vertexShader.replace(
      '#include <common>',
      `#include <common>\n${skinAttributeDecls}`
    );

    const skinningComputeSnippet = `
      vec3 animSourceNormal = ${isDepthMaterial ? 'vec3(0.0, 1.0, 0.0)' : 'objectNormal'};
      vec3 animPosCurrent, animNormCurrent;
      evaluateClipSkinning(
        position,
        animSourceNormal,
        skinIndex,
        skinWeight,
        aAnimationCurrent.xyz,
        animPosCurrent,
        animNormCurrent
      );
      vec3 animSkinnedPosition = animPosCurrent;
      ${isDepthMaterial ? '' : 'vec3 animSkinnedNormal = animNormCurrent;'}
      if (aAnimationCurrent.w > 0.001) {
        vec3 animPosNext, animNormNext;
        evaluateClipSkinning(
          position,
          animSourceNormal,
          skinIndex,
          skinWeight,
          aAnimationNext.xyz,
          animPosNext,
          animNormNext
        );
        animSkinnedPosition = mix(animPosCurrent, animPosNext, aAnimationCurrent.w);
        ${isDepthMaterial ? '' : 'animSkinnedNormal = mix(animNormCurrent, animNormNext, aAnimationCurrent.w);'}
      }
      ${isDepthMaterial ? 'transformed = animSkinnedPosition;' : 'objectNormal = normalize(animSkinnedNormal);'}
      vCustomEffectWeight = aAnimationNext.w;
    `;

    if (isDepthMaterial) {
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>\n${skinningComputeSnippet}`
      );
    } else if (shader.vertexShader.includes('#include <beginnormal_vertex>')) {
      shader.vertexShader = shader.vertexShader.replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>\n${skinningComputeSnippet}`
      );
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>\n      transformed = animSkinnedPosition;`
      );
    } else {
      // MeshBasicMaterial 等无法线通道的材质直接在 begin_vertex 应用位置蒙皮
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>\n      vec3 animPosCurrent, animNormCurrent;\n      evaluateClipSkinning(position, vec3(0.0, 1.0, 0.0), skinIndex, skinWeight, aAnimationCurrent.xyz, animPosCurrent, animNormCurrent);\n      if (aAnimationCurrent.w > 0.001) {\n        vec3 animPosNext, animNormNext;\n        evaluateClipSkinning(position, vec3(0.0, 1.0, 0.0), skinIndex, skinWeight, aAnimationNext.xyz, animPosNext, animNormNext);\n        transformed = mix(animPosCurrent, animPosNext, aAnimationCurrent.w);\n      } else {\n        transformed = animPosCurrent;\n      }\n      vCustomEffectWeight = aAnimationNext.w;`
      );
    }

    if (enableHitFlash) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <common>',
        `#include <common>\nvarying float vCustomEffectWeight;`
      );
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <dithering_fragment>',
        `gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(${hitFlashColor[0].toFixed(3)}, ${hitFlashColor[1].toFixed(3)}, ${hitFlashColor[2].toFixed(3)}), clamp(vCustomEffectWeight, 0.0, 1.0));\n#include <dithering_fragment>`
      );
    }
  };

  material.needsUpdate = true;
  return material;
}

/**
 * 创建基于 BoneTexture 的 InstancedMesh 群体渲染控制器。
 * 支持：单 DrawCall 渲染、独立动画与 CrossFade、动态阴影、受击闪白与 CPU 挂点骨骼查询。
 */
export function createInstancedAnimCrowd(
  threeNamespace,
  sourceGeometry,
  sourceMaterial,
  atlas,
  maximumInstances,
  options = {}
) {
  const geometry = sourceGeometry.clone();
  const currentArray = new Float32Array(maximumInstances * 4);
  const nextArray = new Float32Array(maximumInstances * 4);

  const currentAttribute = new threeNamespace.InstancedBufferAttribute(currentArray, 4);
  const nextAttribute = new threeNamespace.InstancedBufferAttribute(nextArray, 4);
  currentAttribute.setUsage(threeNamespace.DynamicDrawUsage);
  nextAttribute.setUsage(threeNamespace.DynamicDrawUsage);

  geometry.setAttribute('aAnimationCurrent', currentAttribute);
  geometry.setAttribute('aAnimationNext', nextAttribute);

  const boneDataTexture = options.boneDataTexture || createBoneDataTexture(threeNamespace, atlas, options);
  const material = sourceMaterial.clone();
  patchMaterialWithBoneTexture(threeNamespace, material, boneDataTexture, atlas, {
    enableHitFlash: options.enableHitFlash !== false,
    hitFlashColor: options.hitFlashColor,
  });

  const instancedMesh = new threeNamespace.InstancedMesh(geometry, material, maximumInstances);
  instancedMesh.frustumCulled = false;

  if (options.enableShadows !== false) {
    instancedMesh.castShadow = true;
    instancedMesh.receiveShadow = true;
    const depthMaterial = new threeNamespace.MeshDepthMaterial({
      depthPacking: threeNamespace.RGBADepthPacking,
    });
    patchMaterialWithBoneTexture(threeNamespace, depthMaterial, boneDataTexture, atlas, {
      isDepthMaterial: true,
    });
    instancedMesh.customDepthMaterial = depthMaterial;
  }

  const defaultClipName = options.defaultClipName || atlas.clips[0].name;
  const playbackStates = new Array(maximumInstances);
  for (let index = 0; index < maximumInstances; index += 1) {
    playbackStates[index] = createPlaybackState(atlas, defaultClipName);
    writePlaybackInstanceAttributes(playbackStates[index], atlas, index, currentArray, nextArray);
  }

  const scratchTransform = new threeNamespace.Matrix4();
  const scratchInstanceWorld = new threeNamespace.Matrix4();
  const scratchBoneLocal = new threeNamespace.Matrix4();
  const scratchPosition = new threeNamespace.Vector3();
  const scratchQuaternion = new threeNamespace.Quaternion();
  const scratchScale = new threeNamespace.Vector3(1, 1, 1);
  const scratchUpAxis = new threeNamespace.Vector3(0, 1, 0);

  return {
    mesh: instancedMesh,
    atlas,
    boneDataTexture,
    maximumInstances,
    playbackStates,

    setActiveCount(activeCount) {
      instancedMesh.count = Math.max(0, Math.min(maximumInstances, activeCount | 0));
    },

    setInstanceTransform(instanceIndex, positionX, positionY, positionZ, rotationY, scaleUniform = 1) {
      scratchPosition.set(positionX, positionY, positionZ);
      scratchQuaternion.setFromAxisAngle(scratchUpAxis, rotationY);
      scratchScale.setScalar(scaleUniform);
      scratchTransform.compose(scratchPosition, scratchQuaternion, scratchScale);
      instancedMesh.setMatrixAt(instanceIndex, scratchTransform);
      instancedMesh.instanceMatrix.needsUpdate = true;
    },

    setInstanceMatrix(instanceIndex, matrix4) {
      instancedMesh.setMatrixAt(instanceIndex, matrix4);
      instancedMesh.instanceMatrix.needsUpdate = true;
    },

    playInstanceClip(instanceIndex, clipName, clipOptions) {
      playClip(playbackStates[instanceIndex], atlas, clipName, clipOptions);
    },

    crossFadeInstanceClip(instanceIndex, clipName, durationSeconds, clipOptions) {
      crossFadeToClip(playbackStates[instanceIndex], atlas, clipName, durationSeconds, clipOptions);
    },

    setInstancePlaybackSpeed(instanceIndex, playbackSpeed) {
      playbackStates[instanceIndex].playbackSpeed = Math.max(0.1, Number(playbackSpeed) || 1);
    },

    getInstanceClipName(instanceIndex) {
      const state = playbackStates[instanceIndex];
      return state.nextClipName || state.currentClipName;
    },

    setInstanceCustomEffect(instanceIndex, effectWeight) {
      playbackStates[instanceIndex].customEffectWeight = effectWeight;
    },

    update(deltaSeconds) {
      const activeCount = instancedMesh.count;
      for (let index = 0; index < activeCount; index += 1) {
        advancePlaybackState(playbackStates[index], atlas, deltaSeconds);
        writePlaybackInstanceAttributes(playbackStates[index], atlas, index, currentArray, nextArray);
      }
      currentAttribute.needsUpdate = true;
      nextAttribute.needsUpdate = true;
    },

    /**
     * 查询某实例某骨骼在世界空间中的矩阵（用于挂载武器、灯笼、枪口特效）。
     */
    getInstanceBoneWorldMatrix(instanceIndex, boneIndex, outputMatrix4) {
      samplePlaybackBoneMatrix(playbackStates[instanceIndex], atlas, boneIndex, scratchBoneLocal.elements);
      instancedMesh.getMatrixAt(instanceIndex, scratchInstanceWorld);
      outputMatrix4.multiplyMatrices(instancedMesh.matrixWorld, scratchInstanceWorld);
      outputMatrix4.multiply(scratchBoneLocal);
      return outputMatrix4;
    },

    dispose() {
      geometry.dispose();
      material.dispose();
      if (instancedMesh.customDepthMaterial) {
        instancedMesh.customDepthMaterial.dispose();
      }
      if (!options.boneDataTexture) {
        boneDataTexture.dispose();
      }
    },
  };
}
