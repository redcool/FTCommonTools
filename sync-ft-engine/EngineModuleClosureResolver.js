// EngineModuleClosureResolver.js — FTEngine 1/2 段子域发现、安全路径校验、文件白名单过滤与 BFS/Kahn 依赖闭合纯核心单元。
// 遵循 SPEC-ENG-KISS-001 规范：零反向导入调度器、模块内自洽、零跨模块 import、零隐式全局可变状态。

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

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
  /\bnew\s+URL\s*\(\s*['"](\.[^'"]*(?:\.worker|Worker)\.(?:js|mjs)(?:[?#][^'"]*)?)['"]\s*,\s*import\.meta\.url\s*\)/gi,
  /\bnew\s+URL\s*\(\s*['"](\.[^'"]*\.(?:js|mjs)(?:[?#][^'"]*)?)['"]\s*,\s*import\.meta\.url\s*\)/gi,
  /\bnew\s+Worker\s*\(\s*new\s+URL\s*\(\s*['"](\.[^'"]*\.(?:js|mjs)(?:[?#][^'"]*)?)['"]\s*,\s*import\.meta\.url\s*\)/gi,
]);

/**
 * 归一化 POSIX 相对路径。
 * @param {string} rawPath - 原始路径。
 * @returns {string} POSIX 相对路径。
 */
export function toPosixPath(rawPath) {
  return String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * 归一化模块路径规范（支持 1 段顶级域如 physics 与 2 段子域如 rendering/box-render）。
 * @param {string} rawModuleName - 原始模块声明。
 * @returns {string} 归一化后的 POSIX 模块路径。
 */
export function normalizeEngineModuleSpec(rawModuleName) {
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
export function isDevEditorModuleSpec(moduleSpec) {
  const normalized = normalizeEngineModuleSpec(moduleSpec).toLowerCase();
  const topSegment = normalized.split('/')[0] || '';
  return DEV_EDITOR_TOP_DIRS.has(topSegment);
}

/**
 * 从脚本源代码中提取相对路径 Worker 脚本引用（new URL('./...worker.js', import.meta.url) 或 new Worker(new URL(..., import.meta.url))）。
 * @param {string} sourceText - JS/MJS 源码文本。
 * @returns {string[]} 去重排序后的相对 Worker 脚本路径数组（已去除 query/hash）。
 */
export function extractRelativeWorkerUrlSpecifiers(sourceText) {
  const results = new Set();
  const text = String(sourceText || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\r\n]*/g, '$1');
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
    // 当 2 段子目录（如 editor/viewport）通过 ../ 引用父 1 段域的顶层文件或未登记兄弟子目录（如 ../EditorCameraMath.js）时，
    // 必须自动闭合父 1 段域以杜绝同步遗漏与运行期 404；但对同一 2 段子目录内部相对引用保持原样跳过。
    const currentSubSegment = normalizedCurrent.includes('/') ? normalizedCurrent.split('/')[1] : '';
    const isChildEscapingToParentDomain =
      normalizedCurrent.startsWith(`${oneSegTarget}/`) &&
      segments.length >= 2 &&
      segments[1] !== currentSubSegment;
    if (
      availableModules.has(oneSegTarget) &&
      (isChildEscapingToParentDomain ||
        (oneSegTarget !== normalizedCurrent && !normalizedCurrent.startsWith(`${oneSegTarget}/`)))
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
