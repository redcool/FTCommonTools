// SyncFtEngineCore.js — FT 工作室官方零依赖 FTEngine 递归同步与依赖自动闭合核心模块（决策 #49 / #54 · v0.0.1.29 sync-ft-engine v2）。
// 核心职责：
//   1. 读取目标游戏项目 ft-engine.sync.json 清单并校验路径边界（严防 targetDir 逃逸出项目目录），支持 1 段顶级域与 2 段子域路径（如 rendering/box-render）并存；
//   2. 静态扫描模块内 ES Module 相对跨模块 import/export，遇到旧目录薄重导出壳（如 box-render -> ../rendering/box-render/）时按 2 段子域粒度精准闭合，杜绝拉爆整棵容器域；
//   3. 递归全量同步各模块所有子目录的 .js / .mjs / .wgsl / .json / README.md（严格排除 tmp/、tests/、.trash/、*.test.* 与商业二进制媒体）；
//   4. 双轨兼容 includeDevEditor（优先 editor/ 并兼容过渡薄壳 ft-editor/），且在 includeDevEditor=false 时严禁运行期模块依赖 editor/ft-editor；
//   5. 写出确定性版本与 SHA-256 指纹锁文件 vendor/FTEngine/.ft-engine-sync-lock.json，支持 --dry-run 与 --check 漂移门禁检测，全程零物理删除。

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_SYNC_MANIFEST_NAME = 'ft-engine.sync.json';
export const DEFAULT_LOCK_FILE_NAME = '.ft-engine-sync-lock.json';
export const DEFAULT_TARGET_DIRECTORY = 'vendor/FTEngine';
export const SYNC_LOCK_SCHEMA_VERSION = 1;

const ALLOWED_FILE_EXTENSIONS = new Set(['.js', '.mjs', '.wgsl', '.json']);
const ALLOWED_EXACT_BASENAMES = new Set(['readme.md']);

const EXCLUDED_DIRECTORY_NAMES = new Set([
  'tmp',
  'tests',
  'test',
  '.trash',
  '.git',
  'node_modules',
  '.dsh-vision-toolkit',
  'simplefilebrain',
  'examples',
]);

const EXCLUDED_BINARY_MEDIA_EXTENSIONS = new Set([
  '.glb',
  '.gltf',
  '.fbx',
  '.unitypackage',
  '.mp4',
  '.mp3',
  '.wav',
  '.ogg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.ktx2',
  '.dds',
  '.tga',
  '.psd',
  '.blend',
  '.bin',
]);

const NON_SYNCABLE_ENGINE_TOP_DIRS = new Set([
  'examples',
  'tests',
  'test',
  'tmp',
  '.trash',
  '.git',
  'node_modules',
  'simplefilebrain',
  'tools',
]);

const DEV_EDITOR_TOP_DIRS = new Set(['editor', 'ft-editor']);

