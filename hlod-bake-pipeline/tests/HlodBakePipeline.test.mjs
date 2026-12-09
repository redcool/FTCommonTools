// HlodBakePipeline.test.mjs — 离线 100m 区块静态 HLOD 合并减面与低清 KTX2 烘焙管线单元测试。
// 覆盖：
//   1. 100m 区块 >= 12 栋静态建筑/墙体/废车合并减面后 DrawCall <= 2、三角面压降 >= 60%、输出合法 GLB 2.0（零 NaN）。
//   2. 区块共享低清 .ktx2 经 validateKtx2Buffer 100% 合法且 ft_profile === 'etc1s'。
//   3. 确定性重复烘焙（同输入字节一致）、CLI、--skip-existing 二轮 100% 跳过与 hlod-manifest.json 零盘符相对路径。
//   4. ModuleSynchronizer 的 OFFLINE_ONLY_MODULE_NAMES 严格包含 hlod-bake-pipeline 且同步时 100% 剔除。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseKtx2Container, validateKtx2Buffer } from '../../ktx2-pipeline/Ktx2ContainerCodec.js';
import {
  GLB_MAGIC,
  GLB_VERSION,
  HLOD_MATERIAL_BUCKETS,
  bakeChunksHlodBatch,
  bakeSingleChunkHlod,
  createSubdividedBoxMesh,
  encodeHlodToGlb,
  mergeAndDecimateChunkMeshes,
  validateGlbBuffer,
} from '../index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(THIS_DIR, '..');
const TOOLS_ROOT = path.resolve(MODULE_ROOT, '..');

/**
 * 构造包含 14 个静态建筑/围墙/废车/镂空铁网实体的 100m×100m 区块测试输入。
 * @param {string} chunkKey - 区块键。
 * @returns {object} 区块定义。
 */
function createSynthetic100mChunk(chunkKey = 'chunk_0_0') {
  const entities = [];
  const buildingSpecs = [
    { id: 'B01_bunker', pos: [50, 0, 68], size: [12, 3.8, 16], hex: '#666b64', bucket: HLOD_MATERIAL_BUCKETS.OPAQUE },
    { id: 'B02_workshop', pos: [26, 0, 52], size: [14, 4.6, 12], hex: '#6e5c4c', bucket: HLOD_MATERIAL_BUCKETS.OPAQUE },
    { id: 'B03_warehouse', pos: [74, 0, 54], size: [12, 4.0, 14], hex: '#5f6468', bucket: HLOD_MATERIAL_BUCKETS.OPAQUE },
    { id: 'B04_clinic', pos: [32, 0, 28], size: [12, 3.6, 10], hex: '#7f827c', bucket: HLOD_MATERIAL_BUCKETS.OPAQUE },
    { id: 'B05_watchtower', pos: [76, 0, 26], size: [10, 6.2, 10], hex: '#596575', bucket: HLOD_MATERIAL_BUCKETS.OPAQUE },
    { id: 'east_gate', pos: [92, 0, 26], size: [2.2, 4.4, 9.5], hex: '#6b5442', bucket: HLOD_MATERIAL_BUCKETS.OPAQUE },
    { id: 'wrecked_car_1', pos: [44, 0, 42], size: [4.5, 1.8, 2.2], hex: '#7a4f3b', bucket: HLOD_MATERIAL_BUCKETS.OPAQUE },
    { id: 'wrecked_car_2', pos: [58, 0, 38], size: [4.8, 2.0, 2.3], hex: '#586259', bucket: HLOD_MATERIAL_BUCKETS.OPAQUE },
    { id: 'wall_north_1', pos: [30, 0, 88], size: [24, 3.0, 0.8], hex: '#6c6862', bucket: HLOD_MATERIAL_BUCKETS.OPAQUE },
    { id: 'wall_north_2', pos: [70, 0, 88], size: [24, 3.0, 0.8], hex: '#6c6862', bucket: HLOD_MATERIAL_BUCKETS.OPAQUE },
    { id: 'wall_west_1', pos: [12, 0, 50], size: [0.8, 3.0, 36], hex: '#64605a', bucket: HLOD_MATERIAL_BUCKETS.OPAQUE },
    { id: 'container_01', pos: [62, 0, 72], size: [6.0, 2.6, 2.5], hex: '#4e5d66', bucket: HLOD_MATERIAL_BUCKETS.OPAQUE },
    { id: 'fence_east_1', pos: [91, 0, 48], size: [0.3, 2.8, 18], hex: '#5a5e5c', bucket: HLOD_MATERIAL_BUCKETS.ALPHA_TEST },
    { id: 'fence_south_1', pos: [50, 0, 14], size: [26, 2.8, 0.3], hex: '#5a5e5c', bucket: HLOD_MATERIAL_BUCKETS.ALPHA_TEST },
  ];

  for (const spec of buildingSpecs) {
    const mesh = createSubdividedBoxMesh({ size: spec.size, segments: 5, pivotBottom: true });
    entities.push({
      id: spec.id,
      positions: mesh.positions,
      uvs: mesh.uvs,
      indices: mesh.indices,
      transform: { position: spec.pos, rotationDeg: [0, 0, 0], scale: [1, 1, 1] },
      materialBucket: spec.bucket,
      baseColorHex: spec.hex,
    });
  }

  return {
    chunkKey,
    chunkCoord: [0, 0],
    chunkOrigin: [0, 0, 0],
    chunkSizeMeters: 100,
    entities,
  };
}

