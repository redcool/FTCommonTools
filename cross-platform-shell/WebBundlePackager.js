// WebBundlePackager.js — 通用跨端离线 Web 产物打包器（<=360L，供 Tauri 2 / Capacitor / 独立 Web / 小游戏壳共用）。
// 职责：1) 提取运行期文件并物理 0 B 剥离 editor/、build-deploy/、remote-debugger/、static-dev-server/ 与测试；
// 2) 支持 developmentBuild 按需仅注入轻量探针配置与 FtRemoteDebugClient.js；3) 按 assets.deps.json 裁剪 SharedAssets。

import { copyFile, cp, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  BUNDLED_COMMON_DIR_NAME,
  BUNDLED_ENGINE_DIR_NAME,
  RELEASE_BUNDLE_FLAG_SCRIPT,
  REMOTE_DEBUG_CLIENT_REL_PATH,
  extractModuleSpecifiers,
  injectDevelopmentBuildProbe,
  injectReleaseBundleFlag,
  packZeroCopyWorkspaceClosure,
  parseWorkspaceSpecifier,
  rewriteBundledHtmlImportMap,
  stripJsCommentsLexical,
} from './WorkspaceClosurePacker.js';

export {
  BUNDLED_COMMON_DIR_NAME,
  BUNDLED_ENGINE_DIR_NAME,
  RELEASE_BUNDLE_FLAG_SCRIPT,
  REMOTE_DEBUG_CLIENT_REL_PATH,
  extractModuleSpecifiers,
  injectDevelopmentBuildProbe,
  injectReleaseBundleFlag,
  packZeroCopyWorkspaceClosure,
  parseWorkspaceSpecifier,
  rewriteBundledHtmlImportMap,
  stripJsCommentsLexical,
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

function normalizePosixPath(rawPath) {
  return String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

const EXCLUDED_DIRECTORY_SEGMENTS = new Set([
  'simplefilebrain',
  'docs',
  'editor',
  'ft-editor',
  'editor-layouts',
  'build-deploy',
  'remote-debugger',
  '_debug_ai',
  'static-dev-server',
  '.trash',
  'tmp',
  '.dsh-vision-toolkit',
  '.git',
]);

const FORBIDDEN_DEBUG_PANEL_FILENAME_PATTERN =
  /^(?:unitystatsprofilerpanel|debug(?:overlay|panel)|devtools(?:overlay|panel)|perfpanel|statsoverlay)\.(?:js|mjs|cjs|ts)$/i;
const FORBIDDEN_AI_DEBUG_GIZMOS_FILENAME_PATTERN =
  /^aidebuggizmos(?:overlay)?(?:[._-].*)?\.(?:js|mjs|cjs|ts)$/i;
const ALLOWED_AI_DEBUG_CONTRACT_PATTERN = /(?:^|\/)core\/aidebugsnapshotcontract\.js$/i;
const ALLOWED_DEV_REMOTE_PROBE_PATTERN = /(?:^|\/)remote-debugger\/ftremotedebugclient\.js$/i;

/** 判断源路径是否允许打入离线产物包（正式包严格 0 B 剥离 editor/、build-deploy/、remote-debugger/；developmentBuild 仅豁免 FtRemoteDebugClient.js）。 */
export function shouldIncludeInReleaseWebBundle(sourcePath, options = {}) {
  const normalized = sourcePath.replace(/\\/g, '/');
  const developmentBuild = Boolean(options?.developmentBuild);
  if (developmentBuild && ALLOWED_DEV_REMOTE_PROBE_PATTERN.test(normalized)) {
    return true;
  }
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
    lowerBase.endsWith('.editor.dev.mjs') ||
    lowerBase.endsWith('.dev.js') ||
    lowerBase.endsWith('.dev.mjs')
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
  if (lowerBase.endsWith('.unitypackage') || lowerBase.endsWith('.mp4')) return false;
  return true;
}

export function resolveNonOverwritingOutputDirectory(baseOutputDirectory) {
  const resolved = path.resolve(baseOutputDirectory);
  if (!existsSync(resolved)) return resolved;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `${resolved}-${stamp}`;
}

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
    if (!entry) throw new Error(`SharedAssets/catalog.json 中未找到声明依赖的资产 ID：${spec.id}`);
    if (spec.variant) {
      const matched = (entry.variants || []).find((item) => item.format === spec.variant);
      if (!matched) throw new Error(`资产 ${spec.id} 不存在变体格式 ${spec.variant}`);
      pushItem(matched.path, spec.targetPath || matched.path);
      continue;
    }
    if (spec.lod) {
      const matched = (entry.lods || []).find((item) => item.level === spec.lod);
      if (!matched) throw new Error(`资产 ${spec.id} 不存在 LOD 档位 ${spec.lod}`);
      pushItem(matched.glbPath, spec.targetPath || matched.glbPath);
      continue;
    }
    pushItem(entry.outputPath || entry.glbPath, spec.targetPath || entry.outputPath || entry.glbPath);
  }
  return plan;
}

