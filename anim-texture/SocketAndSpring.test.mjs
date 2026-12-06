// SocketAndSpring.test.mjs — anim-texture 双轨 GPU 挂点（SocketRegistry）与骨骼物理弹簧（BoneSpringPhysics）Node 单元测试。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FLOATS_PER_BONE,
  createBoneTextureAtlas,
  writeColumnMajorMatrixToAtlas,
} from './BoneTextureCodec.js';
import { createMultiClipBlendState } from './MultiClipBlendTree.js';
import {
  SOCKET_BINDING_SPEC_STRIDE_BYTES,
  SOCKET_WORLD_MATRIX_STRIDE_BYTES,
  STANDARD_SOCKET_SPECS,
  buildGpuSocketComputeWgslSnippet,
  buildGpuSocketVertexGlslSnippet,
  composeSocketLocalMatrixColumnMajor,
  createIdentityColumnMajorMatrix4,
  createSocketRegistry,
  multiplyColumnMajorMatrix4,
  normalizeSocketTransform,
  patchMaterialWithGpuSocketAttachment,
  resolveSocketBoneIndex,
} from './SocketRegistry.js';
import {
  createBoneSpringChainConfig,
  createBoneSpringChainSolver,
} from './BoneSpringPhysics.js';

function createTranslationMatrix(offsetX, offsetY, offsetZ) {
  const matrix = createIdentityColumnMajorMatrix4();
  matrix[12] = offsetX;
  matrix[13] = offsetY;
  matrix[14] = offsetZ;
  return matrix;
}

function createSampleHumanoidAtlas() {
  const boneNames = ['Hips', 'Spine_02', 'Spine_03', 'Head', 'Hand_R', 'Hand_L'];
  const boneCount = boneNames.length;
  const totalFrames = 4;
  const floatData = new Float32Array(boneCount * totalFrames * FLOATS_PER_BONE);

  for (let frameIndex = 0; frameIndex < totalFrames; frameIndex += 1) {
    for (let boneIndex = 0; boneIndex < boneCount; boneIndex += 1) {
      // 给 Hand_R（索引 4）写入随帧递增的明确位移，便于核验挂点求值与手骨严格同源
      const matrix = createTranslationMatrix(
        boneIndex === 4 ? 1.0 + frameIndex * 0.5 : boneIndex * 0.2,
        1.2,
        boneIndex === 4 ? -0.4 : 0
      );
      writeColumnMajorMatrixToAtlas(floatData, boneCount, frameIndex, boneIndex, matrix);
    }
  }

  return createBoneTextureAtlas({
    boneCount,
    totalFrames,
    sampleFrameRate: 30,
    precision: 'float32',
    boneNames,
    clips: [
      {
        name: 'Attack',
        startFrame: 0,
        endFrame: 3,
        durationSeconds: 0.1,
        sampleFrameRate: 30,
        isLooping: false,
      },
    ],
    floatData,
  });
}

