// MultiClipBlendTree.test.mjs — N 动作 GPU BoneTexture 混合树单元测试。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FLOATS_PER_BONE,
  createBoneTextureAtlas,
  writeColumnMajorMatrixToAtlas,
} from './BoneTextureCodec.js';
import {
  advanceMultiClipBlendState,
  buildMultiClipBlendGlslSnippet,
  buildMultiClipBlendWgslSnippet,
  createBoneMaskFromNames,
  createMultiClipBlendState,
  packMultiClipBlendBuffer,
  sampleMultiClipBoneMatrix,
  setBlendLayerWeight,
} from './MultiClipBlendTree.js';

function createTranslationMatrix(tx, ty, tz) {
  return new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    tx, ty, tz, 1,
  ]);
}

function buildSyntheticMultiClipAtlas() {
  // 3 根骨骼：0=Hips（下半身），1=Spine（上半身），2=Hand_R（上半身武器挂点）；4 条动作剪辑
  const boneCount = 3;
  const totalFrames = 8;
  const floatData = new Float32Array(boneCount * totalFrames * FLOATS_PER_BONE);

  // Clip 0: Idle (frames 0..1) -> 平移 (0, 0, 0)
  for (let frame = 0; frame <= 1; frame += 1) {
    for (let bone = 0; bone < boneCount; bone += 1) {
      writeColumnMajorMatrixToAtlas(floatData, boneCount, frame, bone, createTranslationMatrix(0, 0, 0));
    }
  }
  // Clip 1: Walk (frames 2..3) -> 平移 (10, 0, 0)
  for (let frame = 2; frame <= 3; frame += 1) {
    for (let bone = 0; bone < boneCount; bone += 1) {
      writeColumnMajorMatrixToAtlas(floatData, boneCount, frame, bone, createTranslationMatrix(10, 0, 0));
    }
  }
  // Clip 2: Strafe (frames 4..5) -> 平移 (0, 0, 20)
  for (let frame = 4; frame <= 5; frame += 1) {
    for (let bone = 0; bone < boneCount; bone += 1) {
      writeColumnMajorMatrixToAtlas(floatData, boneCount, frame, bone, createTranslationMatrix(0, 0, 20));
    }
  }
  // Clip 3: UpperSlash (frames 6..7) -> 平移 (0, 100, 0)
  for (let frame = 6; frame <= 7; frame += 1) {
    for (let bone = 0; bone < boneCount; bone += 1) {
      writeColumnMajorMatrixToAtlas(floatData, boneCount, frame, bone, createTranslationMatrix(0, 100, 0));
    }
  }

  return createBoneTextureAtlas({
    boneCount,
    totalFrames,
    sampleFrameRate: 30,
    precision: 'float32',
    boneNames: ['Hips', 'Spine_Upper', 'Hand_R'],
    clips: [
      { name: 'Idle', startFrame: 0, endFrame: 1, durationSeconds: 1.0, sampleFrameRate: 30, isLooping: true },
      { name: 'Walk', startFrame: 2, endFrame: 3, durationSeconds: 1.0, sampleFrameRate: 30, isLooping: true },
      { name: 'Strafe', startFrame: 4, endFrame: 5, durationSeconds: 1.0, sampleFrameRate: 30, isLooping: true },
      { name: 'UpperSlash', startFrame: 6, endFrame: 7, durationSeconds: 0.5, sampleFrameRate: 30, isLooping: false },
    ],
    floatData,
  });
}

test('多动作 base 层自动归一化混合权重并支持 N 个动作同时采样', () => {
  const atlas = buildSyntheticMultiClipAtlas();
  const blendState = createMultiClipBlendState(atlas, [
    { layerId: 'idle', clipName: 'Idle', weight: 1 },
    { layerId: 'walk', clipName: 'Walk', weight: 2 },
    { layerId: 'strafe', clipName: 'Strafe', weight: 1 },
  ], { maxActiveClips: 10 });

  // 权重总和 = 4：Idle=0.25, Walk=0.50 (tx=10), Strafe=0.25 (tz=20)
  const hipsMatrix = sampleMultiClipBoneMatrix(blendState, atlas, 0);
  assert.ok(Math.abs(hipsMatrix[12] - 5.0) < 0.001, `期望 tx=5.0，实际=${hipsMatrix[12]}`);
  assert.ok(Math.abs(hipsMatrix[14] - 5.0) < 0.001, `期望 tz=5.0，实际=${hipsMatrix[14]}`);

  const packed = packMultiClipBlendBuffer(blendState, atlas);
  assert.equal(packed.activeClipCount, 3);
  assert.equal(packed.baseClipCount, 3);
  assert.equal(packed.buffer.length, 40);
  assert.ok(Math.abs(packed.buffer[3] - 0.5) < 0.001, '权重最高层 Walk 应排在槽位 0 且归一化为 0.5');
});

test('上半身骨骼遮罩仅覆盖脊柱与手骨，不影响下半身移动姿态', () => {
  const atlas = buildSyntheticMultiClipAtlas();
  const upperBodyMask = createBoneMaskFromNames(atlas, ['Spine', 'Hand_R']);
  assert.equal(upperBodyMask[0], 0);
  assert.equal(upperBodyMask[1], 1);
  assert.equal(upperBodyMask[2], 1);

  const blendState = createMultiClipBlendState(atlas, [
    { layerId: 'walk', clipName: 'Walk', weight: 1.0, layerMode: 'base' },
    { layerId: 'slash', clipName: 'UpperSlash', weight: 0.5, layerMode: 'masked', boneMask: upperBodyMask },
  ]);

  advanceMultiClipBlendState(blendState, atlas, 0.2);

  // 下半身 Hips (bone 0) 遮罩为 0：保持 Walk (10, 0, 0)
  const hipsMatrix = sampleMultiClipBoneMatrix(blendState, atlas, 0);
  assert.ok(Math.abs(hipsMatrix[12] - 10.0) < 0.001);
  assert.ok(Math.abs(hipsMatrix[13] - 0.0) < 0.001);

  // 上半身 Hand_R (bone 2) 遮罩为 1 且层权重 0.5：Walk(10,0,0) 与 UpperSlash(0,100,0) 混合 -> (5, 50, 0)
  const handMatrix = sampleMultiClipBoneMatrix(blendState, atlas, 2);
  assert.ok(Math.abs(handMatrix[12] - 5.0) < 0.001);
  assert.ok(Math.abs(handMatrix[13] - 50.0) < 0.001);

  // 关闭挥刀层权重后立即回归纯 Walk
  assert.equal(setBlendLayerWeight(blendState, 'slash', 0), true);
  const handAfterReset = sampleMultiClipBoneMatrix(blendState, atlas, 2);
  assert.ok(Math.abs(handAfterReset[12] - 10.0) < 0.001);
  assert.ok(Math.abs(handAfterReset[13] - 0.0) < 0.001);
});

test('可生成 WebGL2 GLSL 与 WebGPU WGSL 的 10 动作 GPU 混合着色器算子', () => {
  const glslSnippet = buildMultiClipBlendGlslSnippet(10);
  const wgslSnippet = buildMultiClipBlendWgslSnippet(10);

  assert.ok(glslSnippet.includes('#define FT_MAX_BLEND_CLIPS 10'));
  assert.ok(glslSnippet.includes('evaluateMultiClipSkinning'));
  assert.ok(wgslSnippet.includes('FT_MAX_BLEND_CLIPS: u32 = 10u'));
  assert.ok(wgslSnippet.includes('sampleBlendedBoneRowsWgsl'));
});
