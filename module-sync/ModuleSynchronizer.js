// ModuleSynchronizer.js — FTCommonTools 通用运行期模块单向同步工具（离线 CLI + 纯逻辑计划器）。
// 自动过滤离线构建工具（synty-glb-pipeline / module-sync）、测试文件与 Readme，只同步游戏运行期所需模块。

import { cp, mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const OFFLINE_ONLY_MODULE_NAMES = Object.freeze([
  'unitypackage-fbx-glb-pipeline',
  'mesh-decimation-pipeline',
  'meshlet-bake-pipeline',
  'fracture-bake-pipeline',
  'ktx2-pipeline',
  'hlod-bake-pipeline',
  'qa-automation-toolkit',
  'cross-platform-shell',
  'sync-ft-engine',
  'module-sync',
  'examples',
  'Human_AI_Sync_Info',
  'tmp',
]);

/**
 * 判断某个文件是否应被同步到游戏工程的 vendor/FTCommonTools 运行期目录。
 * @param {string} sourcePath - 源文件路径。
 * @returns {boolean} 允许同步返回 true。
 */
export function shouldCopyRuntimeFile(sourcePath) {
  const normalized = sourcePath.replace(/\\/g, '/');
  const baseName = path.basename(normalized);
  if (baseName.endsWith('.test.mjs') || baseName.endsWith('.test.js')) return false;
  if (baseName.toLowerCase() === 'readme.md') return false;
  if (baseName.startsWith('.')) return false;
  return true;
}

/**
 * 筛选可同步的运行期模块名列表。
 * @param {string[]} discoveredDirectories - FTCommonTools 根目录发现的子目录名。
 * @param {string[] | null} [requestedModules] - 可选显式指定的模块列表。
 * @returns {string[]} 最终待同步的模块名数组。
 */
export function resolveRuntimeModuleNames(discoveredDirectories, requestedModules = null) {
  const offlineSet = new Set(OFFLINE_ONLY_MODULE_NAMES);
  const availableRuntimeModules = discoveredDirectories
    .filter((directoryName) => !directoryName.startsWith('.') && !offlineSet.has(directoryName))
    .sort();

  if (!requestedModules || requestedModules.length === 0) {
    return availableRuntimeModules;
  }

  const availableSet = new Set(availableRuntimeModules);
  const missingModules = requestedModules.filter((name) => !availableSet.has(name));
  if (missingModules.length > 0) {
    throw new Error(`未找到以下运行期通用模块：${missingModules.join(', ')}`);
  }
  return requestedModules;
}

/**
 * 将 FTCommonTools 运行期模块同步至目标游戏工程的 vendor/FTCommonTools。
 * @param {object} options - 同步配置。
 * @param {string} options.sourceRootDirectory - FTCommonTools 仓库根目录。
 * @param {string} options.targetProjectRoot - 目标游戏工程根目录。
 * @param {string[] | null} [options.modules] - 可选模块子集（默认全量运行期模块）。
 * @returns {Promise<{ targetVendorDirectory: string, syncedModules: string[] }>} 同步结果。
 */
export async function syncCommonToolsToProject(options) {
  const sourceRootDirectory = path.resolve(options.sourceRootDirectory);
  const targetVendorDirectory = path.join(path.resolve(options.targetProjectRoot), 'vendor', 'FTCommonTools');

  const entries = await readdir(sourceRootDirectory);
  const directoryNames = [];
  for (const entryName of entries) {
    const fullEntryPath = path.join(sourceRootDirectory, entryName);
    const entryStat = await stat(fullEntryPath);
    if (!entryStat.isDirectory()) continue;
    // 仅纳入包含实际运行期脚本文件的目录，防止空目录或纯文档目录误同步
    const childNames = await readdir(fullEntryPath);
    const hasRuntimeScript = childNames.some(
      (childName) => shouldCopyRuntimeFile(childName) && (childName.endsWith('.js') || childName.endsWith('.mjs'))
    );
    if (hasRuntimeScript) {
      directoryNames.push(entryName);
    }
  }

  const modulesToSync = resolveRuntimeModuleNames(directoryNames, options.modules || null);
  await mkdir(targetVendorDirectory, { recursive: true });
  await cp(path.join(sourceRootDirectory, 'LICENSE'), path.join(targetVendorDirectory, 'LICENSE'), {
    force: true,
  });

  for (const moduleName of modulesToSync) {
    const sourceModuleDirectory = path.join(sourceRootDirectory, moduleName);
    const targetModuleDirectory = path.join(targetVendorDirectory, moduleName);
    await mkdir(targetModuleDirectory, { recursive: true });
    await cp(sourceModuleDirectory, targetModuleDirectory, {
      recursive: true,
      force: true,
      filter: (sourcePath) => shouldCopyRuntimeFile(sourcePath),
    });
  }

  return { targetVendorDirectory, syncedModules: modulesToSync };
}

/**
 * 命令行入口：`node ModuleSynchronizer.js --target <游戏根目录> [--modules a,b]`。
 * @returns {Promise<void>}
 */
async function runCliIfDirect() {
  const currentFilePath = fileURLToPath(import.meta.url);
  if (process.argv[1] && path.resolve(process.argv[1]) !== path.resolve(currentFilePath)) {
    return;
  }

  const sourceRootDirectory = path.resolve(path.dirname(currentFilePath), '..');
  let targetProjectRoot = '';
  let requestedModules = null;

  for (let index = 2; index < process.argv.length; index += 1) {
    const token = process.argv[index];
    if (token === '--target' && process.argv[index + 1]) {
      targetProjectRoot = process.argv[index + 1];
      index += 1;
    } else if (token === '--modules' && process.argv[index + 1]) {
      requestedModules = process.argv[index + 1]
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
      index += 1;
    }
  }

  if (!targetProjectRoot) {
    process.stderr.write('用法：node ModuleSynchronizer.js --target <游戏工程根目录> [--modules a,b]\n');
    process.exitCode = 1;
    return;
  }

  const result = await syncCommonToolsToProject({
    sourceRootDirectory,
    targetProjectRoot,
    modules: requestedModules,
  });
  for (const moduleName of result.syncedModules) {
    process.stdout.write(`已同步运行期模块：${moduleName}\n`);
  }
  process.stdout.write(`同步完成：${result.targetVendorDirectory}\n`);
}

runCliIfDirect().catch((error) => {
  process.stderr.write(`同步 FTCommonTools 失败：${error.message}\n`);
  process.exitCode = 1;
});
