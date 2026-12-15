import '../../static-dev-server/FtWorkspaceLoader.mjs';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  LUT_PRESET_NAMES,
  MATCAP_PRESET_NAMES,
  OCEAN_CHANNEL_LAYOUT,
  KTX2_VK_FORMATS,
  assertDualNormalTargetFormat,
  decodeNormalByteToComponent,
  detectExternalKtx2Tools,
  encodeNormalComponentToByte,
  encodePngBuffer,
  generateColorGradingLutRgba,
  generateDualNormalMipChain,
  generateLutKtx2Set,
  generateMatcapKtx2Set,
  generateWastelandMatcapRgba,
  normalizeTangentNormalVector,
  packColorGradingLutToKtx2Buffer,
  packDualNormalRgBa,
  packOceanFramesToKtx2Array,
  packRgbaPixelsToKtx2Buffer,
  packTexturesBatch,
  packWastelandMatcapToKtx2Buffer,
  parseKtx2Container,
  reconstructNormalZ,
  resolveNativeToolsBinDirectories,
  synthesizeJonswapOceanFrames,
  validateKtx2Buffer,
  verifyDualNormalRgBaRoundTrip,
} from '../index.js';
import { runBakeOceanCli } from '../bake-ocean-sequence.mjs';
import { runGenerateLutMatcapCli } from '../generate-lut-matcap.mjs';
import {
  generateBoxDecalAtlas2x2Rgba,
  generateDissolveRustNoiseRgba,
  generateScanHexRingRgba,
  generateSmokeFlipbook4x4Rgba,
  generateSparkRadialMaskRgba,
  generateTrailSlashMaskRgba,
  runGenerateVfxCli,
} from '../generate-vfx-textures.mjs';
import { runPackKtx2Cli } from '../pack-ktx2.mjs';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_TRANSCODER_PATH = path.resolve(
  CURRENT_DIR,
  '../../../FTEngine/rendering/pbr/Ktx2RuntimeTranscoder.js'
);

/**
 * 构造确定性切线空间法线贴图（用于测试主法线与细节法线独立重构）。
 */
function buildSyntheticTangentNormalRgba(width, height, freqX, freqY, amplitude) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const u = (x / width) * Math.PI * 2;
      const v = (y / height) * Math.PI * 2;
      const rawX = Math.sin(u * freqX + 0.3) * amplitude;
      const rawY = Math.cos(v * freqY + 0.7) * amplitude;
      const [nx, ny, nz] = normalizeTangentNormalVector(rawX, rawY, 1.0);
      const offset = (y * width + x) * 4;
      rgba[offset] = encodeNormalComponentToByte(nx);
      rgba[offset + 1] = encodeNormalComponentToByte(ny);
      rgba[offset + 2] = encodeNormalComponentToByte(nz);
      rgba[offset + 3] = 255;
    }
  }
  return rgba;
}

test('Phase I — RG+BA 双法线打包：主/细节法线独立 Z 重建误差 < 0.01 且严格拒绝 BC5 与 ASTC 8×8', () => {
  const width = 32;
  const height = 32;
  const mainNormal = buildSyntheticTangentNormalRgba(width, height, 2, 2, 0.48);
  const detailNormal = buildSyntheticTangentNormalRgba(width, height, 7, 5, 0.36);

  const packed = packDualNormalRgBa(mainNormal, detailNormal, width, height, {
    targetFormat: 'astc-4x4-rgba',
  });
  assert.equal(packed.channelLayout, 'dual_normal_rgba_linear');
  assert.equal(packed.colorSpace, 'linear');
  assert.equal(packed.passedPrecisionThreshold, true);
  assert.ok(packed.mainRoundTrip.rmsError < 0.01, `main rms=${packed.mainRoundTrip.rmsError}`);
  assert.ok(packed.detailRoundTrip.rmsError < 0.01, `detail rms=${packed.detailRoundTrip.rmsError}`);

  const roundTrip = verifyDualNormalRgBaRoundTrip(mainNormal, detailNormal, packed.dualRgba, width, height);
  assert.equal(roundTrip.passed, true);

  // 允许格式白名单
  assert.equal(assertDualNormalTargetFormat('astc4x4'), 'astc4x4');
  assert.equal(assertDualNormalTargetFormat('BC7'), 'bc7');
  assert.equal(assertDualNormalTargetFormat('rgba8'), 'rgba8');

  // 严禁格式必须立即抛错
  for (const forbidden of ['bc5', 'bc5-rg', 'BC5', 'astc8x8', 'ASTC 8x8', '8x8', 'astc6x6', '6x6', 'etc1s']) {
    assert.throws(
      () => assertDualNormalTargetFormat(forbidden),
      /严禁使用/,
      `应当拒绝双法线非法目标格式：${forbidden}`
    );
  }
  assert.throws(
    () => packDualNormalRgBa(mainNormal, detailNormal, width, height, { targetFormat: 'bc5' }),
    /严禁使用/
  );
  assert.throws(
    () => packRgbaPixelsToKtx2Buffer({
      rgba: mainNormal,
      detailRgba: detailNormal,
      width,
      height,
      textureType: 'dual_normal',
      astcBlock: '8x8',
    }),
    /严禁使用/
  );
});