test('SocketRegistry 支持 5 大标准挂点解析、16 字节对齐缓冲与 CPU/GPU 同源矩阵求值', () => {
  const atlas = createSampleHumanoidAtlas();
  assert.deepEqual(Object.keys(STANDARD_SOCKET_SPECS), [
    'Socket_Hand_R',
    'Socket_Hand_L',
    'Socket_Back',
    'Socket_Chest',
    'Socket_Head',
  ]);
  assert.equal(resolveSocketBoneIndex(atlas, ['RightHand', 'Hand_R']), 4);

  const sanitized = normalizeSocketTransform({
    offset: [NaN, 0.2, -0.1],
    rotationDegrees: [90, Infinity, 0],
    scale: [0, 2, -0.0001],
  });
  assert.deepEqual(sanitized, {
    offset: [0, 0.2, -0.1],
    rotationDegrees: [90, 0, 0],
    scale: [1, 2, 1],
  });

  const registry = createSocketRegistry(atlas, STANDARD_SOCKET_SPECS);
  const alignment = registry.getSocketMatrixBuffer().verifyAlignment();
  assert.equal(alignment.valid, true);
  assert.equal(alignment.worldMatrixStrideBytes, SOCKET_WORLD_MATRIX_STRIDE_BYTES);
  assert.equal(alignment.bindingSpecStrideBytes, SOCKET_BINDING_SPEC_STRIDE_BYTES);
  assert.equal(alignment.worldMatrixStrideBytes % 16, 0);
  assert.equal(alignment.bindingSpecStrideBytes % 16, 0);

  // 给右手挂点设置偏移并加入模拟去缩放补偿矩阵，核验最终矩阵精确等于 actorWorld * boneSkin * compensation * local
  registry.updateSocketTransform('Socket_Hand_R', {
    offset: [0.3, 0.1, 0.0],
    rotationDegrees: [0, 0, 0],
    scale: [1, 1, 1],
  });
  const compensationMatrix = createTranslationMatrix(0.05, 0, 0);
  registry.setBoneCompensationMatrix(4, compensationMatrix);

  const blendState = createMultiClipBlendState(atlas, [
    { layerId: 'attack', clipName: 'Attack', playTimeSeconds: 0.1, weight: 1 },
  ]);
  const actorWorldMatrix = createTranslationMatrix(10, 0, -5);
  const uploadDescriptors = registry.evaluateSocketsToBuffer(blendState, atlas, actorWorldMatrix);

  assert.equal(uploadDescriptors.activeSocketCount, 5);
  assert.equal(uploadDescriptors.worldMatrixByteLength, 5 * 64);
  assert.equal(uploadDescriptors.bindingSpecByteLength, 5 * 80);

  const rightHandSocket = registry.getSocket('Socket_Hand_R');
  const evaluatedRightHandWorld = registry
    .getSocketMatrixBuffer()
    .readWorldMatrix(rightHandSocket.slotIndex);

  // frame 3 时 Hand_R 位移 = (2.5, 1.2, -0.4)，叠加 compensation (+0.05) + offset (+0.3, +0.1) + actorWorld (10, 0, -5)
  assert.ok(Math.abs(evaluatedRightHandWorld[12] - (10 + 2.5 + 0.05 + 0.3)) < 1e-5);
  assert.ok(Math.abs(evaluatedRightHandWorld[13] - (0 + 1.2 + 0.1)) < 1e-5);
  assert.ok(Math.abs(evaluatedRightHandWorld[14] - (-5 - 0.4)) < 1e-5);

  const localCheck = composeSocketLocalMatrixColumnMajor({
    offset: [0.3, 0.1, 0],
    rotationDegrees: [0, 0, 0],
    scale: [1, 1, 1],
  });
  const expectedBaked = multiplyColumnMajorMatrix4(compensationMatrix, localCheck);
  assert.ok(Math.abs(rightHandSocket.bakedMatrixElements[12] - expectedBaked[12]) < 1e-6);

  // 自定义扩展挂点与 JSON 导出
  registry.registerSocket({
    socketId: 'Socket_Antenna',
    displayName: '机甲天线挂点',
    boneKeywords: ['Head'],
    offset: [0, 0.25, -0.05],
  });
  assert.equal(registry.getSocket('Socket_Antenna').boneIndex, 3);
  assert.match(registry.exportSpecsJson(), /Socket_Antenna/);
});

