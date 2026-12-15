// AnimTextureV2AndAdditive.test.mjs — TC-ACT-01 (FTAT v2 双层压缩/RFC 1950 Deflate/矩阵级非均匀守门/v1 兼容/池生命周期) + MultiClipBlendTree 4 层 additive 预算单测。

import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

import {
  createBoneTextureAtlas,
  encodeBoneTextureAtlas,
  writeColumnMajorMatrixToAtlas,
  createSharedBoneTexturePool,
  FTAT_LAYOUT,
  FTAT_COMPRESSION,
  encodeBoneTextureAtlasV2,
  decodeBoneTextureAtlasV2,
  createV2BoneDataTexture,
  buildPosQuat2TexelGlslSnippet,
  buildPosQuat2TexelWgslSnippet,
  DEFAULT_NORMAL_ACTIVE_SLOTS,
  HARD_MAX_ACTIVE_SLOTS,
  createBoneMaskFromNames,
  createMultiClipBlendState,
  upsertBlendLayer,
  resolveActiveBlendEntries,
  packMultiClipBlendBuffer,
  sampleMultiClipBoneMatrix,
} from './index.js';

function makeColumnMajorTrs(rx, ry, rz, tx, ty, tz, sx = 1, sy = 1, sz = 1) {
  const cx = Math.cos(rx), sxr = Math.sin(rx);
  const cy = Math.cos(ry), syr = Math.sin(ry);
  const cz = Math.cos(rz), szr = Math.sin(rz);
  // R = Rz * Ry * Rx
  const r00 = cz * cy, r01 = cz * syr * sxr - szr * cx, r02 = cz * syr * cx + szr * sxr;
  const r10 = szr * cy, r11 = szr * syr * sxr + cz * cx, r12 = szr * syr * cx - cz * sxr;
  const r20 = -syr, r21 = cy * sxr, r22 = cy * cx;
  return new Float32Array([
    r00 * sx, r10 * sx, r20 * sx, 0,
    r01 * sy, r11 * sy, r21 * sy, 0,
    r02 * sz, r12 * sz, r22 * sz, 0,
    tx, ty, tz, 1,
  ]);
}

function buildSyntheticAtlas({ boneCount, totalFrames, dynamicBoneCount, precision, spanMeters = 1.7 }) {
  const floatData = new Float32Array(boneCount * totalFrames * 12);
  const boneNames = Array.from({ length: boneCount }, (_, i) => `Bone_${i}`);
  for (let f = 0; f < totalFrames; f += 1) {
    const t = f / Math.max(1, totalFrames - 1);
    for (let b = 0; b < boneCount; b += 1) {
      const isDynamic = b < dynamicBoneCount;
      const rx = isDynamic ? Math.sin(t * Math.PI * 2 + b * 0.3) * 0.55 : 0.05 * (b % 3);
      const ry = isDynamic ? Math.cos(t * Math.PI * 2 + b * 0.2) * 0.45 : -0.02 * (b % 4);
      const rz = isDynamic ? Math.sin(t * Math.PI * 4 + b * 0.1) * 0.25 : 0;
      const tx = (b / boneCount) * spanMeters * 0.3 + (isDynamic ? Math.sin(t * Math.PI * 2) * 0.12 : 0);
      const ty = (b / boneCount) * spanMeters + (isDynamic ? Math.cos(t * Math.PI * 2) * 0.08 : 0);
      const tz = isDynamic ? Math.sin(t * Math.PI * 2) * 0.05 : 0.02 * (b % 5);
      writeColumnMajorMatrixToAtlas(floatData, boneCount, f, b, makeColumnMajorTrs(rx, ry, rz, tx, ty, tz, 1, 1, 1));
    }
  }
  return createBoneTextureAtlas({
    boneCount,
    totalFrames,
    sampleFrameRate: 30,
    precision,
    boneNames,
    clips: [{ name: 'MainClip', startFrame: 0, endFrame: totalFrames - 1, durationSeconds: (totalFrames - 1) / 30, sampleFrameRate: 30, isLooping: true }],
    floatData,
  });
}

