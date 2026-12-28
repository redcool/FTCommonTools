// FtWorkspaceLoader.mjs — Node 22.15+/24 零拷贝工作区 ESM 解析钩子（零第三方依赖）。
// 用法：node --import ../FTCommonTools/static-dev-server/FtWorkspaceLoader.mjs --test ...
// 实时解析 @ft/common/* -> FTCommonTools/*、@ft/engine/* -> FTEngine/*，零 node_modules 拷贝。

import { existsSync, readdirSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LOADER_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WORKSPACE_ROOT = path.resolve(LOADER_DIR, '..', '..');

const WORKSPACE_PACKAGE_MAP = Object.freeze([
  { scope: '@ft/common', repoName: 'FTCommonTools', defaultEntry: 'index.js' },
  { scope: '@ft/engine', repoName: 'FTEngine', defaultEntry: 'index.js' },
]);

/** 已归位至 FTEngine/foundation/* 的 L0 运行时基础模块：动态同步目录列表，@ft/common/<mod>/* 优先零拷贝指向 FTEngine/foundation/<mod>/*（=== 单例等价）！ */
const DEFAULT_FOUNDATION_ROOT = path.join(DEFAULT_WORKSPACE_ROOT, 'FTEngine', 'foundation');
export const FT_ENGINE_FOUNDATION_MODULES = Object.freeze(new Set(
  existsSync(DEFAULT_FOUNDATION_ROOT) && statSync(DEFAULT_FOUNDATION_ROOT).isDirectory()
    ? readdirSync(DEFAULT_FOUNDATION_ROOT, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    : ['anim-texture', 'audio-mixer', 'compute-shader', 'core-math', 'data-memory', 'ft-instance', 'gpu-hiz', 'input-actions', 'net-sync', 'physics-core', 'procedural-audio', 'scene-graph', 'spatial-index', 'virtual-mesh', 'worker-job-system', 'world-streaming']
));

let hooksRegistered = false;
let activeWorkspaceRoot = '';

function resolveFileWithinRepo(repoRoot, subPath, defaultEntry) {
  const cleanSub = String(subPath || '').replace(/^\/+/, '');
  const targetBase = cleanSub ? path.resolve(repoRoot, cleanSub) : path.resolve(repoRoot, defaultEntry);
  if (targetBase !== repoRoot && !targetBase.startsWith(`${repoRoot}${path.sep}`)) {
    throw new Error(`[FtWorkspaceLoader] 禁止路径穿越访问仓库外部：${subPath}`);
  }
  const candidates = cleanSub
    ? [targetBase, `${targetBase}.js`, `${targetBase}.mjs`, path.join(targetBase, 'index.js'), path.join(targetBase, 'index.mjs')]
    : [targetBase];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * 解析 @ft/common/* 与 @ft/engine/* 裸说明符为工作区兄弟仓 file:// URL；非工作区包返回 null。
 */
export function resolveWorkspaceBareSpecifier(specifier, options = {}) {
  const raw = String(specifier || '').trim();
  const matchedPkg = WORKSPACE_PACKAGE_MAP.find(
    (entry) => raw === entry.scope || raw.startsWith(`${entry.scope}/`)
  );
  if (!matchedPkg) return null;

  const workspaceRoot = path.resolve(
    options.workspaceRoot || process.env.FT_WORKSPACE_ROOT || activeWorkspaceRoot || DEFAULT_WORKSPACE_ROOT
  );
  const repoRoot = path.join(workspaceRoot, matchedPkg.repoName);
  if (!existsSync(repoRoot) || !statSync(repoRoot).isDirectory()) {
    throw new Error(
      `[FtWorkspaceLoader] 无法零拷贝解析 "${raw}"：未在工作区根目录 "${workspaceRoot}" 下找到兄弟仓 "${matchedPkg.repoName}"。` +
        `请将 FTEngine 与 FTCommonTools 克隆至同一父目录，或通过 FT_WORKSPACE_ROOT 指定工作区根目录。`
    );
  }

  const subPath = raw === matchedPkg.scope ? '' : raw.slice(matchedPkg.scope.length + 1);
  // 兼容重定向：@ft/common/<foundation-mod>/* 优先直连 FTEngine/foundation/<foundation-mod>/*，保证单一模块实例 (===)；未命中再回退 FTCommonTools
  if (matchedPkg.scope === '@ft/common' && subPath) {
    const foundationRoot = path.join(workspaceRoot, 'FTEngine', 'foundation');
    if (existsSync(foundationRoot) && statSync(foundationRoot).isDirectory()) {
      const redirected = resolveFileWithinRepo(foundationRoot, subPath, matchedPkg.defaultEntry);
      if (redirected) return { url: pathToFileURL(redirected).href, filePath: redirected, repoName: 'FTEngine' };
    }
  }
  const resolvedFile = resolveFileWithinRepo(repoRoot, subPath, matchedPkg.defaultEntry);
  if (!resolvedFile) {
    throw new Error(
      `[FtWorkspaceLoader] 在 "${matchedPkg.repoName}" 中未找到模块 "${raw}" 对应的目标文件（已尝试精确路径、.js/.mjs 与 /index.js）。`
    );
  }
  return { url: pathToFileURL(resolvedFile).href, filePath: resolvedFile, repoName: matchedPkg.repoName };
}

/**
 * 向当前 Node 进程同步注册零拷贝工作区解析钩子（幂等）。
 */
export function registerFtWorkspaceHooks(options = {}) {
  const workspaceRoot = path.resolve(options.workspaceRoot || process.env.FT_WORKSPACE_ROOT || DEFAULT_WORKSPACE_ROOT);
  activeWorkspaceRoot = workspaceRoot;
  if (hooksRegistered) return { registered: true, workspaceRoot };
  if (typeof registerHooks !== 'function') {
    throw new Error('[FtWorkspaceLoader] 当前 Node 版本不支持 module.registerHooks，请升级至 Node 22.15+ 或 Node 24+。');
  }
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = resolveWorkspaceBareSpecifier(specifier);
      if (resolved) return { url: resolved.url, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  hooksRegistered = true;
  return { registered: true, workspaceRoot };
}

if (process.env.FT_WORKSPACE_LOADER_NO_AUTO !== '1') {
  registerFtWorkspaceHooks();
}