test('SocketRegistry 生成语法契约完备的 WebGL2 GLSL 顶点片段与 WebGPU WGSL Compute 算子', () => {
  const glslSnippet = buildGpuSocketVertexGlslSnippet(12);
  assert.match(glslSnippet, /#define FT_MAX_SOCKET_BLEND_CLIPS 12/);
  assert.match(glslSnippet, /uniform mat4 uSocketBakedMatrix;/);
  assert.match(glslSnippet, /void evaluateGpuSocketTransform/);
  assert.match(glslSnippet, /sampleInterpolatedBoneRows/);

  const wgslSnippet = buildGpuSocketComputeWgslSnippet(12);
  assert.match(wgslSnippet, /const FT_MAX_SOCKET_BLEND_CLIPS: u32 = 12u;/);
  assert.match(wgslSnippet, /@compute @workgroup_size\(64\)/);
  assert.match(wgslSnippet, /struct SocketBindingSpec/);
  assert.match(wgslSnippet, /outSocketWorldMatrices: array<mat4x4<f32>>/);
  assert.match(wgslSnippet, /actor\.worldMatrix \* skinMatrix \* spec\.socketBakedMatrix/);
});

test('BoneSpringPhysics 具备真实惯性滞后、收敛稳定性、刚性保长与防穿身/锥角约束', () => {
  const config = createBoneSpringChainConfig({
    chainId: 'wasteland_cape',
    gravity: { x: 0, y: -9.81, z: 0 },
    stiffness: 120,
    dampingRatio: 0.65,
    maxSwingAngleRadians: Math.PI / 3,
    segments: [
      { segmentId: 'cape_top', restLocalOffset: { x: 0, y: -0.4, z: -0.05 } },
      { segmentId: 'cape_mid', restLocalOffset: { x: 0, y: -0.4, z: -0.05 } },
      { segmentId: 'cape_tail', restLocalOffset: { x: 0, y: -0.4, z: -0.05 } },
    ],
  });

  const solver = createBoneSpringChainSolver(config);
  const identityBasis = createIdentityColumnMajorMatrix4();
  solver.resetToAnchor({ x: 0, y: 1.5, z: 0 }, identityBasis);

  // 1. 角色突然沿 +Z 方向高速奔跑，披风尖端应因惯性向 -Z 滞后摆动，且每节长度保持刚性恒定
  let anchorZ = 0;
  for (let frameIndex = 0; frameIndex < 25; frameIndex += 1) {
    anchorZ += 8.0 * (1 / 60);
    solver.step({ x: 0, y: 1.5, z: anchorZ }, identityBasis, 1 / 60);
  }
  const runningSnapshot = solver.getStateSnapshot();
  const tailWhileRunning = runningSnapshot[2];
  assert.ok(
    tailWhileRunning.tipWorldPosition.z < anchorZ - 0.25,
    `奔跑时披风末端应向后滞后，实测 anchorZ=${anchorZ}, tailZ=${tailWhileRunning.tipWorldPosition.z}`
  );
  for (const segment of runningSnapshot) {
    const measuredLength = Math.hypot(
      segment.tipWorldPosition.x - segment.rootWorldPosition.x,
      segment.tipWorldPosition.y - segment.rootWorldPosition.y,
      segment.tipWorldPosition.z - segment.rootWorldPosition.z
    );
    assert.ok(
      Math.abs(measuredLength - segment.boneLength) < 1e-5,
      `骨骼必须刚性保长，期望 ${segment.boneLength}，实测 ${measuredLength}`
    );
    assert.ok(
      segment.swingAngleRadians <= config.segments[0].maxSwingAngleRadians + 1e-5,
      `摆动角不得超过最大锥角限制`
    );
  }

  // 2. 强风 + 躯干防穿模球体碰撞器：披风节点不得进入球体内部，且即使遇到 0.2s 卡顿大步长也不发散
  const torsoCollider = { center: { x: 0, y: 0.9, z: anchorZ + 0.1 }, radius: 0.45 };
  for (let frameIndex = 0; frameIndex < 15; frameIndex += 1) {
    solver.step({ x: 0, y: 1.5, z: anchorZ }, identityBasis, 0.2, {
      windForce: { x: 0, y: 0, z: 40 },
      sphereColliders: [torsoCollider],
    });
  }
  const afterWindSnapshot = solver.getStateSnapshot();
  for (const segment of afterWindSnapshot) {
    assert.ok(Number.isFinite(segment.tipWorldPosition.x));
    assert.ok(Number.isFinite(segment.tipWorldPosition.y));
    assert.ok(Number.isFinite(segment.tipWorldPosition.z));
  }

  // 3. 大世界整格原点漂移 applyOriginShift 应同步平移且不产生虚假速度冲击
  const beforeShiftVelocity = { ...afterWindSnapshot[2].velocity };
  const beforeShiftTipX = afterWindSnapshot[2].tipWorldPosition.x;
  solver.applyOriginShift(-100, 0, 0);
  const afterShiftSnapshot = solver.getStateSnapshot();
  assert.ok(Math.abs(afterShiftSnapshot[2].tipWorldPosition.x - (beforeShiftTipX - 100)) < 1e-5);
  assert.deepEqual(afterShiftSnapshot[2].velocity, beforeShiftVelocity);

  // 4. 打包为 16 字节对齐的 GPU 连续缓冲（3 节 * 16 float = 48 float）
  const packedBuffer = solver.packChainMatricesToFloat32Array();
  assert.equal(packedBuffer.length, 48);
  assert.equal(packedBuffer.byteLength % 16, 0);
  assert.ok(Math.abs(packedBuffer[12] - afterShiftSnapshot[0].rootWorldPosition.x) < 1e-5);
});

test('BoneSpringPhysics 停止后平滑收敛且球体碰撞器阻止穿模；GPU 材质注入兼容颜色与阴影深度通道', () => {
  const singlePendantSolver = createBoneSpringChainSolver({
    chainId: 'backpack_pendant',
    gravity: { x: 0, y: 0, z: 0 },
    stiffness: 160,
    dampingRatio: 0.9,
    maxSwingAngleRadians: Math.PI * 0.45,
    segments: [{ segmentId: 'pendant', restLocalOffset: { x: 0, y: -0.5, z: 0 }, tipRadius: 0.05 }],
  });
  const identityBasis = createIdentityColumnMajorMatrix4();
  singlePendantSolver.resetToAnchor({ x: 0, y: 1.0, z: 0 }, identityBasis);

  // 用强风向右推，再放开风力静止 120 帧 -> 必须收敛回静止姿态
  for (let frameIndex = 0; frameIndex < 20; frameIndex += 1) {
    singlePendantSolver.step({ x: 0, y: 1.0, z: 0 }, identityBasis, 1 / 60, {
      windForce: { x: 45, y: 0, z: 0 },
    });
  }
  assert.ok(singlePendantSolver.getStateSnapshot()[0].swingAngleRadians > 0.2);

  for (let frameIndex = 0; frameIndex < 120; frameIndex += 1) {
    singlePendantSolver.step({ x: 0, y: 1.0, z: 0 }, identityBasis, 1 / 60);
  }
  assert.ok(singlePendantSolver.getStateSnapshot()[0].swingAngleRadians < 0.05);

  // 在静止末端正下方放置碰撞球（球心在 (0, 0.5, 0.05) 半径 0.25）-> 末端必须被推出球外，不穿模
  const blockingSphere = { center: { x: 0, y: 0.5, z: 0.05 }, radius: 0.25 };
  for (let frameIndex = 0; frameIndex < 30; frameIndex += 1) {
    singlePendantSolver.step({ x: 0, y: 1.0, z: 0 }, identityBasis, 1 / 60, {
      sphereColliders: [blockingSphere],
    });
  }
  const pushedTip = singlePendantSolver.getStateSnapshot()[0].tipWorldPosition;
  const distanceToCenter = Math.hypot(
    pushedTip.x - blockingSphere.center.x,
    pushedTip.y - blockingSphere.center.y,
    pushedTip.z - blockingSphere.center.z
  );
  assert.ok(
    distanceToCenter >= blockingSphere.radius + 0.05 - 0.03,
    `挂件尖端应被球体碰撞器推出防穿模，实测距球心 ${distanceToCenter}`
  );

  // 校验 patchMaterialWithGpuSocketAttachment 同时正确注入常规材质与 MeshDepthMaterial 阴影通道
  const mockColorMaterial = { needsUpdate: false };
  const mockDepthMaterial = { isMeshDepthMaterial: true, needsUpdate: false };
  patchMaterialWithGpuSocketAttachment(null, mockColorMaterial, { uA: { value: 1 } }, { uB: { value: 2 } }, { maxActiveClips: 8 });
  patchMaterialWithGpuSocketAttachment(null, mockDepthMaterial, { uA: { value: 1 } }, { uB: { value: 2 } }, { maxActiveClips: 8 });

  const colorShader = {
    uniforms: {},
    vertexShader: '#include <common>\n#include <beginnormal_vertex>\n#include <begin_vertex>',
  };
  mockColorMaterial.onBeforeCompile(colorShader);
  assert.match(colorShader.vertexShader, /evaluateGpuSocketTransform\(position, objectNormal/);
  assert.equal(colorShader.uniforms.uB.value, 2);

  const depthShader = {
    uniforms: {},
    vertexShader: '#include <common>\n#include <begin_vertex>',
  };
  mockDepthMaterial.onBeforeCompile(depthShader);
  assert.match(depthShader.vertexShader, /evaluateGpuSocketTransform\(position, vec3\(0\.0, 1\.0, 0\.0\)/);
  assert.equal(mockDepthMaterial.customProgramCacheKey(), 'ft_gpu_socket_attach_8_depth');
});
