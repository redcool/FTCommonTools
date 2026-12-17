// WebBundlePackager.js — 通用跨端离线 Web 产物打包器（供 Steam Tauri 2 / 移动端 Capacitor / 独立 Web 发行共用）。
// 核心职责：
//   1. 仅提取运行期文件，剔除测试、文档、tmp/.trash 与商业源码残留；
//   2. 当 commercialMode === 'commercial-bundled' 时，读取项目 assets.deps.json 与 SharedAssets/catalog.json，
//      将本项目声明引用的公共资产精准裁剪拷贝进 dist/shared-assets/；
//   3. 自动生成离线版 __asset-availability.json 与 build-manifest.json，确保游戏在无 dev-server 环境下 0 404 加载；
//   4. 严格遵循工作纪律：输出目录落入 tmp/ 且同名不覆盖（自动追加时间戳后缀）、零物理删除历史构建。

import { copyFile, cp, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  BUNDLED_COMMON_DIR_NAME,
  BUNDLED_ENGINE_DIR_NAME,
  RELEASE_BUNDLE_FLAG_SCRIPT,
  injectReleaseBundleFlag,
  packZeroCopyWorkspaceClosure,
  parseWorkspaceSpecifier,
  rewriteBundledHtmlImportMap,
} from './WorkspaceClosurePacker.js';

export {
  BUNDLED_COMMON_DIR_NAME,
  BUNDLED_ENGINE_DIR_NAME,
  RELEASE_BUNDLE_FLAG_SCRIPT,
  injectReleaseBundleFlag,
  packZeroCopyWorkspaceClosure,
  parseWorkspaceSpecifier,
  rewriteBundledHtmlImportMap,
};

const EXCLUDED_BASENAMES = new Set([
  'readme.md',
  '.ds_store',
  'thumbs.db',
  '.gitignore',
  'starteditor.bat',
  'starteditor.cmd',
  'starteditor.sh',
  'starteditor.command',
]);

/**
 * 归一化 POSIX 相对路径。
 * @param {string} rawPath - 原始路径。
 * @returns {string} POSIX 相对路径。
 */