test('TC-ACT-01: 50 骨人形 float16 与 71 骨 6.8m 机甲 float32 FTAT v2 双层压缩 >= 75%，Node zlib.deflateSync <-> WHATWG DecompressionStream 逐字节一致', async () => {
  // 1. 50 骨人形 float16（模拟实测 80% 常量轨比例：10 动骨 + 40 常量骨）
  const humanAtlas = buildSyntheticAtlas({ boneCount: 50, totalFrames: 45, dynamicBoneCount: 10, precision: 'float16', spanMeters: 1.7 });
  const humanEnc = await encodeBoneTextureAtlasV2(humanAtlas, {
    precision: 'float16',
    deflateFn: (buf) => zlib.deflateSync(buf, { level: 6 }),
  });
  assert.equal(humanEnc.layout, FTAT_LAYOUT.POS_QUAT_2TEXEL);
  assert.equal(humanEnc.compression, FTAT_COMPRESSION.ZLIB_RFC1950);
  assert.equal(humanEnc.warnings.length, 0);
  assert.ok(humanEnc.stats.savingsRatio >= 0.75, `期望 50 骨人形压缩率 >= 75%，实得 ${(humanEnc.stats.savingsRatio * 100).toFixed(1)}%`);
  assert.equal(humanEnc.stats.constBoneCount, 40);

  // 强制走浏览器原生 WHATWG DecompressionStream('deflate') 解码（不传 inflateFn）
  const humanDec = await decodeBoneTextureAtlasV2(humanEnc.bytes);
  assert.equal(humanDec.version, 2);
  assert.equal(humanDec.layout, FTAT_LAYOUT.POS_QUAT_2TEXEL);
  assert.equal(humanDec.texelsPerBone, 2);
  assert.equal(humanDec.textureWidth, 100);
  let maxHumanRotErr = 0;
  let maxHumanPosErr = 0;
  for (let i = 0; i < humanAtlas.boneCount * humanAtlas.totalFrames; i += 1) {
    const off = i * 12;
    for (let c = 0; c < 12; c += 1) {
      const err = Math.abs(humanDec.floatData[off + c] - humanAtlas.floatData[off + c]);
      if (c === 3 || c === 7 || c === 11) maxHumanPosErr = Math.max(maxHumanPosErr, err);
      else maxHumanRotErr = Math.max(maxHumanRotErr, err);
    }
  }
  assert.ok(maxHumanRotErr < 4e-3, `50 骨 float16 旋转矩阵误差过大: ${maxHumanRotErr}`);
  assert.ok(maxHumanPosErr < 4e-3, `50 骨 float16 平移误差过大: ${maxHumanPosErr}`);

  // 2. 71 骨 6.8m 机甲 float32（12 动骨 + 59 常量装甲骨）
  const mechAtlas = buildSyntheticAtlas({ boneCount: 71, totalFrames: 60, dynamicBoneCount: 12, precision: 'float32', spanMeters: 6.8 });
  const mechEnc = await encodeBoneTextureAtlasV2(mechAtlas, {
    precision: 'float32',
    deflateFn: (buf) => zlib.deflateSync(buf, { level: 6 }),
  });
  assert.equal(mechEnc.layout, FTAT_LAYOUT.POS_QUAT_2TEXEL);
  assert.equal(mechEnc.warnings.length, 0);
  assert.ok(mechEnc.stats.savingsRatio >= 0.75, `期望 71 骨机甲压缩率 >= 75%，实得 ${(mechEnc.stats.savingsRatio * 100).toFixed(1)}%`);

  const mechDec = await decodeBoneTextureAtlasV2(mechEnc.bytes);
  assert.equal(mechDec.precision, 'float32');
  let maxMechRotErr = 0;
  let maxMechPosErr = 0;
  for (let i = 0; i < mechAtlas.boneCount * mechAtlas.totalFrames; i += 1) {
    const off = i * 12;
    for (let c = 0; c < 12; c += 1) {
      const err = Math.abs(mechDec.floatData[off + c] - mechAtlas.floatData[off + c]);
      if (c === 3 || c === 7 || c === 11) maxMechPosErr = Math.max(maxMechPosErr, err);
      else maxMechRotErr = Math.max(maxMechRotErr, err);
    }
  }
  assert.ok(maxMechRotErr < 1e-5, `71 骨机甲旋转误差超 1e-5: ${maxMechRotErr}`);
  assert.ok(maxMechPosErr < 1e-5, `71 骨机甲平移误差超 1e-5m: ${maxMechPosErr}`);
});

