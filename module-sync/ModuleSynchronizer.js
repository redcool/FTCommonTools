// ModuleSynchronizer.js — FTCommonTools 通用运行期模块单向同步与 SHA-256 锁校验工具（离线 CLI + 纯逻辑计划器）。
// 自动过滤离线构建工具、测试文件与 Readme；将 static-dev-server 标记为 DEV_ONLY_TOOL_MODULE_NAMES（默认纯运行期全量同步不混入，
// 显式指定或传入 includeDevTools: true 时按需同步给 tools/dev-server.mjs，100% 兼容现有游戏仓同步脚本）。
// 支持 --dry-run（零写入预览）与 --check（核对 .ft-common-tools-sync-lock.json SHA-256，汇报 missing / drifted / obsoleteFiles 且零物理删除）。

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_COMMON_TOOLS_LOCK_FILE_NAME = '.ft-common-tools-sync-lock.json';
export const COMMON_TOOLS_LOCK_SCHEMA_VERSION = '1.0.0';

export const OFFLINE_ONLY_MODULE_NAMES = Object.freeze([
  'unitypackage-fbx-glb-pipeline',
  'mesh-decimation-pipeline',
  'meshlet-bake-pipeline',
  'fracture-bake-pipeline',
  'ktx2-pipeline',
  'hlod-bake-pipeline',
  'ft-shader-compiler',
  'qa-automation-toolkit',
  'asset-vault-mcp',
  'cross-platform-shell',
  'sync-ft-engine',
  'module-sync',
  'examples',
  'docs',
  'Human_AI_Sync_Info',
  'tmp',
]);

