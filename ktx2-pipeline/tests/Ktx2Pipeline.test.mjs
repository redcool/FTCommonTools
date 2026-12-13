// Ktx2Pipeline.test.mjs — 离线 ktx2-pipeline 单元测试套件。
// 覆盖：
//   1. KTX2 容器 12B 魔数、80B Header、完整 Mip 链、DFD 与 KVD 元数据无损往返及损坏拦截。
//   2. uastc 与 etc1s 双档配置及同等 2K PBR 场景显存降幅 >= 70% 量化验证。
//   3. 线性法线 XY 双通道编码 -> z = sqrt(1 - x^2 - y^2) 重构精度 < 0.01、ORM 打包与 Mip 链重归一合法性。
//   4. 无 toktx 环境确定性纯 JS 离线打包回退、pack-ktx2.mjs CLI、--skip-existing 增量跳过与 ktx2-manifest.json 生成。
//   5. ModuleSynchronizer 的 OFFLINE_ONLY_MODULE_NAMES 严格包含 ktx2-pipeline 且同步至游戏工程时 100% 剔除。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  FT_REQUIRED_KVD_KEYS,
  KTX2_HEADER_BYTE_LENGTH,
  KTX2_IDENTIFIER,
  KTX2_SUPERCOMPRESSION_SCHEMES,
  KTX2_VK_FORMATS,
  calculateCompressedBlockLevelBytes,
  decodeNormalByteToComponent,
  decodePngBuffer,
  encodeKtx2Container,
  encodeNormalComponentToByte,
  encodePngBuffer,
  encodeTangentNormalRgbToXy,
  estimateGpuMemoryBudget,
  generateMipChain,
  getAstcBlockSpec,
  packOrmChannels,
  packRgbaPixelsToKtx2Buffer,
  packTexturesBatch,
  parseKtx2Container,
  reconstructNormalZ,
  validateKtx2Buffer,
  verifyNormalXyRoundTrip,
} from '../index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(THIS_DIR, '..');
const TOOLS_ROOT = path.resolve(MODULE_ROOT, '..');

/**
 * 构造确定性切线空间法线测试图（涵盖平直、倾斜与陡峭斜坡法线）。
 * @param {number} width - 宽度。
 * @param {number} height - 高度。
 * @returns {Uint8Array} RGBA8 切线空间法线图。
 */
function createSyntheticNormalRgba(width, height) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const u = (x + 0.5) / width;
      const v = (y + 0.5) / height;
      const rawX = 0.55 * Math.sin(u * Math.PI * 4);
      const rawY = 0.55 * Math.cos(v * Math.PI * 4);
      const rawZ = Math.sqrt(Math.max(0.05, 1 - rawX * rawX - rawY * rawY));
      const length = Math.hypot(rawX, rawY, rawZ);
      const offset = (y * width + x) * 4;
      rgba[offset] = encodeNormalComponentToByte(rawX / length);
      rgba[offset + 1] = encodeNormalComponentToByte(rawY / length);
      rgba[offset + 2] = encodeNormalComponentToByte(rawZ / length);
      rgba[offset + 3] = 255;
    }
  }
  return rgba;
}

/**
 * 构造确定性废土风格 Albedo 测试图。
 * @param {number} width - 宽度。
 * @param {number} height - 高度。
 * @returns {Uint8Array} RGBA8 漫反射图。
 */
function createSyntheticAlbedoRgba(width, height) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const checker = ((x >> 2) ^ (y >> 2)) & 1;
      const offset = (y * width + x) * 4;
      rgba[offset] = checker ? 132 : 96;
      rgba[offset + 1] = checker ? 114 : 84;
      rgba[offset + 2] = checker ? 92 : 72;
      rgba[offset + 3] = 255;
    }
  }
  return rgba;
}