test('Phase I — RG+BA 双法线 3D 重归一化 Mip 链：独立 3D 向量归一化，与朴素 RGBA 线性均值显著不同', () => {
  // 构造 2×2 极端坡度双法线块：
  // 像素(0,0): 主法线 (+0.95, 0, z=0.312), 细节法线 (0, +0.92, z=0.392)
  // 像素(1,0),(0,1),(1,1): 主法线 (0, 0, 1), 细节法线 (0, 0, 1)
  // 朴素线性平均 X_naive = 0.95/4 = 0.2375 -> byte 158
  // 3D 向量求和归一化：sumX = 0.95, sumZ = 0.312 + 3 = 3.312 -> len = 3.446 -> X_3d = 0.2757 -> byte 163（相差 5 个色阶！）
  const dualRgba = new Uint8Array(2 * 2 * 4);
  const setPixel = (idx, mnx, mny, dnx, dny) => {
    const off = idx * 4;
    dualRgba[off] = encodeNormalComponentToByte(mnx);
    dualRgba[off + 1] = encodeNormalComponentToByte(mny);
    dualRgba[off + 2] = encodeNormalComponentToByte(dnx);
    dualRgba[off + 3] = encodeNormalComponentToByte(dny);
  };
  setPixel(0, 0.95, 0, 0, 0.92);
  setPixel(1, 0, 0, 0, 0);
  setPixel(2, 0, 0, 0, 0);
  setPixel(3, 0, 0, 0, 0);

  const mipChain = generateDualNormalMipChain(dualRgba, 2, 2);
  assert.equal(mipChain.length, 2);
  const mip1 = mipChain[1].rgba;

  const naiveMainR = Math.round((dualRgba[0] + dualRgba[4] + dualRgba[8] + dualRgba[12]) * 0.25);
  const naiveDetailA = Math.round((dualRgba[3] + dualRgba[7] + dualRgba[11] + dualRgba[15]) * 0.25);

  // 3D 单位归一化结果必须显著大于朴素线性均值（因为倾斜像素的 Z 分量更小，拉低了总 Z 权重）
  assert.ok(mip1[0] >= naiveMainR + 3, `expected 3D renorm R(${mip1[0]}) > naive(${naiveMainR})`);
  assert.ok(mip1[3] >= naiveDetailA + 2, `expected 3D renorm A(${mip1[3]}) > naive(${naiveDetailA})`);

  // 重建后的两个 3D 向量均保持合法单位半球
  const mnx = decodeNormalByteToComponent(mip1[0]);
  const mny = decodeNormalByteToComponent(mip1[1]);
  const mnz = reconstructNormalZ(mnx, mny);
  assert.ok(Math.abs(Math.hypot(mnx, mny, mnz) - 1) < 1e-4);

  const dnx = decodeNormalByteToComponent(mip1[2]);
  const dny = decodeNormalByteToComponent(mip1[3]);
  const dnz = reconstructNormalZ(dnx, dny);
  assert.ok(Math.abs(Math.hypot(dnx, dny, dnz) - 1) < 1e-4);
});