test('TC-ACT-01 守门：非均匀缩放/负行列式自动回退 layout=1 并告警（strictV2 抛错）、禁混 deflate-raw、100% 兼容 FTAT v1 与共享池 4 轮 +0/+0', async () => {
  // 1. 非均匀缩放骨架（Bone_2 sx=1.0, sy=1.15, sz=1.0）
  const anisoAtlas = buildSyntheticAtlas({ boneCount: 6, totalFrames: 8, dynamicBoneCount: 2, precision: 'float32' });
  writeColumnMajorMatrixToAtlas(anisoAtlas.floatData, 6, 3, 2, makeColumnMajorTrs(0.2, 0.1, 0, 0.5, 1.0, 0.2, 1.0, 1.15, 1.0));

  const fallbackEnc = await encodeBoneTextureAtlasV2(anisoAtlas, { precision: 'float32' });
  assert.equal(fallbackEnc.layout, FTAT_LAYOUT.MATRIX_3X4);
  assert.equal(fallbackEnc.warnings.length, 1);
  assert.equal(fallbackEnc.warnings[0].code, 'FTAT_V2_FALLBACK_MATRIX3X4');
  assert.equal(fallbackEnc.warnings[0].reason, 'non_uniform_scale');
  assert.equal(fallbackEnc.warnings[0].boneName, 'Bone_2');
  assert.equal(fallbackEnc.warnings[0].frameIndex, 3);

  const fallbackDec = await decodeBoneTextureAtlasV2(fallbackEnc.bytes);
  assert.equal(fallbackDec.layout, FTAT_LAYOUT.MATRIX_3X4);
  assert.equal(fallbackDec.texelsPerBone, 3);
  const off = (3 * 6 + 2) * 12;
  assert.ok(Math.abs(fallbackDec.floatData[off + 5] - anisoAtlas.floatData[off + 5]) < 1e-5, '回退 layout=1 后必须零压扁精确还原');

  await assert.rejects(
    () => encodeBoneTextureAtlasV2(anisoAtlas, { precision: 'float32', strictV2: true }),
    /非均匀\/剪切守门拦截/
  );

  // 2. 镜像负行列式 det < 0 守门
  const mirrorAtlas = buildSyntheticAtlas({ boneCount: 4, totalFrames: 4, dynamicBoneCount: 1, precision: 'float32' });
  writeColumnMajorMatrixToAtlas(mirrorAtlas.floatData, 4, 1, 1, makeColumnMajorTrs(0, 0, 0, 0, 0, 0, -1, 1, 1));
  const mirrorEnc = await encodeBoneTextureAtlasV2(mirrorAtlas, { precision: 'float32' });
  assert.equal(mirrorEnc.layout, FTAT_LAYOUT.MATRIX_3X4);
  assert.equal(mirrorEnc.warnings[0].reason, 'negative_determinant_mirror');

  // 3. 严禁混用 deflate-raw
  const cleanAtlas = buildSyntheticAtlas({ boneCount: 4, totalFrames: 4, dynamicBoneCount: 1, precision: 'float32' });
  await assert.rejects(
    () => encodeBoneTextureAtlasV2(cleanAtlas, { deflateFn: (buf) => zlib.deflateRawSync(buf) }),
    /RFC 1950 Zlib/
  );

  // 4. FTAT v1 100% 向下兼容
  const v1Bytes = encodeBoneTextureAtlas(cleanAtlas, { precision: 'float32' });
  const v1Dec = await decodeBoneTextureAtlasV2(v1Bytes);
  assert.equal(v1Dec.version, 1);
  assert.equal(v1Dec.layout, FTAT_LAYOUT.MATRIX_3X4);
  assert.equal(v1Dec.boneCount, 4);

  // 5. SharedBoneTexturePool 4 轮 acquire/release +0/+0 + GLSL/WGSL 片段检验
  const fakeThree = {
    RGBAFormat: 1023,
    HalfFloatType: 1016,
    FloatType: 1015,
    NearestFilter: 1003,
    DataTexture: class {
      constructor(data, width, height, format, type) {
        this.data = data; this.width = width; this.height = height; this.format = format; this.type = type; this.disposed = false;
      }
      dispose() { this.disposed = true; }
    },
  };
  const v2Enc = await encodeBoneTextureAtlasV2(cleanAtlas, { precision: 'float16' });
  const v2Atlas = await decodeBoneTextureAtlasV2(v2Enc.bytes);
  const pool = createSharedBoneTexturePool();
  for (let round = 0; round < 4; round += 1) {
    const a = pool.acquire('humanoid_v2', () => ({
      atlas: v2Atlas,
      texture: createV2BoneDataTexture(fakeThree, v2Atlas, { capabilities: { isWebGL2: true } }),
    }));
    const b = pool.acquire('humanoid_v2');
    assert.equal(b.reused, true);
    assert.equal(a.texture.width, cleanAtlas.boneCount * 2);
    pool.release('humanoid_v2');
    const lastRel = pool.release('humanoid_v2');
    assert.equal(lastRel.disposed, true);
    assert.equal(a.texture.disposed, true);
  }
  const stats = pool.getStats();
  assert.equal(stats.activeEntries, 0);
  assert.equal(stats.createdCount, 4);
  assert.equal(stats.disposedCount, 4);

  const glsl = buildPosQuat2TexelGlslSnippet();
  const wgsl = buildPosQuat2TexelWgslSnippet();
  assert.match(glsl, /ftSampleBonePosQuat/);
  assert.match(glsl, /dot\(qA, qB\) < 0\.0/);
  assert.match(wgsl, /fn ftSampleBonePosQuatWgsl/);
});