function normalizePosixPath(rawPath) {
  return String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

const EXCLUDED_DIRECTORY_SEGMENTS = new Set([
  'simplefilebrain',
  'docs',
  'editor',
  'ft-editor',
  'editor-layouts',
  '_debug_ai',
  'static-dev-server',
  '.trash',
  'tmp',
  '.dsh-vision-toolkit',
  '.git',
]);

// 严禁进入正式发行包的非 *.editor.dev.js 调试面板/性能浮窗脚本
const FORBIDDEN_DEBUG_PANEL_FILENAME_PATTERN =
  /^(?:unitystatsprofilerpanel|debug(?:overlay|panel)|devtools(?:overlay|panel)|perfpanel|statsoverlay)\.(?:js|mjs|cjs|ts)$/i;

// 严禁进入正式发行包的 AI 调试 Gizmos 叠加层文件（显式豁免 L1 零 GC 纯数据契约 core/AiDebugSnapshotContract.js）
const FORBIDDEN_AI_DEBUG_GIZMOS_FILENAME_PATTERN =
  /^aidebuggizmos(?:overlay)?(?:[._-].*)?\.(?:js|mjs|cjs|ts)$/i;
const ALLOWED_AI_DEBUG_CONTRACT_PATTERN = /(?:^|\/)core\/aidebugsnapshotcontract\.js$/i;

/**
 * 判断源路径是否应包含进离线发行包（自动排除 SimpleFileBrain 内部大脑、editor/ 与旧薄壳 ft-editor/ 开发态编辑器、editor-layouts/ 开发期布局目录、未声明启用的 Plugins/* 扩展插件、测试文件、tmp/.trash 与开发工具，同时完整保留 9 类运行期声明式 JSON 资产目录）。
 * @param {string} sourcePath - 磁盘路径。
 * @param {{ enabledPlugins?: string[] }} [options] - 可选过滤参数（如显式声明启用的按需插件名列表）。
 * @returns {boolean} 允许打包返回 true。
 */
export function shouldIncludeInReleaseWebBundle(sourcePath, options = {}) {
  const normalized = sourcePath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  const enabledPlugins = new Set(
    (Array.isArray(options?.enabledPlugins) ? options.enabledPlugins : [])
      .map((name) => String(name || '').trim().toLowerCase())
      .filter(Boolean)
  );
  for (let index = 0; index < segments.length; index += 1) {
    const lowerSegment = segments[index].toLowerCase();
    if (EXCLUDED_DIRECTORY_SEGMENTS.has(lowerSegment) || lowerSegment.startsWith('simplefilebrain_')) {
      return false;
    }
    if (lowerSegment === 'plugins') {
      const nextSegment = segments[index + 1] ? segments[index + 1].toLowerCase() : '';
      if (!nextSegment) {
        if (enabledPlugins.size === 0) return false;
      } else if (!enabledPlugins.has(nextSegment)) {
        return false;
      }
    }
  }
  const baseName = path.posix.basename(normalized);
  const lowerBase = baseName.toLowerCase();
  if (EXCLUDED_BASENAMES.has(lowerBase) || lowerBase.endsWith('.md')) return false;
  if (FORBIDDEN_DEBUG_PANEL_FILENAME_PATTERN.test(lowerBase)) return false;
  if (lowerBase.endsWith('.test.mjs') || lowerBase.endsWith('.test.js') || lowerBase.endsWith('.test.cjs')) {
    return false;
  }
  if (
    lowerBase.endsWith('.ft-editor.dev.js') ||
    lowerBase.endsWith('.ft-editor.dev.mjs') ||
    lowerBase.endsWith('.editor.dev.js') ||
    lowerBase.endsWith('.editor.dev.mjs')
  ) {
    return false;
  }
  if (!ALLOWED_AI_DEBUG_CONTRACT_PATTERN.test(normalized)) {
    if (
      FORBIDDEN_AI_DEBUG_GIZMOS_FILENAME_PATTERN.test(lowerBase) ||
      /(?:^|\/)editor\/aidebug/i.test(normalized)
    ) {
      return false;
    }
  }
  if (lowerBase.endsWith('.unitypackage') || lowerBase.endsWith('.mp4')) {
    return false;
  }
  return true;
}

/**
 * 按不覆盖同名目录纪律生成唯一输出目录路径。
 * @param {string} baseOutputDirectory - 期望输出目录。
 * @returns {string} 唯一可用输出目录路径。
 */
export function resolveNonOverwritingOutputDirectory(baseOutputDirectory) {
  const resolved = path.resolve(baseOutputDirectory);
  if (!existsSync(resolved)) {
    return resolved;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `${resolved}-${stamp}`;
}

/**
 * 根据项目 assets.deps.json 与 SharedAssets/catalog.json 解析需要精准裁剪打包的相对文件路径清单。
 * （本模块零跨模块 import，独立读取 catalog.json 契约）
 * @param {Record<string, unknown>} depsManifest - 项目 assets.deps.json 对象。
 * @param {Record<string, unknown>} catalog - SharedAssets/catalog.json 对象。
 * @returns {Array<{ sourceRelPath: string, targetRelPath: string }>} 待拷贝映射列表。
 */
export function resolveSharedAssetCopyPlan(depsManifest, catalog) {
  const assets = Array.isArray(depsManifest?.assets) ? depsManifest.assets : [];
  const entries = Array.isArray(catalog?.entries) ? catalog.entries : [];
  const byId = new Map();
  for (const entry of entries) {
    if (entry && entry.id) byId.set(String(entry.id), entry);
  }

  const plan = [];
  const seen = new Set();
  const pushItem = (sourceRel, targetRel) => {
    const cleanSource = normalizePosixPath(sourceRel);
    const cleanTarget = normalizePosixPath(targetRel || cleanSource);
    const key = `${cleanSource}->${cleanTarget}`;
    if (!cleanSource || seen.has(key)) return;
    seen.add(key);
    plan.push({ sourceRelPath: cleanSource, targetRelPath: cleanTarget });
  };

  for (const spec of assets) {
    if (typeof spec === 'string') {
      pushItem(spec, spec);
      continue;
    }
    if (!spec || typeof spec !== 'object') continue;
    if (spec.path) {
      pushItem(spec.path, spec.targetPath || spec.path);
      continue;
    }
    if (!spec.id) continue;
    const entry = byId.get(String(spec.id));
    if (!entry) {
      throw new Error(`SharedAssets/catalog.json 中未找到声明依赖的资产 ID：${spec.id}`);
    }
    if (spec.variant) {
      const matched = (entry.variants || []).find((item) => item.format === spec.variant);
      if (!matched) {
        throw new Error(`资产 ${spec.id} 不存在变体格式 ${spec.variant}`);
      }
      pushItem(matched.path, spec.targetPath || matched.path);
      continue;
    }
    if (spec.lod) {
      const matched = (entry.lods || []).find((item) => item.level === spec.lod);
      if (!matched) {
        throw new Error(`资产 ${spec.id} 不存在 LOD 档位 ${spec.lod}`);
      }
      pushItem(matched.glbPath, spec.targetPath || matched.glbPath);
      continue;
    }
    pushItem(entry.outputPath || entry.glbPath, spec.targetPath || entry.outputPath || entry.glbPath);
  }
  return plan;
}

/**
 * 递归统计目录内文件数量与总字节数。
 * @param {string} directoryPath - 目标目录。
 * @returns {Promise<{ fileCount: number, totalBytes: number, relativeFiles: string[] }>} 统计摘要。
 */
async function collectDirectoryStats(directoryPath) {
  const relativeFiles = [];
  let totalBytes = 0;

  async function walk(currentDir) {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const fileStat = await stat(fullPath);
        totalBytes += fileStat.size;
        relativeFiles.push(path.relative(directoryPath, fullPath).replace(/\\/g, '/'));
      }
    }
  }

  await walk(directoryPath);
  relativeFiles.sort();
  return { fileCount: relativeFiles.length, totalBytes, relativeFiles };
}

