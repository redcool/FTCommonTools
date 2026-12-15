// TerrainSplatPacker.test.mjs — Phase F1 地形 BaseMap + 4-Splat 双档 KTX2 套图打包器单元测试。
// 覆盖：
//   1. 强制契约拦截：splat_weight 拒绝 etc1s、材质通道锁死 ORM 拒绝 ROM、非 4 层配置拦截。
//   2. 4 通道权重图逐像素自动归一化校验（含全 0 像素回退与越界像素修正，确保 100% 像素 R+G+B+A === 255）。
//   3. 双档输出（low_power <= 3.0 MB、full_pbr 显存降幅 >= 70%）、CLI、--skip-existing 增量跳过与零盘符 manifest。
//   4. 全套 16 张 .ktx2 通过 validateKtx2Buffer，并在工作区存在运行期 Ktx2RuntimeTranscoder 时做零拷贝跨仓解析验证。

import '../../static-dev-server/FtWorkspaceLoader.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  TERRAIN_LOW_POWER_VRAM_BUDGET_BYTES,
  assertTerrainOrmChannelOrder,
  assertTerrainWeightProfile,
  normalizeAndValidateSplatWeights,
  packTerrainSplatSet,
  parseKtx2Container,
  validateKtx2Buffer,
} from '../index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(THIS_DIR, '..');
const WORKSPACE_ROOT = path.resolve(MODULE_ROOT, '..', '..');