test('1. 100m 区块 14 个实体合并减面后 DrawCall <= 2、降面 >= 60%、输出合法 GLB 2.0 且无 NaN', () => {
  const chunk = createSynthetic100mChunk('chunk_0_0');
  const merged = mergeAndDecimateChunkMeshes(chunk, { targetRatio: 0.25 });

  assert.equal(merged.sourceEntityCount, 14);
  assert.equal(merged.sourceDrawCalls, 14);
  assert.ok(merged.drawCallCount >= 1 && merged.drawCallCount <= 2, `DrawCall 必须 <= 2，实际 ${merged.drawCallCount}`);
  assert.equal(merged.drawCallCount, 2, '含 opaque 与 alphaTest 双桶应合并为 2 DrawCall');
  assert.ok(merged.reductionRatio >= 0.6, `三角面压降率必须 >= 60%，实际 ${(merged.reductionRatio * 100).toFixed(2)}%`);
  assert.ok(merged.hlodTriangles > 0 && merged.hlodTriangles < merged.sourceTriangles);
  assert.ok(merged.boundingSphere.radius > 10 && merged.boundingSphere.radius < 120);

  const glbBytes = encodeHlodToGlb(merged, { sharedTextureKtx2: 'chunk_0_0.albedo.etc1s.ktx2' });
  const headerView = new DataView(glbBytes.buffer, glbBytes.byteOffset, 12);
  assert.equal(headerView.getUint32(0, true), GLB_MAGIC);
  assert.equal(headerView.getUint32(4, true), GLB_VERSION);
  assert.equal(headerView.getUint32(8, true), glbBytes.byteLength);

  const check = validateGlbBuffer(glbBytes);
  assert.equal(check.valid, true, `GLB 校验失败：${check.errors.join('; ')}`);
  assert.equal(check.summary.primitiveCount, 2);
  assert.equal(check.summary.totalTriangles, merged.hlodTriangles);
});