/**
 * 打包单个游戏项目的纯净离线 dist-web 目录（供 Tauri 2 / Capacitor 消费）。
 * @param {object} options - 打包参数。
 * @param {string} options.projectRootDirectory - 游戏工程根目录。
 * @param {Record<string, unknown>} options.shellConfig - 已校验归一化的 shell 配置。
 * @param {string} options.outputDirectory - 目标 dist-web 输出目录。
 * @param {string} [options.sharedAssetsDirectory] - 可选 SharedAssets 目录路径。
 * @returns {Promise<{
 *   outputDirectory: string,
 *   commercialMode: string,
 *   fileCount: number,
 *   totalBytes: number,
 *   copiedSharedAssets: string[],
 *   manifestPath: string
 * }>} 打包结果报告。
 */
export async function packageReleaseWebBundle(options) {
  const projectRootDirectory = path.resolve(options.projectRootDirectory);
  const shellConfig = options.shellConfig;
  const webSourceRoot = path.resolve(projectRootDirectory, shellConfig.webRoot || '.');
  const outputDirectory = path.resolve(options.outputDirectory);
  const sharedAssetsDirectory = options.sharedAssetsDirectory
    ? path.resolve(options.sharedAssetsDirectory)
    : path.resolve(projectRootDirectory, '..', 'SharedAssets');

  await mkdir(outputDirectory, { recursive: true });

  // 1. 拷贝游戏核心运行期入口与目录（强制跳过 SimpleFileBrain / editor / ft-editor / 未声明 Plugins 等，避免开发态与记忆泄漏入玩家包）
  const bundleFilterOptions = {
    enabledPlugins: Array.isArray(shellConfig.enabledPlugins) ? shellConfig.enabledPlugins : [],
  };
  for (const entryName of shellConfig.runtimeEntries) {
    const sourcePath = path.join(webSourceRoot, entryName);
    if (!existsSync(sourcePath)) continue;
    if (!shouldIncludeInReleaseWebBundle(sourcePath, bundleFilterOptions)) continue;
    const destinationPath = path.join(outputDirectory, entryName);
    await cp(sourcePath, destinationPath, {
      recursive: true,
      filter: (candidatePath) => shouldIncludeInReleaseWebBundle(candidatePath, bundleFilterOptions),
    });
  }

  // 1.5 单点零拷贝闭包打包：追踪 @ft/engine/* 与 @ft/common/* 引用并从唯一真源打包至 dist-web/_ft_engine/ 与 _ft_common/
  const engineRootDirectory = options.engineRootDirectory
    ? path.resolve(options.engineRootDirectory)
    : path.resolve(projectRootDirectory, '..', 'FTEngine');
  const commonToolsRootDirectory = options.commonToolsRootDirectory
    ? path.resolve(options.commonToolsRootDirectory)
    : path.resolve(projectRootDirectory, '..', 'FTCommonTools');
  const zeroCopyClosure =
    options.enableWorkspaceClosure === false
      ? {
          engineFiles: [],
          commonFiles: [],
          rewrittenHtmlFiles: [],
          engineFileCount: 0,
          commonFileCount: 0,
          rewrittenHtmlFileCount: 0,
        }
      : await packZeroCopyWorkspaceClosure({
          outputDirectory,
          engineRootDirectory,
          commonToolsRootDirectory,
          includeFileFilter: (candidatePath) => shouldIncludeInReleaseWebBundle(candidatePath, bundleFilterOptions),
        });

  // 2. 注入跨端运行期桥接脚本至 vendor/FTCommonTools/cross-platform-shell/RuntimeShellBridge.js（供游戏按需导入）
  const bridgeSourcePath = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'RuntimeShellBridge.js');
  if (existsSync(bridgeSourcePath)) {
    const bridgeTargetPath = path.join(outputDirectory, 'vendor', 'FTCommonTools', 'cross-platform-shell', 'RuntimeShellBridge.js');
    await mkdir(path.dirname(bridgeTargetPath), { recursive: true });
    await copyFile(bridgeSourcePath, bridgeTargetPath);
  }

  // 3. 若商业构建模式开启，按 assets.deps.json 精准裁剪拷贝 SharedAssets 至 dist/shared-assets/
  const copiedSharedAssets = [];
  const availableUrls = {};

  if (shellConfig.commercialMode === 'commercial-bundled') {
    for (const localAssetDir of shellConfig.includeLocalAssetsDirs || []) {
      const localSource = path.join(webSourceRoot, localAssetDir);
      if (existsSync(localSource) && shouldIncludeInReleaseWebBundle(localSource, bundleFilterOptions)) {
        await cp(localSource, path.join(outputDirectory, localAssetDir), {
          recursive: true,
          filter: (candidatePath) => shouldIncludeInReleaseWebBundle(candidatePath, bundleFilterOptions),
        });
      }
    }

    const depsFilePath = shellConfig.sharedAssetsDepsFile
      ? path.resolve(projectRootDirectory, shellConfig.sharedAssetsDepsFile)
      : '';
    if (depsFilePath && existsSync(depsFilePath) && existsSync(sharedAssetsDirectory)) {
      const depsManifest = JSON.parse(await readFile(depsFilePath, 'utf8'));
      const catalogPath = path.join(sharedAssetsDirectory, 'catalog.json');
      const catalog = existsSync(catalogPath) ? JSON.parse(await readFile(catalogPath, 'utf8')) : { entries: [] };
      const copyPlan = resolveSharedAssetCopyPlan(depsManifest, catalog);

      for (const item of copyPlan) {
        const sourceFile = path.resolve(sharedAssetsDirectory, item.sourceRelPath);
        if (!existsSync(sourceFile)) {
          throw new Error(`发版裁剪失败：SharedAssets 缺失文件 ${item.sourceRelPath}`);
        }
        const targetFile = path.resolve(outputDirectory, 'shared-assets', item.targetRelPath);
        await mkdir(path.dirname(targetFile), { recursive: true });
        await copyFile(sourceFile, targetFile);
        copiedSharedAssets.push(item.targetRelPath);
        availableUrls[`/shared-assets/${item.targetRelPath}`] = true;
      }
    }
  }

  // 4. 写出离线版 __asset-availability.json，保证无 dev-server 环境下零 404 探测
  const availabilityPayload = {
    commercialAssetsEnabled: shellConfig.commercialMode === 'commercial-bundled',
    commercialDisabled: shellConfig.commercialMode !== 'commercial-bundled',
    sharedAssetsDirectoryPresent: copiedSharedAssets.length > 0,
    bundledMode: true,
    availableUrls,
  };
  await writeFile(
    path.join(outputDirectory, '__asset-availability.json'),
    `${JSON.stringify(availabilityPayload, null, 2)}\n`,
    'utf8'
  );

  // 5. 写出 build-manifest.json 发行元数据
  const statsBeforeManifest = await collectDirectoryStats(outputDirectory);
  const manifestPath = path.join(outputDirectory, 'build-manifest.json');
  const buildManifest = {
    projectId: shellConfig.projectId,
    productName: shellConfig.productName,
    appIdentifier: shellConfig.appIdentifier,
    version: shellConfig.version,
    semverVersion: shellConfig.semverVersion,
    commercialMode: shellConfig.commercialMode,
    enabledPlugins: bundleFilterOptions.enabledPlugins,
    sharedAssetCount: copiedSharedAssets.length,
    zeroCopyClosure: {
      engineFileCount: zeroCopyClosure.engineFileCount,
      commonFileCount: zeroCopyClosure.commonFileCount,
      rewrittenHtmlFileCount: zeroCopyClosure.rewrittenHtmlFileCount,
      rewrittenHtmlFiles: zeroCopyClosure.rewrittenHtmlFiles,
    },
    runtimeFileCount: statsBeforeManifest.fileCount + 1,
    totalBytes: statsBeforeManifest.totalBytes,
    entryHtml: shellConfig.entryHtml,
    offlineReady: true,
    builtAt: new Date().toISOString(),
  };
  await writeFile(manifestPath, `${JSON.stringify(buildManifest, null, 2)}\n`, 'utf8');

  return {
    outputDirectory,
    commercialMode: shellConfig.commercialMode,
    fileCount: statsBeforeManifest.fileCount + 1,
    totalBytes: statsBeforeManifest.totalBytes,
    copiedSharedAssets,
    zeroCopyClosure,
    manifestPath,
  };
}
