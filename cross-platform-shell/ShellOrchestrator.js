// ShellOrchestrator.js — 跨端打包壳集中编排器（统一校验 shell.config.json、打包离线 dist-web、生成 Tauri 2 与 Capacitor 骨架）。

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  buildDefaultShellConfigTemplate,
  validateAndNormalizeShellConfig,
} from './ShellConfigContract.js';
import {
  packageReleaseWebBundle,
  resolveNonOverwritingOutputDirectory,
} from './WebBundlePackager.js';
import { generateTauriShellSkeleton } from './TauriTemplateGenerator.js';
import { generateCapacitorShellSkeleton } from './CapacitorTemplateGenerator.js';

/**
 * 加载并校验项目跨端壳配置（若项目暂未建立 shell.config.json，可自动基于目录名生成默认配置）。
 * @param {object} options - 加载选项。
 * @param {string} options.projectRootDirectory - 游戏工程根目录。
 * @param {string} [options.configPath] - 显式配置路径。
 * @param {string} [options.commercialModeOverride] - 可选覆盖商业构建模式。
 * @param {string} [options.versionOverride] - 可选覆盖版本号。
 * @returns {Promise<Record<string, unknown>>} 归一化后的配置对象。
 */
export async function loadProjectShellConfig(options) {
  const projectRootDirectory = path.resolve(options.projectRootDirectory);
  const candidateConfigPath = options.configPath
    ? path.resolve(options.configPath)
    : path.join(projectRootDirectory, 'tools', 'shell.config.json');

  let rawConfig;
  if (existsSync(candidateConfigPath)) {
    rawConfig = JSON.parse(await readFile(candidateConfigPath, 'utf8'));
  } else {
    rawConfig = buildDefaultShellConfigTemplate({
      projectId: path.basename(projectRootDirectory),
      version: options.versionOverride || '0.1.0.0',
    });
  }

  if (options.commercialModeOverride) {
    rawConfig.commercialMode = options.commercialModeOverride;
  }
  if (options.versionOverride) {
    rawConfig.version = options.versionOverride;
  }

  const validation = validateAndNormalizeShellConfig(rawConfig);
  if (!validation.valid) {
    throw new Error(`跨端壳配置校验失败：\n- ${validation.errors.join('\n- ')}`);
  }
  return validation.config;
}

/**
 * 执行完整的跨端壳构建编排：打包离线 dist-web，并按需生成 Tauri 2 与 Capacitor 原生工程骨架。
 * @param {object} options - 编排参数。
 * @param {'package-web' | 'scaffold-tauri' | 'scaffold-capacitor' | 'build-all'} options.action - 执行动作。
 * @param {string} options.projectRootDirectory - 目标游戏工程根目录。
 * @param {string} [options.configPath] - 可选 shell.config.json 路径。
 * @param {string} [options.outputRootDirectory] - 可选输出根目录（默认 <project>/tmp/dist-shell-v<ver>）。
 * @param {string} [options.sharedAssetsDirectory] - 可选 SharedAssets 目录路径。
 * @param {string} [options.commercialModeOverride] - 可选覆盖商业模式（procedural-only | commercial-bundled）。
 * @param {string} [options.versionOverride] - 可选覆盖版本号。
 * @returns {Promise<Record<string, unknown>>} 构建汇总报告。
 */
export async function runCrossPlatformShellOrchestrator(options) {
  const projectRootDirectory = path.resolve(options.projectRootDirectory);
  const shellConfig = await loadProjectShellConfig(options);
  const defaultBaseOutput = path.join(
    projectRootDirectory,
    'tmp',
    `dist-shell-v${shellConfig.version}`
  );
  const shellRootDirectory = resolveNonOverwritingOutputDirectory(
    options.outputRootDirectory || defaultBaseOutput
  );

  const webBundleReport = await packageReleaseWebBundle({
    projectRootDirectory,
    shellConfig,
    outputDirectory: path.join(shellRootDirectory, 'dist-web'),
    sharedAssetsDirectory: options.sharedAssetsDirectory,
  });

  let tauriReport = null;
  let capacitorReport = null;

  if (options.action === 'scaffold-tauri' || options.action === 'build-all') {
    tauriReport = await generateTauriShellSkeleton({
      shellConfig,
      shellRootDirectory,
    });
  }

  if (options.action === 'scaffold-capacitor' || options.action === 'build-all') {
    capacitorReport = await generateCapacitorShellSkeleton({
      shellConfig,
      shellRootDirectory,
    });
  }

  const summary = {
    ok: true,
    action: options.action,
    projectId: shellConfig.projectId,
    productName: shellConfig.productName,
    version: shellConfig.version,
    commercialMode: shellConfig.commercialMode,
    shellRootDirectory,
    webBundle: webBundleReport,
    tauri: tauriReport,
    capacitor: capacitorReport,
    generatedAt: new Date().toISOString(),
  };

  await writeFile(
    path.join(shellRootDirectory, 'shell-build-report.json'),
    `${JSON.stringify(summary, null, 2)}\n`,
    'utf8'
  );
  return summary;
}
