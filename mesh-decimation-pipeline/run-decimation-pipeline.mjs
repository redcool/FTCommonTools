// run-decimation-pipeline.mjs — 离线减面与多级 LOD 管线命令行入口。
// 用法：node run-decimation-pipeline.mjs --manifest <清单.json> [--shared-root ../SharedAssets] [--report-json <path>] [--report-md <path>]

import process from 'node:process';
import { executeMeshDecimationPipeline } from './MeshDecimationOrchestrator.js';

function parseArguments(argv) {
  const parsed = {
    manifestPath: '',
    sharedRootDirectory: '',
    reportJsonPath: '',
    reportMarkdownPath: '',
    profile: '',
    planarAngleDeg: undefined,
    minWheelRatio: undefined,
    anchorProtectFactor: undefined,
    protectCornerAnchors: undefined,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--manifest' && argv[index + 1]) {
      parsed.manifestPath = argv[index + 1];
      index += 1;
    } else if (token === '--shared-root' && argv[index + 1]) {
      parsed.sharedRootDirectory = argv[index + 1];
      index += 1;
    } else if (token === '--report-json' && argv[index + 1]) {
      parsed.reportJsonPath = argv[index + 1];
      index += 1;
    } else if (token === '--report-md' && argv[index + 1]) {
      parsed.reportMarkdownPath = argv[index + 1];
      index += 1;
    } else if (token === '--profile' && argv[index + 1]) {
      parsed.profile = argv[index + 1];
      index += 1;
    } else if (token === '--planar-angle-deg' && argv[index + 1]) {
      parsed.planarAngleDeg = Number(argv[index + 1]);
      index += 1;
    } else if (token === '--min-wheel-ratio' && argv[index + 1]) {
      parsed.minWheelRatio = Number(argv[index + 1]);
      index += 1;
    } else if (token === '--anchor-protect-factor' && argv[index + 1]) {
      parsed.anchorProtectFactor = Number(argv[index + 1]);
      index += 1;
    } else if (token === '--no-protect-corners') {
      parsed.protectCornerAnchors = false;
    }
  }
  return parsed;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (!options.manifestPath) {
    process.stderr.write(
      '用法：node run-decimation-pipeline.mjs --manifest <减面清单.json> [--shared-root ../SharedAssets] [--report-json report.json] [--report-md report.md]\n'
    );
    process.exitCode = 1;
    return;
  }

  const summary = await executeMeshDecimationPipeline({
    manifestPath: options.manifestPath,
    sharedRootDirectory: options.sharedRootDirectory || undefined,
    reportJsonPath: options.reportJsonPath || undefined,
    reportMarkdownPath: options.reportMarkdownPath || undefined,
    profile: options.profile || undefined,
    planarAngleDeg: options.planarAngleDeg,
    minWheelRatio: options.minWheelRatio,
    anchorProtectFactor: options.anchorProtectFactor,
    protectCornerAnchors: options.protectCornerAnchors,
  });

  process.stdout.write(
    `[减面管线完成] 模型=${summary.targetCount} | LOD 产出=${summary.totalLodCount} | ` +
      `验收=${summary.acceptancePassed ? 'PASS' : 'FAIL'} | 回写公共索引=${summary.updatedAssetIds.length} 项\n`
  );
  process.stdout.write(`\n${summary.comparisonMarkdown}`);
}

main().catch((error) => {
  process.stderr.write(`[减面管线失败] ${error.message}\n`);
  process.exitCode = 1;
});
