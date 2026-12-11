// ReleaseBundleAuditor.js — 跨端发行包体检器（dist-web / Tauri 2 / Capacitor 离线资源完整性、外部 CDN 与测试残留体检）。
// 零第三方依赖，纯静态文件系统与 HTML/JS/CSS 引用分析，可独立复用于 Steam 与移动端发版门禁。

import fs from 'node:fs';
import path from 'node:path';

const FORBIDDEN_BUNDLE_PATTERNS = Object.freeze([
  { id: 'simplefilebrain-leftover', label: 'SimpleFileBrain 内部记忆大脑目录残留', matcher: /(^|\/)simplefilebrain(?:_[^/]+)?(\/|$)/i },
  { id: 'editor-leftover', label: 'FTEditor 新版开发态编辑器目录残留（editor/）', matcher: /(^|\/)editor(\/|$)/i },
  { id: 'ft-editor-leftover', label: 'FTEditor 开发态编辑器目录残留', matcher: /(^|\/)ft-editor(\/|$)/i },
  { id: 'editor-layouts-leftover', label: 'FTEditor 开发态布局预设目录残留（editor-layouts）', matcher: /(^|\/)editor-layouts(\/|$)/i },
  { id: 'ft-editor-dev-script-leftover', label: 'FTEditor 开发态脚本残留', matcher: /\.(?:ft-)?editor\.dev\.(?:js|mjs)$/i },
  { id: 'test-file-leftover', label: '测试文件残留', matcher: /\.test\.(?:mjs|js|cjs)$/i },
  { id: 'tmp-leftover', label: 'tmp 临时目录残留', matcher: /(^|\/)tmp\//i },
  { id: 'trash-leftover', label: '.trash 回收站残留', matcher: /(^|\/)\.trash\//i },
  { id: 'debug-vision-leftover', label: '.dsh-vision-toolkit 调试截图残留', matcher: /(^|\/)\.dsh-vision-toolkit\//i },
  { id: 'unitypackage-leftover', label: 'UnityPackage 商业源包残留', matcher: /\.unitypackage$/i },
  { id: 'mp4-slice-leftover', label: '切片视频 .mp4 残留', matcher: /\.mp4$/i },
]);

const FORBIDDEN_DIRECTORY_PATTERNS = Object.freeze([
  { id: 'editor-leftover', label: 'FTEditor 新版开发态编辑器目录残留（editor/）', matcher: /(^|\/)editor$/i },
  { id: 'ft-editor-leftover', label: 'FTEditor 开发态编辑器目录残留', matcher: /(^|\/)ft-editor$/i },
  { id: 'editor-layouts-leftover', label: 'FTEditor 开发态布局预设目录残留（editor-layouts）', matcher: /(^|\/)editor-layouts$/i },
]);

const PLUGIN_PATH_SEGMENT_PATTERN = /(?:^|\/)plugins(?:\/([^/]+))?(?:\/|$)/i;

const FORBIDDEN_DEV_ENTRY_REFERENCE_PATTERN = /\b(?:ftInspector|__ftEditor)\b/;
const DEV_ENTRY_REFERENCE_SCAN_EXTENSIONS = new Set(['.html', '.htm', '.js', '.mjs']);

const HTML_RESOURCE_ATTR_PATTERN = /(?:src|href)\s*=\s*["']([^"'#?]+)(?:[?#][^"']*)?["']/gi;
const EXTERNAL_URL_PATTERN = /^https?:\/\//i;
const IGNORED_URI_PREFIX_PATTERN = /^(?:data:|mailto:|tel:|javascript:|blob:|#)/i;

/**
 * 递归枚举发行产物目录中的所有文件（返回相对 POSIX 路径）。
 * @param {string} bundleRootDirectory - 产物根目录。
 * @returns {string[]} 相对路径数组。
 */
export function listBundleFiles(bundleRootDirectory) {
  const resolvedRoot = path.resolve(bundleRootDirectory);
  const files = [];

  function walk(currentDirectory) {
    let entries = [];
    try {
      entries = fs.readdirSync(currentDirectory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(currentDirectory, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        files.push(path.relative(resolvedRoot, fullPath).replace(/\\/g, '/'));
      }
    }
  }

  walk(resolvedRoot);
  files.sort();
  return files;
}

/**
 * 递归枚举发行产物目录中所有子目录（返回相对 POSIX 路径，用于拦截空 ft-editor/ 目录残留）。
 * @param {string} bundleRootDirectory - 产物根目录。
 * @returns {string[]} 相对目录路径数组。
 */
function listBundleDirectories(bundleRootDirectory) {
  const resolvedRoot = path.resolve(bundleRootDirectory);
  const directories = [];

  function walk(currentDirectory) {
    let entries = [];
    try {
      entries = fs.readdirSync(currentDirectory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(currentDirectory, entry.name);
      directories.push(path.relative(resolvedRoot, fullPath).replace(/\\/g, '/'));
      walk(fullPath);
    }
  }

  walk(resolvedRoot);
  directories.sort();
  return directories;
}

/**
 * 校验 HTML 页面引用的所有本地脚本、样式与资源文件是否均存在于离线包内（离线 200 校验），并拦截外部 CDN。
 * @param {string} bundleRootDirectory - 产物根目录。
 * @param {string} htmlRelativePath - HTML 相对路径。
 * @param {string} htmlContent - HTML 文本内容。
 * @returns {{
 *   checkedReferences: number,
 *   missingReferences: Array<{ html: string, reference: string }>,
 *   externalUrls: Array<{ html: string, url: string }>
 * }} 校验结果。
 */
export function auditHtmlOfflineReferences(bundleRootDirectory, htmlRelativePath, htmlContent) {
  const resolvedRoot = path.resolve(bundleRootDirectory);
  const htmlDirectory = path.dirname(path.join(resolvedRoot, htmlRelativePath));
  const missingReferences = [];
  const externalUrls = [];
  let checkedReferences = 0;

  HTML_RESOURCE_ATTR_PATTERN.lastIndex = 0;
  let match;
  while ((match = HTML_RESOURCE_ATTR_PATTERN.exec(String(htmlContent || ''))) !== null) {
    const rawReference = String(match[1] || '').trim();
    if (!rawReference || IGNORED_URI_PREFIX_PATTERN.test(rawReference)) continue;

    checkedReferences += 1;
    if (EXTERNAL_URL_PATTERN.test(rawReference)) {
      externalUrls.push({ html: htmlRelativePath, url: rawReference });
      continue;
    }

    const candidatePath = rawReference.startsWith('/')
      ? path.resolve(resolvedRoot, rawReference.replace(/^\/+/, ''))
      : path.resolve(htmlDirectory, rawReference);
    const withinBundle =
      candidatePath === resolvedRoot || candidatePath.startsWith(`${resolvedRoot}${path.sep}`);

    if (!withinBundle || !fs.existsSync(candidatePath)) {
      missingReferences.push({ html: htmlRelativePath, reference: rawReference });
    }
  }

  return { checkedReferences, missingReferences, externalUrls };
}

/**
 * 解析待体检的发行包目录：当传入跨端打包壳父目录（含 shell-build-report.json 且存在 dist-web/index.html）时，
 * 自动下钻到 dist-web/ 执行体检，避免误传父目录触发 missing-entrypoint。
 * @param {string} inputDirectory - 命令行或调用方传入的目录路径。
 * @returns {{
 *   requestedDirectory: string,
 *   bundleDirectory: string,
 *   autoDrilledDown: boolean,
 *   drillDownReason: string
 * }} 解析结果。
 */
export function resolveAuditedBundleDirectory(inputDirectory) {
  const requestedDirectory = path.resolve(inputDirectory);
  try {
    if (fs.existsSync(requestedDirectory) && fs.statSync(requestedDirectory).isDirectory()) {
      const rootIndexHtml = path.join(requestedDirectory, 'index.html');
      const shellReportPath = path.join(requestedDirectory, 'shell-build-report.json');
      const nestedDistWebDirectory = path.join(requestedDirectory, 'dist-web');
      const nestedIndexHtml = path.join(nestedDistWebDirectory, 'index.html');
      if (!fs.existsSync(rootIndexHtml) && fs.existsSync(shellReportPath) && fs.existsSync(nestedIndexHtml)) {
        return {
          requestedDirectory,
          bundleDirectory: nestedDistWebDirectory,
          autoDrilledDown: true,
          drillDownReason: '检测到跨端壳构建报告 shell-build-report.json 与 dist-web/index.html，已自动下钻校验 dist-web/',
        };
      }
    }
  } catch {
    // 忽略探测异常，回退按原目录处理
  }
  return {
    requestedDirectory,
    bundleDirectory: requestedDirectory,
    autoDrilledDown: false,
    drillDownReason: '',
  };
}

/**
 * 扫描并体检跨端发行包目录（dist-web / Tauri / Capacitor webDir）。
 * @param {object} options - 体检配置。
 * @param {string} options.bundleDirectory - 待体检的构建产物目录（支持传入含 shell-build-report.json 的跨端壳父目录自动下钻）。
 * @param {string} [options.targetPlatform] - 可选平台标签（web / tauri / capacitor）。
 * @returns {{
 *   requestedDirectory: string,
 *   bundleDirectory: string,
 *   autoDrilledDown: boolean,
 *   drillDownReason: string,
 *   targetPlatform: string,
 *   exists: boolean,
 *   passed: boolean,
 *   fileCount: number,
 *   totalBytes: number,
 *   checkedReferenceCount: number,
 *   issues: Array<{ severity: string, category: string, file: string, detail: string }>
 * }} 体检报告。
 */
export function auditReleaseBundle(options) {
  const resolved = resolveAuditedBundleDirectory(options.bundleDirectory);
  const { requestedDirectory, bundleDirectory, autoDrilledDown, drillDownReason } = resolved;
  const targetPlatform = String(options.targetPlatform || 'web');
  const issues = [];

  if (!fs.existsSync(bundleDirectory) || !fs.statSync(bundleDirectory).isDirectory()) {
    return {
      requestedDirectory,
      bundleDirectory,
      autoDrilledDown,
      drillDownReason,
      targetPlatform,
      exists: false,
      passed: false,
      fileCount: 0,
      totalBytes: 0,
      checkedReferenceCount: 0,
      issues: [
        {
          severity: 'ERROR',
          category: 'bundle-missing',
          file: bundleDirectory,
          detail: '目标发行包目录不存在',
        },
      ],
    };
  }

  const files = listBundleFiles(bundleDirectory);
  const directories = listBundleDirectories(bundleDirectory);
  let totalBytes = 0;
  let checkedReferenceCount = 0;

  // 解析已声明启用的可选插件名单（优先取调用方 allowedPlugins，其次读取 build-manifest.json 的 enabledPlugins）
  const allowedPlugins = new Set();
  if (Array.isArray(options.allowedPlugins)) {
    for (const pluginName of options.allowedPlugins) {
      const normalizedPlugin = String(pluginName || '').trim().toLowerCase();
      if (normalizedPlugin) allowedPlugins.add(normalizedPlugin);
    }
  } else {
    const buildManifestPath = path.join(bundleDirectory, 'build-manifest.json');
    if (fs.existsSync(buildManifestPath)) {
      try {
        const parsedManifest = JSON.parse(fs.readFileSync(buildManifestPath, 'utf8'));
        if (Array.isArray(parsedManifest?.enabledPlugins)) {
          for (const pluginName of parsedManifest.enabledPlugins) {
            const normalizedPlugin = String(pluginName || '').trim().toLowerCase();
            if (normalizedPlugin) allowedPlugins.add(normalizedPlugin);
          }
        }
      } catch {
        // 忽略损坏的 build-manifest.json，按未声明任何插件严格拦截
      }
    }
  }

  if (!files.includes('index.html')) {
    issues.push({
      severity: 'ERROR',
      category: 'missing-entrypoint',
      file: 'index.html',
      detail: '发行包根目录缺少入口文件 index.html',
    });
  }

  // 检查禁止目录残留（即便是空的 editor/、ft-editor/ 或未声明 Plugins/ 目录也必须报错阻断发版）
  for (const relativeDirectory of directories) {
    const hasNestedFile = files.some((filePath) =>
      filePath.toLowerCase().startsWith(`${relativeDirectory.toLowerCase()}/`)
    );
    for (const directoryRule of FORBIDDEN_DIRECTORY_PATTERNS) {
      if (directoryRule.matcher.test(relativeDirectory) && !hasNestedFile) {
        issues.push({
          severity: 'ERROR',
          category: directoryRule.id,
          file: `${relativeDirectory}/`,
          detail: `发行包中发现禁止目录残留（${directoryRule.label}）`,
        });
      }
    }
    if (!hasNestedFile) {
      const pluginDirMatch = PLUGIN_PATH_SEGMENT_PATTERN.exec(relativeDirectory);
      if (pluginDirMatch) {
        const pluginName = String(pluginDirMatch[1] || '').toLowerCase();
        if ((pluginName && !allowedPlugins.has(pluginName)) || (!pluginName && allowedPlugins.size === 0)) {
          issues.push({
            severity: 'ERROR',
            category: 'undeclared-plugin-leftover',
            file: `${relativeDirectory}/`,
            detail: `发行包中发现未声明启用的按需扩展插件空目录残留（${pluginName ? `Plugins/${pluginName}` : 'Plugins/'}）`,
          });
        }
      }
    }
  }

  for (const relativePath of files) {
    const absolutePath = path.join(bundleDirectory, relativePath);
    try {
      totalBytes += fs.statSync(absolutePath).size;
    } catch {
      // ignore
    }

    for (const rule of FORBIDDEN_BUNDLE_PATTERNS) {
      if (rule.matcher.test(relativePath)) {
        issues.push({
          severity: 'ERROR',
          category: rule.id,
          file: relativePath,
          detail: `发行包中发现禁止残留项（${rule.label}）`,
        });
      }
    }

    const pluginFileMatch = PLUGIN_PATH_SEGMENT_PATTERN.exec(relativePath);
    if (pluginFileMatch) {
      const pluginName = String(pluginFileMatch[1] || '').toLowerCase();
      if (!pluginName || !allowedPlugins.has(pluginName)) {
        issues.push({
          severity: 'ERROR',
          category: 'undeclared-plugin-leftover',
          file: relativePath,
          detail: `发行包中发现未声明启用的 FTEngine 插件文件残留（${pluginName ? `Plugins/${pluginName}` : 'Plugins/'}，违反按需 0 KB 隔离铁律）`,
        });
      }
    }

    const lowerExt = path.posix.extname(relativePath).toLowerCase();
    let textContent = null;
    if (DEV_ENTRY_REFERENCE_SCAN_EXTENSIONS.has(lowerExt)) {
      textContent = fs.readFileSync(absolutePath, 'utf8');
      const devEntryMatch = FORBIDDEN_DEV_ENTRY_REFERENCE_PATTERN.exec(textContent);
      if (devEntryMatch) {
        issues.push({
          severity: 'ERROR',
          category: 'ft-editor-dev-reference-leftover',
          file: relativePath,
          detail: `离线发行包包含开发态编辑器入口引用残留（${devEntryMatch[0]}）`,
        });
      }
    }

    if (lowerExt === '.html') {
      const htmlContent = textContent !== null ? textContent : fs.readFileSync(absolutePath, 'utf8');
      const refResult = auditHtmlOfflineReferences(bundleDirectory, relativePath, htmlContent);
      checkedReferenceCount += refResult.checkedReferences;
      for (const missing of refResult.missingReferences) {
        issues.push({
          severity: 'ERROR',
          category: 'broken-offline-reference',
          file: missing.html,
          detail: `离线包引用缺失（将导致 404）：${missing.reference}`,
        });
      }
      for (const external of refResult.externalUrls) {
        issues.push({
          severity: 'ERROR',
          category: 'external-cdn-in-bundle',
          file: external.html,
          detail: `离线发行包包含外部 CDN 链接：${external.url}`,
        });
      }
    }
  }

  const errorCount = issues.filter((item) => item.severity === 'ERROR').length;
  return {
    requestedDirectory,
    bundleDirectory,
    autoDrilledDown,
    drillDownReason,
    targetPlatform,
    exists: true,
    passed: errorCount === 0,
    fileCount: files.length,
    totalBytes,
    checkedReferenceCount,
    issues,
  };
}
