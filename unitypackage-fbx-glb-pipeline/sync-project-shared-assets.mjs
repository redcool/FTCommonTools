// sync-project-shared-assets.mjs — 按项目 `assets.deps.json` 从 SharedAssets 硬链接/拷贝子集资产的命令行入口。
// 用法：node sync-project-shared-assets.mjs --deps <assets.deps.json> [--shared-root ../SharedAssets] [--target <dir>] [--mode hardlink|copy]

import process from 'node:process';
import { syncProjectSharedAssets } from './ProjectAssetSync.js';

function parseArguments(argv) {
  const options = {
    dependenciesManifestPath: '',
    sharedRootDirectory: '',
    targetDirectory: '',
    mode: '',
    strict: true,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--deps' && argv[index + 1]) {
      options.dependenciesManifestPath = argv[index + 1];
      index += 1;
    } else if (token === '--shared-root' && argv[index + 1]) {
      options.sharedRootDirectory = argv[index + 1];
      index += 1;
    } else if (token === '--target' && argv[index + 1]) {
      options.targetDirectory = argv[index + 1];
      index += 1;
    } else if (token === '--mode' && argv[index + 1]) {
      options.mode = argv[index + 1];
      index += 1;
    } else if (token === '--allow-missing') {
      options.strict = false;
    }
  }
  return options;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (!options.dependenciesManifestPath) {
    process.stderr.write(
      '用法：node sync-project-shared-assets.mjs --deps <assets.deps.json> [--shared-root ../SharedAssets] [--target <输出目录>] [--mode hardlink|copy]\n'
    );
    process.exitCode = 1;
    return;
  }

  const report = await syncProjectSharedAssets({
    dependenciesManifestPath: options.dependenciesManifestPath,
    sharedRootDirectory: options.sharedRootDirectory || undefined,
    targetDirectory: options.targetDirectory || undefined,
    mode: options.mode || undefined,
    strict: options.strict,
  });

  process.stdout.write(
    `[公共资产同步完成] 模式=${report.mode} | 同步文件=${report.syncedFiles.length} | ` +
      `缺失=${report.missingFiles.length} | 总体积=${(report.totalBytes / 1024).toFixed(1)} KB | 目标=${report.targetDirectory}\n`
  );
}

main().catch((error) => {
  process.stderr.write(`[公共资产同步失败] ${error.message}\n`);
  process.exitCode = 1;
});
