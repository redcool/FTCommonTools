// anim-texture 的单元测试：覆盖 Float16 编解码、矩阵行打包、FTAT v1 二进制往返、
// 播放状态机与剪辑边界防串色、CrossFade 蒙皮数值等价性，以及实例属性打包。
// 运行：node --test .\anim-texture\AnimTexture.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FLOATS_PER_BONE,
  createBoneTextureAtlas,
  decodeBoneTextureAtlas,
  encodeBoneTextureAtlas,
  float16ToFloat32,
  float32ToFloat16,
  packFloat32ArrayToFloat16,
  readColumnMajorMatrixFromAtlas,
  unpackFloat16ArrayToFloat32,
  writeColumnMajorMatrixToAtlas,
} from './BoneTextureCodec.js';
import {
  advancePlaybackState,
  createPlaybackState,
  crossFadeToClip,
  evaluateCpuSkinnedVertex,
  playClip,
  resolveFrameCursor,
  samplePlaybackBoneMatrix,
  writePlaybackInstanceAttributes,
} from './AnimTexturePlayback.js';
import {
  bakeBoneTextureFromThreeSkinnedMesh,
  buildBoneTextureVertexDeclarations,
  createBoneDataTexture,
} from './ThreeBoneTextureAdapter.js';
import {
  createSharedBoneTexturePool,
  probeHalfFloatTextureSupport,
  resolveBoneTexturePrecision,
} from './SharedBoneTexturePool.js';

function makeTranslationRotationYMatrix(translationX, translationY, translationZ, angleRadians) {
  const cosAngle = Math.cos(angleRadians);
  const sinAngle = Math.sin(angleRadians);
  // Three.js / OpenGL 列主序 4x4 矩阵
  return new Float32Array([
    cosAngle, 0, -sinAngle, 0,
    0, 1, 0, 0,
    sinAngle, 0, cosAngle, 0,
    translationX, translationY, translationZ, 1,
  ]);
}

function createSampleTwoBoneAtlas(precision = 'float32') {
  const boneCount = 2;
  // 剪辑 1: Idle（0..3 共 4 帧，循环，0.3s）
  // 剪辑 2: Attack（4..7 共 4 帧，单次，0.3s）
  const totalFrames = 8;
  const floatData = new Float32Array(boneCount * totalFrames * FLOATS_PER_BONE);

  for (let frame = 0; frame < 4; frame += 1) {
    writeColumnMajorMatrixToAtlas(
      floatData,
      boneCount,
      frame,
      0,
      makeTranslationRotationYMatrix(frame * 1.0, 0, 0, 0)
    );
    writeColumnMajorMatrixToAtlas(
      floatData,
      boneCount,
      frame,
      1,
      makeTranslationRotationYMatrix(0, frame * 2.0, 0, 0)
    );
  }

  for (let local = 0; local < 4; local += 1) {
    const frame = 4 + local;
    writeColumnMajorMatrixToAtlas(
      floatData,
      boneCount,
      frame,
      0,
      makeTranslationRotationYMatrix(10 + local * 2.0, 0, 0, Math.PI * 0.5)
    );
    writeColumnMajorMatrixToAtlas(
      floatData,
      boneCount,
      frame,
      1,
      makeTranslationRotationYMatrix(0, 0, 5 + local, 0)
    );
  }

  return createBoneTextureAtlas({
    boneCount,
    totalFrames,
    sampleFrameRate: 10,
    precision,
    boneNames: ['Root', 'RightHand'],
    clips: [
      { name: 'Idle', startFrame: 0, endFrame: 3, durationSeconds: 0.4, sampleFrameRate: 10, isLooping: true },
      { name: 'Attack', startFrame: 4, endFrame: 7, durationSeconds: 0.3, sampleFrameRate: 10, isLooping: false },
    ],
    floatData,
  });
}

