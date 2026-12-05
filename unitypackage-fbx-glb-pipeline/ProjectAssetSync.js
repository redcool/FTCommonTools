// ProjectAssetSync.js — 按项目 `assets.deps.json` 清单从 SharedAssets 硬链接或精准拷贝子集资产的核心同步器。
// 适用场景：1) DSH/特殊宿主开发期硬链接零额外磁盘占用；2) Steam/Capacitor/离线 Web 打包期按清单精准裁剪发版目录。

import { existsSync } from 'node:fs';
import { copyFile, link, mkdir, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { validateProjectAssetDependencies } from './ManifestContract.js';
import {
  findSharedCatalogEntry,
  normalizeCatalogRelativePath,
  readSharedAssetsCatalog,
} from './SharedAssetsCatalog.js';

/**
 * 纯函数：把依赖清单条目（相对路径字符串或按 catalog ID + variant/lod 声明的对象）解析为待同步的相对路径列表。
 * @param {object} dependenciesManifest - 已校验的依赖清单。
 * @param {object} catalog - SharedAssets 总索引对象。
 * @returns {Array<{ relativePath: string, targetRelativePath: string, sourceDescriptor: string }>} 解析后的文件映射清单。
 */
export function resolveProjectDependencyPaths(dependenciesManifest, catalog) {
  const resolvedItems = [];
  const seenRelativePaths = new Set();

  const appendItem = (relativePath, targetRelativePath, sourceDescriptor) => {
    const normalizedSource = normalizeCatalogRelativePath(relativePath);
    const normalizedTarget = normalizeCatalogRelativePath(targetRelativePath || normalizedSource);
    const dedupeKey = `${normalizedSource}->${normalizedTarget}`;
    if (seenRelativePaths.has(dedupeKey)) return;
    seenRelativePaths.add(dedupeKey);
    resolvedItems.push({
      relativePath: normalizedSource,
      targetRelativePath: normalizedTarget,
      sourceDescriptor,
    });
  };

  for (const assetSpec of dependenciesManifest.assets) {
    if (typeof assetSpec === 'string') {
      appendItem(assetSpec, assetSpec, assetSpec);
      continue;
    }

    if (assetSpec.path) {
      appendItem(assetSpec.path, assetSpec.targetPath || assetSpec.path, assetSpec.path);
      continue;
    }

    const catalogEntry = findSharedCatalogEntry(catalog, { id: assetSpec.id });
    if (!catalogEntry) {
      throw new Error(`在 SharedAssets/catalog.json 中未找到依赖资产 ID：${assetSpec.id}`);
    }

    if (assetSpec.variant) {
      const matchedVariant = (catalogEntry.variants || []).find(
        (variant) => variant.format === assetSpec.variant
      );
      if (!matchedVariant) {
        throw new Error(`资产 ${assetSpec.id} 不存在格式为 ${assetSpec.variant} 的优化变体`);
      }
      appendItem(matchedVariant.path, assetSpec.targetPath || matchedVariant.path, `${assetSpec.id}#${assetSpec.variant}`);
      continue;
    }

    if (assetSpec.lod) {
      const matchedLod = (catalogEntry.lods || []).find(
        (lodEntry) => lodEntry.level === assetSpec.lod
      );
      if (!matchedLod) {
        throw new Error(`资产 ${assetSpec.id} 不存在 LOD 档位 ${assetSpec.lod}`);
      }
      appendItem(matchedLod.glbPath, assetSpec.targetPath || matchedLod.glbPath, `${assetSpec.id}#${assetSpec.lod}`);
      continue;
    }

    const baseRelativePath = catalogEntry.outputPath || catalogEntry.glbPath;
    appendItem(baseRelativePath, assetSpec.targetPath || baseRelativePath, assetSpec.id);
  }

  return resolvedItems;
}

/**
 * 将单个公共库文件通过硬链接（跨卷自动回退拷贝）或直接拷贝同步至目标路径。
 * @param {string} sourceAbsolutePath - 源文件绝对路径。
 * @param {string} targetAbsolutePath - 目标文件绝对路径。
 * @param {'hardlink' | 'copy'} mode - 同步模式。
 * @returns {Promise<{ strategyUsed: 'hardlink' | 'copy' | 'unchanged', byteSize: number }>} 实际执行方式与大小。
 */
async function syncSingleAssetFile(sourceAbsolutePath, targetAbsolutePath, mode) {
  await mkdir(path.dirname(targetAbsolutePath), { recursive: true });
  const sourceStat = await stat(sourceAbsolutePath);

  if (existsSync(targetAbsolutePath)) {
    const targetStat = await stat(targetAbsolutePath);
    if (mode === 'hardlink' && sourceStat.ino && sourceStat.ino === targetStat.ino && sourceStat.dev === targetStat.dev) {
      return { strategyUsed: 'unchanged', byteSize: sourceStat.size };
    }
    await unlink(targetAbsolutePath);
  }

  if (mode === 'hardlink') {
    try {
      await link(sourceAbsolutePath, targetAbsolutePath);
      return { strategyUsed: 'hardlink', byteSize: sourceStat.size };
    } catch (error) {
      // 跨磁盘分区（EXDEV）或文件系统不支持硬链接时自动安全回退为拷贝
      if (error?.code !== 'EXDEV' && error?.code !== 'EPERM' && error?.code !== 'ENOTSUP') {
        throw error;
      }
    }
  }

  await copyFile(sourceAbsolutePath, targetAbsolutePath);
  return { strategyUsed: 'copy', byteSize: sourceStat.size };
}

/**
 * 按项目依赖清单把公共资源库中的子集资产同步至目标目录。
 * @param {object} options - 同步选项。
 * @param {string} options.dependenciesManifestPath - 项目 `assets.deps.json` 路径。
 * @param {string} [options.sharedRootDirectory] - 可选覆盖 SharedAssets 目录。
 * @param {string} [options.targetDirectory] - 可选覆盖同步输出目录（如发版 `dist/shared-assets`）。
 * @param {'hardlink' | 'copy'} [options.mode] - 可选覆盖同步模式。
 * @param {boolean} [options.strict=true] - 缺少公共文件时是否抛错（false 时记录 missing 跳过）。
 * @returns {Promise<{ mode: string, syncedFiles: object[], missingFiles: string[], totalBytes: number }>} 同步结果报告。
 */
export async function syncProjectSharedAssets(options) {
  const absoluteManifestPath = path.resolve(options.dependenciesManifestPath);
  const manifestDirectory = path.dirname(absoluteManifestPath);
  const dependenciesManifest = JSON.parse(await readFile(absoluteManifestPath, 'utf8'));

  const validation = validateProjectAssetDependencies(dependenciesManifest);
  if (!validation.valid) {
    throw new Error(`项目公共资产依赖清单校验失败：\n- ${validation.errors.join('\n- ')}`);
  }

  const projectRootDirectory = path.resolve(manifestDirectory, dependenciesManifest.projectRoot || '..');
  const sharedRootDirectory = options.sharedRootDirectory
    ? path.resolve(options.sharedRootDirectory)
    : path.resolve(projectRootDirectory, dependenciesManifest.sharedRoot || '../SharedAssets');
  const targetDirectory = options.targetDirectory
    ? path.resolve(options.targetDirectory)
    : path.resolve(projectRootDirectory, dependenciesManifest.targetDirectory || 'assets/shared');
  const mode = options.mode || dependenciesManifest.mode || 'hardlink';
  const strict = options.strict !== false;

  const catalog = await readSharedAssetsCatalog(sharedRootDirectory);
  const plannedItems = resolveProjectDependencyPaths(dependenciesManifest, catalog);

  const syncedFiles = [];
  const missingFiles = [];
  let totalBytes = 0;

  for (const item of plannedItems) {
    const sourceAbsolutePath = path.resolve(sharedRootDirectory, item.relativePath);
    if (!existsSync(sourceAbsolutePath)) {
      if (strict) {
        throw new Error(`公共资源库中缺少目标文件：${item.relativePath}（路径 ${sourceAbsolutePath}）`);
      }
      missingFiles.push(item.relativePath);
      continue;
    }

    const targetAbsolutePath = path.resolve(targetDirectory, item.targetRelativePath);
    const result = await syncSingleAssetFile(sourceAbsolutePath, targetAbsolutePath, mode);
    totalBytes += result.byteSize;
    syncedFiles.push({
      relativePath: item.relativePath,
      targetRelativePath: item.targetRelativePath,
      strategyUsed: result.strategyUsed,
      byteSize: result.byteSize,
    });
  }

  return {
    mode,
    sharedRootDirectory,
    targetDirectory,
    syncedFiles,
    missingFiles,
    totalBytes,
  };
}