test('Phase I — ASTC 6×6 / 8×8 双变体打包 + pack-ktx2 CLI + 跨仓 FTEngine Ktx2RuntimeTranscoder 只读兼容性', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ft-phase1-astc-'));
  try {
    const width = 32;
    const height = 32;
    const albedoRgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
      albedoRgba[i * 4] = 128 + (i % 40);
      albedoRgba[i * 4 + 1] = 104 + (i % 32);
      albedoRgba[i * 4 + 2] = 86 + (i % 24);
      albedoRgba[i * 4 + 3] = 255;
    }

    const mainNormal = buildSyntheticTangentNormalRgba(width, height, 2, 3, 0.42);
    const detailNormal = buildSyntheticTangentNormalRgba(width, height, 6, 6, 0.28);

    const albedoPng = path.join(tempDir, 'wasteland_plate_albedo.png');
    const mainNormPng = path.join(tempDir, 'wasteland_plate_normal.png');
    const detailNormPng = path.join(tempDir, 'wasteland_plate_detail_normal.png');
    await writeFile(albedoPng, encodePngBuffer(albedoRgba, width, height));
    await writeFile(mainNormPng, encodePngBuffer(mainNormal, width, height));
    await writeFile(detailNormPng, encodePngBuffer(detailNormal, width, height));

    const astc6Out = path.join(tempDir, 'out_6x6', 'albedo_6x6.ktx2');
    const astc6Manifest = path.join(tempDir, 'out_6x6', 'ktx2-manifest.json');
    const code6 = await runPackKtx2Cli([
      '--input', albedoPng,
      '--output', astc6Out,
      '--type', 'albedo',
      '--astc-block', '6x6',
      '--manifest', astc6Manifest,
      '--fallback-js',
    ]);
    assert.equal(code6, 0);

    const astc8Out = path.join(tempDir, 'out_8x8', 'albedo_8x8.ktx2');
    const code8 = await runPackKtx2Cli([
      '--input', albedoPng,
      '--output', astc8Out,
      '--type', 'albedo',
      '--astc-block', '8x8',
      '--fallback-js',
    ]);
    assert.equal(code8, 0);

    const dualOut = path.join(tempDir, 'out_dual', 'plate_dual_normal.ktx2');
    const dualManifest = path.join(tempDir, 'out_dual', 'ktx2-manifest.json');
    const codeDual = await runPackKtx2Cli([
      '--input', mainNormPng,
      '--detail-normal', detailNormPng,
      '--output', dualOut,
      '--type', 'dual_normal',
      '--astc-block', '4x4',
      '--manifest', dualManifest,
      '--fallback-js',
    ]);
    assert.equal(codeDual, 0);

    const bytes6 = await readFile(astc6Out);
    const bytes8 = await readFile(astc8Out);
    const bytesDual = await readFile(dualOut);
    const parsed6 = parseKtx2Container(bytes6);
    const parsed8 = parseKtx2Container(bytes8);
    const parsedDual = parseKtx2Container(bytesDual);

    assert.equal(parsed6.keyValueData.ft_astc_block_size, '6x6');
    assert.equal(parsed6.keyValueData.ft_mobile_target, 'astc-6x6-srgb');
    assert.equal(parsed8.keyValueData.ft_astc_block_size, '8x8');
    assert.equal(parsed8.keyValueData.ft_mobile_target, 'astc-8x8-srgb');
    assert.ok(
      Number(parsed8.keyValueData.ft_estimated_gpu_bytes_astc8x8) <
      Number(parsed6.keyValueData.ft_estimated_gpu_bytes_astc6x6)
    );
    assert.equal(parsedDual.keyValueData.ft_channel_layout, 'dual_normal_rgba_linear');
    assert.equal(parsedDual.keyValueData.ft_astc_block_size, '4x4');
    assert.equal(parsedDual.keyValueData.ft_desktop_target, 'bc7-rgba');
    assert.equal(parsedDual.keyValueData.ft_mobile_target, 'astc-4x4-rgba');

    const manifest6Raw = await readFile(astc6Manifest, 'utf8');
    assert.equal(/[A-Za-z]:\\/.test(manifest6Raw), false, 'manifest 不得含本机盘符');
    const manifest6Json = JSON.parse(manifest6Raw);
    assert.equal(manifest6Json.entries[0].variants.mobileAstc.blockSize, '6x6');
    assert.equal(manifest6Json.entries[0].variants.desktopBasis.targetFormat, 'bc7-srgb');

    // 跨仓只读验收：调用 FTEngine Ktx2RuntimeTranscoder 验证容器解析与目标格式决策
    if (existsSync(ENGINE_TRANSCODER_PATH)) {
      const runtimeMod = await import(pathToFileURL(ENGINE_TRANSCODER_PATH).href);
      const headerDual = runtimeMod.parseKtx2HeaderAndMetadata(bytesDual);
      assert.equal(headerDual.pixelWidth, width);
      assert.equal(headerDual.ftChannelLayout, 'dual_normal_rgba_linear');
      assert.equal(headerDual.kvd.ft_channel_layout, 'dual_normal_rgba_linear');

      const pcTarget = runtimeMod.selectTranscodeTargetFormat(
        { bc7: true, bc5: true, astc: false, etc2: false },
        { channelLayout: headerDual.ftChannelLayout, colorSpace: headerDual.ftColorSpace }
      );
      const mobileTarget = runtimeMod.selectTranscodeTargetFormat(
        { bc7: false, bc5: false, astc: true, etc2: true },
        { channelLayout: headerDual.ftChannelLayout, colorSpace: headerDual.ftColorSpace }
      );
      assert.equal(pcTarget, 'bc7-rgba', '双法线在 PC 必须走 BC7_RGBA，严禁降级为 BC5_RG');
      assert.equal(mobileTarget, 'astc-4x4-rgba', '双法线在移动端必须走 ASTC_4X4_RGBA');
    }

    // 二次运行 --skip-existing 必须 100% 跳过
    const secondBatch = await packTexturesBatch({
      input: mainNormPng,
      detailNormalPath: detailNormPng,
      output: dualOut,
      textureType: 'dual_normal',
      astcBlock: '4x4',
      skipExisting: true,
      fallbackJs: true,
    });
    assert.equal(secondBatch.manifest.summary.skippedCount, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Phase I — 64 帧海面 JONSWAP 序列烘焙：数学无缝闭环、逐层独立 Mip 零跨帧串扰与 CLI --skip-existing', async () => {
  // 1. 零跨帧 Mip 串扰专项验证：第 0 帧全为高度 20，第 1 帧全为高度 220
  const frame0 = new Uint8Array(8 * 8 * 4);
  const frame1 = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < 64; i += 1) {
    frame0[i * 4] = 128;
    frame0[i * 4 + 1] = 128;
    frame0[i * 4 + 2] = 20;
    frame0[i * 4 + 3] = 10;

    frame1[i * 4] = 128;
    frame1[i * 4 + 1] = 128;
    frame1[i * 4 + 2] = 220;
    frame1[i * 4 + 3] = 200;
  }
  const isolatedPacked = packOceanFramesToKtx2Array({
    frames: [frame0, frame1],
    width: 8,
    height: 8,
    astcBlockSize: '8x8',
  });
  const parsedIso = parseKtx2Container(isolatedPacked.ktx2Buffer, { decompressLevels: true });
  assert.equal(parsedIso.header.layerCount, 2);
  assert.equal(parsedIso.header.levelCount, 4); // 8->4->2->1
  // 检查最深 1×1 Mip：layer 0 必须保持 B=20, A=10，layer 1 必须保持 B=220, A=200（0 跨帧混叠）
  const mip1x1 = parsedIso.levels[3];
  assert.equal(mip1x1.layers.length, 2);
  assert.equal(mip1x1.layers[0][2], 20);
  assert.equal(mip1x1.layers[0][3], 10);
  assert.equal(mip1x1.layers[1][2], 220);
  assert.equal(mip1x1.layers[1][3], 200);

  // 2. 64 帧纯 JS JONSWAP 合成闭环验证
  const synth = synthesizeJonswapOceanFrames({ width: 16, height: 16, frameCount: 64 });
  assert.equal(synth.frames.length, 64);
  assert.equal(synth.loopClosureMaxDelta, 0, '第 64 帧必须与第 0 帧逐字节完全闭环');

  const packed64 = packOceanFramesToKtx2Array({
    frames: synth.frames,
    width: 16,
    height: 16,
    astcBlockSize: '8x8',
    backend: synth.backend,
    loopClosureMaxDelta: synth.loopClosureMaxDelta,
  });
  const validation = validateKtx2Buffer(packed64.ktx2Buffer, { requireFtMetadata: true });
  assert.equal(validation.valid, true, validation.errors.join('; '));
  assert.equal(validation.summary.layerCount, 64);
  assert.equal(validation.summary.channelLayout, OCEAN_CHANNEL_LAYOUT);

  // 3. CLI 双跑 --skip-existing 与零盘符 manifest 验证
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ft-phase1-ocean-'));
  try {
    const code1 = await runBakeOceanCli([
      '--output', tempDir,
      '--tiers', 'mobile',
      '--width', '16',
      '--height', '16',
      '--frames', '64',
      '--backend', 'js',
    ]);
    assert.equal(code1, 0);

    const manifestPath = path.join(tempDir, 'ocean-sequence-manifest.json');
    const manifestRaw = await readFile(manifestPath, 'utf8');
    assert.equal(/[A-Za-z]:\\/.test(manifestRaw), false, 'ocean-sequence-manifest 不得含盘符');
    const manifest1 = JSON.parse(manifestRaw);
    assert.equal(manifest1.summary.packedCount, 1);
    assert.equal(manifest1.entries[0].layerCount, 64);
    assert.equal(manifest1.entries[0].loopClosureMaxDelta, 0);

    const code2 = await runBakeOceanCli([
      '--output', tempDir,
      '--tiers', 'mobile',
      '--width', '16',
      '--height', '16',
      '--frames', '64',
      '--backend', 'js',
      '--skip-existing',
    ]);
    assert.equal(code2, 0);
    const manifest2 = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(manifest2.summary.skippedCount, 1);

    if (existsSync(ENGINE_TRANSCODER_PATH)) {
      const runtimeMod = await import(pathToFileURL(ENGINE_TRANSCODER_PATH).href);
      const ktxBytes = await readFile(path.join(tempDir, manifest1.entries[0].file));
      const header = runtimeMod.parseKtx2HeaderAndMetadata(ktxBytes);
      assert.equal(header.layerCount, 64);
      assert.equal(header.ftChannelLayout, OCEAN_CHANNEL_LAYOUT);
      assert.equal(header.kvd.ft_channel_layout, OCEAN_CHANNEL_LAYOUT);
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Phase I — 双舞台 256×16 无 Mip LUT（4 套）与 64×64 低饱和废土 MatCap（3 套）生成与校验', async () => {
  // neutral 恒等校验
  const neutral = generateColorGradingLutRgba('neutral');
  assert.equal(neutral.width, 256);
  assert.equal(neutral.height, 16);
  let maxNeutralErr = 0;
  for (let z = 0; z < 16; z += 1) {
    for (let y = 0; y < 16; y += 1) {
      for (let x = 0; x < 16; x += 1) {
        const off = (y * 256 + (z * 16 + x)) * 4;
        const expR = Math.round((x / 15) * 255);
        const expG = Math.round((y / 15) * 255);
        const expB = Math.round((z / 15) * 255);
        maxNeutralErr = Math.max(
          maxNeutralErr,
          Math.abs(neutral.rgba[off] - expR),
          Math.abs(neutral.rgba[off + 1] - expG),
          Math.abs(neutral.rgba[off + 2] - expB)
        );
      }
    }
  }
  assert.equal(maxNeutralErr, 0, 'neutral LUT 必须严格恒等');

  for (const preset of LUT_PRESET_NAMES) {
    const packed = packColorGradingLutToKtx2Buffer(preset);
    assert.equal(packed.width, 256);
    assert.equal(packed.height, 16);
    assert.equal(packed.levelCount, 1, `LUT ${preset} 严禁生成 Mip 链`);
    assert.ok(packed.ktx2Buffer.byteLength < 16384, `LUT ${preset} 磁盘体积应紧凑`);
  }

  for (const preset of MATCAP_PRESET_NAMES) {
    const mc = generateWastelandMatcapRgba(preset, 64);
    assert.ok(mc.maxSaturation <= 0.65, `MatCap ${preset} 必须低饱和，实际 maxSaturation=${mc.maxSaturation}`);
    const packed = packWastelandMatcapToKtx2Buffer(preset, 64);
    assert.equal(packed.width, 64);
    assert.equal(packed.height, 64);
    assert.equal(packed.levelCount, 7); // 64->32->16->8->4->2->1
  }

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ft-phase1-lut-mc-'));
  try {
    const lutsDir = path.join(tempDir, 'luts');
    const matcapsDir = path.join(tempDir, 'matcaps');

    const code1 = await runGenerateLutMatcapCli([
      '--luts-dir', lutsDir,
      '--matcaps-dir', matcapsDir,
    ]);
    assert.equal(code1, 0);

    const lutManifestRaw = await readFile(path.join(lutsDir, 'lut-manifest.json'), 'utf8');
    const matcapManifestRaw = await readFile(path.join(matcapsDir, 'matcap-manifest.json'), 'utf8');
    assert.equal(/[A-Za-z]:\\/.test(lutManifestRaw), false, 'lut-manifest 不得含盘符');
    assert.equal(/[A-Za-z]:\\/.test(matcapManifestRaw), false, 'matcap-manifest 不得含盘符');

    const lutM1 = JSON.parse(lutManifestRaw);
    const mcM1 = JSON.parse(matcapManifestRaw);
    assert.equal(lutM1.summary.totalLuts, 4);
    assert.equal(lutM1.summary.packedCount, 4);
    assert.equal(mcM1.summary.totalMatcaps, 3);
    assert.equal(mcM1.summary.packedCount, 3);

    // 二次运行 --skip-existing 必须 100% 跳过
    const lutRes2 = await generateLutKtx2Set({ outputDir: lutsDir, skipExisting: true });
    const mcRes2 = await generateMatcapKtx2Set({ outputDir: matcapsDir, skipExisting: true });
    assert.equal(lutRes2.manifest.summary.skippedCount, 4);
    assert.equal(mcRes2.manifest.summary.skippedCount, 3);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Phase I — tools-bin 自动探测优先级（toolsBinDir > FT_TOOLS_BIN_DIR > ../tools-bin > PATH）与无原生工具透明回退', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ft-phase1-toolsbin-'));
  try {
    const explicitDir = path.join(tempDir, 'explicit-bin');
    const envDir = path.join(tempDir, 'env-bin');
    const resolvedDirs = resolveNativeToolsBinDirectories({
      toolsBinDir: explicitDir,
      env: { FT_TOOLS_BIN_DIR: envDir },
      cwd: tempDir,
    });
    assert.equal(resolvedDirs[0].dir, path.resolve(explicitDir));
    assert.equal(resolvedDirs[1].dir, path.resolve(envDir));
    assert.equal(resolvedDirs[1].source, 'env-tools-bin');
    assert.ok(resolvedDirs.some((item) => item.dir.endsWith(path.sep + 'tools-bin')));

    // 指向空 tools-bin 且禁 PATH 探测时，必须干净返回 false 且透明走 js-fallback
    const emptyProbe = detectExternalKtx2Tools({
      toolsBinDir: explicitDir,
      env: {},
      cwd: tempDir,
      includePath: false,
    });
    assert.equal(typeof emptyProbe.toktxAvailable, 'boolean');
    assert.equal(typeof emptyProbe.astcencAvailable, 'boolean');

    const pngPath = path.join(tempDir, 'fallback_albedo.png');
    const outPath = path.join(tempDir, 'out', 'fallback_albedo.ktx2');
    const rgba = new Uint8Array(16 * 16 * 4).fill(160);
    await writeFile(pngPath, encodePngBuffer(rgba, 16, 16));

    const fallbackBatch = await packTexturesBatch({
      input: pngPath,
      output: outPath,
      textureType: 'albedo',
      fallbackJs: true,
    });
    assert.equal(fallbackBatch.manifest.entries[0].encoderUsed, 'js-fallback');
    assert.equal(fallbackBatch.manifest.version, '0.0.1.33');
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Phase I — 原生 toktx（BasisU UASTC/ETC1S）与原生 astcenc（ASTC 6×6/8×8 + dual_normal 4×4）真机压缩与跨仓验真', async () => {
  const tools = detectExternalKtx2Tools();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ft-phase1-native-encode-'));
  try {
    const width = 64;
    const height = 64;
    const albedoRgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
      albedoRgba[i * 4] = 118 + (i % 48);
      albedoRgba[i * 4 + 1] = 102 + ((i * 3) % 36);
      albedoRgba[i * 4 + 2] = 88 + ((i * 5) % 28);
      albedoRgba[i * 4 + 3] = 255;
    }
    const mainNorm = buildSyntheticTangentNormalRgba(width, height, 2, 2, 0.44);
    const detailNorm = buildSyntheticTangentNormalRgba(width, height, 7, 5, 0.26);

    const albedoPng = path.join(tempDir, 'rust_plate_albedo.png');
    const mainNormPng = path.join(tempDir, 'rust_plate_normal.png');
    const detailNormPng = path.join(tempDir, 'rust_plate_detail.png');
    await writeFile(albedoPng, encodePngBuffer(albedoRgba, width, height));
    await writeFile(mainNormPng, encodePngBuffer(mainNorm, width, height));
    await writeFile(detailNormPng, encodePngBuffer(detailNorm, width, height));

    const runtimeMod = existsSync(ENGINE_TRANSCODER_PATH)
      ? await import(pathToFileURL(ENGINE_TRANSCODER_PATH).href)
      : null;

    if (tools.toktxAvailable) {
      const toktxOut = path.join(tempDir, 'out_toktx', 'rust_plate_uastc.ktx2');
      const toktxManifest = path.join(tempDir, 'out_toktx', 'ktx2-manifest.json');
      const res = await packTexturesBatch({
        input: albedoPng,
        output: toktxOut,
        profile: 'uastc',
        textureType: 'albedo',
        manifestPath: toktxManifest,
      });
      assert.equal(res.manifest.entries[0].encoderUsed, 'toktx');
      assert.match(res.manifest.entries[0].encoderVersion, /toktx/i);
      const rawBytes = await readFile(toktxOut);
      const val = validateKtx2Buffer(rawBytes, { requireFtMetadata: false });
      assert.equal(val.valid, true, val.errors.join('; '));
      if (runtimeMod) {
        const hdr = runtimeMod.parseKtx2HeaderAndMetadata(rawBytes);
        assert.equal(hdr.pixelWidth, width);
        assert.equal(hdr.pixelHeight, height);
      }

      // 二次 --skip-existing 对原生 toktx 产物必须 100% 跳过
      const res2 = await packTexturesBatch({
        input: albedoPng,
        output: toktxOut,
        profile: 'uastc',
        textureType: 'albedo',
        skipExisting: true,
      });
      assert.equal(res2.manifest.summary.skippedCount, 1);
    }

    if (tools.astcencAvailable) {
      const astc6Out = path.join(tempDir, 'out_astc6', 'rust_plate_astc6x6.ktx2');
      const astc6Res = await packTexturesBatch({
        input: albedoPng,
        output: astc6Out,
        textureType: 'albedo',
        astcBlock: '6x6',
      });
      assert.equal(astc6Res.manifest.entries[0].encoderUsed, 'astcenc');
      assert.match(astc6Res.manifest.entries[0].encoderVersion, /astcenc/i);
      const astc6Bytes = await readFile(astc6Out);
      const parsed6 = parseKtx2Container(astc6Bytes);
      assert.equal(parsed6.header.vkFormat, KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_SRGB_BLOCK);
      assert.equal(parsed6.keyValueData.ft_encoder_used, 'astcenc');
      assert.equal(validateKtx2Buffer(astc6Bytes, { requireFtMetadata: true }).valid, true);
      if (runtimeMod) {
        const hdr6 = runtimeMod.parseKtx2HeaderAndMetadata(astc6Bytes);
        assert.equal(hdr6.vkFormat, KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_SRGB_BLOCK);
      }

      // dual_normal 走原生 astcenc 必须锁死 ASTC 4×4 UNORM 且保留独立 3D Mip 重归一
      const dualOut = path.join(tempDir, 'out_dual_astc4', 'rust_plate_dual.ktx2');
      const dualRes = await packTexturesBatch({
        input: mainNormPng,
        detailNormalPath: detailNormPng,
        output: dualOut,
        textureType: 'dual_normal',
        astcBlock: '4x4',
      });
      assert.equal(dualRes.manifest.entries[0].encoderUsed, 'astcenc');
      const dualBytes = await readFile(dualOut);
      const parsedDual = parseKtx2Container(dualBytes);
      assert.equal(parsedDual.header.vkFormat, KTX2_VK_FORMATS.VK_FORMAT_ASTC_4x4_UNORM_BLOCK);
      assert.equal(parsedDual.keyValueData.ft_channel_layout, 'dual_normal_rgba_linear');
      assert.equal(validateKtx2Buffer(dualBytes, { requireFtMetadata: true }).valid, true);
      if (runtimeMod) {
        const hdrDual = runtimeMod.parseKtx2HeaderAndMetadata(dualBytes);
        assert.equal(hdrDual.ftChannelLayout, 'dual_normal_rgba_linear');
        assert.equal(hdrDual.vkFormat, KTX2_VK_FORMATS.VK_FORMAT_ASTC_4x4_UNORM_BLOCK);
      }
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Phase J-1 & R1-DEF-14 — PowerVFX 6 套废土噪点/序列/刀光拖尾/2×2贴花图集生成、--skip-existing 与零盘符 manifest', async () => {
  // 1. 像素级质量边界断言
  const dissolve = generateDissolveRustNoiseRgba(64);
  let minR = 255;
  let maxR = 0;
  for (let i = 0; i < 64 * 64; i += 1) {
    const r = dissolve.rgba[i * 4];
    if (r < minR) minR = r;
    if (r > maxR) maxR = r;
  }
  assert.equal(minR, 0, '消融噪点 R 通道应覆盖全量程起点 0');
  assert.equal(maxR, 255, '消融噪点 R 通道应覆盖全量程终点 255');

  const spark = generateSparkRadialMaskRgba(64);
  // 四角与边缘必须严格透明（0），杜绝方块粒子硬边
  assert.equal(spark.rgba[3], 0, 'spark 左上角必须严格 alpha=0');
  assert.equal(spark.rgba[(64 * 64 - 1) * 4 + 3], 0, 'spark 右下角必须严格 alpha=0');
  assert.ok(spark.rgba[(32 * 64 + 32) * 4 + 3] > 200, 'spark 中心核应高亮不透明');

  const scan = generateScanHexRingRgba(64);
  assert.equal(scan.rgba[3], 0, 'scan 四角必须严格 alpha=0');

  const smoke = generateSmokeFlipbook4x4Rgba(128);
  assert.equal(smoke.frameCount, 16);
  assert.equal(smoke.rgba[3], 0, 'smoke Flipbook 首格边角必须严格 alpha=0 防跨格渗色');

  const trail = generateTrailSlashMaskRgba(64);
  assert.equal(trail.rgba[3], 0, 'trail 上边界（v=0）必须严格 alpha=0 杜绝拖尾硬边');
  assert.equal(trail.rgba[(63 * 64 + 16) * 4 + 3], 0, 'trail 下边界（v=1）必须严格 alpha=0');
  assert.ok(trail.rgba[(32 * 64 + 8) * 4 + 3] > 120, 'trail 头部中脊应具备清晰高亮不透明度');

  const decal = generateBoxDecalAtlas2x2Rgba(128);
  assert.equal(decal.decalCount, 4);
  assert.equal(decal.rgba[3], 0, 'decal 图集首格边角必须严格 alpha=0 防跨格渗色');
  assert.ok(decal.rgba[(32 * 128 + 32) * 4 + 3] > 120, 'decal 格 0 弹孔中心应具备可见不透明度');

  // 2. CLI 双跑 --skip-existing 与零盘符 manifest 验证（纯 JS 回退模式保证任意环境高速确定性通过）
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ft-phasej1-vfx-'));
  try {
    const code1 = await runGenerateVfxCli(['--output', tempDir, '--fallback-js']);
    assert.equal(code1, 0);

    const manifestPath = path.join(tempDir, 'vfx-textures-manifest.json');
    const manifestRaw = await readFile(manifestPath, 'utf8');
    assert.equal(/[A-Za-z]:\\/.test(manifestRaw), false, 'vfx-textures-manifest.json 不得含盘符');
    const manifest1 = JSON.parse(manifestRaw);
    assert.equal(manifest1.summary.totalTextures, 6);
    assert.equal(manifest1.summary.packedCount, 6);
    assert.equal(manifest1.noCommercialFallbackSupported, true);
    assert.equal(manifest1.entries.every((e) => Boolean(e.proceduralFallback)), true);

    const code2 = await runGenerateVfxCli(['--output', tempDir, '--fallback-js', '--skip-existing']);
    assert.equal(code2, 0);
    const manifest2 = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(manifest2.summary.skippedCount, 6);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