async function collectDirectoryStats(directoryPath) {
  const relativeFiles = [];
  let totalBytes = 0;
  async function walk(currentDir) {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) await walk(fullPath);
      else if (entry.isFile()) {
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

export async function packageReleaseWebBundle(options) {
  const projectRootDirectory = path.resolve(options.projectRootDirectory);
  const shellConfig = options.shellConfig;
  const webSourceRoot = path.resolve(projectRootDirectory, shellConfig.webRoot || '.');
  const outputDirectory = path.resolve(options.outputDirectory);
  const sharedAssetsDirectory = options.sharedAssetsDirectory
    ? path.resolve(options.sharedAssetsDirectory)
    : path.resolve(projectRootDirectory, '..', 'SharedAssets');
  const developmentBuild = Boolean(options.developmentBuild ?? shellConfig.developmentBuild);
  const remoteDebugConfig = options.remoteDebugConfig ?? shellConfig.remoteDebugConfig ?? null;

  await mkdir(outputDirectory, { recursive: true });

  const bundleFilterOptions = {
    enabledPlugins: Array.isArray(shellConfig.enabledPlugins) ? shellConfig.enabledPlugins : [],
    developmentBuild,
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
          jsonFiles: [],
          rewrittenHtmlFiles: [],
          engineFileCount: 0,
          commonFileCount: 0,
          jsonFileCount: 0,
          rewrittenHtmlFileCount: 0,
          developmentBuild,
          devProbeInjected: false,
        }
      : await packZeroCopyWorkspaceClosure({
          outputDirectory,
          projectSourceRoot: webSourceRoot,
          engineRootDirectory,
          commonToolsRootDirectory,
          developmentBuild,
          remoteDebugConfig,
          includeFileFilter: (candidatePath) => shouldIncludeInReleaseWebBundle(candidatePath, bundleFilterOptions),
        });

  const bridgeSourcePath = path.join(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
    'RuntimeShellBridge.js'
  );
  if (existsSync(bridgeSourcePath)) {
    const bridgeTargetPath = path.join(
      outputDirectory,
      'vendor',
      'FTCommonTools',
      'cross-platform-shell',
      'RuntimeShellBridge.js'
    );
    await mkdir(path.dirname(bridgeTargetPath), { recursive: true });
    await copyFile(bridgeSourcePath, bridgeTargetPath);
  }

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
        if (!existsSync(sourceFile)) throw new Error(`发版裁剪失败：SharedAssets 缺失文件 ${item.sourceRelPath}`);
        const targetFile = path.resolve(outputDirectory, 'shared-assets', item.targetRelPath);
        await mkdir(path.dirname(targetFile), { recursive: true });
        await copyFile(sourceFile, targetFile);
        copiedSharedAssets.push(item.targetRelPath);
        availableUrls[`/shared-assets/${item.targetRelPath}`] = true;
      }
    }
  }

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

  const statsBeforeManifest = await collectDirectoryStats(outputDirectory);
  const manifestPath = path.join(outputDirectory, 'build-manifest.json');
  const buildManifest = {
    projectId: shellConfig.projectId,
    productName: shellConfig.productName,
    appIdentifier: shellConfig.appIdentifier,
    version: shellConfig.version,
    semverVersion: shellConfig.semverVersion,
    commercialMode: shellConfig.commercialMode,
    developmentBuild,
    enabledPlugins: bundleFilterOptions.enabledPlugins,
    sharedAssetCount: copiedSharedAssets.length,
    zeroCopyClosure: {
      engineFileCount: zeroCopyClosure.engineFileCount,
      commonFileCount: zeroCopyClosure.commonFileCount,
      jsonFileCount: zeroCopyClosure.jsonFileCount || 0,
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
    developmentBuild,
    fileCount: statsBeforeManifest.fileCount + 1,
    totalBytes: statsBeforeManifest.totalBytes,
    copiedSharedAssets,
    zeroCopyClosure,
    manifestPath,
  };
}
