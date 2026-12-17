// ReleaseDevAndDocsAuditor.js — ReleaseBundleAuditor 纯核心子单元（<= 220L，零跨模块 import，零第三方依赖）。
// 职责（决策 #73 条款 #7）：
//   1. 审计发行包中 docs/ 目录（含空目录）与 *.md 文档严格 0 B 物理剥离；
//   2. 审计非 *.editor.dev.js 命名的调试面板/性能浮窗残留（如 UnityStatsProfilerPanel）；
//   3. 审计开发态入口引用残留及未受 window.__FT_RELEASE_BUNDLE__ 守卫的动态 import()；
//   4. 维持 ReleaseBundleAuditor.js < 560L，严守 SPEC-ENG-KISS-001 600L 红线。

const DOCS_DIRECTORY_PATTERN = /(^|\/)docs(\/|$)/i;
const MARKDOWN_FILE_PATTERN = /\.md$/i;
const FORBIDDEN_DEBUG_PANEL_FILE_PATTERN =
  /(?:^|\/)(?:unitystatsprofilerpanel|debug(?:overlay|panel)|devtools(?:overlay|panel)|perfpanel|statsoverlay)\.(?:js|mjs|cjs|ts)$/i;
const FORBIDDEN_DEBUG_PANEL_SYMBOL_PATTERN =
  /\b(?:UnityStatsProfilerPanel|mountFtDevToolsDefault)\b/g;

