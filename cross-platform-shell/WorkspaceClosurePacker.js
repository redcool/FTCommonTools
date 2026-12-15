// WorkspaceClosurePacker.js — cross-platform-shell 纯核心子单元（零跨模块 import，零第三方依赖）。
// 职责：面向三层零拷贝架构，将开发态引用 @ft/engine/*、@ft/common/*（或 /@ft-engine/*、/@ft-common/*）
// 的游戏工程从工作区唯一真源精准按闭包打包至 dist-web/_ft_engine/ 与 dist-web/_ft_common/，
// 同时重写 dist-web/*.html 的 <script type="importmap"> 并严格守住 editor/ & static-dev-server 0 KB 剥离。

import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

export const BUNDLED_ENGINE_DIR_NAME = '_ft_engine';
export const BUNDLED_COMMON_DIR_NAME = '_ft_common';
export const RELEASE_BUNDLE_FLAG_SCRIPT = '<script>window.__FT_RELEASE_BUNDLE__ = true;</script>';

const IMPORT_SPECIFIER_PATTERN =
  /(?:^|[\r\n;])\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"\r\n]+)['"]|\bimport\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/g;
const RELATIVE_URL_ASSET_PATTERN =
  /\bnew\s+URL\s*\(\s*['"](\.[^'"]*\.(?:js|mjs|wgsl|json)(?:[?#][^'"]*)?)['"]\s*,\s*import\.meta\.url\s*\)/gi;
const IMPORT_MAP_BLOCK_PATTERN =
  /(<script\b[^>]*\btype\s*=\s*["']importmap["'][^>]*>)([\s\S]*?)(<\/script>)/i;
const HEAD_OPEN_PATTERN = /<head\b[^>]*>/i;

const WORKSPACE_PREFIX_DEFS = Object.freeze([
  { key: 'engine', bare: '@ft/engine', devMount: '/@ft-engine', bundledDir: BUNDLED_ENGINE_DIR_NAME },
  { key: 'common', bare: '@ft/common', devMount: '/@ft-common', bundledDir: BUNDLED_COMMON_DIR_NAME },
]);

function stripComments(sourceText) {
  return String(sourceText || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\r\n]*/g, '$1');
}

function normalizePosix(rawPath) {
  return String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * 识别说明符是否指向工作区零拷贝命名空间（@ft/engine/*、@ft/common/* 或 /@ft-engine/*、/@ft-common/*）。
 * @param {string} rawSpecifier - 原始 import 说明符。
 * @returns {{ key: 'engine' | 'common', subPath: string } | null} 命中结果。
 */
export function parseWorkspaceSpecifier(rawSpecifier) {
  const clean = String(rawSpecifier || '').trim().split(/[?#]/)[0];
  for (const def of WORKSPACE_PREFIX_DEFS) {
    if (clean === def.bare || clean === def.devMount) {
      return { key: def.key, subPath: 'index.js' };
    }
    if (clean.startsWith(`${def.bare}/`)) {
      return { key: def.key, subPath: clean.slice(def.bare.length + 1) };
    }
    if (clean.startsWith(`${def.devMount}/`)) {
      return { key: def.key, subPath: clean.slice(def.devMount.length + 1) };
    }
  }
  return null;
}

/**
 * 在源仓目录内解析精确文件路径（支持省略 .js/.mjs 与目录 /index.js）。
 * @param {string} repoRoot - 源仓绝对根目录。
 * @param {string} subPath - 相对路径。
 * @returns {string | null} 相对 POSIX 文件路径；不存在返回 null。
 */
function resolveSourceRelativeFile(repoRoot, subPath) {
  const cleanSub = normalizePosix(subPath);
  const absBase = path.resolve(repoRoot, cleanSub || 'index.js');
  if (absBase !== repoRoot && !absBase.startsWith(`${repoRoot}${path.sep}`)) {
    return null;
  }
  const candidates = [
    absBase,
    `${absBase}.js`,
    `${absBase}.mjs`,
    path.join(absBase, 'index.js'),
    path.join(absBase, 'index.mjs'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return normalizePosix(path.relative(repoRoot, candidate));
    }
  }
  return null;
}

function extractModuleSpecifiers(sourceText, isHtml) {
  const text = isHtml ? String(sourceText || '') : stripComments(sourceText);
  const specs = new Set();
  IMPORT_SPECIFIER_PATTERN.lastIndex = 0;
  let m;
  while ((m = IMPORT_SPECIFIER_PATTERN.exec(text)) !== null) {
    const raw = (m[1] || m[2] || '').trim();
    if (raw) specs.add(raw);
  }
  RELATIVE_URL_ASSET_PATTERN.lastIndex = 0;
  while ((m = RELATIVE_URL_ASSET_PATTERN.exec(text)) !== null) {
    const raw = (m[1] || '').trim();
    if (raw) specs.add(raw);
  }
  return Array.from(specs);
}

async function listTextFilesRecursive(rootDir) {
  const files = [];
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (['.js', '.mjs', '.html', '.htm'].includes(ext)) {
          files.push(full);
        }
      }
    }
  }
  await walk(rootDir);
  return files;
}

/**
 * 幂等向发行包 HTML <head> 注入发布态全局标记 window.__FT_RELEASE_BUNDLE__ = true，
 * 供游戏与引擎按需开发浮窗/动态加载器精确区分生产发行包与本地开发态。
 * @param {string} htmlText - HTML 内容。
 * @returns {string} 注入后的 HTML 文本。
 */
export function injectReleaseBundleFlag(htmlText) {
  const source = String(htmlText || '');
  if (/\b__FT_RELEASE_BUNDLE__\s*=\s*true\b/.test(source)) {
    return source;
  }
  const headMatch = HEAD_OPEN_PATTERN.exec(source);
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length;
    return `${source.slice(0, idx)}\n  ${RELEASE_BUNDLE_FLAG_SCRIPT}${source.slice(idx)}`;
  }
  return `${RELEASE_BUNDLE_FLAG_SCRIPT}\n${source}`;
}

/**
 * 改写离线发行包中 HTML 的 <script type="importmap"> 并幂等注入 window.__FT_RELEASE_BUNDLE__ = true：
 * 将开发态 /@ft-engine/、/@ft-common/ 映射以及 @ft/engine/、@ft/common/ 均改写为包内相对路径。
 * @param {string} htmlText - 原始 HTML 内容。
 * @param {{ hasEngine: boolean, hasCommon: boolean, relativePrefix: string, injectReleaseFlag?: boolean }} opts - 改写参数。
 * @returns {string} 改写后的 HTML 文本。
 */
export function rewriteBundledHtmlImportMap(htmlText, opts) {
  const prefix = opts.relativePrefix || './';
  const targetEngine = `${prefix}${BUNDLED_ENGINE_DIR_NAME}/`;
  const targetCommon = `${prefix}${BUNDLED_COMMON_DIR_NAME}/`;
  const shouldInjectFlag = opts.injectReleaseFlag !== false;
  const finalizeHtml = (text) => (shouldInjectFlag ? injectReleaseBundleFlag(text) : text);

  const applyRewrite = (importsObj) => {
    const next = { ...(importsObj || {}) };
    for (const [k, v] of Object.entries(next)) {
      if (typeof v !== 'string') continue;
      if (v.startsWith('/@ft-engine/')) {
        next[k] = `${targetEngine}${v.slice('/@ft-engine/'.length)}`;
      } else if (v === '/@ft-engine') {
        next[k] = `${targetEngine}index.js`;
      } else if (v.startsWith('/@ft-common/')) {
        next[k] = `${targetCommon}${v.slice('/@ft-common/'.length)}`;
      } else if (v === '/@ft-common') {
        next[k] = `${targetCommon}index.js`;
      }
    }
    if (opts.hasEngine) {
      next['@ft/engine/'] = targetEngine;
      if (opts.hasEngineRootIndex && !Object.prototype.hasOwnProperty.call(next, '@ft/engine')) {
        next['@ft/engine'] = `${targetEngine}index.js`;
      }
    }
    if (opts.hasCommon) {
      next['@ft/common/'] = targetCommon;
    }
    return next;
  };

  const match = IMPORT_MAP_BLOCK_PATTERN.exec(htmlText);
  if (match) {
    const [fullTag, openTag, rawJson, closeTag] = match;
    try {
      const parsed = JSON.parse(rawJson);
      const updated = { ...parsed, imports: applyRewrite(parsed.imports) };
      const rewritten = htmlText.replace(
        fullTag,
        () => `${openTag}\n${JSON.stringify(updated, null, 2)}\n${closeTag}`
      );
      return finalizeHtml(rewritten);
    } catch {
      return finalizeHtml(htmlText);
    }
  }

  if (!opts.hasEngine && !opts.hasCommon) {
    return finalizeHtml(htmlText);
  }
  const block = `<script type="importmap">\n${JSON.stringify({ imports: applyRewrite({}) }, null, 2)}\n</script>`;
  const headMatch = HEAD_OPEN_PATTERN.exec(htmlText);
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length;
    return finalizeHtml(`${htmlText.slice(0, idx)}\n  ${block}${htmlText.slice(idx)}`);
  }
  return finalizeHtml(`${block}\n${htmlText}`);
}

