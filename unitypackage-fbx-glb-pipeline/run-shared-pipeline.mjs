// run-shared-pipeline.mjs — SharedAssets 公共资源库查库优先资产构建管线命令行入口。
// 用法：node run-shared-pipeline.mjs --manifest <清单.json> --shared-root <../SharedAssets> [--force] [--dry-run]

import process from 'node:process';
import { executeSharedAssetsPipeline } from './SharedAssetsPipelineOrchestrator.js';

function parseCommandLineArguments(argv) {
  const parsed = {
    manifestPath: '',
    sharedRootDirectory: '',
    force: false,
    dryRun: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--manifest' && argv[index + 1]) {
      parsed.manifestPath = argv[index + 1];
      index += 1;
    } else if (token === '--shared-root' && argv[index + 1]) {
      parsed.sharedRootDirectory = argv[index + 1];
      index += 1;
    } else if (token === '--force') {
      parsed.force = true;
    } else if (token === '--dry-run') {
      parsed.dryRun = true;
    }
  }
  return parsed;
}

async function main() {
  const options = parseCommandLineArguments(process.argv.slice(2));
  if (!options.manifestPath) {
    process.stderr.write(
      '用法：node run-shared-pipeline.mjs --manifest <清单.json> [--shared-root ../SharedAssets] [--force] [--dry-run]\n'
    );
    process.exitCode = 1;
    return;
  }

  const summary = await executeSharedAssetsPipeline(options);
  process.stdout.write(
    `[SharedAssets 管线完成] 目录=${summary.sharedRootDirectory} | ` +
      `查库命中跳过=${summary.cachedCount} | 新处理=${summary.pendingCount} | ` +
      `调用Blender=${summary.blenderInvoked} | 索引更新=${summary.catalogUpdated}\n`
  );
}

main().catch((error) => {
  process.stderr.write(`[SharedAssets 管线失败] ${error.message}\n`);
  process.exitCode = 1;
});