test('1. KTX2 容器 12B 魔数、80B Header、完整 Mip 链与 KVD 元数据无损往返及损坏拦截', () => {
  const width = 32;
  const height = 16;
  const albedo = createSyntheticAlbedoRgba(width, height);
  const mipChain = generateMipChain(albedo, width, height, { srgb: true, isNormalXy: false });
  assert.equal(mipChain.length, 6, '32x16 完整 Mip 链应为 6 级（32x16 -> 1x1）');
  assert.equal(mipChain[5].width, 1);
  assert.equal(mipChain[5].height, 1);

  const ktx2Bytes = encodeKtx2Container({
    pixelWidth: width,
    pixelHeight: height,
    levels: mipChain.map((level) => ({ data: level.rgba })),
    vkFormat: KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB,
    supercompressionScheme: KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
    profile: 'uastc',
    channelLayout: 'rgba_srgb',
    colorSpace: 'srgb',
  });

  // 校验 12B 标准魔数
  assert.ok(ktx2Bytes.byteLength > KTX2_HEADER_BYTE_LENGTH);
  for (let index = 0; index < KTX2_IDENTIFIER.length; index += 1) {
    assert.equal(ktx2Bytes[index], KTX2_IDENTIFIER[index]);
  }

  // 解析并校验逐级 Mip 无损往返
  const parsed = parseKtx2Container(ktx2Bytes, { decompressLevels: true });
  assert.equal(parsed.header.pixelWidth, width);
  assert.equal(parsed.header.pixelHeight, height);
  assert.equal(parsed.header.levelCount, 6);
  assert.equal(parsed.header.vkFormat, KTX2_VK_FORMATS.VK_FORMAT_R8G8B8A8_SRGB);
  assert.equal(parsed.header.supercompressionScheme, KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB);

  for (let levelIndex = 0; levelIndex < mipChain.length; levelIndex += 1) {
    const level = parsed.levels[levelIndex];
    assert.equal(level.width, mipChain[levelIndex].width);
    assert.equal(level.height, mipChain[levelIndex].height);
    assert.deepEqual(level.uncompressedData, mipChain[levelIndex].rgba);
  }

  // 校验必需的 FT_PBR KVD 元数据全部齐全
  for (const requiredKey of FT_REQUIRED_KVD_KEYS) {
    assert.ok(parsed.keyValueData[requiredKey], `缺少 KVD 键：${requiredKey}`);
  }
  assert.equal(parsed.keyValueData.ft_profile, 'uastc');
  assert.equal(parsed.keyValueData.ft_channel_layout, 'rgba_srgb');
  assert.equal(parsed.keyValueData.ft_color_space, 'srgb');

  const validReport = validateKtx2Buffer(ktx2Bytes, { requireFtMetadata: true });
  assert.equal(validReport.valid, true, `校验失败：${validReport.errors.join('; ')}`);

  // 损坏魔数与截断缓冲必须被拦截
  const badMagic = ktx2Bytes.slice();
  badMagic[0] = 0x00;
  assert.equal(validateKtx2Buffer(badMagic).valid, false);
  assert.equal(validateKtx2Buffer(ktx2Bytes.subarray(0, 48)).valid, false);
});

test('2. uastc 与 etc1s 双档配置及 2K PBR 场景显存降幅 >= 70% 量化验证', () => {
  // 2048x2048 完整 12 级 Mip 链：Albedo + Normal XY + ORM 三图套组
  const mipLevels2k = 12;
  const albedoBudget = estimateGpuMemoryBudget(2048, 2048, mipLevels2k, {
    profile: 'uastc',
    channelLayout: 'rgba_srgb',
  });
  const normalBudget = estimateGpuMemoryBudget(2048, 2048, mipLevels2k, {
    profile: 'uastc',
    channelLayout: 'normal_xy_linear',
  });
  const ormBudget = estimateGpuMemoryBudget(2048, 2048, mipLevels2k, {
    profile: 'uastc',
    channelLayout: 'orm_linear',
  });
  const farEtc1sBudget = estimateGpuMemoryBudget(2048, 2048, mipLevels2k, {
    profile: 'etc1s',
    channelLayout: 'rgba_srgb',
  });

  const totalRgba8 = albedoBudget.rgba8Bytes + normalBudget.rgba8Bytes + ormBudget.rgba8Bytes;
  const totalDesktopBc = albedoBudget.bc7Bytes + normalBudget.bc5Bytes + ormBudget.bc7Bytes;
  const totalMobileAstc = albedoBudget.astc4x4Bytes + normalBudget.astc4x4Bytes + ormBudget.astc4x4Bytes;

  const desktopSavingRatio = (totalRgba8 - totalDesktopBc) / totalRgba8;
  const mobileSavingRatio = (totalRgba8 - totalMobileAstc) / totalRgba8;

  assert.ok(desktopSavingRatio >= 0.7, `桌面 BC7/BC5 显存降幅不足 70%：${desktopSavingRatio}`);
  assert.ok(mobileSavingRatio >= 0.7, `移动 ASTC 4x4 显存降幅不足 70%：${mobileSavingRatio}`);
  assert.ok(farEtc1sBudget.vramSavingRatioEtc1s >= 0.85, 'ETC1S 远景显存降幅应达到 ~87.5%');

  // 实际验证 uastc 与 etc1s 两种档位元数据封装差异
  const samplePixels = createSyntheticAlbedoRgba(16, 16);
  const uastcPacked = packRgbaPixelsToKtx2Buffer({
    rgba: samplePixels,
    width: 16,
    height: 16,
    profile: 'uastc',
    textureType: 'albedo',
  });
  const etc1sPacked = packRgbaPixelsToKtx2Buffer({
    rgba: samplePixels,
    width: 16,
    height: 16,
    profile: 'etc1s',
    textureType: 'albedo',
  });
  assert.equal(parseKtx2Container(uastcPacked.ktx2Buffer).keyValueData.ft_profile, 'uastc');
  assert.equal(parseKtx2Container(etc1sPacked.ktx2Buffer).keyValueData.ft_profile, 'etc1s');
});

