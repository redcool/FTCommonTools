// SyncFtEngineCore.js — FT 工作室官方零依赖 FTEngine 递归同步与漂移校验主调度器。
// 遵循 SPEC-ENG-KISS-001 规范：编排 EngineModuleClosureResolver 与 EngineLegacyShimScanner 核心子单元，
// 负责清单解析、无删盘递归落盘与锁文件状态机，并 100% 向后兼容重导出既有公开符号。

import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  discoverAvailableEngineModules,
  extractCrossModuleDependenciesFromSource,
  extractRelativeWorkerUrlSpecifiers,
  isValidEngineModuleName,
  normalizeEngineModuleSpec,
  resolveModuleDependencyClosure,
  shouldIncludeEngineFile,
  toPosixPath,
} from './EngineModuleClosureResolver.js';
import {
  DEFAULT_LOCK_FILE_NAME,
  DEFAULT_SYNC_MANIFEST_NAME,
  DEFAULT_TARGET_DIRECTORY,
  FT_ENGINE_LEGACY_SHIM_DIRECTORIES,
  SYNC_LOCK_SCHEMA_VERSION,
  computeAggregateContentSha256,
  computeBufferSha256,
  formatSyncReportText,
  readEnginePackageVersion,
  scanProjectLegacyShimImports,
} from './EngineLegacyShimScanner.js';

export {
  DEFAULT_LOCK_FILE_NAME,
  DEFAULT_SYNC_MANIFEST_NAME,
  DEFAULT_TARGET_DIRECTORY,
  FT_ENGINE_LEGACY_SHIM_DIRECTORIES,
  SYNC_LOCK_SCHEMA_VERSION,
  computeAggregateContentSha256,
  computeBufferSha256,
  discoverAvailableEngineModules,
  extractCrossModuleDependenciesFromSource,
  extractRelativeWorkerUrlSpecifiers,
  formatSyncReportText,
  isValidEngineModuleName,
  readEnginePackageVersion,
  resolveModuleDependencyClosure,
  scanProjectLegacyShimImports,
  shouldIncludeEngineFile,
};

/**
 * 读取并校验项目 ft-engine.sync.json 清单配置。
 * @param {object} options - 读取参数。
 * @param {string} options.projectRootDirectory - 目标游戏项目根目录。
 * @param {string} [options.manifestPath] - 可选自定义清单路径。
 * @param {string} [options.engineDirectoryOverride] - 可选覆盖引擎根目录。
 * @param {Record<string, unknown>} [options.manifestOverride] - 可选内存清单对象（供单测直传）。
 * @returns {Promise<{
 *   projectRootDirectory: string,
 *   manifestPath: string,
 *   engineRootDirectory: string,
 *   targetRelativeDirectory: string,
 *   targetAbsoluteDirectory: string,
 *   requestedModules: string[],
 *   includeDevEditor: boolean
 * }>} 归一化配置。
 */
export async function loadSyncManifest(options) {
  const projectRootDirectory = path.resolve(options.projectRootDirectory);
  const manifestPath = options.manifestPath
    ? path.resolve(options.manifestPath)
    : path.join(projectRootDirectory, DEFAULT_SYNC_MANIFEST_NAME);

  let rawManifest = options.manifestOverride || null;
  if (!rawManifest) {
    if (!existsSync(manifestPath)) {
      throw new Error(`未找到引擎同步清单文件：${manifestPath}`);
    }
    try {
      rawManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    } catch (parseError) {
      throw new Error(`解析引擎同步清单 JSON 失败（${manifestPath}）：${parseError.message}`);
    }
  }

  if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
    throw new Error('ft-engine.sync.json 顶层必须为 JSON 对象');
  }

  const enginePathSetting = String(rawManifest.enginePath || '../FTEngine').trim();
  const engineRootDirectory = options.engineDirectoryOverride
    ? path.resolve(options.engineDirectoryOverride)
    : path.resolve(projectRootDirectory, enginePathSetting);

  if (!existsSync(engineRootDirectory)) {
    throw new Error(`未找到源 FTEngine 仓库目录：${engineRootDirectory}`);
  }

  const rawTargetDirectory = String(rawManifest.targetDir || DEFAULT_TARGET_DIRECTORY).trim();
  const targetRelativeDirectory = toPosixPath(rawTargetDirectory);
  if (!targetRelativeDirectory || targetRelativeDirectory.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new Error(`非法的 targetDir（禁止路径穿越）：${rawTargetDirectory}`);
  }
  const targetAbsoluteDirectory = path.resolve(projectRootDirectory, targetRelativeDirectory);
  const withinProject =
    targetAbsoluteDirectory !== projectRootDirectory &&
    targetAbsoluteDirectory.startsWith(`${projectRootDirectory}${path.sep}`);
  if (!withinProject) {
    throw new Error(`targetDir 必须位于目标项目目录内部：${rawTargetDirectory}`);
  }

  if (!Array.isArray(rawManifest.modules)) {
    throw new Error('ft-engine.sync.json 缺少必填数组字段 modules');
  }
  const includeDevEditor = Boolean(rawManifest.includeDevEditor);
  const requestedModules = [];
  const seen = new Set();
  for (const rawModule of rawManifest.modules) {
    const cleanName = normalizeEngineModuleSpec(rawModule);
    if (!cleanName) continue;
    if (!isValidEngineModuleName(cleanName)) {
      throw new Error(`清单包含非法或禁止同步的模块名：${cleanName}`);
    }
    if (!seen.has(cleanName)) {
      seen.add(cleanName);
      requestedModules.push(cleanName);
    }
  }
  if (includeDevEditor) {
    // 决策 #54 双轨兼容：优先纳管新版 editor/，若同时存在过渡薄壳 ft-editor/ 一并同步保证既有游戏零断链
    for (const editorDirName of ['editor', 'ft-editor']) {
      if (!seen.has(editorDirName)) {
        const candidateDir = path.join(engineRootDirectory, editorDirName);
        if (existsSync(candidateDir)) {
          seen.add(editorDirName);
          requestedModules.push(editorDirName);
        }
      }
    }
  }
  if (requestedModules.length === 0) {
    throw new Error('ft-engine.sync.json 中至少需要声明 1 个待同步模块');
  }

  return {
    projectRootDirectory,
    manifestPath,
    engineRootDirectory,
    targetRelativeDirectory,
    targetAbsoluteDirectory,
    requestedModules,
    includeDevEditor,
  };
}

