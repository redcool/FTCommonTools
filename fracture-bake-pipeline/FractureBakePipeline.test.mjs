// FractureBakePipeline.test.mjs — M1.3-B 离线预破碎 VAT 烘焙管线单元测试。
// 覆盖：
//   1. Float16 / Float32 .fvat.bin 二进制往返精度、损坏魔数/截断拦截与任意时刻插值（前放/倒放/尾帧定格）。
//   2. 确定性纯 JS 模式端到端预破碎烘焙（输出 .pieces.glb + .fvat.bin + .fracture.json）、--skip-existing 幂等跳过与 catalog.json / CATALOG.md 回写。
//   3. 若 SharedAssets/fractures/ 存在真实烘焙包，自动校验全部 .fvat.bin 与 .pieces.glb 合法性。

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { simulateDeterministicFracture } from './DeterministicFractureSimulator.js';
import { bakeFracturesBatch } from './FractureBakeOrchestrator.js';
import {
  FRACTURE_VAT_MAGIC,
  FRACTURE_VAT_VERSION,
  decodeFractureVatBinary,
  encodeFractureVatBinary,
  float16ToFloat32,
  float32ToFloat16,
  samplePieceTransformAtTime,
  validateFractureVatData,
} from './FractureVatCodec.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(THIS_DIR, '..', '..');

test('Float16/Float32 .fvat.bin 编解码往返精准且拦截非法魔数与截断缓冲', () => {
  for (const sample of [0, -0.5, 0.7071, 1.0, -3.25, 12.5]) {
    const back = float16ToFloat32(float32ToFloat16(sample));
    assert.ok(Math.abs(back - sample) < 0.015, `Float16 误差超标: ${sample} -> ${back}`);
  }

  const sim = simulateDeterministicFracture({
    dimensions: [0.7, 1.0, 0.7],
    grid: [2, 3, 2],
    frameCount: 36,
    fps: 30,
    seed: 1001,
  });

  const binF32 = encodeFractureVatBinary(sim, { encoding: 'float32' });
  const binF16 = encodeFractureVatBinary(sim, { encoding: 'float16' });
  assert.ok(binF16.byteLength < binF32.byteLength * 0.6, 'Float16 体积应显著小于 Float32');

  const header = new Uint32Array(binF16, 0, 8);
  assert.equal(header[0], FRACTURE_VAT_MAGIC);
  assert.equal(header[1], FRACTURE_VAT_VERSION);

  const decoded16 = decodeFractureVatBinary(binF16);
  assert.equal(decoded16.pieceCount, 12);
  assert.equal(decoded16.frameCount, 36);
  assert.equal(decoded16.encoding, 'float16');
  const check = validateFractureVatData(decoded16);
  assert.equal(check.ok, true, `校验失败: ${check.errors.join('; ')}`);
  assert.ok(check.maxDisplacement > 0.3, '碎片必须发生真实爆裂位移');

  // 校验任意时刻采样：首帧对齐 restPivot、中帧四元数归一化、超尾帧定格废墟残骸
  const t0 = samplePieceTransformAtTime(decoded16, 0, 0);
  assert.ok(Math.hypot(
    t0.position[0] - decoded16.restPivots[0],
    t0.position[1] - decoded16.restPivots[1],
    t0.position[2] - decoded16.restPivots[2]
  ) < 0.01);

  const tMid = samplePieceTransformAtTime(decoded16, 5, 0.42);
  const qLen = Math.hypot(...tMid.quaternion);
  assert.ok(Math.abs(qLen - 1) < 1e-4);

  const tEnd = samplePieceTransformAtTime(decoded16, 3, decoded16.durationSec);
  const tAfter = samplePieceTransformAtTime(decoded16, 3, decoded16.durationSec + 5.0);
  assert.deepEqual(tAfter, tEnd);

  // 损坏魔数与截断拦截
  const badMagic = new Uint8Array(binF16.slice(0));
  badMagic[0] = 0x00;
  assert.throws(() => decodeFractureVatBinary(badMagic), /非法 .fvat.bin 魔数/);
  assert.throws(() => decodeFractureVatBinary(binF16.slice(0, 64)), /数据截断/);
});