test('Float32 与 Float16 编解码精度在预期误差内且处理边界值', () => {
  const sampleValues = [0, -0, 1, -1, 0.5, -0.25, 0.70710678, 12.375, -45.5, 0.0001220703125];
  for (const value of sampleValues) {
    const half = float32ToFloat16(value);
    const decoded = float16ToFloat32(half);
    const tolerance = Math.max(0.001, Math.abs(value) * 0.002);
    assert.ok(Math.abs(decoded - value) <= tolerance, `value=${value} decoded=${decoded}`);
  }

  // 溢出值钳制到有限最大半精度而非 Infinity
  const hugeHalf = float32ToFloat16(1e9);
  assert.ok(Number.isFinite(float16ToFloat32(hugeHalf)));

  const packed = packFloat32ArrayToFloat16(new Float32Array([1, -2.5, 0.125]));
  const unpacked = unpackFloat16ArrayToFloat32(packed);
  assert.equal(unpacked.length, 3);
  assert.ok(Math.abs(unpacked[1] - -2.5) < 1e-3);
});

test('列主序矩阵写入贴图与读回完全一致（含旋转与平移）', () => {
  const boneCount = 2;
  const totalFrames = 2;
  const floatData = new Float32Array(boneCount * totalFrames * FLOATS_PER_BONE);
  const expected = makeTranslationRotationYMatrix(3.5, -1.25, 7.75, 0.8);

  writeColumnMajorMatrixToAtlas(floatData, boneCount, 1, 1, expected);
  const actual = readColumnMajorMatrixFromAtlas(floatData, boneCount, 1, 1);

  for (let index = 0; index < 16; index += 1) {
    assert.ok(Math.abs(actual[index] - expected[index]) < 1e-6, `index=${index}`);
  }
});

test('FTAT v1 二进制往返支持 float16 与 float32 且拦截损坏魔数', () => {
  for (const precision of ['float16', 'float32']) {
    const original = createSampleTwoBoneAtlas(precision);
    const binary = encodeBoneTextureAtlas(original, { precision });
    const decoded = decodeBoneTextureAtlas(binary);

    assert.equal(decoded.boneCount, original.boneCount);
    assert.equal(decoded.totalFrames, original.totalFrames);
    assert.equal(decoded.textureWidth, original.boneCount * 3);
    assert.equal(decoded.textureHeight, original.totalFrames);
    assert.deepEqual(decoded.boneNames, original.boneNames);
    assert.equal(decoded.clips.length, 2);
    assert.equal(decoded.clipMap.get('Attack').isLooping, false);

    const tolerance = precision === 'float16' ? 0.02 : 1e-6;
    for (let index = 0; index < original.floatData.length; index += 1) {
      assert.ok(
        Math.abs(decoded.floatData[index] - original.floatData[index]) <= tolerance,
        `precision=${precision} index=${index}`
      );
    }
  }

  // 魔数损坏必须抛错
  const corrupted = new Uint8Array(32);
  assert.throws(() => decodeBoneTextureAtlas(corrupted), /魔数/);
});

test('帧游标严格限制在剪辑范围内：循环回绕首帧，单次定格末帧，不串色', () => {
  const atlas = createSampleTwoBoneAtlas('float32');
  const idleClip = atlas.clipMap.get('Idle');
  const attackClip = atlas.clipMap.get('Attack');

  // 循环剪辑末尾区间：3.5 帧应在 frame 3 与 frame 0 之间插值，绝不能碰到 frame 4（Attack）
  const wrapCursor = resolveFrameCursor(idleClip, 0.35);
  assert.equal(wrapCursor.frameIndexA, 3);
  assert.equal(wrapCursor.frameIndexB, 0);
  assert.ok(Math.abs(wrapCursor.frameFraction - 0.5) < 1e-5);
  assert.equal(wrapCursor.isFinished, false);

  // 单次剪辑超过时长后定格在 endFrame = 7
  const finishedCursor = resolveFrameCursor(attackClip, 1.2);
  assert.equal(finishedCursor.frameIndexA, 7);
  assert.equal(finishedCursor.frameIndexB, 7);
  assert.equal(finishedCursor.frameFraction, 0);
  assert.equal(finishedCursor.isFinished, true);
});