test('2. 区块共享低清 .ktx2 经 validateKtx2Buffer 100% 合法且 ft_profile === etc1s', async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ft-hlod-ktx2-'));
  try {
    const chunk = createSynthetic100mChunk('chunk_1_2');
    const record = await bakeSingleChunkHlod({
      chunk,
      outputDirectory: tempDir,
      targetRatio: 0.25,
      textureSize: 256,
    });

    assert.equal(record.tier, 1);
    assert.deepEqual(record.ringRangeMeters, [200, 800]);
    assert.ok(record.drawCallCount <= 2);
    assert.ok(record.reductionRatio >= 0.6);

    const ktx2Bytes = await readFile(path.join(tempDir, record.sharedTextureKtx2));
    const validation = validateKtx2Buffer(ktx2Bytes, { requireFtMetadata: true });
    assert.equal(validation.valid, true, `KTX2 校验失败：${validation.errors.join('; ')}`);
    assert.equal(validation.summary.profile, 'etc1s');
    assert.equal(validation.summary.pixelWidth, 256);
    assert.equal(validation.summary.pixelHeight, 256);
    assert.equal(validation.summary.levelCount, 9);

    const parsed = parseKtx2Container(ktx2Bytes);
    assert.equal(parsed.keyValueData.ft_profile, 'etc1s');
    assert.equal(parsed.keyValueData.ft_hlod_chunk_key, 'chunk_1_2');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('3. 确定性重复烘焙字节一致 + CLI + --skip-existing 100% 跳过 + hlod-manifest.json 零盘符', async () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-hlod-cli-'));
  try {
    const outDirA = path.join(tempRoot, 'out-a');
    const outDirB = path.join(tempRoot, 'out-b');
    const manifestInPath = path.join(tempRoot, 'chunks-input.json');

    const chunkDef = {
      chunkKey: 'chunk_0_0',
      chunkCoord: [0, 0],
      chunkOrigin: [0, 0, 0],
      chunkSizeMeters: 100,
      entities: Array.from({ length: 12 }, (_, idx) => ({
        id: `building_${idx}`,
        size: [10 + (idx % 3) * 2, 4 + (idx % 2) * 2, 8],
        segments: 5,
        transform: { position: [15 + (idx % 4) * 22, 0, 15 + Math.floor(idx / 4) * 26] },
        materialBucket: idx === 11 ? HLOD_MATERIAL_BUCKETS.ALPHA_TEST : HLOD_MATERIAL_BUCKETS.OPAQUE,
        baseColorHex: idx % 2 === 0 ? '#6e6a62' : '#58626b',
      })),
    };
    await writeFile(manifestInPath, JSON.stringify({ chunks: [chunkDef] }, null, 2), 'utf8');

    const cliPath = path.join(MODULE_ROOT, 'bake-chunk-hlod.mjs');
    const runA = spawnSync(
      process.execPath,
      [cliPath, '--manifest', manifestInPath, '--output', outDirA, '--target-ratio', '0.25', '--texture-size', '256'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(runA.status, 0, `CLI A 执行失败：${runA.stderr}`);
    const summaryA = JSON.parse(runA.stdout.trim());
    assert.equal(summaryA.ok, true);
    assert.equal(summaryA.bakedCount, 1);
    assert.equal(summaryA.skippedCount, 0);
    assert.ok(summaryA.totalHlodDrawCalls <= 2);
    assert.ok(summaryA.overallReductionRatio >= 0.6);

    // 同输入烘焙到 outDirB，验证 GLB 与 KTX2 逐字节完全一致（100% 确定性）
    const runB = await bakeChunksHlodBatch({
      manifestPath: manifestInPath,
      outputDirectory: outDirB,
      targetRatio: 0.25,
      textureSize: 256,
    });
    assert.equal(runB.records[0].skipped, false);

    const glbA = await readFile(path.join(outDirA, 'chunk_0_0.hlod.glb'));
    const glbB = await readFile(path.join(outDirB, 'chunk_0_0.hlod.glb'));
    const ktxA = await readFile(path.join(outDirA, 'chunk_0_0.albedo.etc1s.ktx2'));
    const ktxB = await readFile(path.join(outDirB, 'chunk_0_0.albedo.etc1s.ktx2'));
    assert.deepEqual(glbA, glbB, '同输入两次烘焙 .hlod.glb 必须逐字节一致');
    assert.deepEqual(ktxA, ktxB, '同输入两次烘焙 .ktx2 必须逐字节一致');

    // 二轮传入 --skip-existing 必须 100% 跳过
    const runSkip = spawnSync(
      process.execPath,
      [cliPath, '--manifest', manifestInPath, '--output', outDirA, '--target-ratio', '0.25', '--texture-size', '256', '--skip-existing'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(runSkip.status, 0, `CLI skip 执行失败：${runSkip.stderr}`);
    const summarySkip = JSON.parse(runSkip.stdout.trim());
    assert.equal(summarySkip.bakedCount, 0);
    assert.equal(summarySkip.skippedCount, 1);

    // 校验 hlod-manifest.json 零盘符
    const manifestText = await readFile(path.join(outDirA, 'hlod-manifest.json'), 'utf8');
    assert.equal(/[A-Za-z]:\\/.test(manifestText), false, 'hlod-manifest.json 严禁包含本机盘符');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('4. ModuleSynchronizer 的 OFFLINE_ONLY_MODULE_NAMES 包含 hlod-bake-pipeline 且同步时 100% 剔除', async () => {
  const synchronizerPath = path.join(TOOLS_ROOT, 'module-sync', 'ModuleSynchronizer.js');
  const synchronizerSource = await readFile(synchronizerPath, 'utf8');
  assert.match(
    synchronizerSource,
    /OFFLINE_ONLY_MODULE_NAMES[\s\S]*?'hlod-bake-pipeline'/,
    'OFFLINE_ONLY_MODULE_NAMES 必须显式注册 hlod-bake-pipeline'
  );

  const tempProjectRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-hlod-sync-guard-'));
  try {
    const syncRun = spawnSync(
      process.execPath,
      [synchronizerPath, '--target', tempProjectRoot],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(syncRun.status, 0, `ModuleSynchronizer 同步失败：${syncRun.stderr}`);
    const vendorDir = path.join(tempProjectRoot, 'vendor', 'FTCommonTools');
    assert.equal(existsSync(path.join(vendorDir, 'core-math')), true);
    assert.equal(existsSync(path.join(vendorDir, 'hlod-bake-pipeline')), false, '离线模块 hlod-bake-pipeline 严禁进入 vendor');
  } finally {
    rmSync(tempProjectRoot, { recursive: true, force: true });
  }
});
