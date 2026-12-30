// WorkspaceClosurePacker.js — cross-platform-shell 纯核心子单元（<=360L，零跨模块 import，零第三方依赖）。
// 职责：将 @ft/engine/*、@ft/common/*（或 /@ft-engine/*、/@ft-common/*）及静态 ESM JSON 导入（with/assert { type: 'json' }）
// 按闭包打包至 dist-web/_ft_engine/ 与 dist-web/_ft_common/，重写 HTML importmap；
// Release 态严格 0 B 剥离 editor/、build-deploy/、remote-debugger/；developmentBuild 态仅按需注入轻量配置与 FtRemoteDebugClient.js。

import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

export const BUNDLED_ENGINE_DIR_NAME = '_ft_engine';
export const BUNDLED_COMMON_DIR_NAME = '_ft_common';
export const RELEASE_BUNDLE_FLAG_SCRIPT = '<script>window.__FT_RELEASE_BUNDLE__ = true;</script>';
export const REMOTE_DEBUG_CLIENT_REL_PATH = 'remote-debugger/FtRemoteDebugClient.js';

const JS_SPECIFIER_PATTERNS = Object.freeze([
  /\bimport\s+(?:type\s+)?[\w*{}\s,$]+\s+from\s*['"]([^'"\r\n]+)['"](?:\s*(?:with|assert)\s*\{[^}]*\})?/g,
  /(?:^|[;\r\n>}]\s*)import\s*['"]([^'"\r\n]+)['"](?:\s*(?:with|assert)\s*\{[^}]*\})?/g,
  /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*['"]([^'"\r\n]+)['"](?:\s*(?:with|assert)\s*\{[^}]*\})?/g,
  /\bimport\s*\(\s*['"]([^'"\r\n]+)['"](?:\s*,[\s\S]*?)?\)/g,
  /\bnew\s+URL\s*\(\s*['"](\.[^'"]*\.(?:js|mjs|wgsl|json)(?:[?#][^'"]*)?)['"]\s*,\s*import\.meta\.url\s*\)/gi,
]);
const HTML_SCRIPT_SRC_PATTERN = /<script\b[^>]*\bsrc\s*=\s*["']([^"'#?\r\n]+)(?:[?#][^"']*)?["'][^>]*>/gi;
const HTML_INLINE_SCRIPT_PATTERN = /<script\b(?![^>]*\btype\s*=\s*["']importmap["'])[^>]*>([\s\S]*?)<\/script>/gi;
const IMPORT_MAP_BLOCK_PATTERN = /(<script\b[^>]*\btype\s*=\s*["']importmap["'][^>]*>)([\s\S]*?)(<\/script>)/i;
const HEAD_OPEN_PATTERN = /<head\b[^>]*>/i;

const WORKSPACE_PREFIX_DEFS = Object.freeze([
  { key: 'engine', bare: '@ft/engine', devMount: '/@ft-engine', bundledDir: BUNDLED_ENGINE_DIR_NAME },
  { key: 'common', bare: '@ft/common', devMount: '/@ft-common', bundledDir: BUNDLED_COMMON_DIR_NAME },
]);

const FALLBACK_DEV_PROBE_SOURCE = `// Auto-generated lightweight device probe stub for developmentBuild
export function attachFtRemoteDebugClient(config = {}) {
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  const params = typeof location !== 'undefined' && location.search ? new URLSearchParams(location.search) : null;
  const hostUrl = (params && params.get('ftDebugHost')) || config.hostUrl || '';
  const token = (params && params.get('ftDebugToken')) || config.token || '';
  const state = { connected: false, hostUrl, token, ws: null, dispose() { if (this.ws) { this.ws.close(); this.ws = null; } this.connected = false; } };
  if (hostUrl && typeof WebSocket === 'function') {
    const ws = new WebSocket(token ? hostUrl + (hostUrl.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token) : hostUrl);
    state.ws = ws;
    ws.addEventListener('open', () => { state.connected = true; ws.send(JSON.stringify({ type: 'hello', deviceId: config.deviceId || 'dev_probe', sessionToken: token, ts: Date.now(), payload: { ua: g.navigator?.userAgent || 'node', url: g.location?.href || '' } })); });
  }
  g.__FT_REMOTE_DEBUG_CLIENT__ = state;
  return state;
}
`;

/** 单趟词法剥离 JS 行注释与块注释，彻底免疫行注释内含 `/*.json` 误吞后续 import 语句的缺陷。 */
export function stripJsCommentsLexical(sourceText) {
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
    } else out += s[i++];
  }
  return out;
}

const normalizePosix = (rawPath) => String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');

export function parseWorkspaceSpecifier(rawSpecifier) {
  const clean = String(rawSpecifier || '').trim().split(/[?#]/)[0];
  for (const def of WORKSPACE_PREFIX_DEFS) {
    if (clean === def.bare || clean === def.devMount) return { key: def.key, subPath: 'index.js' };
    if (clean.startsWith(`${def.bare}/`)) return { key: def.key, subPath: clean.slice(def.bare.length + 1) };
    if (clean.startsWith(`${def.devMount}/`)) return { key: def.key, subPath: clean.slice(def.devMount.length + 1) };
  }
  return null;
}

function resolveSourceRelativeFile(repoRoot, subPath) {
  const absBase = path.resolve(repoRoot, normalizePosix(subPath) || 'index.js');
  if (absBase !== repoRoot && !absBase.startsWith(`${repoRoot}${path.sep}`)) return null;
  for (const c of [absBase, `${absBase}.js`, `${absBase}.mjs`, path.join(absBase, 'index.js'), path.join(absBase, 'index.mjs')]) {
    if (existsSync(c) && statSync(c).isFile()) return normalizePosix(path.relative(repoRoot, c));
  }
  return null;
}

function collectJsSpecifiersInto(cleanJs, specs) {
  for (const pattern of JS_SPECIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let m;
    while ((m = pattern.exec(cleanJs)) !== null) {
      if (m[1] && m[1].trim()) specs.add(m[1].trim());
    }
  }
}

export function extractModuleSpecifiers(sourceText, isHtml = false) {
  const specs = new Set();
  const rawText = String(sourceText || '');
  if (!isHtml) {
    collectJsSpecifiersInto(stripJsCommentsLexical(rawText), specs);
    return Array.from(specs);
  }
  let m;
  HTML_SCRIPT_SRC_PATTERN.lastIndex = 0;
  while ((m = HTML_SCRIPT_SRC_PATTERN.exec(rawText)) !== null) {
    if (m[1]) specs.add(m[1].trim());
  }
  let matchedInline = false;
  HTML_INLINE_SCRIPT_PATTERN.lastIndex = 0;
  while ((m = HTML_INLINE_SCRIPT_PATTERN.exec(rawText)) !== null) {
    matchedInline = true;
    collectJsSpecifiersInto(stripJsCommentsLexical(m[1] || ''), specs);
  }
  if (!matchedInline) collectJsSpecifiersInto(stripJsCommentsLexical(rawText), specs);
  return Array.from(specs);
}

async function listTextFilesRecursive(rootDir) {
  const files = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && ['.js', '.mjs', '.html', '.htm'].includes(path.extname(entry.name).toLowerCase())) files.push(full);
    }
  }
  await walk(rootDir);
  return files;
}

function insertIntoHead(htmlText, snippet) {
  const source = String(htmlText || '');
  const headMatch = HEAD_OPEN_PATTERN.exec(source);
  if (!headMatch) return `${snippet}\n${source}`;
  const idx = headMatch.index + headMatch[0].length;
  return `${source.slice(0, idx)}\n  ${snippet}${source.slice(idx)}`;
}

export function injectReleaseBundleFlag(htmlText) {
  const source = String(htmlText || '');
  return /\b__FT_RELEASE_BUNDLE__\s*=\s*true\b/.test(source) ? source : insertIntoHead(source, RELEASE_BUNDLE_FLAG_SCRIPT);
}

export function injectDevelopmentBuildProbe(htmlText, opts = {}) {
  const source = String(htmlText || '');
  if (/\b__FT_DEV_BUILD_CONFIG__\b/.test(source)) return source;
  const prefix = opts.relativePrefix || './';
  const rd = opts.remoteDebugConfig && typeof opts.remoteDebugConfig === 'object' ? opts.remoteDebugConfig : {};
  const payload = {
    developmentBuild: true,
    remoteDebug: {
      enabled: rd.enabled !== false,
      hostUrl: String(rd.hostUrl || ''),
      token: String(rd.token || ''),
      autoconnect: rd.autoconnect !== false,
    },
  };
  const scripts = [`<script>window.__FT_DEV_BUILD_CONFIG__ = ${JSON.stringify(payload).replace(/</g, '\\u003c')};</script>`];
  if (payload.remoteDebug.enabled && opts.includeProbeScript !== false) {
    const probeUrl = `${prefix}${BUNDLED_ENGINE_DIR_NAME}/${REMOTE_DEBUG_CLIENT_REL_PATH}`;
    scripts.push(
      `<script type="module">import { attachFtRemoteDebugClient } from '${probeUrl}'; if (window.__FT_DEV_BUILD_CONFIG__?.remoteDebug?.autoconnect !== false) { attachFtRemoteDebugClient(window.__FT_DEV_BUILD_CONFIG__.remoteDebug); }</script>`
    );
  }
  return insertIntoHead(source, scripts.join('\n  '));
}

export function rewriteBundledHtmlImportMap(htmlText, opts) {
  const prefix = opts.relativePrefix || './';
  const targetEngine = `${prefix}${BUNDLED_ENGINE_DIR_NAME}/`;
  const targetCommon = `${prefix}${BUNDLED_COMMON_DIR_NAME}/`;
  const finalizeHtml = (text) =>
    opts.developmentBuild
      ? injectDevelopmentBuildProbe(text, opts)
      : opts.injectReleaseFlag !== false
        ? injectReleaseBundleFlag(text)
        : text;

  const applyRewrite = (importsObj) => {
    const next = { ...(importsObj || {}) };
    for (const [k, v] of Object.entries(next)) {
      if (typeof v !== 'string') continue;
      if (v.startsWith('/@ft-engine/')) { if (opts.hasEngine === false) delete next[k]; else next[k] = `${targetEngine}${v.slice('/@ft-engine/'.length)}`; }
      else if (v === '/@ft-engine') { if (opts.hasEngine === false) delete next[k]; else next[k] = `${targetEngine}index.js`; }
      else if (v.startsWith('/@ft-common/')) { if (opts.hasCommon === false) delete next[k]; else next[k] = `${targetCommon}${v.slice('/@ft-common/'.length)}`; }
      else if (v === '/@ft-common') { if (opts.hasCommon === false) delete next[k]; else next[k] = `${targetCommon}index.js`; }
    }
    if (opts.hasEngine) {
      next['@ft/engine/'] = targetEngine;
      if (opts.hasEngineRootIndex && !Object.prototype.hasOwnProperty.call(next, '@ft/engine')) next['@ft/engine'] = `${targetEngine}index.js`;
    }
    if (opts.hasCommon) next['@ft/common/'] = targetCommon;
    return next;
  };

  const match = IMPORT_MAP_BLOCK_PATTERN.exec(htmlText);
  if (match) {
    const [fullTag, openTag, rawJson, closeTag] = match;
    try {
      const updated = { ...JSON.parse(rawJson), imports: applyRewrite(JSON.parse(rawJson).imports) };
      return finalizeHtml(htmlText.replace(fullTag, () => `${openTag}\n${JSON.stringify(updated, null, 2)}\n${closeTag}`));
    } catch {
      return finalizeHtml(htmlText);
    }
  }
  if (!opts.hasEngine && !opts.hasCommon) return finalizeHtml(htmlText);
  return finalizeHtml(insertIntoHead(htmlText, `<script type="importmap">\n${JSON.stringify({ imports: applyRewrite({}) }, null, 2)}\n</script>`));
}

export async function packZeroCopyWorkspaceClosure(options) {
  const outputDirectory = path.resolve(options.outputDirectory);
  const projectSourceRoot = options.projectSourceRoot ? path.resolve(options.projectSourceRoot) : '';
  const roots = {
    engine: options.engineRootDirectory ? path.resolve(options.engineRootDirectory) : '',
    common: options.commonToolsRootDirectory ? path.resolve(options.commonToolsRootDirectory) : '',
  };
  const developmentBuild = Boolean(options.developmentBuild);
  const remoteDebugConfig = options.remoteDebugConfig && typeof options.remoteDebugConfig === 'object' ? options.remoteDebugConfig : {};
  const includeFilter = typeof options.includeFileFilter === 'function' ? options.includeFileFilter : () => true;
  const initialFiles = await listTextFilesRecursive(outputDirectory);
  const queue = [], localQueue = [...initialFiles], localCopiedFiles = [];
  const localVisited = new Set(initialFiles.map((f) => path.resolve(f)));
  const visited = { engine: new Set(), common: new Set() };

  const enqueueWorkspaceRef = (ref, requesterDesc, bypassFilter = false) => {
    const repoRoot = roots[ref.key];
    if (!repoRoot || !existsSync(repoRoot)) {
      throw new Error(`单点闭包打包失败：${requesterDesc} 引用了 @ft/${ref.key}/${ref.subPath}，但未找到真源目录 ${repoRoot}`);
    }
    const relFile = resolveSourceRelativeFile(repoRoot, ref.subPath);
    if (!relFile) throw new Error(`单点闭包打包失败：${requesterDesc} 引用了不存在的真源模块 @ft/${ref.key}/${ref.subPath}`);
    if (!bypassFilter && !includeFilter(path.join(repoRoot, relFile))) {
      throw new Error(`单点闭包打包拦截：${requesterDesc} 非法引用了发行包禁止模块 @ft/${ref.key}/${relFile}（违反 0 KB 剥离红线）`);
    }
    if (!visited[ref.key].has(relFile)) {
      visited[ref.key].add(relFile);
      queue.push({ key: ref.key, relFile });
    }
  };

  while (localQueue.length > 0) {
    const filePath = localQueue.shift();
    const ext = path.extname(filePath).toLowerCase();
    if (!['.js', '.mjs', '.html', '.htm'].includes(ext)) continue;
    const specs = extractModuleSpecifiers(await readFile(filePath, 'utf8'), ext === '.html' || ext === '.htm');
    const relLabel = normalizePosix(path.relative(outputDirectory, filePath));
    const relDir = path.posix.dirname(relLabel);
    for (const spec of specs) {
      const parsed = parseWorkspaceSpecifier(spec);
      if (parsed) {
        enqueueWorkspaceRef(parsed, relLabel);
        continue;
      }
      const cleanSpec = spec.split(/[?#]/)[0];
      if (!projectSourceRoot || (!cleanSpec.startsWith('./') && !cleanSpec.startsWith('../'))) continue;
      const joinedRel = path.posix.normalize(relDir === '.' ? cleanSpec : `${relDir}/${cleanSpec}`);
      if (joinedRel.startsWith('../')) continue;
      const srcRel = resolveSourceRelativeFile(projectSourceRoot, joinedRel);
      if (!srcRel || !includeFilter(path.join(projectSourceRoot, srcRel))) continue;
      const dstAbs = path.join(outputDirectory, srcRel);
      if (!existsSync(dstAbs)) {
        await mkdir(path.dirname(dstAbs), { recursive: true });
        await copyFile(path.join(projectSourceRoot, srcRel), dstAbs);
        localCopiedFiles.push(srcRel);
      }
      if (!localVisited.has(path.resolve(dstAbs))) {
        localVisited.add(path.resolve(dstAbs));
        localQueue.push(dstAbs);
      }
    }
  }

  let devProbeInjected = false;
  if (developmentBuild && remoteDebugConfig.enabled !== false) {
    if (roots.engine && existsSync(path.join(roots.engine, REMOTE_DEBUG_CLIENT_REL_PATH))) {
      enqueueWorkspaceRef({ key: 'engine', subPath: REMOTE_DEBUG_CLIENT_REL_PATH }, 'developmentBuild', true);
    } else {
      const probeDst = path.join(outputDirectory, BUNDLED_ENGINE_DIR_NAME, REMOTE_DEBUG_CLIENT_REL_PATH);
      await mkdir(path.dirname(probeDst), { recursive: true });
      await writeFile(probeDst, FALLBACK_DEV_PROBE_SOURCE, 'utf8');
    }
    devProbeInjected = true;
  }

  while (queue.length > 0) {
    const current = queue.shift();
    if (!['.js', '.mjs'].includes(path.extname(current.relFile).toLowerCase())) continue;
    const specs = extractModuleSpecifiers(await readFile(path.join(roots[current.key], current.relFile), 'utf8'), false);
    const currentDir = path.posix.dirname(current.relFile);
    for (const spec of specs) {
      const wsRef = parseWorkspaceSpecifier(spec);
      if (wsRef) {
        enqueueWorkspaceRef(wsRef, `@ft/${current.key}/${current.relFile}`);
        continue;
      }
      const cleanSpec = spec.split(/[?#]/)[0];
      if (cleanSpec.startsWith('./') || cleanSpec.startsWith('../')) {
        const joinedRel = path.posix.normalize(currentDir === '.' ? cleanSpec : `${currentDir}/${cleanSpec}`);
        if (!joinedRel.startsWith('../')) enqueueWorkspaceRef({ key: current.key, subPath: joinedRel }, `@ft/${current.key}/${current.relFile}`);
      }
    }
  }

  const engineFiles = Array.from(visited.engine).sort();
  const commonFiles = Array.from(visited.common).sort();
  for (const [key, list, dirName] of [['engine', engineFiles, BUNDLED_ENGINE_DIR_NAME], ['common', commonFiles, BUNDLED_COMMON_DIR_NAME]]) {
    for (const relFile of list) {
      const dst = path.join(outputDirectory, dirName, relFile);
      await mkdir(path.dirname(dst), { recursive: true });
      await copyFile(path.join(roots[key], relFile), dst);
    }
  }
  const jsonFiles = [
    ...engineFiles.filter((f) => f.toLowerCase().endsWith('.json')).map((f) => `${BUNDLED_ENGINE_DIR_NAME}/${f}`),
    ...commonFiles.filter((f) => f.toLowerCase().endsWith('.json')).map((f) => `${BUNDLED_COMMON_DIR_NAME}/${f}`),
    ...localCopiedFiles.filter((f) => f.toLowerCase().endsWith('.json')),
  ].sort();

  const rewrittenHtmlFiles = [];
  for (const filePath of initialFiles) {
    if (!['.html', '.htm'].includes(path.extname(filePath).toLowerCase())) continue;
    const rawHtml = await readFile(filePath, 'utf8');
    const relFromOut = normalizePosix(path.relative(outputDirectory, path.dirname(filePath)));
    const depth = relFromOut && relFromOut !== '.' ? relFromOut.split('/').length : 0;
    const nextHtml = rewriteBundledHtmlImportMap(rawHtml, {
      hasEngine: engineFiles.length > 0 || devProbeInjected,
      hasEngineRootIndex: engineFiles.includes('index.js'),
      hasCommon: commonFiles.length > 0,
      relativePrefix: depth === 0 ? './' : '../'.repeat(depth),
      developmentBuild,
      remoteDebugConfig,
      includeProbeScript: devProbeInjected,
    });
    if (nextHtml !== rawHtml) {
      await writeFile(filePath, nextHtml, 'utf8');
      rewrittenHtmlFiles.push(normalizePosix(path.relative(outputDirectory, filePath)));
    }
  }

  return {
    engineFiles, commonFiles, jsonFiles, localCopiedFiles, developmentBuild, devProbeInjected, rewrittenHtmlFiles,
    engineFileCount: engineFiles.length, commonFileCount: commonFiles.length,
    jsonFileCount: jsonFiles.length, rewrittenHtmlFileCount: rewrittenHtmlFiles.length,
  };
}