test('MultiClipBlendTree 4 层 additive 模式叠加精确与 <=5 常态 / <=10 硬上限裁剪最低权重 Additive 槽', () => {
  const boneCount = 4;
  const totalFrames = 6;
  const floatData = new Float32Array(boneCount * totalFrames * 12);
  for (let f = 0; f < totalFrames; f += 1) {
    for (let b = 0; b < boneCount; b += 1) {
      // Frame 0..1: Base (tx=1.0), Frame 2..3: Masked (tx=3.0), Frame 4: AddRef (tx=0), Frame 5: AddRecoil (tx=-0.4)
      const tx = f <= 1 ? 1.0 : f <= 3 ? 3.0 : f === 4 ? 0.0 : -0.4;
      writeColumnMajorMatrixToAtlas(floatData, boneCount, f, b, makeColumnMajorTrs(0, 0, 0, tx, 0, 0));
    }
  }
  const atlas = createBoneTextureAtlas({
    boneCount,
    totalFrames,
    sampleFrameRate: 30,
    precision: 'float32',
    boneNames: ['Hips', 'Spine', 'Shoulder_L', 'Shoulder_R'],
    clips: [
      { name: 'BaseWalk', startFrame: 0, endFrame: 1, durationSeconds: 1 / 30, sampleFrameRate: 30, isLooping: true },
      { name: 'UpperAim', startFrame: 2, endFrame: 3, durationSeconds: 1 / 30, sampleFrameRate: 30, isLooping: true },
      { name: 'CannonRecoil', startFrame: 4, endFrame: 5, durationSeconds: 1 / 30, sampleFrameRate: 30, isLooping: false },
    ],
    floatData,
  });

  const shoulderLMask = createBoneMaskFromNames(atlas, ['Shoulder_L'], 0, 1);
  const state = createMultiClipBlendState(atlas, [
    { layerId: 'base', clipName: 'BaseWalk', layerMode: 'base', weight: 1 },
    { layerId: 'cannonL', clipName: 'CannonRecoil', layerMode: 'additive', weight: 0.5, boneMask: shoulderLMask, referenceFrame: 4, playTimeSeconds: 1 / 30 },
  ], { maxActiveClips: HARD_MAX_ACTIVE_SLOTS, normalSlotBudget: DEFAULT_NORMAL_ACTIVE_SLOTS });

  // Shoulder_L: Base(1.0) + (Add(-0.4) - Ref(0.0)) * 0.5 = 0.8；Hips 不在遮罩内仍为 1.0
  const mShoulderL = sampleMultiClipBoneMatrix(state, atlas, 2);
  const mHips = sampleMultiClipBoneMatrix(state, atlas, 0);
  assert.ok(Math.abs(mShoulderL[12] - 0.8) < 1e-5, `期望 Shoulder_L tx=0.8，实得 ${mShoulderL[12]}`);
  assert.ok(Math.abs(mHips[12] - 1.0) < 1e-5, `期望 Hips tx=1.0，实得 ${mHips[12]}`);

  // 压测 12 个活跃层 -> 强制硬限 <= 10 槽，且优先裁剪最低优先级/最低权重 additive 槽
  const stressState = createMultiClipBlendState(atlas, [], { maxActiveClips: 12 });
  assert.equal(stressState.maxActiveClips, HARD_MAX_ACTIVE_SLOTS);
  for (let i = 0; i < 4; i += 1) upsertBlendLayer(stressState, atlas, { layerId: `base_${i}`, clipName: 'BaseWalk', layerMode: 'base', weight: 1 });
  for (let i = 0; i < 2; i += 1) upsertBlendLayer(stressState, atlas, { layerId: `mask_${i}`, clipName: 'UpperAim', layerMode: 'masked', boneMask: shoulderLMask, weight: 0.8 });
  for (let i = 0; i < 6; i += 1) upsertBlendLayer(stressState, atlas, { layerId: `add_${i}`, clipName: 'CannonRecoil', layerMode: 'additive', weight: 0.1 * (i + 1), priority: i });

  const resolved = resolveActiveBlendEntries(stressState, atlas);
  assert.equal(resolved.stats.totalActiveSlots, 10);
  assert.equal(resolved.stats.exceededNormalBudget, true);
  assert.equal(resolved.stats.trimmedAdditiveCount, 2);
  assert.deepEqual(resolved.stats.trimmedLayerIds.sort(), ['add_0', 'add_1']);

  const packed = packMultiClipBlendBuffer(stressState, atlas);
  assert.equal(packed.activeClipCount, 10);
  assert.equal(packed.additiveClipCount, 4);
  assert.equal(packed.trimmedAdditiveCount, 2);
});