test('确定性模式端到端预破碎烘焙、--skip-existing 幂等跳过与 SharedAssets 目录回写', async () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-fracture-e2e-'));
  try {
    await writeFile(
      path.join(tmpRoot, 'catalog.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          {
            id: 'synty-apocalypse/SM_Prop_Barrel_01',
            kind: 'static',
            pack: 'synty-apocalypse',
            name: 'SM_Prop_Barrel_01',
            glbPath: 'glb/synty-apocalypse/SM_Prop_Barrel_01.glb',
            url: '/shared-assets/glb/synty-apocalypse/SM_Prop_Barrel_01.glb',
            triangleCount: 324,
            vertexCount: 168,
            byteSize: 22800,
          },
        ],
      }),
      'utf8'
    );

    const targets = [
      {
        name: 'wasteland_barrel',
        sourceAssetId: 'synty-apocalypse/SM_Prop_Barrel_01',
        dimensions: [0.69, 1.04, 0.73],
        grid: [2, 3, 2],
        frames: 40,
        fps: 30,
        seed: 42,
      },
    ];

    const run1 = await bakeFracturesBatch({
      sharedRoot: tmpRoot,
      targets,
      mode: 'deterministic',
      encoding: 'float16',
      skipExisting: true,
      updateCatalog: true,
    });
    assert.equal(run1.bakedCount, 1);
    assert.equal(run1.skippedCount, 0);

    const glbHead = (await readFile(run1.results[0].piecesGlbPath)).subarray(0, 4).toString('ascii');
    assert.equal(glbHead, 'glTF');
    const fvatHead = (await readFile(run1.results[0].fvatBinPath)).subarray(0, 4).toString('ascii');
    assert.equal(fvatHead, 'FVAT');

    // 验证 catalog.json 与 CATALOG.md 回写
    const catalog = JSON.parse(await readFile(path.join(tmpRoot, 'catalog.json'), 'utf8'));
    const fracEntry = catalog.entries.find((e) => e.id === 'fractures/wasteland_barrel');
    assert.ok(fracEntry);
    assert.equal(fracEntry.kind, 'fracture');
    assert.equal(fracEntry.fvatUrl, '/shared-assets/fractures/wasteland_barrel.fvat.bin');

    const srcEntry = catalog.entries.find((e) => e.id === 'synty-apocalypse/SM_Prop_Barrel_01');
    assert.equal(srcEntry.fracturePack.id, 'fractures/wasteland_barrel');

    const md = await readFile(path.join(tmpRoot, 'CATALOG.md'), 'utf8');
    assert.ok(md.includes('离线预破碎 VAT 破碎包'));
    assert.ok(md.includes('/shared-assets/fractures/wasteland_barrel.fvat.bin'));

    // 二轮 --skip-existing 查库跳过
    const run2 = await bakeFracturesBatch({
      sharedRoot: tmpRoot,
      targets,
      mode: 'deterministic',
      encoding: 'float16',
      skipExisting: true,
      updateCatalog: false,
    });
    assert.equal(run2.bakedCount, 0);
    assert.equal(run2.skippedCount, 1);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('SharedAssets/fractures 真实预破碎 VAT 破碎包全部通过完整性与物理轨迹校验', async () => {
  const sharedCatalogPath = path.join(WORKSPACE_ROOT, 'SharedAssets', 'catalog.json');
  if (!existsSync(sharedCatalogPath)) return;
  const catalog = JSON.parse(await readFile(sharedCatalogPath, 'utf8'));
  const fractureEntries = (catalog.entries || []).filter((e) => e.kind === 'fracture');
  if (fractureEntries.length === 0) return;

  assert.ok(fractureEntries.length >= 3, `期望至少 3 类高频破碎包，实测 ${fractureEntries.length}`);
  for (const entry of fractureEntries) {
    const absGlb = path.join(WORKSPACE_ROOT, 'SharedAssets', entry.glbPath);
    const absFvat = path.join(WORKSPACE_ROOT, 'SharedAssets', entry.fvatPath);
    assert.equal(existsSync(absGlb), true, `缺失碎片 GLB: ${absGlb}`);
    assert.equal(existsSync(absFvat), true, `缺失 .fvat.bin: ${absFvat}`);
    assert.equal((await readFile(absGlb)).subarray(0, 4).toString('ascii'), 'glTF');
    const decoded = decodeFractureVatBinary(await readFile(absFvat));
    assert.equal(decoded.pieceCount, entry.pieceCount);
    assert.equal(decoded.frameCount, entry.frameCount);
    const check = validateFractureVatData(decoded);
    assert.equal(check.ok, true, `${entry.id} 校验失败: ${check.errors.join('; ')}`);
  }
});
