// FractureBakeOrchestrator.js — 离线预破碎 VAT 烘焙编排器（支持无头 Blender 实机模式 + 确定性纯 JS 回退模式 + --skip-existing 幂等跳过）。
// 严格遵循 FTCommonTools 零跨模块 import 与零 npm 依赖原则。

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  buildPiecesGlbFromSimulation,
  simulateDeterministicFracture,
} from './DeterministicFractureSimulator.js';
import {
  decodeFractureVatBinary,
  encodeFractureVatBinary,
  validateFractureVatData,
} from './FractureVatCodec.js';
import { updateSharedCatalogWithFractures } from './SharedCatalogFractureUpdater.js';

const execFileAsync = promisify(execFile);
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const BLENDER_BAKER_SCRIPT = path.join(MODULE_DIR, 'blender_fracture_baker.py');

/**
 * 对单个道具执行离线预破碎与 VAT 轨迹烘焙，输出 .pieces.glb + .fvat.bin + .fracture.json。
 */
export async function bakeSingleFractureAsset(options = {}) {
  const name = String(options.name || '').trim();
  if (!name) throw new Error('bakeSingleFractureAsset 缺少必填参数 name');

  const outputDir = path.resolve(options.outputDir || '.');
  const piecesGlbPath = path.join(outputDir, `${name}.pieces.glb`);
  const fvatBinPath = path.join(outputDir, `${name}.fvat.bin`);
  const manifestPath = path.join(outputDir, `${name}.fracture.json`);
  const skipExisting = options.skipExisting !== false;
  const force = Boolean(options.force);
  const encoding = String(options.encoding || 'float16').toLowerCase();
  const mode = String(options.mode || 'auto').toLowerCase(); // auto | blender | deterministic

  if (skipExisting && !force && existsSync(piecesGlbPath) && existsSync(fvatBinPath) && existsSync(manifestPath)) {
    try {
      const [fvatBytes, pieceStat, manifest] = await Promise.all([
        readFile(fvatBinPath),
        stat(piecesGlbPath),
        readFile(manifestPath, 'utf8').then(JSON.parse),
      ]);
      const decoded = decodeFractureVatBinary(fvatBytes);
      const check = validateFractureVatData(decoded);
      if (check.ok && pieceStat.size > 0) {
        return {
          status: 'skipped',
          name,
          fractureId: `fractures/${name}`,
          sourceAssetId: options.sourceAssetId || manifest.sourceAssetId || '',
          mode: manifest.mode || mode,
          piecesGlbPath,
          fvatBinPath,
          manifestPath,
          piecesByteSize: pieceStat.size,
          fvatByteSize: fvatBytes.byteLength,
          pieceCount: decoded.pieceCount,
          frameCount: decoded.frameCount,
          fps: decoded.fps,
          encoding: decoded.encoding,
          maxDisplacement: check.maxDisplacement,
          note: manifest.note || options.note || '',
        };
      }
    } catch {
      // 损坏或旧格式自动重烘
    }
  }

  await mkdir(outputDir, { recursive: true });
  const pieceCountTarget = Math.max(4, Math.floor(options.pieces || 12));
  const frameCount = Math.max(8, Math.floor(options.frames || 48));
  const fps = Math.max(10, Number(options.fps || 30));
  const impulse = Number.isFinite(options.impulse) ? Number(options.impulse) : 4.5;
  const seed = Number.isFinite(options.seed) ? Number(options.seed) : 20261209;

  let actualMode = 'deterministic';
  let vatSourceData = null;
  let extraMeta = {};

  const hasInputGlb = Boolean(options.inputGlbPath && existsSync(path.resolve(options.inputGlbPath)));
  const useBlender = mode === 'blender' || (mode === 'auto' && hasInputGlb);

  if (useBlender) {
    if (!hasInputGlb) {
      throw new Error(`blender 模式需要存在的 inputGlbPath: ${options.inputGlbPath}`);
    }
    const blenderExec = options.blenderExecutable || process.env.FEITU_BLENDER || 'blender';
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ft-fracture-bake-'));
    const tmpJson = path.join(tmpDir, `${name}.trajectory.json`);
    try {
      await execFileAsync(
        blenderExec,
        [
          '--background',
          '--python',
          BLENDER_BAKER_SCRIPT,
          '--',
          '--input',
          path.resolve(options.inputGlbPath),
          '--output-glb',
          piecesGlbPath,
          '--output-json',
          tmpJson,
          '--pieces',
          String(pieceCountTarget),
          '--frames',
          String(frameCount),
          '--fps',
          String(fps),
          '--impulse',
          String(impulse),
          '--seed',
          String(seed),
        ],
        { maxBuffer: 64 * 1024 * 1024 }
      );
      const raw = JSON.parse(await readFile(tmpJson, 'utf8'));
      actualMode = 'blender';
      vatSourceData = {
        pieceCount: raw.pieceCount,
        frameCount: raw.frameCount,
        fps: raw.fps,
        restPivots: Float32Array.from(raw.restPivots),
        frames: Float32Array.from(raw.frames),
      };
      extraMeta = {
        sourceTriangles: raw.sourceTriangles,
        fracturedTriangles: raw.fracturedTriangles,
        pieceNames: raw.pieceNames,
      };
    } catch (err) {
      if (mode === 'blender') {
        throw new Error(`Blender 实机破碎烘焙失败：${err.message}`);
      }
      // auto 模式下 Blender 不可用时安全降级到确定性纯 JS 仿真
      actualMode = 'deterministic-fallback';
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  if (!vatSourceData) {
    const sim = simulateDeterministicFracture({
      dimensions: options.dimensions || [0.8, 1.0, 0.8],
      grid: options.grid || [2, 3, 2],
      frameCount,
      fps,
      impulse,
      seed,
    });
    const glbBytes = buildPiecesGlbFromSimulation(sim);
    await writeFile(piecesGlbPath, glbBytes);
    vatSourceData = {
      pieceCount: sim.pieceCount,
      frameCount: sim.frameCount,
      fps: sim.fps,
      restPivots: sim.restPivots,
      frames: sim.frames,
    };
    extraMeta = {
      pieceNames: sim.pieces.map((p) => p.name),
      fracturedTriangles: sim.pieceCount * 12,
    };
  }

  const fvatBuffer = encodeFractureVatBinary(vatSourceData, { encoding });
  const decodedCheck = decodeFractureVatBinary(fvatBuffer);
  const validation = validateFractureVatData(decodedCheck);
  if (!validation.ok) {
    throw new Error(`破碎包 ${name} 自检失败：${validation.errors.join('; ')}`);
  }

  await writeFile(fvatBinPath, new Uint8Array(fvatBuffer));
  const pieceStat = await stat(piecesGlbPath);

  const manifestObj = {
    schemaVersion: 1,
    fractureId: `fractures/${name}`,
    name,
    sourceAssetId: options.sourceAssetId || '',
    mode: actualMode,
    piecesGlb: path.basename(piecesGlbPath),
    fvatBin: path.basename(fvatBinPath),
    pieceCount: decodedCheck.pieceCount,
    frameCount: decodedCheck.frameCount,
    fps: decodedCheck.fps,
    durationSec: Number(decodedCheck.durationSec.toFixed(4)),
    encoding: decodedCheck.encoding,
    boundsMin: decodedCheck.boundsMin.map((v) => Number(v.toFixed(4))),
    boundsMax: decodedCheck.boundsMax.map((v) => Number(v.toFixed(4))),
    maxDisplacement: validation.maxDisplacement,
    piecesByteSize: pieceStat.size,
    fvatByteSize: fvatBuffer.byteLength,
    ...extraMeta,
    note: options.note || '',
    updatedAt: new Date().toISOString(),
  };
  await writeFile(manifestPath, `${JSON.stringify(manifestObj, null, 2)}\n`, 'utf8');

  return {
    status: 'baked',
    name,
    fractureId: manifestObj.fractureId,
    sourceAssetId: manifestObj.sourceAssetId,
    mode: actualMode,
    piecesGlbPath,
    fvatBinPath,
    manifestPath,
    piecesByteSize: pieceStat.size,
    fvatByteSize: fvatBuffer.byteLength,
    pieceCount: decodedCheck.pieceCount,
    frameCount: decodedCheck.frameCount,
    fps: decodedCheck.fps,
    encoding: decodedCheck.encoding,
    maxDisplacement: validation.maxDisplacement,
    note: manifestObj.note,
  };
}

/**
 * 批量执行破碎烘焙并可选更新 SharedAssets/catalog.json & CATALOG.md。
 */
export async function bakeFracturesBatch({
  sharedRoot,
  outputDir,
  targets = [],
  mode = 'auto',
  encoding = 'float16',
  skipExisting = true,
  force = false,
  updateCatalog = false,
  blenderExecutable,
}) {
  const resolvedShared = sharedRoot ? path.resolve(sharedRoot) : '';
  const resolvedOut = path.resolve(outputDir || (resolvedShared ? path.join(resolvedShared, 'fractures') : '.'));

  const results = [];
  let bakedCount = 0;
  let skippedCount = 0;

  for (const t of targets) {
    const inputGlbPath = t.inputGlbPath
      ? path.resolve(t.inputGlbPath)
      : resolvedShared && t.sourceGlbRelative
      ? path.join(resolvedShared, t.sourceGlbRelative)
      : '';

    const res = await bakeSingleFractureAsset({
      ...t,
      inputGlbPath,
      outputDir: resolvedOut,
      mode: t.mode || mode,
      encoding: t.encoding || encoding,
      skipExisting,
      force,
      blenderExecutable,
    });
    results.push(res);
    if (res.status === 'skipped') skippedCount += 1;
    else bakedCount += 1;
  }

  let catalogUpdate = null;
  if (updateCatalog && resolvedShared && results.length > 0) {
    catalogUpdate = await updateSharedCatalogWithFractures(resolvedShared, results);
  }

  return {
    sharedRoot: resolvedShared,
    outputDir: resolvedOut,
    totalProcessed: results.length,
    bakedCount,
    skippedCount,
    results,
    catalogUpdate,
  };
}
