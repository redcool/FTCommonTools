// VirtualMountAndImportMap.js — StaticDevServer 纯核心子单元：多根目录安全虚拟挂载与开发态无损 ImportMap 注入。
// 严守零第三方依赖与 SPEC-ENG-KISS-001，专司路径穿越 403 守门与 HTML importmap 无损合并。

import path from 'node:path';

export const DEFAULT_VIRTUAL_MOUNT_IMPORT_MAP = Object.freeze({
  '/@ft-engine': '@ft/engine/',
  '/@ft-common': '@ft/common/',
});

const IMPORT_MAP_SCRIPT_PATTERN =
  /(<script\b[^>]*\btype\s*=\s*["']importmap["'][^>]*>)([\s\S]*?)(<\/script>)/i;
const HEAD_OPEN_TAG_PATTERN = /<head\b[^>]*>/i;
const FIRST_SCRIPT_TAG_PATTERN = /<script\b/i;

/**
 * 归一化虚拟挂载配置表（按前缀长度降序排列，防止短前缀抢占长前缀）。
 * @param {Record<string, string> | undefined | null} rawMounts - 形如 { '/@ft-engine': '../FTEngine' }。
 * @param {string} baseDirectory - 用于解析相对路径的基准目录（通常为 rootDirectory）。
 * @returns {Array<{ prefix: string, rootDirectory: string }>} 归一化挂载数组。
 */
export function normalizeVirtualMounts(rawMounts, baseDirectory) {
  if (!rawMounts || typeof rawMounts !== 'object') return [];
  const entries = [];
  const seen = new Set();
  for (const [rawPrefix, rawTargetDir] of Object.entries(rawMounts)) {
    if (!rawTargetDir) continue;
    const cleaned = `/${String(rawPrefix || '').trim().replace(/^\/+|\/+$/g, '')}`;
    if (cleaned === '/' || cleaned.includes('..') || cleaned.includes('\\')) {
      throw new Error(`非法的虚拟挂载前缀（严禁为根 "/" 或包含路径穿越）：${rawPrefix}`);
    }
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    const resolvedRoot = path.isAbsolute(String(rawTargetDir))
      ? path.resolve(String(rawTargetDir))
      : path.resolve(baseDirectory, String(rawTargetDir));
    entries.push({ prefix: cleaned, rootDirectory: resolvedRoot });
  }
  entries.sort((a, b) => b.prefix.length - a.prefix.length);
  return entries;
}

/**
 * 将请求路径匹配到虚拟挂载目录并做严格路径穿越 403 守门。
 * @param {string} decodedPathname - 已 URI 解码的请求 pathname（如 '/@ft-common/physics-core/index.js'）。
 * @param {Array<{ prefix: string, rootDirectory: string }>} normalizedMounts - 归一化挂载数组。
 * @returns {{ matched: false } | { matched: true, forbidden: boolean, resolvedPath: string, mountPrefix: string }} 解析结果。
 */
export function resolveVirtualMountFilePath(decodedPathname, normalizedMounts) {
  if (!Array.isArray(normalizedMounts) || normalizedMounts.length === 0) {
    return { matched: false };
  }
  const cleanPath = String(decodedPathname || '');
  for (const mount of normalizedMounts) {
    const isExact = cleanPath === mount.prefix;
    const isSubpath = cleanPath.startsWith(`${mount.prefix}/`);
    if (!isExact && !isSubpath) continue;

    const relativePart = isExact ? '' : cleanPath.slice(mount.prefix.length + 1);
    const resolvedPath = path.resolve(mount.rootDirectory, relativePart);
    const withinMount =
      resolvedPath === mount.rootDirectory ||
      resolvedPath.startsWith(`${mount.rootDirectory}${path.sep}`);

    if (!withinMount) {
      return { matched: true, forbidden: true, resolvedPath, mountPrefix: mount.prefix };
    }
    return { matched: true, forbidden: false, resolvedPath, mountPrefix: mount.prefix };
  }
  return { matched: false };
}

/**
 * 根据 virtualMounts 与 injectImportMap 配置计算应注入的 importmap imports 键值表。
 * @param {boolean | Record<string, string> | undefined} injectOption - injectImportMap 配置。
 * @param {Array<{ prefix: string, rootDirectory: string }>} normalizedMounts - 已归一化虚拟挂载列表。
 * @returns {Record<string, string> | null} 需注入的 imports 映射；未启用返回 null。
 */
export function buildInjectedImportMapEntries(injectOption, normalizedMounts) {
  if (!injectOption) return null;
  const imports = {};
  for (const mount of normalizedMounts || []) {
    const barePrefix = DEFAULT_VIRTUAL_MOUNT_IMPORT_MAP[mount.prefix];
    if (barePrefix) {
      imports[barePrefix] = `${mount.prefix}/`;
    }
  }
  if (typeof injectOption === 'object' && !Array.isArray(injectOption)) {
    const explicitSource =
      injectOption.imports && typeof injectOption.imports === 'object'
        ? injectOption.imports
        : injectOption;
    for (const [key, value] of Object.entries(explicitSource)) {
      if (typeof key === 'string' && typeof value === 'string' && key.trim() && value.trim()) {
        imports[key.trim()] = value.trim();
      }
    }
  }
  return Object.keys(imports).length > 0 ? imports : null;
}

/**
 * 无损向 HTML 注入或合并 <script type="importmap">：
 * - 无 importmap：在 <head> 首部注入完整脚本块；
 * - 已有 importmap：仅补充缺失条目，绝不覆盖页面既有的 three / three/addons/ 等显式映射。
 * @param {string} htmlText - 原始 HTML 文本。
 * @param {Record<string, string> | null} extraImports - 待补充的 imports 映射。
 * @returns {string} 处理后的 HTML 文本。
 */
export function injectOrMergeImportMapIntoHtml(htmlText, extraImports) {
  const source = String(htmlText || '');
  if (!extraImports || typeof extraImports !== 'object' || Object.keys(extraImports).length === 0) {
    return source;
  }

  const existingMatch = IMPORT_MAP_SCRIPT_PATTERN.exec(source);
  if (existingMatch) {
    const [fullTag, openTag, rawJson, closeTag] = existingMatch;
    try {
      const parsed = JSON.parse(rawJson);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return source;
      }
      const mergedImports = { ...(parsed.imports && typeof parsed.imports === 'object' ? parsed.imports : {}) };
      let changed = false;
      for (const [specifierKey, targetUrl] of Object.entries(extraImports)) {
        if (!Object.prototype.hasOwnProperty.call(mergedImports, specifierKey)) {
          mergedImports[specifierKey] = targetUrl;
          changed = true;
        }
      }
      if (!changed) return source;
      const updatedMap = { ...parsed, imports: mergedImports };
      const replacement = `${openTag}\n${JSON.stringify(updatedMap, null, 2)}\n${closeTag}`;
      return source.replace(fullTag, () => replacement);
    } catch {
      // 页面已有损坏 JSON 时保持原样透传，不破坏页面
      return source;
    }
  }

  const scriptBlock = `<script type="importmap">\n${JSON.stringify({ imports: extraImports }, null, 2)}\n</script>`;
  const headMatch = HEAD_OPEN_TAG_PATTERN.exec(source);
  if (headMatch) {
    const insertAt = headMatch.index + headMatch[0].length;
    return `${source.slice(0, insertAt)}\n  ${scriptBlock}${source.slice(insertAt)}`;
  }
  const firstScriptMatch = FIRST_SCRIPT_TAG_PATTERN.exec(source);
  if (firstScriptMatch) {
    return `${source.slice(0, firstScriptMatch.index)}${scriptBlock}\n${source.slice(firstScriptMatch.index)}`;
  }
  return `${scriptBlock}\n${source}`;
}