test('播放状态机支持 CrossFade、单次结束自动回队列、以及实例属性打包', () => {
  const atlas = createSampleTwoBoneAtlas('float32');
  const state = createPlaybackState(atlas, 'Idle');

  // CrossFade 到 Attack（0.2s），并在播完后自动回 Idle
  crossFadeToClip(state, atlas, 'Attack', 0.2, { queuedClipName: 'Idle', queuedCrossFadeSeconds: 0.1 });
  advancePlaybackState(state, atlas, 0.1);
  assert.equal(state.currentClipName, 'Idle');
  assert.equal(state.nextClipName, 'Attack');
  assert.ok(Math.abs(state.crossFadeWeight - 0.5) < 1e-5);

  const currentAttr = new Float32Array(8);
  const nextAttr = new Float32Array(8);
  state.customEffectWeight = 0.75;
  writePlaybackInstanceAttributes(state, atlas, 1, currentAttr, nextAttr);
  assert.ok(Math.abs(currentAttr[7] - 0.5) < 1e-5); // instance 1 的 crossFadeWeight
  assert.ok(Math.abs(nextAttr[7] - 0.75) < 1e-5);   // instance 1 的 customEffectWeight

  // 同名剪辑传入 timeOffsetSeconds 必须生效（用于大群角色错开起步相位）
  const phaseState = createPlaybackState(atlas, 'Idle');
  playClip(phaseState, atlas, 'Idle', { timeOffsetSeconds: 0.25 });
  assert.ok(Math.abs(phaseState.currentPlayTimeSeconds - 0.25) < 1e-6);

  // 再推进 0.12s 完成过渡进入 Attack（此时 Attack 已播放 0.22s）
  advancePlaybackState(state, atlas, 0.12);
  assert.equal(state.currentClipName, 'Attack');
  assert.equal(state.nextClipName, null);

  // 再推进 0.15s，Attack 播完（>0.3s）并自动触发向 Idle 的 CrossFade
  advancePlaybackState(state, atlas, 0.15);
  assert.equal(state.nextClipName, 'Idle');
});

test('CPU 骨骼采样与四骨骼线性蒙皮数值与解析解一致', () => {
  const atlas = createSampleTwoBoneAtlas('float32');
  const state = createPlaybackState(atlas, 'Idle');
  // Idle 0.15s => exactFrame = 1.5 => frame 1 与 frame 2 中点
  // bone 0 平移 X=1.5，bone 1 平移 Y=3.0
  playClip(state, atlas, 'Idle', { forceRestart: true, timeOffsetSeconds: 0.15 });

  const bone0Matrix = samplePlaybackBoneMatrix(state, atlas, 0);
  assert.ok(Math.abs(bone0Matrix[12] - 1.5) < 1e-5);

  const skinned = evaluateCpuSkinnedVertex(
    state,
    atlas,
    [1, 2, 0],
    [0, 1, 0],
    [0, 1, 0, 0],
    [0.5, 0.5, 0, 0]
  );
  // 0.5 * (1+1.5, 2, 0) + 0.5 * (1, 2+3.0, 0) = (1.75, 3.5, 0)
  assert.ok(Math.abs(skinned.position[0] - 1.75) < 1e-5);
  assert.ok(Math.abs(skinned.position[1] - 3.5) < 1e-5);
  assert.ok(Math.abs(skinned.normal[1] - 1.0) < 1e-5);
});

test('Three.js GLSL 顶点着色器片段包含核心采样与蒙皮函数', () => {
  const glsl = buildBoneTextureVertexDeclarations();
  assert.ok(glsl.includes('sampleBoneAffineRows'));
  assert.ok(glsl.includes('sampleInterpolatedBoneRows'));
  assert.ok(glsl.includes('evaluateClipSkinning'));
  assert.ok(glsl.includes('aAnimationCurrent'));
  assert.ok(glsl.includes('aAnimationNext'));
});