/**
 * 扫描 dist-web/ 中对工作区 @ft/engine/* 与 @ft/common/* 的零拷贝引用，从唯一真源按闭包单点打包进
 * dist-web/_ft_engine/ 与 dist-web/_ft_common/，严格执行 0 KB 开发态剥离并改写 HTML importmap。
 * @param {object} options
 * @param {string} options.outputDirectory - dist-web 目录。
 * @param {string} [options.engineRootDirectory] - FTEngine 真源目录。
 * @param {string} [options.commonToolsRootDirectory] - FTCommonTools 真源目录。
 * @param {(sourcePath: string) => boolean} options.includeFileFilter - 发行包安全过滤函数（0 KB 剥离）。
 * @returns {Promise<{ engineFiles: string[], commonFiles: string[], rewrittenHtmlFiles: string[] }>} 打包结果。
 */
export async function packZeroCopyWorkspaceClosure(options) {
  const outputDirectory = path.resolve(options.outputDirectory);
  const roots = {
    engine: options.engineRootDirectory ? path.resolve(options.engineRootDirectory) : '',
    common: options.commonToolsRootDirectory ? path.resolve(options.commonToolsRootDirectory) : '',
  };
  const includeFilter = typeof options.includeFileFilter === 'function' ? options.includeFileFilter : () => true;

  const initialFiles = await listTextFilesRecursive(outputDirectory);
  const queue = [];
  const visited = { engine: new Set(), common: new Set() };

  const enqueueWorkspaceRef = (ref, requesterDesc) => {
    const repoRoot = roots[ref.key];
    if (!repoRoot || !existsSync(repoRoot)) {
      throw new Error(`单点闭包打包失败：${requesterDesc} 引用了 @ft/${ref.key}/${ref.subPath}，但未找到真源目录 ${repoRoot}`);
    }
    const relFile = resolveSourceRelativeFile(repoRoot, ref.subPath);
    if (!relFile) {
      throw new Error(`单点闭包打包失败：${requesterDesc} 引用了不存在的真源模块 @ft/${ref.key}/${ref.subPath}`);
    }
    const absFile = path.join(repoRoot, relFile);
    if (!includeFilter(absFile)) {
      throw new Error(`单点闭包打包拦截：${requesterDesc} 非法引用了发行包禁止模块 @ft/${ref.key}/${relFile}（违反 0 KB 剥离红线）`);
    }
    if (!visited[ref.key].has(relFile)) {
      visited[ref.key].add(relFile);
      queue.push({ key: ref.key, relFile });
    }
  };

  for (const filePath of initialFiles) {
    const text = await readFile(filePath, 'utf8');
    const ext = path.extname(filePath).toLowerCase();
    const specs = extractModuleSpecifiers(text, ext === '.html' || ext === '.htm');
    const relLabel = normalizePosix(path.relative(outputDirectory, filePath));
    for (const spec of specs) {
      const parsed = parseWorkspaceSpecifier(spec);
      if (parsed) enqueueWorkspaceRef(parsed, relLabel);
    }
  }

  // BFS 递归追踪真源内部依赖（支持相对路径、Worker/WGSL URL 以及 @ft/engine -> @ft/common 跨包引用）
  while (queue.length > 0) {
    const current = queue.shift();
    const repoRoot = roots[current.key];
    const absPath = path.join(repoRoot, current.relFile);
    const ext = path.extname(current.relFile).toLowerCase();
    if (!['.js', '.mjs'].includes(ext)) continue;

    const text = await readFile(absPath, 'utf8');
    const specs = extractModuleSpecifiers(text, false);
    const currentDir = path.posix.dirname(current.relFile);
    for (const spec of specs) {
      const wsRef = parseWorkspaceSpecifier(spec);
      if (wsRef) {
        enqueueWorkspaceRef(wsRef, `@ft/${current.key}/${current.relFile}`);
        continue;
      }
      const cleanSpec = spec.split(/[?#]/)[0];
      if (cleanSpec.startsWith('./') || cleanSpec.startsWith('../')) {
        const joinedRel = path.posix.normalize(
          currentDir === '.' ? cleanSpec : `${currentDir}/${cleanSpec}`
        );
        if (joinedRel.startsWith('../')) continue;
        enqueueWorkspaceRef({ key: current.key, subPath: joinedRel }, `@ft/${current.key}/${current.relFile}`);
      }
    }
  }

  const engineFiles = Array.from(visited.engine).sort();
  const commonFiles = Array.from(visited.common).sort();
  for (const relFile of engineFiles) {
    const dst = path.join(outputDirectory, BUNDLED_ENGINE_DIR_NAME, relFile);
    await mkdir(path.dirname(dst), { recursive: true });
    await copyFile(path.join(roots.engine, relFile), dst);
  }
  for (const relFile of commonFiles) {
    const dst = path.join(outputDirectory, BUNDLED_COMMON_DIR_NAME, relFile);
    await mkdir(path.dirname(dst), { recursive: true });
    await copyFile(path.join(roots.common, relFile), dst);
  }

  // 改写所有 dist-web HTML 中的 importmap（包含开发态 /@ft-* 清理与相对路径重写）
  const rewrittenHtmlFiles = [];
  for (const filePath of initialFiles) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext !== '.html' && ext !== '.htm') continue;
    const rawHtml = await readFile(filePath, 'utf8');
    const relFromOut = normalizePosix(path.relative(outputDirectory, path.dirname(filePath)));
    const depth = relFromOut && relFromOut !== '.' ? relFromOut.split('/').length : 0;
    const relativePrefix = depth === 0 ? './' : '../'.repeat(depth);
    const nextHtml = rewriteBundledHtmlImportMap(rawHtml, {
      hasEngine: engineFiles.length > 0,
      hasEngineRootIndex: engineFiles.includes('index.js'),
      hasCommon: commonFiles.length > 0,
      relativePrefix,
    });
    if (nextHtml !== rawHtml) {
      await writeFile(filePath, nextHtml, 'utf8');
      rewrittenHtmlFiles.push(normalizePosix(path.relative(outputDirectory, filePath)));
    }
  }

  return {
    engineFiles,
    commonFiles,
    rewrittenHtmlFiles,
    engineFileCount: engineFiles.length,
    commonFileCount: commonFiles.length,
    rewrittenHtmlFileCount: rewrittenHtmlFiles.length,
  };
}