test('3. 线性法线 XY 双通道编码精度 < 0.01、ORM 打包与全级 Mip 链重归一合法性', () => {
  const width = 32;
  const height = 32;
  const sourceNormal = createSyntheticNormalRgba(width, height);

  const encoded = encodeTangentNormalRgbToXy(sourceNormal, width, height);
  assert.equal(encoded.xyBytes.byteLength, width * height * 2);
  assert.equal(encoded.passedPrecisionThreshold, true);
  assert.ok(encoded.maxReconstructionError < 0.01, `重构误差超标：${encoded.maxReconstructionError}`);

  const verified = verifyNormalXyRoundTrip(sourceNormal, encoded.xyBytes, width, height);
  assert.equal(verified.passed, true);
  assert.ok(verified.maxError < 0.01);
  assert.ok(Math.abs(reconstructNormalZ(0, 0) - 1) < 1e-6);
  assert.ok(Math.abs(reconstructNormalZ(0.6, 0.8) - 0) < 1e-6);
  assert.equal(reconstructNormalZ(1.0, 1.0), 0, '越界 xy^2 > 1 时不应出现 NaN');

  // 全级法线 Mip 链每层均满足合法单位长度
  const normalMips = generateMipChain(sourceNormal, width, height, { srgb: false, isNormalXy: true });
  assert.equal(normalMips.length, 6);
  for (const level of normalMips) {
    assert.equal(level.xyBytes.byteLength, level.width * level.height * 2);
    for (let i = 0; i < level.width * level.height; i += 1) {
      const nx = decodeNormalByteToComponent(level.xyBytes[i * 2]);
      const ny = decodeNormalByteToComponent(level.xyBytes[i * 2 + 1]);
      const nz = reconstructNormalZ(nx, ny);
      const len = Math.hypot(nx, ny, nz);
      assert.ok(len >= 0.985 && len <= 1.02, `Mip ${level.levelIndex} 法线模长异常：${len}`);
    }
  }

  // 验证 ORM 线性通道打包（R=AO, G=Roughness, B=Metallic, A=255）
  const ao = new Uint8Array([220, 180, 140, 100]);
  const roughness = new Uint8Array([200, 160, 120, 80]);
  const metallic = new Uint8Array([0, 64, 192, 255]);
  const orm = packOrmChannels(ao, roughness, metallic, 2, 2);
  assert.equal(orm.byteLength, 16);
  assert.deepEqual(Array.from(orm.subarray(0, 4)), [220, 200, 0, 255]);
  assert.deepEqual(Array.from(orm.subarray(12, 16)), [100, 80, 255, 255]);

  // 打包为 KTX2 容器后检验线性空间与 RG8 格式
  const normalPacked = packRgbaPixelsToKtx2Buffer({
    rgba: sourceNormal,
    width,
    height,
    profile: 'uastc',
    textureType: 'normal',
  });
  const parsedNormal = parseKtx2Container(normalPacked.ktx2Buffer, { decompressLevels: true });
  assert.equal(parsedNormal.header.vkFormat, KTX2_VK_FORMATS.VK_FORMAT_R8G8_UNORM);
  assert.equal(parsedNormal.keyValueData.ft_channel_layout, 'normal_xy_linear');
  assert.equal(parsedNormal.keyValueData.ft_color_space, 'linear');
  assert.equal(parsedNormal.levels[0].uncompressedData.byteLength, width * height * 2);
});