test('循环剪辑烘焙跳过重复末帧，保证末帧回绕首帧时无停顿卡拍；单次剪辑保留末帧', () => {
  class MinimalMatrix4 {
    constructor() {
      this.elements = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    }
    clone() {
      const copy = new MinimalMatrix4();
      copy.elements.set(this.elements);
      return copy;
    }
    copy(other) {
      this.elements.set(other.elements);
      return this;
    }
    invert() {
      return this;
    }
    multiplyMatrices(a, b) {
      this.elements.set(a.elements);
      this.elements[12] = a.elements[12] + b.elements[12];
      return this;
    }
  }

  const sampledTimes = [];
  const bone = { name: 'Hips', matrixWorld: new MinimalMatrix4() };
  const root = { matrixWorld: new MinimalMatrix4(), updateMatrixWorld() {} };
  const skinnedMesh = {
    parent: root,
    bindMatrix: new MinimalMatrix4(),
    skeleton: { bones: [bone], boneInverses: [new MinimalMatrix4()] },
  };
  const fakeThree = {
    Matrix4: MinimalMatrix4,
    AnimationMixer: class {
      stopAllAction() {}
      clipAction(clip) {
        this.activeClip = clip;
        return { reset() {}, play() {} };
      }
      setTime(timeSeconds) {
        sampledTimes.push({ clipName: this.activeClip.name, timeSeconds });
        // 周期为 duration 的循环曲线，验证末帧不会被重复采样到 t = duration
        bone.matrixWorld.elements[12] = Math.sin((timeSeconds / this.activeClip.duration) * Math.PI * 2);
      }
    },
  };

  const atlas = bakeBoneTextureFromThreeSkinnedMesh(
    fakeThree,
    skinnedMesh,
    [
      { name: 'Run', duration: 0.7 },
      { name: 'Die', duration: 0.5 },
    ],
    { sampleFrameRate: 30, nonLoopingClipNames: ['Die'], precision: 'float32' }
  );

  const runClip = atlas.clipMap.get('Run');
  const dieClip = atlas.clipMap.get('Die');
  // 0.7s * 30fps = 21 帧（循环剪辑 0..20，不重复 t=0.7）；0.5s * 30fps + 1 = 16 帧（单次剪辑保留末帧 t=0.5）
  assert.equal(runClip.endFrame - runClip.startFrame + 1, 21);
  assert.equal(dieClip.endFrame - dieClip.startFrame + 1, 16);

  const runTimes = sampledTimes.filter((entry) => entry.clipName === 'Run').map((entry) => entry.timeSeconds);
  assert.equal(runTimes[0], 0);
  assert.ok(Math.abs(runTimes[runTimes.length - 1] - (20 / 21) * 0.7) < 1e-6);

  const dieTimes = sampledTimes.filter((entry) => entry.clipName === 'Die').map((entry) => entry.timeSeconds);
  assert.equal(dieTimes[dieTimes.length - 1], 0.5);
});

