// ImportMapBundleAuditor.js — ReleaseBundleAuditor 纯核心子单元（零跨模块 import，零第三方依赖）。
// 职责：审计离线发行包（dist-web/）中的 <script type="importmap"> 与全量 JS/MJS 裸说明符：
//   1. 严禁残留开发态工作区虚拟挂载路径（/@ft-engine/*、/@ft-common/*）；
//   2. 校验每条 importmap 映射指向的本地文件/目录在离线包内真实存在；
//   3. 校验全量运行期 JS/MJS 中不存在未由 importmap 覆盖的 @ft/* 裸说明符或指向缺失目标的引用。

import fs from 'node:fs';
import path from 'node:path';

const IMPORT_MAP_TAG_PATTERN =
  /<script\b[^>]*\btype\s*=\s*["']importmap["'][^>]*>([\s\S]*?)<\/script>/gi;
const MODULE_SPECIFIER_PATTERN =
  /\bimport\s+(?:type\s+)?[\w*{}\s,$]+\s+from\s*['"]([^'"\r\n]+)['"]|(?:^|[;\r\n>}]\s*)import\s*['"]([^'"\r\n]+)['"]|\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*['"]([^'"\r\n]+)['"]|\bimport\s*\(\s*['"]([^'"\r\n]+)['"](?:\s*,[\s\S]*?)?\)/g;
const DEV_WORKSPACE_MOUNT_PATTERN = /^\/@ft-(?:engine|common)(?:\/|$)/i;
const EXTERNAL_URL_PATTERN = /^https?:\/\//i;
const NON_BARE_PREFIX_PATTERN = /^(?:\.\.?\/|\/|https?:\/\/|data:|blob:|node:)/i;

function stripJsComments(sourceText) {
  const s = String(sourceText || '');
  let out = '';
  for (let i = 0; i < s.length; ) {
    const ch = s[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      out += s[i++];
      while (i < s.length) {
        const c = s[i++];
        out += c;
        if (c === '\\' && i < s.length) out += s[i++];
        else if (c === q) break;
      }
    } else if (ch === '/' && s[i + 1] === '/') {
      i += 2;
      while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i += 1;
    } else if (ch === '/' && s[i + 1] === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) {
        if (s[i] === '\n' || s[i] === '\r') out += s[i];
        i += 1;
      }
      i += 2;
    } else {
      out += s[i++];
    }
  }
  return out;
}

