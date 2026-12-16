// MeshDecimationOrchestrator.js — 离线网格减面与多级 LOD 管线编排器。
// 核心流程：校验减面清单 -> 调用无头 Blender 批量减面导出 -> 执行 UV/面数/蒙皮验收红线校验 -> 回写 SharedAssets/catalog.json 与对比报告。

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  evaluateDecimationAcceptance,
  validateDecimationManifest,
} from './DecimationManifestContract.js';
import {
  renderDecimationComparisonMarkdown,
  updateSharedCatalogWithDecimationReport,
} from './SharedCatalogLodUpdater.js';

const execFileAsync = promisify(execFile);
const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
const blenderDecimatorScriptPath = path.join(moduleDirectory, 'blender_mesh_decimator.py');

/**
 * 执行声明式减面与多级 LOD 生成全流程。
 * @param {object} options - 执行参数。
 * @param {string} options.manifestPath - 减面清单 JSON 路径。
 * @param {string} [options.sharedRootDirectory] - 可选 SharedAssets 根目录（用于回写 catalog.json / CATALOG.md）。
 * @param {string} [options.reportJsonPath] - 可选保存结构化 JSON 对比报告路径。
 * @param {string} [options.reportMarkdownPath] - 可选保存可读 Markdown 对比报告路径。
 * @param {string} [options.blenderExecutable] - Blender 可执行程序路径，默认 `blender`。
 * @param {boolean} [options.enforceAcceptance=true] - 验收红线不通过时是否抛错阻断。
 * @returns {Promise<object>} 执行结果摘要（含完整报告、验收结果与回写资产 ID）。
 */
export async function executeMeshDecimationPipeline(options) {
  const absoluteManifestPath = path.resolve(options.manifestPath);
  const manifestDirectory = path.dirname(absoluteManifestPath);
  const manifest = JSON.parse(await readFile(absoluteManifestPath, 'utf8'));

  const validation = validateDecimationManifest(manifest);
  if (!validation.valid) {
    throw new Error(`减面清单校验失败：\n- ${validation.errors.join('\n- ')}`);
  }

  const projectRootDirectory = path.resolve(manifestDirectory, manifest.projectRoot || '..');
  const sharedRootDirectory = options.sharedRootDirectory
    ? path.resolve(options.sharedRootDirectory)
    : manifest.sharedRoot
      ? path.resolve(projectRootDirectory, manifest.sharedRoot)
      : '';

  const blenderExecutable = options.blenderExecutable || process.env.FEITU_BLENDER || 'blender';
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'ft-decimation-'));

  try {
    const internalReportPath = options.reportJsonPath
      ? path.resolve(options.reportJsonPath)
      : path.join(temporaryDirectory, 'decimation-report.json');

  const blenderArgs = [
      '--background',
      '--python',
      blenderDecimatorScriptPath,
      '--',
      '--manifest',
      absoluteManifestPath,
      '--report-json',
      internalReportPath,
    ];
    if (options.profile) blenderArgs.push('--profile', String(options.profile));
    if (options.planarAngleDeg !== undefined) blenderArgs.push('--planar-angle-deg', String(options.planarAngleDeg));
    if (options.minWheelRatio !== undefined) blenderArgs.push('--min-wheel-ratio', String(options.minWheelRatio));
    if (options.anchorProtectFactor !== undefined) blenderArgs.push('--anchor-protect-factor', String(options.anchorProtectFactor));
    if (options.protectCornerAnchors === false) blenderArgs.push('--no-protect-corners');

    await execFileAsync(
      blenderExecutable,
      blenderArgs,
      {
        cwd: projectRootDirectory,
        maxBuffer: 128 * 1024 * 1024,
      }
    );

    const report = JSON.parse(await readFile(internalReportPath, 'utf8'));
    const acceptanceResults = report.targets.map((targetReport) => ({
      assetId: targetReport.assetId || path.basename(targetReport.inputPath),
      ...evaluateDecimationAcceptance(targetReport, manifest.acceptanceThresholds || {}),
    }));

    const failedAcceptances = acceptanceResults.filter((item) => !item.passed);
    if (options.enforceAcceptance !== false && failedAcceptances.length > 0) {
      const details = failedAcceptances.flatMap((item) => item.issues).join('\n- ');
      throw new Error(`减面验收红线未通过：\n- ${details}`);
    }

    const comparisonMarkdown = renderDecimationComparisonMarkdown(report);
    if (options.reportMarkdownPath) {
      const absoluteMarkdownPath = path.resolve(options.reportMarkdownPath);
      await mkdir(path.dirname(absoluteMarkdownPath), { recursive: true });
      await writeFile(absoluteMarkdownPath, comparisonMarkdown, 'utf8');
    }

    let updatedAssetIds = [];
    if (sharedRootDirectory) {
      const updateResult = await updateSharedCatalogWithDecimationReport(sharedRootDirectory, report);
      updatedAssetIds = updateResult.updatedAssetIds;
    }

    return {
      targetCount: report.targets.length,
      totalLodCount: report.targets.reduce((sum, target) => sum + (target.lods?.length || 0), 0),
      acceptancePassed: failedAcceptances.length === 0,
      acceptanceResults,
      updatedAssetIds,
      comparisonMarkdown,
      report,
    };
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