test('Phase M4: 真硬件 Float16 探测、71 骨机甲自动 float32 防微颤与 SharedBoneTexturePool 4 轮 +0/+0', () => {
  // 1) 无真渲染器上下文必须诚实返回 supported=false, verifiedHardware=false（严禁假报 true）
  const unverified = probeHalfFloatTextureSupport({});
  assert.equal(unverified.supported, false);
  assert.equal(unverified.verifiedHardware, false);
  assert.equal(unverified.reason, 'no_renderer_context_unverified');

  // 2) 真实 WebGL2 渲染器能力探测返回 true；缺扩展 WebGL1 诚实返回 false；WebGPU 返回 true
  const webgl2Probe = probeHalfFloatTextureSupport({ renderer: { capabilities: { isWebGL2: true } } });
  assert.equal(webgl2Probe.supported, true);
  assert.equal(webgl2Probe.verifiedHardware, true);
  assert.equal(webgl2Probe.backend, 'webgl2');

  const webgl1NoExt = probeHalfFloatTextureSupport({ gl: { getExtension: () => null } });
  assert.equal(webgl1NoExt.supported, false);
  assert.equal(webgl1NoExt.verifiedHardware, true);

  const webgpuProbe = probeHalfFloatTextureSupport({ gpuDevice: { features: { has: () => true } } });
  assert.equal(webgpuProbe.supported, true);
  assert.equal(webgpuProbe.backend, 'webgpu');

  // 3) 71 骨 6.8m 机甲在 auto 下强制选 float32；50 骨 1.8m 人形在 WebGL2 下选 float16
  const mechPrec = resolveBoneTexturePrecision({ precision: 'auto', boneCount: 71, maxSpanMeters: 6.8, halfFloatProbe: webgl2Probe });
  assert.equal(mechPrec.precision, 'float32');
  assert.equal(mechPrec.reason, 'large_rig_anti_jitter_float32');

  const humanPrec = resolveBoneTexturePrecision({ precision: 'auto', boneCount: 50, maxSpanMeters: 1.8, halfFloatProbe: webgl2Probe });
  assert.equal(humanPrec.precision, 'float16');

  // 4) createBoneDataTexture 无真上下文绝不误用 HalfFloatType，传入 WebGL2 渲染器才用 HalfFloatType
  const fakeThree = {
    HalfFloatType: 1016,
    FloatType: 1015,
    RGBAFormat: 1023,
    NearestFilter: 1003,
    ClampToEdgeWrapping: 1001,
    DataTexture: class {
      constructor(data, w, h, fmt, type) {
        this.data = data; this.width = w; this.height = h; this.format = fmt; this.type = type;
        this.userData = {};
      }
      dispose() { this._disposed = true; }
    },
  };
  const halfAtlas = createSampleTwoBoneAtlas('float16');
  const texNoCtx = createBoneDataTexture(fakeThree, halfAtlas);
  assert.equal(texNoCtx.type, fakeThree.FloatType, '无渲染器上下文严禁假报 HalfFloatType');
  assert.equal(texNoCtx.userData.ftHalfFloatProbe.verifiedHardware, false);

  const texWebGl2 = createBoneDataTexture(fakeThree, halfAtlas, { renderer: { capabilities: { isWebGL2: true } } });
  assert.equal(texWebGl2.type, fakeThree.HalfFloatType, '真 WebGL2 上下文且 2 骨小骨架应启用 HalfFloatType');
  assert.equal(texWebGl2.userData.ftHalfFloatProbe.verifiedHardware, true);

  // 5) SharedBoneTexturePool 14 村民共享唯一贴图 + 4 轮创建/销毁严格 +0/+0
  const pool = createSharedBoneTexturePool();
  let liveTextures = 0;
  for (let round = 0; round < 4; round += 1) {
    const acquired = [];
    for (let i = 0; i < 14; i += 1) {
      acquired.push(pool.acquire('villager_50bone_v1', () => {
        liveTextures += 1;
        return { texture: { id: `tex_${round}`, dispose() { liveTextures -= 1; } }, precision: 'float16' };
      }));
    }
    assert.equal(liveTextures, 1, '14 名村民必须共享唯一 1 张 GPU BoneTexture');
    assert.equal(pool.getStats().activeEntries, 1);
    assert.equal(pool.getStats().totalRefCount, 14);
    for (let i = 0; i < 14; i += 1) pool.release('villager_50bone_v1');
    assert.equal(liveTextures, 0, `第 ${round + 1} 轮全部释放后活贴图必须归零 (+0)`);
    assert.equal(pool.getStats().activeEntries, 0);
  }
});