function resolveTargetInsideBundle(bundleRoot, htmlRelativePath, rawTarget) {
  const cleanTarget = String(rawTarget || '').trim().split(/[?#]/)[0];
  const htmlDir = path.dirname(path.join(bundleRoot, htmlRelativePath));
  const absPath = cleanTarget.startsWith('/')
    ? path.resolve(bundleRoot, cleanTarget.replace(/^\/+/, ''))
    : path.resolve(htmlDir, cleanTarget);
  const within = absPath === bundleRoot || absPath.startsWith(`${bundleRoot}${path.sep}`);
  return { absPath, within, cleanTarget };
}

/**
 * 解析离线包中所有 HTML 页面的 <script type="importmap"> 并构建统一映射表。
 * @param {string} bundleDirectory - dist-web 根目录。
 * @param {Array<{ relativePath: string, content: string }>} htmlEntries - HTML 条目列表。
 * @returns {{
 *   mergedImports: Map<string, { target: string, html: string }>,
 *   issues: Array<{ severity: 'ERROR', category: string, file: string, detail: string }>,
 *   checkedMappings: number
 * }} 审计与聚合结果。
 */
function parseAndAuditHtmlImportMaps(bundleDirectory, htmlEntries) {
  const resolvedRoot = path.resolve(bundleDirectory);
  const mergedImports = new Map();
  const issues = [];
  let checkedMappings = 0;

  for (const entry of htmlEntries) {
    IMPORT_MAP_TAG_PATTERN.lastIndex = 0;
    let match;
    while ((match = IMPORT_MAP_TAG_PATTERN.exec(String(entry.content || ''))) !== null) {
      let parsed;
      try {
        parsed = JSON.parse(match[1]);
      } catch (err) {
        issues.push({
          severity: 'ERROR',
          category: 'invalid-importmap-json',
          file: entry.relativePath,
          detail: `离线包 HTML 的 <script type="importmap"> JSON 解析失败：${err.message}`,
        });
        continue;
      }
      const importsObj = parsed && typeof parsed.imports === 'object' ? parsed.imports : {};
      for (const [specKey, rawTarget] of Object.entries(importsObj)) {
        if (typeof rawTarget !== 'string' || !rawTarget.trim()) continue;
        checkedMappings += 1;
        const target = rawTarget.trim();

        if (EXTERNAL_URL_PATTERN.test(target)) {
          issues.push({
            severity: 'ERROR',
            category: 'external-cdn-in-bundle',
            file: entry.relativePath,
            detail: `importmap 包含外部 CDN 地址（违反 100% 离线红线）：${specKey} -> ${target}`,
          });
          continue;
        }
        if (DEV_WORKSPACE_MOUNT_PATTERN.test(target)) {
          issues.push({
            severity: 'ERROR',
            category: 'workspace-dev-mount-leftover',
            file: entry.relativePath,
            detail: `离线包 importmap 仍指向仓外开发态虚拟挂载（将导致运行期 404）：${specKey} -> ${target}`,
          });
          continue;
        }

        const resolved = resolveTargetInsideBundle(resolvedRoot, entry.relativePath, target);
        if (!resolved.within || !fs.existsSync(resolved.absPath)) {
          issues.push({
            severity: 'ERROR',
            category: 'broken-importmap-target',
            file: entry.relativePath,
            detail: `离线包 importmap 目标缺失或越界：${specKey} -> ${target}`,
          });
          continue;
        }

        if (!mergedImports.has(specKey)) {
          mergedImports.set(specKey, { target, html: entry.relativePath });
        }
      }
    }
  }

  return { mergedImports, issues, checkedMappings };
}

function resolveBareSpecifierViaImportMap(bundleRoot, bareSpecifier, mergedImports) {
  const cleanSpec = bareSpecifier.split(/[?#]/)[0];
  if (mergedImports.has(cleanSpec)) {
    const entry = mergedImports.get(cleanSpec);
    const r = resolveTargetInsideBundle(bundleRoot, entry.html, entry.target);
    return { mapped: true, exists: r.within && fs.existsSync(r.absPath), resolvedTarget: entry.target };
  }

  // 按前缀最长匹配 importmap 尾斜杠目录规则（符合 WHATWG Import Maps 规范）
  let bestPrefix = '';
  for (const key of mergedImports.keys()) {
    if (key.endsWith('/') && cleanSpec.startsWith(key) && key.length > bestPrefix.length) {
      bestPrefix = key;
    }
  }
  if (!bestPrefix) {
    return { mapped: false, exists: false, resolvedTarget: '' };
  }
  const entry = mergedImports.get(bestPrefix);
  const tail = cleanSpec.slice(bestPrefix.length);
  const combinedTarget = `${entry.target.replace(/\/+$/, '')}/${tail}`;
  const r = resolveTargetInsideBundle(bundleRoot, entry.html, combinedTarget);
  const candidates = [r.absPath, `${r.absPath}.js`, `${r.absPath}.mjs`, path.join(r.absPath, 'index.js')];
  const exists = r.within && candidates.some((c) => fs.existsSync(c));
  return { mapped: true, exists, resolvedTarget: combinedTarget };
}

/**
 * 审计离线发行包内全部 HTML importmap 与 JS/MJS 裸说明符，确保：
 * 1) 0 仓外开发态 `/@ft-*` 挂载残留；
 * 2) 0 未解析 `@ft/*` 裸说明符或缺失目标文件；
 * 3) 所有 importmap 映射均指向包内真实存在的离线文件/目录。
 * @param {string} bundleDirectory - dist-web 根目录。
 * @param {Array<{ relativePath: string, content: string }>} htmlEntries - HTML 文件列表。
 * @param {Map<string, string>} scriptContentsByPath - 相对路径 -> JS/MJS 源码映射。
 * @returns {{
 *   checkedMappings: number,
 *   checkedBareSpecifiers: number,
 *   issues: Array<{ severity: 'ERROR', category: string, file: string, detail: string }>
 * }} 审计结果。
 */
export function auditImportMapAndBareSpecifiers(bundleDirectory, htmlEntries, scriptContentsByPath) {
  const resolvedRoot = path.resolve(bundleDirectory);
  const { mergedImports, issues, checkedMappings } = parseAndAuditHtmlImportMaps(
    resolvedRoot,
    Array.isArray(htmlEntries) ? htmlEntries : []
  );

  let checkedBareSpecifiers = 0;
  for (const [scriptRelPath, rawSource] of scriptContentsByPath.entries()) {
    const stripped = stripJsComments(rawSource);
    MODULE_SPECIFIER_PATTERN.lastIndex = 0;
    let match;
    while ((match = MODULE_SPECIFIER_PATTERN.exec(stripped)) !== null) {
      const specifier = String(match[1] || match[2] || match[3] || match[4] || '').trim();
      if (!specifier) continue;

      if (DEV_WORKSPACE_MOUNT_PATTERN.test(specifier)) {
        checkedBareSpecifiers += 1;
        issues.push({
          severity: 'ERROR',
          category: 'workspace-dev-mount-leftover',
          file: scriptRelPath,
          detail: `离线包脚本直接引用了开发态虚拟挂载路径（将致离线 404）：${specifier}`,
        });
        continue;
      }

      if (NON_BARE_PREFIX_PATTERN.test(specifier)) continue;

      // 检查所有 @ft/* 裸说明符（以及已在 importmap 存在时检查其他裸包）
      if (specifier.startsWith('@ft/') || mergedImports.size > 0) {
        checkedBareSpecifiers += 1;
        const result = resolveBareSpecifierViaImportMap(resolvedRoot, specifier, mergedImports);
        if (!result.mapped) {
          issues.push({
            severity: 'ERROR',
            category: 'unresolved-bare-specifier',
            file: scriptRelPath,
            detail: `离线包脚本包含未在 importmap 中声明的裸说明符：${specifier}`,
          });
        } else if (!result.exists) {
          issues.push({
            severity: 'ERROR',
            category: 'broken-importmap-target',
            file: scriptRelPath,
            detail: `离线包脚本通过 importmap 映射到的目标文件不存在：${specifier} -> ${result.resolvedTarget}`,
          });
        }
      }
    }
  }

  return { checkedMappings, checkedBareSpecifiers, issues };
}