/** 仅限本地开发期工具使用的 Node 模块清单（默认纯运行期同步不混入；显式请求或 includeDevTools: true 时放行，严禁进入正式发行包 dist-web/）。 */
export const DEV_ONLY_TOOL_MODULE_NAMES = Object.freeze([
  'static-dev-server',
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
  if (baseName.toLowerCase().endsWith('.md')) return false;
  if (baseName.startsWith('.')) return false;
  return true;
}

/**
 * 筛选可同步的运行期模块名列表。
 * 默认剔除 OFFLINE_ONLY_MODULE_NAMES 与 DEV_ONLY_TOOL_MODULE_NAMES；
 * 当传入 includeDevTools: true 或 requestedModules 显式点名开发态工具模块时，允许同步对应 DEV_ONLY_TOOL_MODULE_NAMES 模块。
 * @param {string[]} discoveredDirectories - FTCommonTools 根目录发现的子目录名。
 * @param {string[] | null} [requestedModules] - 可选显式指定的模块列表。
 * @param {{ includeDevTools?: boolean }} [options] - 可选过滤选项。
 * @returns {string[]} 最终待同步的模块名数组。
 */
export function resolveRuntimeModuleNames(discoveredDirectories, requestedModules = null, options = {}) {
  const offlineSet = new Set(OFFLINE_ONLY_MODULE_NAMES);
  const devOnlySet = new Set(DEV_ONLY_TOOL_MODULE_NAMES);
  const includeDevTools = Boolean(options?.includeDevTools);

  const discoveredNonOffline = discoveredDirectories
    .filter((directoryName) => !directoryName.startsWith('.') && !offlineSet.has(directoryName))
    .sort();

  const availableRuntimeModules = discoveredNonOffline.filter(
    (directoryName) => includeDevTools || !devOnlySet.has(directoryName)
  );

  if (!requestedModules || requestedModules.length === 0) {
    return availableRuntimeModules;
  }

  // 显式点名时允许选择纯运行期模块及 DEV_ONLY_TOOL_MODULE_NAMES（仍严格拦截 OFFLINE_ONLY_MODULE_NAMES）
  const allowedExplicitSet = new Set(discoveredNonOffline);
  const missingModules = requestedModules.filter((name) => !allowedExplicitSet.has(name));
  if (missingModules.length > 0) {
    throw new Error(`未找到以下运行期通用模块：${missingModules.join(', ')}`);
  }
  return requestedModules;
}

/**
 * 计算字节缓冲的 SHA-256 十六进制摘要。
 * @param {Buffer | Uint8Array | string} content - 输入内容。
 * @returns {string} 64 位小写十六进制 SHA-256。
 */
export function computeSha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * 递归枚举目录内允许同步的相对 POSIX 文件路径。
 * @param {string} rootDirectory - 待遍历目录。
 * @param {string} [prefix] - 当前 POSIX 前缀。
 * @param {(sourcePath: string) => boolean} [filterPredicate] - 可选过滤函数。
 * @returns {Promise<string[]>} 已排序的相对路径列表。
 */
async function collectRelativeFiles(rootDirectory, prefix = '', filterPredicate = () => true) {
  const collected = [];
  if (!existsSync(rootDirectory)) return collected;

  async function walk(currentDirectory, currentPrefix) {
    const entries = await readdir(currentDirectory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(currentDirectory, entry.name);
      const relPath = currentPrefix ? `${currentPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        await walk(fullPath, relPath);
      } else if (entry.isFile()) {
        if (filterPredicate(relPath)) {
          collected.push(relPath);
        }
      }
    }
  }

  await walk(rootDirectory, prefix);
  collected.sort();
  return collected;
}

/**
 * 读取 FTCommonTools 根目录 package.json 中的版本号。
 * @param {string} sourceRootDirectory - FTCommonTools 仓库根目录。
 * @returns {Promise<string>} 版本号字符串。
 */
async function readCommonToolsVersion(sourceRootDirectory) {
  const packageJsonPath = path.join(sourceRootDirectory, 'package.json');
  if (!existsSync(packageJsonPath)) return '0.0.0';
  try {
    const parsed = JSON.parse(await readFile(packageJsonPath, 'utf8'));
    return String(parsed?.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

/**
 * 基于计划文件清单构建确定性 SHA-256 同步锁载荷（零盘符、零时间戳，同源同内容逐字节一致）。
 * @param {object} params - 构建参数。
 * @param {string} params.commonToolsVersion - FTCommonTools 版本号。
 * @param {string[]} params.syncedModules - 同步模块列表。
 * @param {boolean} params.includeDevTools - 是否启用开发期工具模块。
 * @param {Array<{ relativePath: string, sha256: string, bytes: number }>} params.fileEntries - 已排序文件摘要表。
 * @returns {Record<string, unknown>} 确定性锁对象。
 */
export function buildCommonToolsSyncLockPayload({
  commonToolsVersion,
  syncedModules,
  includeDevTools,
  fileEntries,
}) {
  const sortedEntries = [...fileEntries].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const filesMap = {};
  const aggregateHasher = createHash('sha256');
  for (const item of sortedEntries) {
    filesMap[item.relativePath] = {
      sha256: item.sha256,
      bytes: item.bytes,
    };
    aggregateHasher.update(`${item.relativePath}:${item.sha256}:${item.bytes}\n`, 'utf8');
  }

  return {
    schemaVersion: COMMON_TOOLS_LOCK_SCHEMA_VERSION,
    commonToolsVersion,
    includeDevTools: Boolean(includeDevTools),
    syncedModules: [...syncedModules].sort(),
    fileCount: sortedEntries.length,
    contentSha256: aggregateHasher.digest('hex'),
    files: filesMap,
  };
}

/**
 * 将 FTCommonTools 运行期模块同步至目标游戏工程的 vendor/FTCommonTools，
 * 并支持 dryRun（零写入预览）与 checkOnly（SHA-256 漂移/缺失/过期文件只读校验，零物理删除）。
 * @param {object} options - 同步配置。
 * @param {string} options.sourceRootDirectory - FTCommonTools 仓库根目录。
 * @param {string} options.targetProjectRoot - 目标游戏工程根目录。
 * @param {string[] | null} [options.modules] - 可选模块子集（默认全量纯运行期模块，不含 static-dev-server）。
 * @param {boolean} [options.includeDevTools] - 是否在默认全量同步中纳入 DEV_ONLY_TOOL_MODULE_NAMES（默认 false）。
 * @param {boolean} [options.dryRun] - 仅计算同步计划与锁校验信息，不写入磁盘（默认 false）。
 * @param {boolean} [options.checkOnly] - 仅校验目标目录文件与 SHA-256 锁文件是否一致，不写入也不删除任何文件（默认 false）。
 * @param {string} [options.lockFileName] - 可选自定义锁文件名（默认 .ft-common-tools-sync-lock.json）。
 * @returns {Promise<{
 *   ok: boolean,
 *   targetVendorDirectory: string,
 *   syncedModules: string[],
 *   commonToolsVersion: string,
 *   fileCount: number,
 *   contentSha256: string,
 *   lockFilePath: string,
 *   lockPayload: Record<string, unknown>,
 *   dryRun: boolean,
 *   checkOnly: boolean,
 *   lockFileMissing: boolean,
 *   lockFileDrifted: boolean,
 *   missingFiles: string[],
 *   driftedFiles: string[],
 *   obsoleteFiles: string[]
 * }>} 同步或校验结果。
 */
export async function syncCommonToolsToProject(options) {
  const sourceRootDirectory = path.resolve(options.sourceRootDirectory);
  const targetVendorDirectory = path.join(path.resolve(options.targetProjectRoot), 'vendor', 'FTCommonTools');
  const includeDevTools = Boolean(options.includeDevTools);
  const dryRun = Boolean(options.dryRun);
  const checkOnly = Boolean(options.checkOnly);
  const lockFileName = String(options.lockFileName || DEFAULT_COMMON_TOOLS_LOCK_FILE_NAME);
  const lockFilePath = path.join(targetVendorDirectory, lockFileName);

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

  const modulesToSync = resolveRuntimeModuleNames(directoryNames, options.modules || null, {
    includeDevTools,
  });
  const commonToolsVersion = await readCommonToolsVersion(sourceRootDirectory);

  // 1. 收集全量预期文件并计算源端 SHA-256 摘要
  const plannedFiles = [];
  const licenseSourcePath = path.join(sourceRootDirectory, 'LICENSE');
  if (existsSync(licenseSourcePath)) {
    const licenseBytes = await readFile(licenseSourcePath);
    plannedFiles.push({
      relativePath: 'LICENSE',
      sourcePath: licenseSourcePath,
      sha256: computeSha256Hex(licenseBytes),
      bytes: licenseBytes.byteLength,
    });
  }

  for (const moduleName of modulesToSync) {
    const sourceModuleDirectory = path.join(sourceRootDirectory, moduleName);
    const moduleRelFiles = await collectRelativeFiles(sourceModuleDirectory, moduleName, shouldCopyRuntimeFile);
    for (const relPath of moduleRelFiles) {
      const absoluteSource = path.join(sourceRootDirectory, ...relPath.split('/'));
      const fileBytes = await readFile(absoluteSource);
      plannedFiles.push({
        relativePath: relPath,
        sourcePath: absoluteSource,
        sha256: computeSha256Hex(fileBytes),
        bytes: fileBytes.byteLength,
      });
    }
  }
  plannedFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const lockPayload = buildCommonToolsSyncLockPayload({
    commonToolsVersion,
    syncedModules: modulesToSync,
    includeDevTools,
    fileEntries: plannedFiles,
  });
  const formattedLockText = `${JSON.stringify(lockPayload, null, 2)}\n`;

  // 2. 扫描目标 vendor/FTCommonTools/ 识别过期冗余文件（零物理删除，仅如实汇报）
  const expectedRelSet = new Set(plannedFiles.map((item) => item.relativePath));
  const existingTargetFiles = await collectRelativeFiles(targetVendorDirectory, '', (rel) => rel !== lockFileName);
  const obsoleteFiles = existingTargetFiles.filter((rel) => !expectedRelSet.has(rel)).sort();

  // 3. 若处于 checkOnly 模式：比对每个文件 SHA-256 及锁文件一致性（只读零写入）
  if (checkOnly) {
    const missingFiles = [];
    const driftedFiles = [];

    for (const planned of plannedFiles) {
      const targetFilePath = path.join(targetVendorDirectory, ...planned.relativePath.split('/'));
      if (!existsSync(targetFilePath)) {
        missingFiles.push(planned.relativePath);
        continue;
      }
      const actualBytes = await readFile(targetFilePath);
      const actualHash = computeSha256Hex(actualBytes);
      if (actualHash !== planned.sha256) {
        driftedFiles.push(planned.relativePath);
      }
    }

    let lockFileMissing = false;
    let lockFileDrifted = false;
    if (!existsSync(lockFilePath)) {
      lockFileMissing = true;
    } else {
      try {
        const diskLock = JSON.parse(await readFile(lockFilePath, 'utf8'));
        if (diskLock?.contentSha256 !== lockPayload.contentSha256) {
          lockFileDrifted = true;
        }
      } catch {
        lockFileDrifted = true;
      }
    }

    const ok =
      missingFiles.length === 0 &&
      driftedFiles.length === 0 &&
      !lockFileMissing &&
      !lockFileDrifted;

    return {
      ok,
      targetVendorDirectory,
      syncedModules: modulesToSync,
      commonToolsVersion,
      fileCount: plannedFiles.length,
      contentSha256: lockPayload.contentSha256,
      lockFilePath,
      lockPayload,
      dryRun: false,
      checkOnly: true,
      lockFileMissing,
      lockFileDrifted,
      missingFiles,
      driftedFiles,
      obsoleteFiles,
    };
  }

  // 4. 若处于 dryRun 模式：只返回计划与预期锁摘要，不写入磁盘
  if (dryRun) {
    return {
      ok: true,
      targetVendorDirectory,
      syncedModules: modulesToSync,
      commonToolsVersion,
      fileCount: plannedFiles.length,
      contentSha256: lockPayload.contentSha256,
      lockFilePath,
      lockPayload,
      dryRun: true,
      checkOnly: false,
      lockFileMissing: !existsSync(lockFilePath),
      lockFileDrifted: false,
      missingFiles: [],
      driftedFiles: [],
      obsoleteFiles,
    };
  }

  // 5. 正式同步写入全部目标文件 + 确定性 SHA-256 锁文件（严守零物理删除）
  await mkdir(targetVendorDirectory, { recursive: true });
  for (const planned of plannedFiles) {
    const destinationPath = path.join(targetVendorDirectory, ...planned.relativePath.split('/'));
    await mkdir(path.dirname(destinationPath), { recursive: true });
    await copyFile(planned.sourcePath, destinationPath);
  }
  await writeFile(lockFilePath, formattedLockText, 'utf8');

  return {
    ok: true,
    targetVendorDirectory,
    syncedModules: modulesToSync,
    commonToolsVersion,
    fileCount: plannedFiles.length,
    contentSha256: lockPayload.contentSha256,
    lockFilePath,
    lockPayload,
    dryRun: false,
    checkOnly: false,
    lockFileMissing: false,
    lockFileDrifted: false,
    missingFiles: [],
    driftedFiles: [],
    obsoleteFiles,
  };
}

/** 向后兼容别名（与设计案/工单约定命名保持一致）。 */
export const syncModulesToProject = syncCommonToolsToProject;

/**
 * 解析命令行参数（支持 --target / --modules / --include-dev-tools / --dry-run / --check / --json）。
 * @param {string[]} argv - 命令行参数数组。
 * @returns {{
 *   targetProjectRoot: string,
 *   requestedModules: string[] | null,
 *   includeDevTools: boolean,
 *   dryRun: boolean,
 *   checkOnly: boolean,
 *   jsonOutput: boolean
 * }} 解析结果。
 */
export function parseModuleSyncCliArguments(argv) {
  let targetProjectRoot = '';
  let requestedModules = null;
  let includeDevTools = false;
  let dryRun = false;
  let checkOnly = false;
  let jsonOutput = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--target' && argv[index + 1]) {
      targetProjectRoot = argv[index + 1];
      index += 1;
    } else if (token.startsWith('--target=')) {
      targetProjectRoot = token.slice('--target='.length);
    } else if (token === '--modules' && argv[index + 1]) {
      requestedModules = argv[index + 1]
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
      index += 1;
    } else if (token.startsWith('--modules=')) {
      requestedModules = token
        .slice('--modules='.length)
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
    } else if (token === '--include-dev-tools') {
      includeDevTools = true;
    } else if (token === '--dry-run') {
      dryRun = true;
    } else if (token === '--check') {
      checkOnly = true;
    } else if (token === '--json') {
      jsonOutput = true;
    }
  }

  return {
    targetProjectRoot,
    requestedModules,
    includeDevTools,
    dryRun,
    checkOnly,
    jsonOutput,
  };
}

/**
 * 命令行入口：`node ModuleSynchronizer.js --target <游戏根目录> [--modules a,b] [--include-dev-tools] [--dry-run] [--check] [--json]`。
 * @returns {Promise<void>}
 */
async function runCliIfDirect() {
  const currentFilePath = fileURLToPath(import.meta.url);
  if (process.argv[1] && path.resolve(process.argv[1]) !== path.resolve(currentFilePath)) {
    return;
  }

  const sourceRootDirectory = path.resolve(path.dirname(currentFilePath), '..');
  const parsed = parseModuleSyncCliArguments(process.argv.slice(2));

  if (!parsed.targetProjectRoot) {
    process.stderr.write(
      '用法：node ModuleSynchronizer.js --target <游戏工程根目录> [--modules a,b] [--include-dev-tools] [--dry-run] [--check] [--json]\n'
    );
    process.exitCode = 1;
    return;
  }

  const result = await syncCommonToolsToProject({
    sourceRootDirectory,
    targetProjectRoot: parsed.targetProjectRoot,
    modules: parsed.requestedModules,
    includeDevTools: parsed.includeDevTools,
    dryRun: parsed.dryRun,
    checkOnly: parsed.checkOnly,
  });

  if (parsed.jsonOutput) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.checkOnly) {
    if (result.ok) {
      process.stdout.write(
        `[PASS] vendor/FTCommonTools 与源库完全一致（${result.fileCount} 文件，SHA-256: ${result.contentSha256.slice(0, 12)}）\n`
      );
    } else {
      process.stderr.write(
        `[FAIL] vendor/FTCommonTools 同步锁校验未通过：missing=${result.missingFiles.length}, drifted=${result.driftedFiles.length}, lockMissing=${result.lockFileMissing}, lockDrifted=${result.lockFileDrifted}\n`
      );
    }
    if (result.obsoleteFiles.length > 0) {
      process.stdout.write(`[INFO] 检测到 ${result.obsoleteFiles.length} 个计划外历史文件（零物理删除）：${result.obsoleteFiles.slice(0, 5).join(', ')}\n`);
    }
  } else {
    for (const moduleName of result.syncedModules) {
      process.stdout.write(`${result.dryRun ? '[DRY-RUN] 将同步' : '已同步'}运行期模块：${moduleName}\n`);
    }
    process.stdout.write(
      `${result.dryRun ? '[DRY-RUN] 计划完成' : '同步完成'}：${result.targetVendorDirectory}（${result.fileCount} 文件，SHA-256: ${result.contentSha256.slice(0, 12)}）\n`
    );
  }

  if (!result.ok) {
    process.exitCode = 1;
  }
}

runCliIfDirect().catch((error) => {
  process.stderr.write(`同步 FTCommonTools 失败：${error.message}\n`);
  process.exitCode = 1;
});