const SAFE_MODULE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const RELATIVE_IMPORT_SPECIFIER_PATTERN =
  /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const RELATIVE_WORKER_URL_PATTERNS = Object.freeze([
  /\bnew\s+URL\s*\(\s*['"]([^'"]+\.worker\.(?:js|mjs)(?:[?#][^'"]*)?)['"]\s*,\s*import\.meta\.url\s*\)/g,
  /\bnew\s+Worker\s*\(\s*new\s+URL\s*\(\s*['"]([^'"]+\.(?:js|mjs)(?:[?#][^'"]*)?)['"]\s*,\s*import\.meta\.url\s*\)/g,
]);

/**
 * 从脚本源代码中提取相对路径 Worker 脚本引用（new URL('./...worker.js', import.meta.url) 或 new Worker(new URL(..., import.meta.url))）。
 * @param {string} sourceText - JS/MJS 源码文本。
 * @returns {string[]} 去重排序后的相对 Worker 脚本路径数组（已去除 query/hash）。
 */
export function extractRelativeWorkerUrlSpecifiers(sourceText) {
  const results = new Set();
  const text = String(sourceText || '');
  for (const pattern of RELATIVE_WORKER_URL_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const rawSpecifier = String(match[1] || '').trim().split(/[?#]/)[0];
      if (rawSpecifier && rawSpecifier.startsWith('.')) {
        results.add(rawSpecifier);
      }
    }
  }
  return Array.from(results).sort();
}

/**
 * 计算 Buffer 的 SHA-256 十六进制摘要。
 * @param {Buffer} buffer - 文件字节缓冲。
 * @returns {string} 小写十六进制 SHA-256 字符串。
 */
export function computeBufferSha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * 归一化 POSIX 相对路径。
 * @param {string} rawPath - 原始路径。
 * @returns {string} POSIX 相对路径。
 */
function toPosixPath(rawPath) {
  return String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * 归一化模块路径规范（支持 1 段顶级域如 physics 与 2 段子域如 rendering/box-render）。
 * @param {string} rawModuleName - 原始模块声明。
 * @returns {string} 归一化后的 POSIX 模块路径。
 */
function normalizeEngineModuleSpec(rawModuleName) {
  return String(rawModuleName || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

/**
 * 判断模块路径是否属于开发期编辑器域（editor 或旧薄壳 ft-editor）。
 * @param {string} moduleSpec - 模块路径。
 * @returns {boolean} 属于编辑器域返回 true。
 */
function isDevEditorModuleSpec(moduleSpec) {
  const normalized = normalizeEngineModuleSpec(moduleSpec).toLowerCase();
  const topSegment = normalized.split('/')[0] || '';
  return DEV_EDITOR_TOP_DIRS.has(topSegment);
}

/**
 * 校验模块名是否安全合法（支持 1 段顶级域与 2 段子域路径，如 rendering/box-render、Plugins/rapier3d，严禁路径穿越与禁止目录）。
 * @param {string} moduleName - 模块目录路径。
 * @returns {boolean} 合法返回 true。
 */
export function isValidEngineModuleName(moduleName) {
  const clean = normalizeEngineModuleSpec(moduleName);
  if (!clean) return false;
  const segments = clean.split('/');
  if (segments.length < 1 || segments.length > 2) return false;
  for (const segment of segments) {
    if (!SAFE_MODULE_SEGMENT_PATTERN.test(segment)) return false;
  }
  if (NON_SYNCABLE_ENGINE_TOP_DIRS.has(segments[0].toLowerCase())) return false;
  if (segments.length === 2) {
    const subLower = segments[1].toLowerCase();
    if (EXCLUDED_DIRECTORY_NAMES.has(subLower) || subLower.startsWith('simplefilebrain_')) {
      return false;
    }
  }
  return true;
}

/**
 * 判断模块内某个相对路径是否应纳入递归同步范围。
 * 仅放行 .js / .mjs / .wgsl / .json / README.md，严格排除 tests/、tmp/、.trash/、*.test.* 与商业二进制媒体。
 * @param {string} relativePosixPath - 相对于模块目录的 POSIX 路径。
 * @returns {boolean} 允许同步返回 true。
 */
export function shouldIncludeEngineFile(relativePosixPath) {
  const normalized = toPosixPath(relativePosixPath);
  if (!normalized) return false;
  const segments = normalized.split('/').filter(Boolean);
  for (let index = 0; index < segments.length - 1; index += 1) {
    const lowerSegment = segments[index].toLowerCase();
    if (EXCLUDED_DIRECTORY_NAMES.has(lowerSegment) || lowerSegment.startsWith('simplefilebrain_')) {
      return false;
    }
  }
  const baseName = segments[segments.length - 1];
  const lowerBase = baseName.toLowerCase();
  if (lowerBase.startsWith('.')) return false;
  if (lowerBase.endsWith('.test.mjs') || lowerBase.endsWith('.test.js') || lowerBase.endsWith('.test.cjs')) {
    return false;
  }
  const extension = path.posix.extname(lowerBase);
  if (EXCLUDED_BINARY_MEDIA_EXTENSIONS.has(extension)) {
    return false;
  }
  if (ALLOWED_EXACT_BASENAMES.has(lowerBase)) {
    return true;
  }
  return ALLOWED_FILE_EXTENSIONS.has(extension);
}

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
 * 发现 FTEngine 根目录下全部可同步的 1 段顶级域与 2 段独立子域集合。
 * 识别规则：
 * - 所有合法 1 段顶层目录均登记为可用顶级域（如 core、physics、rendering、box-render）；
 * - 若二级子目录 <top>/<subDir> 含独立入口（index.js / index.mjs），或父级 <top> 根目录不含直接 .js/.mjs 源码且 <subDir> 含可同步源码文件，则登记为 2 段独立子域（如 rendering/box-render、Plugins/rapier3d），避免旧壳引用子域时拉爆整棵父域。
 * @param {string} engineRootDirectory - FTEngine 根目录。
 * @returns {Promise<Set<string>>} 可同步模块/子域路径集合。
 */
export async function discoverAvailableEngineModules(engineRootDirectory) {
  const entries = await readdir(engineRootDirectory, { withFileTypes: true });
  const modules = new Set();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!isValidEngineModuleName(entry.name)) continue;
    modules.add(entry.name);

    const topDirFullPath = path.join(engineRootDirectory, entry.name);
    const childEntries = await readdir(topDirFullPath, { withFileTypes: true });
    const topHasDirectScript = childEntries.some(
      (child) =>
        child.isFile() &&
        (child.name.toLowerCase().endsWith('.js') || child.name.toLowerCase().endsWith('.mjs'))
    );

    for (const child of childEntries) {
      if (!child.isDirectory()) continue;
      const twoSegSpec = `${entry.name}/${child.name}`;
      if (!isValidEngineModuleName(twoSegSpec)) continue;
      const subDirFullPath = path.join(topDirFullPath, child.name);
      const hasSubEntrypoint =
        existsSync(path.join(subDirFullPath, 'index.js')) ||
        existsSync(path.join(subDirFullPath, 'index.mjs'));
      if (hasSubEntrypoint) {
        modules.add(twoSegSpec);
        continue;
      }
      if (!topHasDirectScript) {
        try {
          const grandChildren = await readdir(subDirFullPath, { withFileTypes: true });
          const hasSubSource = grandChildren.some(
            (item) => item.isFile() && shouldIncludeEngineFile(item.name)
          );
          if (hasSubSource) {
            modules.add(twoSegSpec);
          }
        } catch {
          // ignore unreadable subdirectory
        }
      }
    }
  }
  return modules;
}

/**
 * 递归枚举单个引擎模块或 2 段子域内所有符合白名单规则的相对文件列表（排序确定性）。
 * @param {string} engineRootDirectory - FTEngine 根目录。
 * @param {string} moduleName - 模块目录名（1 段或 2 段子域路径）。
 * @returns {Promise<string[]>} 相对于该模块目录的 POSIX 文件路径列表。
 */
async function listModuleFiles(engineRootDirectory, moduleName) {
  const moduleRoot = path.join(engineRootDirectory, ...normalizeEngineModuleSpec(moduleName).split('/'));
  const files = [];

  async function walk(currentDirectory, relativePrefix) {
    const entries = await readdir(currentDirectory, { withFileTypes: true });
    for (const entry of entries) {
      const childRelative = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        const lowerDir = entry.name.toLowerCase();
        if (EXCLUDED_DIRECTORY_NAMES.has(lowerDir) || lowerDir.startsWith('simplefilebrain_')) {
          continue;
        }
        await walk(path.join(currentDirectory, entry.name), childRelative);
      } else if (entry.isFile()) {
        if (shouldIncludeEngineFile(childRelative)) {
          files.push(childRelative);
        }
      }
    }
  }

  await walk(moduleRoot, '');
  files.sort();
  return files;
}

/**
 * 从脚本源代码中提取跨模块/跨子域相对引用依赖。
 * 优先按 2 段子域精度匹配（例如 ../rendering/box-render/index.js 仅命中 rendering/box-render 而不拉入整棵 rendering/），无 2 段子域登记时回退 1 段顶级域。
 * @param {string} sourceText - JS/MJS 源码文本。
 * @param {string} currentModuleName - 当前文件所属模块/子域路径。
 * @param {string} fileRelativeInsideModule - 文件相对当前模块的路径（POSIX）。
 * @param {Set<string>} availableModules - 引擎可用 1 段域与 2 段子域集合。
 * @returns {string[]} 命中的外部模块/子域路径数组（已去重排序）。
 */
export function extractCrossModuleDependenciesFromSource(
  sourceText,
  currentModuleName,
  fileRelativeInsideModule,
  availableModules
) {
  const normalizedCurrent = normalizeEngineModuleSpec(currentModuleName);
  const dependencies = new Set();
  const virtualFilePath = `/${normalizedCurrent}/${toPosixPath(fileRelativeInsideModule)}`;
  const virtualDir = path.posix.dirname(virtualFilePath);

  const rawSpecifiers = [];
  RELATIVE_IMPORT_SPECIFIER_PATTERN.lastIndex = 0;
  let match;
  while ((match = RELATIVE_IMPORT_SPECIFIER_PATTERN.exec(String(sourceText || ''))) !== null) {
    const specifier = String(match[1] || match[2] || '').trim().split(/[?#]/)[0];
    if (specifier && specifier.startsWith('.')) {
      rawSpecifiers.push(specifier);
    }
  }
  for (const workerSpecifier of extractRelativeWorkerUrlSpecifiers(sourceText)) {
    rawSpecifiers.push(workerSpecifier);
  }

  for (const specifier of rawSpecifiers) {
    const resolvedPosix = path.posix.normalize(path.posix.join(virtualDir, specifier));
    const segments = resolvedPosix.replace(/^\/+/, '').split('/').filter(Boolean);
    if (segments.length === 0) continue;

    // 优先匹配 2 段子域（如 rendering/box-render），避免把整棵父域（含 rendering/pipeline）一锅拉爆
    if (segments.length >= 2) {
      const twoSegTarget = `${segments[0]}/${segments[1]}`;
      if (availableModules.has(twoSegTarget)) {
        if (twoSegTarget !== normalizedCurrent && normalizedCurrent !== segments[0]) {
          dependencies.add(twoSegTarget);
        }
        continue;
      }
    }

    const oneSegTarget = segments[0];
    if (
      oneSegTarget !== normalizedCurrent &&
      !normalizedCurrent.startsWith(`${oneSegTarget}/`) &&
      availableModules.has(oneSegTarget)
    ) {
      dependencies.add(oneSegTarget);
    }
  }
  return Array.from(dependencies).sort();
}

/**
 * 对请求的模块集合执行依赖自动闭合（BFS 展开跨模块/跨子域相对引用，免疫环依赖），
 * 并生成确定性的拓扑顺序与拓扑提示信息。
 * @param {string} engineRootDirectory - FTEngine 根目录。
 * @param {string[]} requestedModules - 清单请求的模块/子域列表。
 * @param {{ allowDevEditorClosure?: boolean }} [options] - 可选闭合策略配置。
 * @returns {Promise<{
 *   requestedModules: string[],
 *   autoAddedModules: string[],
 *   resolvedModules: string[],
 *   dependencyEdges: Array<{ from: string, to: string }>,
 *   topologyHints: string[],
 *   filesByModule: Map<string, string[]>
 * }>} 依赖闭合结果。
 */
export async function resolveModuleDependencyClosure(engineRootDirectory, requestedModules, options = {}) {
  const availableModules = await discoverAvailableEngineModules(engineRootDirectory);
  const normalizedRequested = requestedModules.map((mod) => normalizeEngineModuleSpec(mod));
  for (const mod of normalizedRequested) {
    if (!isValidEngineModuleName(mod)) {
      throw new Error(`清单包含非法或禁止同步的模块名：${mod}`);
    }
    const modDir = path.join(engineRootDirectory, ...mod.split('/'));
    if (!existsSync(modDir)) {
      throw new Error(`源 FTEngine 仓库中不存在请求的模块目录：${mod}`);
    }
    availableModules.add(mod);
  }

  const requestedSet = new Set(normalizedRequested);
  const explicitDevEditorRequested = normalizedRequested.some((mod) => isDevEditorModuleSpec(mod));
  const forbidDevEditorClosure = options.allowDevEditorClosure === false && !explicitDevEditorRequested;
  const visited = new Set();
  const queue = [...normalizedRequested];
  const adjacency = new Map();
  const filesByModule = new Map();
  const edgeSet = new Set();
  const dependencyEdges = [];

  while (queue.length > 0) {
    const currentModule = queue.shift();
    if (visited.has(currentModule)) continue;
    visited.add(currentModule);

    const moduleFiles = await listModuleFiles(engineRootDirectory, currentModule);
    filesByModule.set(currentModule, moduleFiles);

    const depsForModule = new Set();
    for (const relFile of moduleFiles) {
      const lower = relFile.toLowerCase();
      if (!lower.endsWith('.js') && !lower.endsWith('.mjs')) continue;
      const fullPath = path.join(engineRootDirectory, ...currentModule.split('/'), ...relFile.split('/'));
      const sourceText = await readFile(fullPath, 'utf8');
      const foundDeps = extractCrossModuleDependenciesFromSource(
        sourceText,
        currentModule,
        relFile,
        availableModules
      );
      for (const dep of foundDeps) {
        if (forbidDevEditorClosure && isDevEditorModuleSpec(dep)) {
          throw new Error(
            `运行期模块 ${currentModule} 禁止依赖开发期编辑器模块 ${dep}（请确认 includeDevEditor=false 隔离铁律）`
          );
        }
        depsForModule.add(dep);
        const edgeKey = `${currentModule}->${dep}`;
        if (!edgeSet.has(edgeKey)) {
          edgeSet.add(edgeKey);
          dependencyEdges.push({ from: currentModule, to: dep });
        }
        if (!visited.has(dep)) {
          queue.push(dep);
        }
      }
    }
    adjacency.set(currentModule, Array.from(depsForModule).sort());
  }

  // Kahn 拓扑排序（被依赖模块排在前；若存在环依赖则按字典序平稳收尾防死循环）
  const allModules = Array.from(visited).sort();
  const inDegree = new Map();
  const reverseAdj = new Map();
  for (const mod of allModules) {
    inDegree.set(mod, 0);
    reverseAdj.set(mod, []);
  }
  for (const [mod, deps] of adjacency.entries()) {
    inDegree.set(mod, deps.length);
    for (const dep of deps) {
      reverseAdj.get(dep).push(mod);
    }
  }

  const ready = allModules.filter((m) => inDegree.get(m) === 0).sort();
  const resolvedModules = [];
  const emitted = new Set();
  while (ready.length > 0) {
    const next = ready.shift();
    if (emitted.has(next)) continue;
    emitted.add(next);
    resolvedModules.push(next);
    for (const dependent of (reverseAdj.get(next) || []).sort()) {
      const updated = inDegree.get(dependent) - 1;
      inDegree.set(dependent, updated);
      if (updated === 0 && !emitted.has(dependent)) {
        ready.push(dependent);
        ready.sort();
      }
    }
  }
  for (const mod of allModules) {
    if (!emitted.has(mod)) {
      resolvedModules.push(mod);
    }
  }

  const autoAddedModules = resolvedModules.filter((m) => !requestedSet.has(m));
  dependencyEdges.sort((a, b) => `${a.from}->${a.to}`.localeCompare(`${b.from}->${b.to}`));

  const topologyHints = [];
  for (const added of autoAddedModules) {
    const requiredBy = dependencyEdges.filter((edge) => edge.to === added).map((edge) => edge.from);
    topologyHints.push(`自动补齐依赖模块 ${added}（由 ${requiredBy.join(', ')} 相对引用）`);
  }

  return {
    requestedModules: [...normalizedRequested],
    autoAddedModules,
    resolvedModules,
    dependencyEdges,
    topologyHints,
    filesByModule,
  };
}

/**
 * 读取 FTEngine/package.json 中的版本号。
 * @param {string} engineRootDirectory - FTEngine 根目录。
 * @returns {Promise<string>} 版本号字符串（缺省返回 '0.0.0'）。
 */
export async function readEnginePackageVersion(engineRootDirectory) {
  const pkgPath = path.join(engineRootDirectory, 'package.json');
  if (!existsSync(pkgPath)) return '0.0.0';
  try {
    const parsed = JSON.parse(await readFile(pkgPath, 'utf8'));
    return String(parsed?.version || '0.0.0').trim() || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * 计算确定性全量同步内容指纹（仅依赖排序后的相对路径与文件 SHA-256，与时间戳和机器路径无关）。
 * @param {Array<{ relativePath: string, sha256: string }>} fileEntries - 已排序的文件清单。
 * @returns {string} 整体内容 SHA-256 指纹。
 */
export function computeAggregateContentSha256(fileEntries) {
  const hash = createHash('sha256');
  const sorted = [...fileEntries].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  for (const entry of sorted) {
    hash.update(`${entry.relativePath}:${entry.sha256}\n`, 'utf8');
  }
  return hash.digest('hex');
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

/**
 * 将同步/检查报告格式化为人类可读终端摘要。
 * @param {Record<string, unknown>} report - syncFtEngineToProject 返回对象。
 * @returns {string} 多行文本摘要。
 */
export function formatSyncReportText(report) {
  const lines = [
    `[sync-ft-engine] mode=${report.mode} ok=${report.ok} engineVersion=${report.engineVersion} target=${report.targetDir}`,
    `  modules (${report.syncedModules.length}): ${report.syncedModules.join(', ')}`,
  ];
  if (Array.isArray(report.topologyHints) && report.topologyHints.length > 0) {
    for (const hint of report.topologyHints) {
      lines.push(`  topology: ${hint}`);
    }
  }
  lines.push(`  files=${report.fileCount} sha256=${String(report.contentSha256 || '').slice(0, 16)}...`);
  if (report.mode === 'check') {
    lines.push(
      `  check: missing=${report.missingFiles.length} drifted=${report.driftedFiles.length} lockMismatch=${report.lockMismatch}`
    );
    if (report.lockMismatchReason) {
      lines.push(`  lockDetail: ${report.lockMismatchReason}`);
    }
  } else {
    lines.push(
      `  changes: added=${report.addedFiles.length} updated=${report.updatedFiles.length} unchanged=${report.unchangedCount}`
    );
  }
  if (Array.isArray(report.staleFiles) && report.staleFiles.length > 0) {
    lines.push(`  staleFiles (not deleted): ${report.staleFiles.length}`);
  }
  return lines.join('\n');
}

export const FT_ENGINE_LEGACY_SHIM_DIRECTORIES = Object.freeze([
  'ai-kit',
  'box-render',
  'character-camera-rig',
  'character-controller',
  'ft-animation',
  'ft-editor',
  'ft-pbr',
  'gpu-driven-render',
  'interactive-field',
  'physics-kit',
  'prefab-assembly',
  'procedural-assets',
  'scene-spatial',
  'sky-environment',
  'splitscreen-ui-timeline',
  'story-runtime',
  'terrain-rvt',
  'terrain-system',
  'traversal-optics-kit',
  'vfx-runtime',
  'weather-daytime',
  'world-overhead-ui',
  'world-scale-render',
]);

const SYNC_LEGACY_SHIM_SET = new Set(FT_ENGINE_LEGACY_SHIM_DIRECTORIES);
const SYNC_LEGACY_SPECIFIER_PATTERN =
  /(?:(?:import|export)\s+(?:[^'"\r\n]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*|new\s+URL\s*\(\s*)['"]([^'"\r\n]+)['"]/g;
const SYNC_LEGACY_SHIM_MATCH_PATTERN =
  new RegExp(`(?:^|/)ftengine/(${FT_ENGINE_LEGACY_SHIM_DIRECTORIES.join('|')})(?:/|$)`, 'i');

/**
 * 扫描目标游戏项目 src/ 源码与 ft-engine.sync.json 中是否残留 FTEngine 历史过渡薄壳旧路径引用。
 * 精准豁免新 13-Domain 标准路径（如 FTEngine/rendering/box-render/...），仅拦截旧顶级薄壳（FTEngine/box-render/...）。
 * @param {string} projectRootDirectory - 目标游戏项目根目录。
 * @param {object} [options] - 可选参数。
 * @returns {Promise<{
 *   ok: boolean,
 *   mode: 'check-legacy-shims',
 *   exitCode: number,
 *   projectRoot: string,
 *   scannedFileCount: number,
 *   totalReferences: number,
 *   matchedShimNames: string[],
 *   references: Array<{ file: string, line: number, shim: string, rawSpecifier: string, source: 'import' | 'sync-manifest' }>
 * }>} 扫描结果。
 */
export async function scanProjectLegacyShimImports(projectRootDirectory, options = {}) {
  const resolvedRoot = path.resolve(projectRootDirectory);
  const scanDirs = Array.isArray(options.scanDirs) && options.scanDirs.length > 0 ? options.scanDirs : ['src', 'engine'];
  const references = [];
  const matchedShims = new Set();
  let scannedFileCount = 0;

  async function walk(currentDir) {
    if (!existsSync(currentDir)) return;
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      if (['node_modules', '.git', '.trash', 'tmp', 'vendor', 'simplefilebrain'].includes(lower)) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(lower);
      if (!['.js', '.mjs', '.cjs', '.ts', '.html', '.htm'].includes(ext)) continue;

      scannedFileCount += 1;
      const rel = path.relative(resolvedRoot, fullPath).replace(/\\/g, '/');
      const raw = await readFile(fullPath, 'utf8');
      const stripped = ext === '.html' || ext === '.htm'
        ? raw
        : raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\r\n]*/g, '$1');
      const lines = stripped.split(/\r?\n/);
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        SYNC_LEGACY_SPECIFIER_PATTERN.lastIndex = 0;
        let match;
        while ((match = SYNC_LEGACY_SPECIFIER_PATTERN.exec(lines[lineIdx])) !== null) {
          const specifier = String(match[1] || '').trim().replace(/\\/g, '/');
          const shimMatch = SYNC_LEGACY_SHIM_MATCH_PATTERN.exec(specifier);
          if (shimMatch) {
            const shimName = shimMatch[1].toLowerCase();
            matchedShims.add(shimName);
            references.push({
              file: rel,
              line: lineIdx + 1,
              shim: shimName,
              rawSpecifier: specifier,
              source: 'import',
            });
          }
        }
      }
    }
  }

  for (const dir of scanDirs) {
    await walk(path.join(resolvedRoot, dir));
  }

  const manifestPath = path.join(resolvedRoot, options.manifestName || DEFAULT_SYNC_MANIFEST_NAME);
  if (existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(await readFile(manifestPath, 'utf8'));
      const modules = Array.isArray(parsed?.modules) ? parsed.modules : [];
      for (const mod of modules) {
        const norm = String(mod || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
        if (SYNC_LEGACY_SHIM_SET.has(norm)) {
          matchedShims.add(norm);
          references.push({
            file: path.basename(manifestPath),
            line: 1,
            shim: norm,
            rawSpecifier: String(mod),
            source: 'sync-manifest',
          });
        }
      }
    } catch {
      // 忽略损坏 JSON
    }
  }

  const ok = references.length === 0;
  return {
    ok,
    mode: 'check-legacy-shims',
    exitCode: ok ? 0 : 1,
    projectRoot: resolvedRoot,
    scannedFileCount,
    totalReferences: references.length,
    matchedShimNames: Array.from(matchedShims).sort(),
    references,
  };
}