const FORBIDDEN_DEV_ENTRY_REFERENCE_PATTERN =
  /\b(?:ftInspector|__ftEditor|AiDebugGizmosOverlay|startEditor\.bat)\b|(?:^|['"`/\\])_debug_ai(?:\/|['"`])|(?:^|['"`])[^'"`\r\n]*(?:^|[/\\])(?:ft-)?editor\/[^'"`\r\n]*|(?:^|['"`/\\])static-dev-server(?:\/|['"`])/gi;
const ALLOWED_DEV_LOADER_SPECIFIER_PATTERN = /\.(?:ft-)?editor\.dev\.(?:js|mjs)(?:[?#][^'"`\s]*)?['"`]?$/i;
const ALLOWED_AI_DEBUG_CONTRACT_PATH_PATTERN = /(?:^|\/)core\/aidebugsnapshotcontract\.js$/i;
const DYNAMIC_IMPORT_DEV_TARGET_PATTERN =
  /\bimport\s*\(\s*['"`]([^'"`\r\n]*(?:(?:^|\/)(?:ft-)?editor\/|\.(?:ft-)?editor\.dev\.|_debug_ai|static-dev-server|mountFtDevToolsDefault|UnityStatsProfilerPanel)[^'"`\r\n]*)['"`]\s*\)/gi;
const RELEASE_BUNDLE_GUARD_PATTERN = /\b(?:window|globalThis|self)\.__FT_RELEASE_BUNDLE__\b|\b__FT_RELEASE_BUNDLE__\b/;
const CONDITIONAL_GUARD_PATTERN = /\bif\s*\(/;

function stripJsComments(sourceText) {
  return String(sourceText || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\r\n]*/g, '$1');
}

function hasGuardBeforeIndex(strippedSource, matchIndex, requireReleaseFlag) {
  const windowStart = Math.max(0, matchIndex - 420);
  const prefix = strippedSource.slice(windowStart, matchIndex);
  if (RELEASE_BUNDLE_GUARD_PATTERN.test(prefix)) {
    return true;
  }
  if (!requireReleaseFlag && CONDITIONAL_GUARD_PATTERN.test(prefix)) {
    const suffix = strippedSource.slice(matchIndex, Math.min(strippedSource.length, matchIndex + 160));
    if (/\.catch\s*\(/.test(suffix)) {
      return true;
    }
  }
  return false;
}

/**
 * 审计单份脚本文本中的开发态入口引用、非 *.editor.dev.js 调试面板符号与未守卫动态 import()。
 * @param {string} relativePath - 产物内 POSIX 相对路径。
 * @param {string} content - 文件文本内容。
 * @param {boolean} isHtml - 是否 HTML 文件。
 * @returns {Array<{ severity: 'ERROR', category: string, file: string, detail: string }>} 违规列表。
 */
export function auditDevReferencesAndDynamicImports(relativePath, content, isHtml) {
  const issues = [];
  if (ALLOWED_AI_DEBUG_CONTRACT_PATH_PATTERN.test(relativePath)) {
    return issues;
  }

  const stripped = isHtml ? String(content || '') : stripJsComments(content);

  // 1. 审计动态 import() 目标为开发态编辑器/调试模块时必须显式受 __FT_RELEASE_BUNDLE__ 守卫
  const guardedEditorDynamicSpans = [];
  if (!isHtml) {
    DYNAMIC_IMPORT_DEV_TARGET_PATTERN.lastIndex = 0;
    let dynMatch;
    while ((dynMatch = DYNAMIC_IMPORT_DEV_TARGET_PATTERN.exec(stripped)) !== null) {
      const targetSpec = dynMatch[1];
      const isSanctionedDevLoader = ALLOWED_DEV_LOADER_SPECIFIER_PATTERN.test(targetSpec);
      const isGuarded = hasGuardBeforeIndex(stripped, dynMatch.index, !isSanctionedDevLoader);
      if (isGuarded) {
        guardedEditorDynamicSpans.push({
          start: dynMatch.index,
          end: dynMatch.index + dynMatch[0].length,
        });
      } else {
        issues.push({
          severity: 'ERROR',
          category: 'unguarded-dev-dynamic-import',
          file: relativePath,
          detail: `离线发行包存在未受 window.__FT_RELEASE_BUNDLE__ 守卫的开发态动态 import(${targetSpec})，将导致生产包 404 或开发态泄漏`,
        });
      }
    }
  }

  const isInsideGuardedDynamicSpan = (idx) =>
    guardedEditorDynamicSpans.some((span) => idx >= span.start && idx <= span.end);

  // 2. 审计非 *.editor.dev.js 调试面板/默认开发浮窗符号泄漏
  FORBIDDEN_DEBUG_PANEL_SYMBOL_PATTERN.lastIndex = 0;
  let panelMatch;
  while ((panelMatch = FORBIDDEN_DEBUG_PANEL_SYMBOL_PATTERN.exec(stripped)) !== null) {
    if (isInsideGuardedDynamicSpan(panelMatch.index)) continue;
    if (hasGuardBeforeIndex(stripped, panelMatch.index, true)) continue;
    issues.push({
      severity: 'ERROR',
      category: 'debug-panel-reference-leftover',
      file: relativePath,
      detail: `离线发行包包含未受 __FT_RELEASE_BUNDLE__ 守卫的调试面板/性能浮窗引用残留（${panelMatch[0]}）`,
    });
    break;
  }

  // 3. 审计静态开发态编辑器 / AI Gizmos / static-dev-server 引用残留
  FORBIDDEN_DEV_ENTRY_REFERENCE_PATTERN.lastIndex = 0;
  let devEntryMatch;
  while ((devEntryMatch = FORBIDDEN_DEV_ENTRY_REFERENCE_PATTERN.exec(stripped)) !== null) {
    if (isInsideGuardedDynamicSpan(devEntryMatch.index)) continue;
    const matchedToken = devEntryMatch[0];
    if (ALLOWED_DEV_LOADER_SPECIFIER_PATTERN.test(matchedToken)) continue;
    const isStaticDevServer = /static-dev-server/i.test(matchedToken);
    const isAiGizmo = !isStaticDevServer && /AiDebugGizmosOverlay|_debug_ai|editor\/AiDebug/i.test(matchedToken);
    const isEditorSubpath = !isStaticDevServer && !isAiGizmo && /(?:ft-)?editor\//i.test(matchedToken);
    issues.push({
      severity: 'ERROR',
      category: isStaticDevServer
        ? 'static-dev-server-reference-leftover'
        : isAiGizmo
          ? 'ai-debug-gizmos-reference-leftover'
          : 'ft-editor-dev-reference-leftover',
      file: relativePath,
      detail: isStaticDevServer
        ? `离线发行包包含 Node 开发服务器模块引用残留（${matchedToken}，违反 0 KB 剥离红线）`
        : isAiGizmo
          ? `离线发行包包含 AI Debug Gizmos 开发态引用残留（${matchedToken}，违反 0 KB 剥离红线）`
          : isEditorSubpath
            ? `离线发行包包含开发态编辑器子路径引用残留（${matchedToken}，发包 0 KB 剥离将致 404；开发加载器须命名为 *.editor.dev.js 或 *.ft-editor.dev.js）`
            : `离线发行包包含开发态编辑器入口引用残留（${matchedToken}）`,
    });
    break;
  }

  return issues;
}

/**
 * 审计发行包中的 docs/、*.md 与非 *.editor.dev.js 调试面板文件是否严格 0 B 物理剥离。
 * @param {{
 *   files: string[],
 *   directories: string[],
 *   textEntries: Array<{ relativePath: string, content: string, isHtml: boolean }>
 * }} payload - 待审文件与文本集合。
 * @returns {{ checkedDocsAndDevCount: number, issues: Array<{ severity: 'ERROR', category: string, file: string, detail: string }> }} 审计结果。
 */
export function auditReleaseDocsAndDevPanels({ files = [], directories = [], textEntries = [] }) {
  const issues = [];
  let checkedDocsAndDevCount = 0;

  for (const relativeDirectory of directories) {
    checkedDocsAndDevCount += 1;
    const hasNestedFile = files.some((filePath) =>
      filePath.toLowerCase().startsWith(`${relativeDirectory.toLowerCase()}/`)
    );
    if (!hasNestedFile && DOCS_DIRECTORY_PATTERN.test(relativeDirectory)) {
      issues.push({
        severity: 'ERROR',
        category: 'docs-leftover',
        file: `${relativeDirectory}/`,
        detail: '发行包中发现禁止文档空目录残留（docs/ 必须严格 0 B 物理剥离）',
      });
    }
  }

  for (const relativePath of files) {
    checkedDocsAndDevCount += 1;
    if (DOCS_DIRECTORY_PATTERN.test(relativePath)) {
      issues.push({
        severity: 'ERROR',
        category: 'docs-leftover',
        file: relativePath,
        detail: '发行包中发现 docs/ 文档目录文件残留（违反 0 B 物理剥离红线）',
      });
    } else if (MARKDOWN_FILE_PATTERN.test(relativePath)) {
      issues.push({
        severity: 'ERROR',
        category: 'markdown-doc-leftover',
        file: relativePath,
        detail: '发行包中发现 Markdown 文档残留（*.md 必须严格 0 B 物理剥离）',
      });
    }

    if (FORBIDDEN_DEBUG_PANEL_FILE_PATTERN.test(relativePath)) {
      issues.push({
        severity: 'ERROR',
        category: 'debug-panel-file-leftover',
        file: relativePath,
        detail: '发行包中发现非 *.editor.dev.js 命名的调试面板/性能浮窗脚本残留（必须 0 B 物理剥离）',
      });
    }
  }

  for (const entry of textEntries) {
    checkedDocsAndDevCount += 1;
    issues.push(...auditDevReferencesAndDynamicImports(entry.relativePath, entry.content, entry.isHtml));
  }

  return { checkedDocsAndDevCount, issues };
}