test('1. 强制契约拦截：splat_weight 拒绝 etc1s 且通道顺序锁死 ORM 严禁 ROM', async () => {
  assert.equal(assertTerrainOrmChannelOrder('ORM'), 'ORM');
  assert.throws(() => assertTerrainOrmChannelOrder('ROM'), /严禁使用 ROM/);
  assert.throws(() => assertTerrainOrmChannelOrder('MR'), /强制锁死 ORM/);

  assert.equal(assertTerrainWeightProfile('uastc'), 'uastc');
  assert.throws(() => assertTerrainWeightProfile('etc1s'), /严禁对 4 通道权重图使用 etc1s/);

  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ft-terrain-guard-'));
  try {
    await assert.rejects(
      () => packTerrainSplatSet({ outputDirectory: tempDir, weightProfile: 'etc1s' }),
      /严禁对 4 通道权重图使用 etc1s/
    );
    await assert.rejects(
      () => packTerrainSplatSet({ outputDirectory: tempDir, ormChannelOrder: 'ROM' }),
      /严禁使用 ROM/
    );
    await assert.rejects(
      () => packTerrainSplatSet({ outputDirectory: tempDir, layers: [{ id: 'only_one' }] }),
      /必须恰好包含 4 层/
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('2. 4 通道权重图逐像素自动归一化保证 100% 像素 R+G+B+A === 255', () => {
  const width = 4;
  const height = 2;
  const rawWeights = new Uint8Array([
    0, 0, 0, 0, // 全 0 黑斑 -> 必须兜底为 [255, 0, 0, 0]
    100, 100, 100, 100, // 超出 255 -> 缩放归一化
    10, 20, 30, 40, // 小于 255 -> 缩放归一化
    255, 0, 0, 0, // 已归一化 -> 保持不变
    50, 50, 50, 105, // 已归一化 -> 保持不变
    1, 1, 1, 0, // 舍入余数校验
    200, 200, 0, 0, // 对半权重
    33, 66, 99, 12, // 任意比例
  ]);

  const result = normalizeAndValidateSplatWeights(rawWeights, width, height);
  assert.equal(result.allPixelsSumTo255, true);
  assert.equal(result.zeroWeightFallbackCount, 1);
  assert.equal(result.adjustedPixelCount, 6);
  assert.deepEqual(Array.from(result.normalizedRgba.subarray(0, 4)), [255, 0, 0, 0]);

  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4;
    const sum =
      result.normalizedRgba[o] +
      result.normalizedRgba[o + 1] +
      result.normalizedRgba[o + 2] +
      result.normalizedRgba[o + 3];
    assert.equal(sum, 255, `像素 #${i} 权重和不为 255：${sum}`);
  }
});

test('3. 双档输出（low_power <= 3MB / full_pbr 降幅 >= 70%）、CLI、--skip-existing 与跨仓 KTX2 解析验证', async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ft-terrain-splat-'));
  try {
    const cliPath = path.join(MODULE_ROOT, 'pack-terrain-splat.mjs');
    // 使用 256 尺寸加速单测，仍覆盖全部 16 张完整 Mip 链与全部双档元数据
    const run1 = spawnSync(
      process.execPath,
      [
        cliPath,
        '--biome',
        'wasteland_steelbone',
        '--output',
        tempDir,
        '--tier',
        'both',
        '--base-size',
        '512',
        '--splat-size',
        '256',
        '--weight-size',
        '256',
      ],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(run1.status, 0, `CLI 首轮失败：${run1.stderr}`);
    const out1 = JSON.parse(run1.stdout.trim());
    assert.equal(out1.ok, true);
    assert.equal(out1.ormChannelOrder, 'ORM');
    assert.equal(out1.totalTextures, 16);
    assert.equal(out1.packedCount, 16);
    assert.equal(out1.skippedCount, 0);
    assert.equal(out1.lowPowerWithin3Mb, true);
    assert.ok(out1.lowPowerVramBytes <= TERRAIN_LOW_POWER_VRAM_BUDGET_BYTES);
    assert.ok(out1.fullPbrVramSavingRatio >= 0.7);

    // 校验 manifest 无本机盘符且结构完备
    const manifestText = await readFile(path.join(tempDir, 'terrain-splat-manifest.json'), 'utf8');
    assert.equal(/[A-Za-z]:\\/.test(manifestText), false, 'terrain-splat-manifest.json 严禁出现本机盘符');
    const manifest = JSON.parse(manifestText);
    assert.equal(manifest.tiers.low_power.fileCount, 8);
    assert.equal(manifest.tiers.full_pbr.fileCount, 16);
    assert.equal(manifest.texture2DArraySlices.albedo.length, 4);
    assert.equal(manifest.texture2DArraySlices.normalXy.length, 4);
    assert.equal(manifest.texture2DArraySlices.orm.length, 4);

    // 逐张校验全部 16 张 .ktx2 合法性，并校验 splat_weight 逐像素和严格等于 255
    for (const fileEntry of manifest.files) {
      const ktxBytes = await readFile(path.join(tempDir, fileEntry.file));
      const check = validateKtx2Buffer(ktxBytes, { requireFtMetadata: true });
      assert.equal(check.valid, true, `${fileEntry.file} 校验失败：${check.errors.join('; ')}`);
      if (fileEntry.semanticRole === 'splat_weight') {
        assert.equal(check.summary.profile, 'uastc');
        const parsedWeight = parseKtx2Container(ktxBytes, { decompressLevels: true });
        const level0 = parsedWeight.levels[0].uncompressedData;
        for (let i = 0; i < level0.byteLength; i += 4) {
          assert.equal(level0[i] + level0[i + 1] + level0[i + 2] + level0[i + 3], 255);
        }
      }
      if (fileEntry.semanticRole === 'splat_normal') {
        assert.equal(check.summary.channelLayout, 'normal_xy_linear');
        assert.ok(fileEntry.normalRmsError !== null && fileEntry.normalRmsError < 0.01);
      }
      if (fileEntry.semanticRole === 'splat_orm') {
        assert.equal(check.summary.channelLayout, 'orm_linear');
      }
    }

    // 二轮传入 --skip-existing 必须 16/16 全部跳过
    const run2 = spawnSync(
      process.execPath,
      [
        cliPath,
        '--biome',
        'wasteland_steelbone',
        '--output',
        tempDir,
        '--tier',
        'both',
        '--base-size',
        '512',
        '--splat-size',
        '256',
        '--weight-size',
        '256',
        '--skip-existing',
      ],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(run2.status, 0, `CLI 增量跳过失败：${run2.stderr}`);
    const out2 = JSON.parse(run2.stdout.trim());
    assert.equal(out2.packedCount, 0);
    assert.equal(out2.skippedCount, 16);

    // 若工作区存在运行期 Ktx2RuntimeTranscoder，做动态只读跨仓格式解析验证（无静态跨仓 import）
    const runtimeTranscoderPath = path.join(WORKSPACE_ROOT, 'FTEngine', 'rendering', 'pbr', 'Ktx2RuntimeTranscoder.js');
    if (existsSync(runtimeTranscoderPath)) {
      const runtimeMod = await import(pathToFileURL(runtimeTranscoderPath).href);
      for (const sampleFile of [
        'base_albedo.etc1s.ktx2',
        'splat_0_albedo.uastc.ktx2',
        'splat_weight.uastc.ktx2',
        'splat_0_normal.uastc.ktx2',
        'splat_0_orm.uastc.ktx2',
      ]) {
        const bytes = await readFile(path.join(tempDir, sampleFile));
        const meta = runtimeMod.parseKtx2HeaderAndMetadata(bytes);
        assert.ok(meta.pixelWidth > 0 && meta.levelCount >= 1);
        const bcTarget = runtimeMod.selectTranscodeTargetFormat(
          { bc7: true, bc5: true },
          { channelLayout: meta.ftChannelLayout, colorSpace: meta.ftColorSpace }
        );
        const astcTarget = runtimeMod.selectTranscodeTargetFormat(
          { bc7: false, bc5: false, astc: true, etc2: true },
          { channelLayout: meta.ftChannelLayout, colorSpace: meta.ftColorSpace }
        );
        if (sampleFile.includes('_normal')) {
          assert.equal(bcTarget, 'bc5-rg');
          assert.equal(astcTarget, 'astc-4x4-rgba');
        } else if (sampleFile.includes('_albedo')) {
          assert.equal(bcTarget, 'bc7-srgb');
          assert.equal(astcTarget, 'astc-4x4-srgb');
        } else {
          assert.equal(bcTarget, 'bc7-rgba');
          assert.equal(astcTarget, 'astc-4x4-rgba');
        }
      }
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
