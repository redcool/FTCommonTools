#!/usr/bin/env node
// build-cross-platform-shell.mjs — FT 工作室统一跨端打包壳（Tauri 2 Steam + Capacitor 移动端）独立 CLI 工具。
// 用法：
//   node cross-platform-shell/build-cross-platform-shell.mjs init-config --project ../FeiTuTeamPrj --name "废土小队" --version 0.0.3.8
//   node cross-platform-shell/build-cross-platform-shell.mjs build-all --project ../FeiTuTeamPrj [--commercial-mode procedural-only|commercial-bundled] [--out ./tmp/pilot-shell]

import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { buildDefaultShellConfigTemplate } from './ShellConfigContract.js';
import { runCrossPlatformShellOrchestrator } from './ShellOrchestrator.js';
import { createFtBuildDeployService } from './FtBuildDeployService.js';

function parseArguments(argv) {
  const action = String(argv[0] || '').trim().toLowerCase();
  const parsed = {
    action,
    profile: 'web_static',
    developmentBuild: false,
    projectRootDirectory: '',
    configPath: '',
    outputRootDirectory: '',
    sharedAssetsDirectory: '',
    commercialModeOverride: '',
    productName: '',
    versionOverride: '',
    orientation: 'landscape',
  };
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--project' && argv[index + 1]) parsed.projectRootDirectory = path.resolve(argv[++index]);
    else if (token === '--profile' && argv[index + 1]) parsed.profile = argv[++index].trim();
    else if (token === '--dev-build') parsed.developmentBuild = true;
    else if (token === '--config' && argv[index + 1]) parsed.configPath = path.resolve(argv[++index]);
    else if (token === '--out' && argv[index + 1]) parsed.outputRootDirectory = path.resolve(argv[++index]);
    else if (token === '--shared-root' && argv[index + 1]) parsed.sharedAssetsDirectory = path.resolve(argv[++index]);
    else if (token === '--commercial-mode' && argv[index + 1]) parsed.commercialModeOverride = argv[++index].trim();
    else if (token === '--name' && argv[index + 1]) parsed.productName = argv[++index].trim();
    else if (token === '--version' && argv[index + 1]) parsed.versionOverride = argv[++index].trim();
    else if (token === '--orientation' && argv[index + 1]) parsed.orientation = argv[++index].trim();
  }
  return parsed;
}

async function main() {
  const opts = parseArguments(process.argv.slice(2));
  const validActions = ['init-config', 'package-web', 'scaffold-tauri', 'scaffold-capacitor', 'build-all', 'build-profile'];
  if (!validActions.includes(opts.action) || !opts.projectRootDirectory) {
    process.stderr.write(
      '用法：node build-cross-platform-shell.mjs <init-config|package-web|scaffold-tauri|scaffold-capacitor|build-all|build-profile> --project <游戏目录> [--profile <5平台>] [--dev-build]\n'
    );
    process.exitCode = 2;
    return;
  }

  if (opts.action === 'build-profile') {
    const service = createFtBuildDeployService({
      allowedWorkspaceRoot: path.resolve(opts.projectRootDirectory, '..'),
      defaultProjectRoot: opts.projectRootDirectory,
      sharedAssetsDirectory: opts.sharedAssetsDirectory || undefined,
    });
    const report = await service.buildProfile({
      profile: opts.profile,
      projectRootDirectory: opts.projectRootDirectory,
      developmentBuild: opts.developmentBuild,
      commercialMode: opts.commercialModeOverride || undefined,
      version: opts.versionOverride || undefined,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  if (opts.action === 'init-config') {
    const targetConfigPath = opts.configPath || path.join(opts.projectRootDirectory, 'tools', 'shell.config.json');
    if (existsSync(targetConfigPath)) {
      throw new Error(`配置文件已存在（遵循同名不覆盖纪律）：${targetConfigPath}`);
    }
    const template = buildDefaultShellConfigTemplate({
      projectId: path.basename(opts.projectRootDirectory),
      productName: opts.productName || path.basename(opts.projectRootDirectory),
      version: opts.versionOverride || '0.1.0.0',
      orientation: opts.orientation,
    });
    await mkdir(path.dirname(targetConfigPath), { recursive: true });
    await writeFile(targetConfigPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
    process.stdout.write(`${JSON.stringify({ ok: true, configPath: targetConfigPath, config: template }, null, 2)}\n`);
    return;
  }

  const report = await runCrossPlatformShellOrchestrator(opts);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`[cross-platform-shell] 失败：${error.message}\n`);
  process.exitCode = 1;
});