/**
 * 执行 FTEngine 递归同步、演练（--dry-run）或漂移检查（--check）。
 * 全程零物理删除：覆盖同步文件并写入 .ft-engine-sync-lock.json，对目标目录多余残留文件仅报告告警不删盘。
 * @param {object} options - 同步选项。
 * @param {string} options.projectRootDirectory - 目标游戏项目根目录。
 * @param {string} [options.manifestPath] - 可选清单路径。
 * @param {string} [options.engineDirectoryOverride] - 可选覆盖引擎目录。
 * @param {Record<string, unknown>} [options.manifestOverride] - 可选内存清单对象。
 * @param {boolean} [options.dryRun] - 仅演练计算不落盘。
 * @param {boolean} [options.check] - 漂移检测模式（不修改磁盘，发现缺失/变更/锁不一致则 ok=false）。
 * @returns {Promise<Record<string, unknown>>} 结构化同步/校验报告。
 */
export async function syncFtEngineToProject(options) {
  const dryRun = Boolean(options.dryRun);
  const checkMode = Boolean(options.check);
  const manifest = await loadSyncManifest(options);
  const engineVersion = await readEnginePackageVersion(manifest.engineRootDirectory);
  const closure = await resolveModuleDependencyClosure(manifest.engineRootDirectory, manifest.requestedModules, {
    allowDevEditorClosure: manifest.includeDevEditor,
  });

  const plannedFiles = [];
  const seenPlannedPaths = new Set();
  // 若源 FTEngine 根目录含 LICENSE，同步至目标目录保留开源协议
  const licensePath = path.join(manifest.engineRootDirectory, 'LICENSE');
  if (existsSync(licensePath)) {
    const licenseBuffer = await readFile(licensePath);
    seenPlannedPaths.add('LICENSE');
    plannedFiles.push({
      relativePath: 'LICENSE',
      sourceAbsolutePath: licensePath,
      buffer: licenseBuffer,
      sha256: computeBufferSha256(licenseBuffer),
      bytes: licenseBuffer.length,
    });
  }

  for (const moduleName of closure.resolvedModules) {
    const moduleFiles = closure.filesByModule.get(moduleName) || [];
    const moduleSegments = moduleName.split('/');
    for (const relInsideModule of moduleFiles) {
      const relativePath = `${moduleName}/${relInsideModule}`;
      if (seenPlannedPaths.has(relativePath)) continue;
      seenPlannedPaths.add(relativePath);
      const sourceAbsolutePath = path.join(manifest.engineRootDirectory, ...moduleSegments, ...relInsideModule.split('/'));
      const buffer = await readFile(sourceAbsolutePath);
      plannedFiles.push({
        relativePath,
        sourceAbsolutePath,
        buffer,
        sha256: computeBufferSha256(buffer),
        bytes: buffer.length,
      });
    }
  }
  plannedFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const contentSha256 = computeAggregateContentSha256(plannedFiles);
  const lockPayload = {
    schemaVersion: SYNC_LOCK_SCHEMA_VERSION,
    engineVersion,
    requestedModules: closure.requestedModules,
    autoAddedModules: closure.autoAddedModules,
    syncedModules: closure.resolvedModules,
    dependencyEdges: closure.dependencyEdges,
    includeDevEditor: manifest.includeDevEditor,
    fileCount: plannedFiles.length,
    contentSha256,
    files: plannedFiles.map((item) => ({
      path: item.relativePath,
      sha256: item.sha256,
      bytes: item.bytes,
    })),
  };
  const lockFilePath = path.join(manifest.targetAbsoluteDirectory, DEFAULT_LOCK_FILE_NAME);

  const addedFiles = [];
  const updatedFiles = [];
  const unchangedFiles = [];
  const missingFiles = [];
  const driftedFiles = [];

  for (const fileItem of plannedFiles) {
    const destAbsolutePath = path.join(manifest.targetAbsoluteDirectory, ...fileItem.relativePath.split('/'));
    if (!existsSync(destAbsolutePath)) {
      addedFiles.push(fileItem.relativePath);
      missingFiles.push(fileItem.relativePath);
      continue;
    }
    const existingBuffer = await readFile(destAbsolutePath);
    const existingHash = computeBufferSha256(existingBuffer);
    if (existingHash !== fileItem.sha256) {
      updatedFiles.push(fileItem.relativePath);
      driftedFiles.push(fileItem.relativePath);
    } else {
      unchangedFiles.push(fileItem.relativePath);
    }
  }

  // 检查锁文件状态
  let lockMismatch = false;
  let lockMismatchReason = '';
  if (!existsSync(lockFilePath)) {
    lockMismatch = true;
    lockMismatchReason = '缺少锁文件 .ft-engine-sync-lock.json';
  } else {
    try {
      const currentLock = JSON.parse(await readFile(lockFilePath, 'utf8'));
      if (
        currentLock?.engineVersion !== engineVersion ||
        currentLock?.contentSha256 !== contentSha256 ||
        Number(currentLock?.fileCount) !== plannedFiles.length ||
        JSON.stringify(currentLock?.syncedModules || []) !== JSON.stringify(closure.resolvedModules)
      ) {
        lockMismatch = true;
        lockMismatchReason = `锁文件指纹或版本漂移（磁盘=${currentLock?.engineVersion || 'unknown'} vs 源=${engineVersion}）`;
      }
    } catch (lockErr) {
      lockMismatch = true;
      lockMismatchReason = `锁文件损坏：${lockErr.message}`;
    }
  }

  // 扫描目标目录内已同步模块中存在的多余文件（只告警，遵循零物理删除红线不删盘）
  const expectedSet = new Set(plannedFiles.map((item) => item.relativePath));
  expectedSet.add(DEFAULT_LOCK_FILE_NAME);
  const staleFiles = [];
  if (existsSync(manifest.targetAbsoluteDirectory)) {
    async function walkExisting(currentDir, prefix) {
      const entries = await readdir(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          await walkExisting(full, rel);
        } else if (entry.isFile()) {
          if (!expectedSet.has(rel)) {
            staleFiles.push(rel);
          }
        }
      }
    }
    await walkExisting(manifest.targetAbsoluteDirectory, '');
    staleFiles.sort();
  }

  if (checkMode) {
    const passed = missingFiles.length === 0 && driftedFiles.length === 0 && !lockMismatch;
    return {
      ok: passed,
      mode: 'check',
      exitCode: passed ? 0 : 1,
      engineVersion,
      targetDir: manifest.targetRelativeDirectory,
      targetAbsoluteDirectory: manifest.targetAbsoluteDirectory,
      lockFilePath,
      requestedModules: closure.requestedModules,
      autoAddedModules: closure.autoAddedModules,
      syncedModules: closure.resolvedModules,
      dependencyEdges: closure.dependencyEdges,
      topologyHints: closure.topologyHints,
      fileCount: plannedFiles.length,
      contentSha256,
      missingFiles,
      driftedFiles,
      unchangedCount: unchangedFiles.length,
      lockMismatch,
      lockMismatchReason,
      staleFiles,
    };
  }

  if (!dryRun) {
    await mkdir(manifest.targetAbsoluteDirectory, { recursive: true });
    for (const fileItem of plannedFiles) {
      const destAbsolutePath = path.join(manifest.targetAbsoluteDirectory, ...fileItem.relativePath.split('/'));
      await mkdir(path.dirname(destAbsolutePath), { recursive: true });
      // 仅对新增或变更文件落盘，未变化文件跳过保持 mtime 稳定
      if (addedFiles.includes(fileItem.relativePath) || updatedFiles.includes(fileItem.relativePath)) {
        await writeFile(destAbsolutePath, fileItem.buffer);
      }
    }
    if (lockMismatch || addedFiles.length > 0 || updatedFiles.length > 0) {
      await writeFile(lockFilePath, `${JSON.stringify(lockPayload, null, 2)}\n`, 'utf8');
    }
  }

  return {
    ok: true,
    mode: dryRun ? 'dry-run' : 'sync',
    exitCode: 0,
    dryRun,
    engineVersion,
    targetDir: manifest.targetRelativeDirectory,
    targetAbsoluteDirectory: manifest.targetAbsoluteDirectory,
    lockFilePath,
    requestedModules: closure.requestedModules,
    autoAddedModules: closure.autoAddedModules,
    syncedModules: closure.resolvedModules,
    dependencyEdges: closure.dependencyEdges,
    topologyHints: closure.topologyHints,
    fileCount: plannedFiles.length,
    contentSha256,
    addedFiles,
    updatedFiles,
    unchangedCount: unchangedFiles.length,
    lockUpdated: lockMismatch || addedFiles.length > 0 || updatedFiles.length > 0,
    staleFiles,
  };
}