test('4. 无 toktx 确定性纯 JS 离线打包回退、CLI、--skip-existing 与 ktx2-manifest.json 生成', async () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-ktx2-pipeline-'));
  try {
    const srcDir = path.join(tempRoot, 'src');
    const outDir = path.join(tempRoot, 'out');
    const manifestPath = path.join(outDir, 'ktx2-manifest.json');

    const width = 32;
    const height = 32;
    const albedoRgba = createSyntheticAlbedoRgba(width, height);
    const normalRgba = createSyntheticNormalRgba(width, height);
    const ormRgba = packOrmChannels(240, 180, 32, width, height);

    // 验证零依赖 PNG 编解码往返
    const albedoPng = encodePngBuffer(albedoRgba, width, height);
    const decodedPng = decodePngBuffer(albedoPng);
    assert.equal(decodedPng.width, width);
    assert.equal(decodedPng.height, height);
    assert.deepEqual(decodedPng.rgba, albedoRgba);

    await writeFile(path.join(tempRoot, 'check.tmp'), 'ok');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(srcDir, { recursive: true });
    await writeFile(path.join(srcDir, 'steelbone_wall_albedo.png'), albedoPng);
    await writeFile(path.join(srcDir, 'steelbone_wall_normal.png'), encodePngBuffer(normalRgba, width, height));
    await writeFile(path.join(srcDir, 'steelbone_wall_orm.png'), encodePngBuffer(ormRgba, width, height));

    // 通过 CLI 执行第一轮全量打包（显式 --fallback-js 确保在任意环境 100% 确定性）
    const cliPath = path.join(MODULE_ROOT, 'pack-ktx2.mjs');
    const firstRun = spawnSync(
      process.execPath,
      [cliPath, '--input', srcDir, '--output', outDir, '--profile', 'uastc', '--type', 'auto', '--fallback-js', '--manifest', manifestPath],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(firstRun.status, 0, `CLI 首轮执行失败：${firstRun.stderr}`);
    const firstSummary = JSON.parse(firstRun.stdout.trim());
    assert.equal(firstSummary.ok, true);
    assert.equal(firstSummary.totalTextures, 3);
    assert.equal(firstSummary.packedCount, 3);
    assert.equal(firstSummary.skippedCount, 0);

    // 校验生成的 manifest 内容无盘符且显存节省正确
    const manifestText = await readFile(manifestPath, 'utf8');
    assert.equal(/[A-Za-z]:\\/.test(manifestText), false, 'ktx2-manifest.json 严禁出现本机盘符');
    const manifest = JSON.parse(manifestText);
    assert.equal(manifest.entries.length, 3);
    const byType = Object.fromEntries(manifest.entries.map((entry) => [entry.textureType, entry]));
    assert.equal(byType.albedo.channelLayout, 'rgba_srgb');
    assert.equal(byType.normal.channelLayout, 'normal_xy_linear');
    assert.equal(byType.orm.channelLayout, 'orm_linear');
    assert.ok(byType.normal.normalMaxReconstructionError < 0.01);

    // 二轮传入 --skip-existing 必须 3/3 增量跳过
    const secondRun = await packTexturesBatch({
      input: srcDir,
      output: outDir,
      profile: 'uastc',
      textureType: 'auto',
      skipExisting: true,
      fallbackJs: true,
      manifestPath,
    });
    assert.equal(secondRun.manifest.summary.totalTextures, 3);
    assert.equal(secondRun.manifest.summary.packedCount, 0);
    assert.equal(secondRun.manifest.summary.skippedCount, 3);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('5. ModuleSynchronizer 的 OFFLINE_ONLY_MODULE_NAMES 严格包含 ktx2-pipeline 且运行期同步自动剔除', async () => {
  const synchronizerPath = path.join(TOOLS_ROOT, 'module-sync', 'ModuleSynchronizer.js');
  const synchronizerSource = await readFile(synchronizerPath, 'utf8');
  assert.match(
    synchronizerSource,
    /OFFLINE_ONLY_MODULE_NAMES[\s\S]*?'ktx2-pipeline'/,
    'OFFLINE_ONLY_MODULE_NAMES 必须显式注册 ktx2-pipeline'
  );

  // 通过独立子进程调用真实 ModuleSynchronizer CLI，验证全量运行期同步时 100% 剔除 ktx2-pipeline
  const tempProjectRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-ktx2-sync-guard-'));
  try {
    const syncRun = spawnSync(
      process.execPath,
      [synchronizerPath, '--target', tempProjectRoot],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(syncRun.status, 0, `ModuleSynchronizer 同步失败：${syncRun.stderr}`);
    const vendorDir = path.join(tempProjectRoot, 'vendor', 'FTCommonTools');
    assert.equal(existsSync(path.join(vendorDir, 'core-math')), true, '运行期模块 core-math 应被正常同步');
    assert.equal(existsSync(path.join(vendorDir, 'ktx2-pipeline')), false, '离线模块 ktx2-pipeline 严禁进入 vendor');
  } finally {
    rmSync(tempProjectRoot, { recursive: true, force: true });
  }
});

test('6. ASTC 4x4/6x6/8x8 格式常量、块尺寸查询与 2048² 完整 12 级 Mip 链显存换算精确对齐', () => {
  assert.equal(KTX2_VK_FORMATS.VK_FORMAT_ASTC_4x4_UNORM_BLOCK, 157);
  assert.equal(KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_UNORM_BLOCK, 165);
  assert.equal(KTX2_VK_FORMATS.VK_FORMAT_ASTC_8x8_UNORM_BLOCK, 171);

  const spec6x6 = getAstcBlockSpec(KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_UNORM_BLOCK);
  const spec8x8 = getAstcBlockSpec('8x8');
  assert.equal(spec6x6.blockWidth, 6);
  assert.equal(spec6x6.blockHeight, 6);
  assert.equal(spec6x6.bytesPerBlock, 16);
  assert.equal(spec8x8.blockWidth, 8);
  assert.equal(spec8x8.bpp, 2.0);

  // 2048x2048 完整 12 级 Mip 链显存换算：BC7/ASTC 4x4 = 5.33 MiB，ASTC 6x6 ≈ 2.38 MiB，ASTC 8x8 ≈ 1.33 MiB
  const budget2k = estimateGpuMemoryBudget(2048, 2048, 12);
  assert.equal(budget2k.bc7MiB, 5.33);
  assert.equal(budget2k.astc4x4MiB, 5.33);
  assert.ok(budget2k.astc6x6MiB >= 2.37 && budget2k.astc6x6MiB <= 2.39, `ASTC 6x6 2K 应约 2.38 MiB，实际 ${budget2k.astc6x6MiB}`);
  assert.equal(budget2k.astc8x8MiB, 1.33);

  // 单级块计算与 64 层数组乘算校验
  const single128Astc6 = calculateCompressedBlockLevelBytes(128, 128, 6, 6, 16, 1);
  const array64Astc6 = calculateCompressedBlockLevelBytes(128, 128, 6, 6, 16, 64);
  assert.equal(array64Astc6, single128Astc6 * 64);
});

test('7. Ktx2ContainerCodec 支持 layerCount=64 Texture2DArray（ASTC 6x6 64 帧海面容器）无损往返与校验', () => {
  const layerCount = 64;
  const mip0Width = 12;
  const mip0Height = 12;
  const mip0LayerBytes = calculateCompressedBlockLevelBytes(mip0Width, mip0Height, 6, 6, 16, 1);
  const mip1LayerBytes = calculateCompressedBlockLevelBytes(6, 6, 6, 6, 16, 1);

  const mip0Layers = [];
  const mip1Layers = [];
  for (let layerIndex = 0; layerIndex < layerCount; layerIndex += 1) {
    const l0 = new Uint8Array(mip0LayerBytes);
    l0.fill((layerIndex * 3 + 7) & 0xff);
    l0[0] = layerIndex;
    mip0Layers.push(l0);

    const l1 = new Uint8Array(mip1LayerBytes);
    l1.fill((layerIndex * 5 + 11) & 0xff);
    l1[0] = layerIndex;
    mip1Layers.push(l1);
  }

  const encoded = encodeKtx2Container({
    pixelWidth: mip0Width,
    pixelHeight: mip0Height,
    layerCount,
    levels: [{ layers: mip0Layers }, { layers: mip1Layers }],
    vkFormat: KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_UNORM_BLOCK,
    supercompressionScheme: KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
    profile: 'uastc',
    channelLayout: 'ocean_array_rgba_linear',
    colorSpace: 'linear',
    extraMetadata: { ft_ocean_frame_count: '64' },
  });

  const parsed = parseKtx2Container(encoded, { decompressLevels: true });
  assert.equal(parsed.header.layerCount, 64);
  assert.equal(parsed.header.vkFormat, KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_UNORM_BLOCK);
  assert.equal(parsed.dfd.colorModel, 162); // KHR_DF_MODEL_ASTC
  assert.equal(parsed.keyValueData.ft_layer_count, '64');
  assert.equal(parsed.keyValueData.ft_astc_block_size, '6x6');
  assert.equal(parsed.keyValueData.ft_ocean_frame_count, '64');
  assert.equal(parsed.levels.length, 2);
  assert.equal(parsed.levels[0].layers.length, 64);
  assert.equal(parsed.levels[1].layers.length, 64);
  assert.equal(parsed.levels[0].layers[0][0], 0);
  assert.equal(parsed.levels[0].layers[31][0], 31);
  assert.equal(parsed.levels[0].layers[63][0], 63);
  assert.equal(parsed.levels[1].layers[63][0], 63);

  const report = validateKtx2Buffer(encoded, { requireFtMetadata: true });
  assert.equal(report.valid, true, `校验失败：${report.errors.join('; ')}`);
  assert.equal(report.summary.layerCount, 64);
  assert.equal(report.summary.astcBlockSize, '6x6');

  // 异常拦截：layers 数量不匹配 layerCount 时必须抛错
  assert.throws(
    () =>
      encodeKtx2Container({
        pixelWidth: mip0Width,
        pixelHeight: mip0Height,
        layerCount: 64,
        levels: [{ layers: mip0Layers.slice(0, 10) }],
        vkFormat: KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_UNORM_BLOCK,
      }),
    /layers 数量不匹配/
  );
});

test('7. Ktx2TexturePacker.js 巨石拆解结构守门（<750 行）与全量既有导出 100% 向后兼容', async () => {
  const packerPath = path.join(MODULE_ROOT, 'Ktx2TexturePacker.js');
  const packerSource = await readFile(packerPath, 'utf8');
  const lineCount = packerSource.split(/\r?\n/).length;
  assert.ok(lineCount < 750, `Ktx2TexturePacker.js 行数必须 < 750，实际为 ${lineCount}`);

  // 校验拆出的 3 个高内聚子模块均存在且零跨模块相对引用
  for (const subModuleFile of ['PngPixelCodec.js', 'NativeCliToolDiscovery.js', 'Ktx2PresetPlanner.js']) {
    const subSource = await readFile(path.join(MODULE_ROOT, subModuleFile), 'utf8');
    assert.equal(
      /^\s*(?:import|export)\s+[\s\S]*?from\s+['"]\.\.\//m.test(subSource),
      false,
      `${subModuleFile} 严禁跨模块 import`
    );
  }

  // 校验 Ktx2TexturePacker.js 与 ktx2-pipeline/index.js 完整保留全部 14 个既有公开导出且严格同引用
  const packerNs = await import('../Ktx2TexturePacker.js');
  const indexNs = await import('../index.js');
  const expectedLegacyExports = [
    'ASTC_BLOCK_OPTIONS',
    'buildKtx2Manifest',
    'decodePngBuffer',
    'detectExternalKtx2Tools',
    'encodePngBuffer',
    'inferTextureTypeFromFilename',
    'loadTexturePixelsFromFile',
    'packRgbaPixelsToKtx2Buffer',
    'packTextureFileToKtx2',
    'packTexturesBatch',
    'resolveAstcBlockSize',
    'resolveChannelContract',
    'resolveDualVariantTargets',
    'resolveNativeToolsBinDirectories',
  ];
  for (const exportName of expectedLegacyExports) {
    assert.notEqual(packerNs[exportName], undefined, `Ktx2TexturePacker.js 缺失既有导出：${exportName}`);
    assert.strictEqual(
      indexNs[exportName],
      packerNs[exportName],
      `ktx2-pipeline/index.js 导出 ${exportName} 必须与 Ktx2TexturePacker.js 保持严格同引用`
    );
  }
});
