// ComplianceGateScanner.js — 商业资产零泄漏、GPL-3.0 运行期隔离、外部 CDN 拦截与 .gitignore 门禁扫描器。
// 零第三方依赖，纯 Node.js ESM，可作为 QA 常驻门禁与 PM 统提前置守门使用。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { scanCrossRepoSourceCopies } from './SourceCopyGuard.js';
export * from './SourceCopyGuard.js';

export const BLOCKED_COMMERCIAL_EXTENSIONS = Object.freeze([
  '.glb', '.gltf', '.fbx', '.unitypackage', '.ktx2', '.mp4',
  '.mov', '.mp3', '.wav', '.ogg', '.blend', '.psd',
]);

export const BLOCKED_BRAIN_BINARY_EXTENSIONS = Object.freeze([
  ...BLOCKED_COMMERCIAL_EXTENSIONS,
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.tga',
  '.bmp',
  '.dds',
  '.zip',
  '.7z',
  '.rar',
]);

export const RUNTIME_SOURCE_EXTENSIONS = Object.freeze([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.html',
  '.htm',
  '.css',
]);

export const REQUIRED_GITIGNORE_PATTERNS = Object.freeze([
  { id: 'trash-dir', label: '.trash 目录忽略', matcher: /(^|\n)\s*\/?\.trash\/?(\s|$)/i },
  { id: 'tmp-dir', label: 'tmp 临时目录忽略', matcher: /(^|\n)\s*\/?tmp\/?(\s|$)/i },
  {
    id: 'commercial-models',
    label: '商业模型目录忽略（assets/models 或 synty）',
    matcher: /(assets\/models|models\/synty|\*\.unitypackage)/i,
  },
]);

const EXTERNAL_CDN_SOURCE_PATTERNS = Object.freeze([
  {
    rule: 'external-html-script-or-link',
    pattern: /<(?:script|link)\b[^>]*(?:src|href)\s*=\s*["']https?:\/\/[^"']+["']/gi,
  },
  {
    rule: 'external-esm-import',
    pattern: /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']https?:\/\/[^"']+["']/gi,
  },
  {
    rule: 'external-css-import',
    pattern: /@import\s+(?:url\()?["']https?:\/\/[^"']+["']\)?/gi,
  },
]);

// 精确词边界 / 路径段边界匹配 GPL-3.0 Forma 运行期引入，杜绝 DeformableHeightField / Format / Performance / Information 假阳性。
const FORMA_RUNTIME_CONTAMINATION_PATTERNS = Object.freeze([
  /(?:(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)["'](?:[^"']*[/\\._@-])?forma(?:[/\\._-][^"']*)?["']|(?:^|[^A-Za-z0-9_])\/forma\/[^"'\s)]+\.(?:js|mjs|wasm))/gi,
  /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)["'](?:[^"']*[/\\._@-])?Forma[A-Z][^"']*["']/g,
]);

// 严禁运行期源码引用离线参考库 refs/PowerXXX 或 PowerPBS/PowerLit/PowerWater/PowerGrass/PowerFur/PowerVFX/PowerPost/PowerSSPR 等路径（先剥离注释，不误伤设计注释或合规标识符）。
const POWERXXX_RUNTIME_CONTAMINATION_PATTERNS = Object.freeze([
  /["'`](?:[^"'`]*[/\\])?refs[/\\]Power[^"'`]*["'`]/gi,
  /["'`][^"'`]*PowerXXX[^"'`]*["'`]/gi,
  /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)["'](?:[^"']*[/\\._@-])?(?:PowerPBS|PowerLit|PowerWater|PowerGrass|PowerFur|PowerVFX|PowerPost|PowerSSPR|PowerCartoon|PowerMatCap|PowerUtilities|PowerScreenSpacePlanarReflection)(?:[/\\._-][^"']*)?["']/gi,
  /["'`][^"'`]*[/\\](?:PowerPBS|PowerLit|PowerWater|PowerGrass|PowerFur|PowerVFX|PowerPost|PowerSSPR|PowerCartoon|PowerMatCap|PowerUtilities|PowerScreenSpacePlanarReflection)[/\\][^"'`]*["'`]/gi,
]);

// 严禁运行期源码引入开发态 AI Debug Gizmos 叠加层或 _debug_ai 目录（严格放行 L1 零 GC 纯数据契约 core/AiDebugSnapshotContract.js）
const AI_DEBUG_GIZMOS_RUNTIME_PATTERNS = Object.freeze([
  /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)["'][^"']*(?:AiDebugGizmos(?:Overlay)?|editor\/AiDebug|_debug_ai)[^"']*["']/gi,
  /["'`](?:[^"'`]*[/\\])?_debug_ai[/\\][^"'`]*["'`]/gi,
]);

// 严禁浏览器运行期源码（src/ 等）引入 Node 开发服务器模块 static-dev-server（tools/dev-server.mjs 与测试脚本已由 isRuntimeCodeFile 放行）
const STATIC_DEV_SERVER_RUNTIME_PATTERNS = Object.freeze([
  /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)["'][^"']*(?:^|[/\\])static-dev-server(?:[/\\][^"']*)?["']/gi,
]);

// 严禁运行期非开发加载器源码导入开发态编辑器目录（editor/* 或 ft-editor/*），正式包 0 KB 剥离将致 404；合法开发加载器须命名为 *.editor.dev.js 或 *.ft-editor.dev.js
const EDITOR_RUNTIME_IMPORT_PATTERNS = Object.freeze([
  /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)["'][^"']*(?:^|[/\\])(?:ft-)?editor(?:[/\\][^"']*)?["']/gi,
]);

// FTEngine 历史过渡薄壳目录权威清单（覆盖 Stage R1 全部 23 个旧顶级薄壳目录；严防误判新 13-Domain 路径如 rendering/box-render）
export const FT_ENGINE_LEGACY_SHIM_DIRECTORIES = Object.freeze([
  'ai-kit', 'box-render', 'character-camera-rig', 'character-controller', 'ft-animation', 'ft-editor',
  'ft-pbr', 'gpu-driven-render', 'interactive-field', 'physics-kit', 'prefab-assembly', 'procedural-assets',
  'scene-spatial', 'sky-environment', 'splitscreen-ui-timeline', 'story-runtime', 'terrain-rvt', 'terrain-system',
  'traversal-optics-kit', 'vfx-runtime', 'weather-daytime', 'world-overhead-ui', 'world-scale-render',
]);

const LEGACY_SHIM_DIRECTORY_SET = new Set(FT_ENGINE_LEGACY_SHIM_DIRECTORIES);
const LEGACY_SHIM_IMPORT_SPECIFIER_PATTERN =
  /(?:(?:import|export)\s+(?:[^'"\r\n]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*|new\s+URL\s*\(\s*)['"]([^'"\r\n]+)['"]/g;
const LEGACY_SHIM_PATH_MATCH_PATTERN =
  new RegExp(`(?:^|/)ftengine/(${FT_ENGINE_LEGACY_SHIM_DIRECTORIES.join('|')})(?:/|$)`, 'i');

const SHARED_ASSETS_HARDCODE_PATTERN =
  /(?:["'`][^"'`]*[A-Za-z]:[\\/]+(?:Assets|aiworks[\\/]+openGamePrj[\\/]+SharedAssets)[^"'`]*["'`])/gi;

/**
 * 轻量剥离 JS/CSS 单行与多行注释（保留 URL 中的 ://），用于避免纯设计注释触发路径禁引误报。
 * @param {string} sourceText - 原始源码文本。
 * @returns {string} 去注释后的代码文本。
 */
function stripCodeCommentsForComplianceScan(sourceText) {
  return String(sourceText || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\r\n]*/g, '$1');
}

const PASTE_ARTIFACT_PATH_PATTERN = /(^|\/)\.dsh-vision-toolkit\//i;

/**
 * 归一化相对路径为 POSIX 斜杠格式。
 * @param {string} rawPath - 原始路径。
 * @returns {string} 归一化路径。
 */
export function normalizeRelativePath(rawPath) {
  return String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * 判断追踪文件是否处于合法 CC0 / 原创白名单中。
 * @param {string} normalizedPath - POSIX 相对路径。
 * @param {string[]} trackedFiles - 全量追踪文件列表。
 * @param {string[]} explicitWhitelist - 用户显式白名单前缀。
 * @returns {boolean} 若合法白名单返回 true。
 */
export function isWhitelistedMediaPath(normalizedPath, trackedFiles, explicitWhitelist = []) {
  const lowerPath = normalizedPath.toLowerCase();
  for (const prefix of explicitWhitelist) {
    const normalizedPrefix = normalizeRelativePath(prefix).toLowerCase();
    if (normalizedPrefix && lowerPath.startsWith(normalizedPrefix)) {
      return true;
    }
  }
  // 若同级或上级目录附带开源 CC0 许可证文件（如 FeiTuCart 的 LICENSE-kenney-car-kit.txt），且路径不含 synty/commercial，允许放行
  if (!lowerPath.includes('synty') && !lowerPath.includes('commercial')) {
    const directoryPath = path.posix.dirname(normalizedPath);
    const hasAdjacentLicense = trackedFiles.some((candidate) => {
      const candidateLower = candidate.toLowerCase();
      if (!candidateLower.includes('license') && !candidateLower.includes('cc0')) return false;
      const candidateDir = path.posix.dirname(candidate);
      return (
        directoryPath === candidateDir ||
        directoryPath.startsWith(`${candidateDir}/`) ||
        candidateDir === '.'
      );
    });
    if (hasAdjacentLicense && (lowerPath.endsWith('.glb') || lowerPath.endsWith('.png'))) {
      return true;
    }
  }
  return false;
}

/**
 * 判断某相对路径是否位于项目内嵌记忆大脑目录（SimpleFileBrain/ 或 SimpleFileBrain_<Project>/）下。
 * @param {string} normalizedPath - POSIX 相对路径。
 * @returns {boolean} 属于记忆大脑目录返回 true。
 */
export function isEmbeddedBrainPath(normalizedPath) {
  return /(^|\/)simplefilebrain(?:_[^/]+)?\//i.test(String(normalizedPath || ''));
}

/**
 * 判断某文件路径是否属于需要严格执行运行期隔离（GPL/CDN/绝对路径）的源码目录。
 * @param {string} normalizedPath - POSIX 相对路径。
 * @returns {boolean} 属于运行期源码返回 true。
 */
export function isRuntimeCodeFile(normalizedPath) {
  const lowerPath = normalizedPath.toLowerCase();
  if (isEmbeddedBrainPath(lowerPath)) return false;
  const extension = path.posix.extname(lowerPath);
  if (!RUNTIME_SOURCE_EXTENSIONS.includes(extension)) return false;
  if (lowerPath.startsWith('tools/') || lowerPath.startsWith('tests/') || lowerPath.startsWith('docs/')) {
    return false;
  }
  if (lowerPath.includes('/tools/') || lowerPath.includes('/tests/') || lowerPath.endsWith('.test.mjs')) {
    return false;
  }
  if (lowerPath.startsWith('tmp/') || lowerPath.startsWith('.trash/')) {
    return false;
  }
  return true;
}

/**
 * 收集目标仓库中的 Git 追踪文件与暂存区新增文件（支持指定历史 commit ref 用于回溯验证）。
 * @param {string} repositoryRoot - 仓库根目录。
 * @param {string} [gitRef] - 可选历史提交引用（如 `6e231d9`）。
 * @returns {{ trackedFiles: string[], stagedFiles: string[], isGitRepository: boolean }} 文件清单。
 */
export function collectRepositoryTrackedFiles(repositoryRoot, gitRef = '') {
  const resolvedRoot = path.resolve(repositoryRoot);
  if (!fs.existsSync(path.join(resolvedRoot, '.git'))) {
    return { trackedFiles: [], stagedFiles: [], isGitRepository: false };
  }

  if (gitRef) {
    const treeOutput = execFileSync(
      'git',
      ['-C', resolvedRoot, 'ls-tree', '-r', '--name-only', gitRef],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
    );
    const trackedFiles = treeOutput
      .split(/\r?\n/)
      .map((line) => normalizeRelativePath(line.trim()))
      .filter(Boolean);
    return { trackedFiles, stagedFiles: [], isGitRepository: true };
  }

  const trackedOutput = execFileSync('git', ['-C', resolvedRoot, 'ls-files'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const stagedOutput = execFileSync(
    'git',
    ['-C', resolvedRoot, 'diff', '--cached', '--name-only', '--diff-filter=ACMR'],
    { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }
  );

  const trackedFiles = trackedOutput
    .split(/\r?\n/)
    .map((line) => normalizeRelativePath(line.trim()))
    .filter(Boolean);
  const stagedFiles = stagedOutput
    .split(/\r?\n/)
    .map((line) => normalizeRelativePath(line.trim()))
    .filter(Boolean);

  return { trackedFiles, stagedFiles, isGitRepository: true };
}

/**
 * 扫描纯文本内容中的运行期红线违规（外部 CDN、Forma GPL 污染、硬编码本机资产绝对路径）。
 * @param {string} relativePath - 文件相对路径。
 * @param {string} fileContent - 文件文本内容。
 * @returns {Array<{ severity: string, category: string, file: string, detail: string }>} 违规条目列表。
 */
export function scanRuntimeSourceText(relativePath, fileContent) {
  const violations = [];
  const text = String(fileContent || '');

  for (const descriptor of EXTERNAL_CDN_SOURCE_PATTERNS) {
    descriptor.pattern.lastIndex = 0;
    const match = descriptor.pattern.exec(text);
    if (match) {
      violations.push({
        severity: 'ERROR',
        category: 'external-cdn',
        file: relativePath,
        detail: `运行期文件引入外部 CDN 链接（${descriptor.rule}）：${match[0].slice(0, 120)}`,
      });
    }
  }

  for (const formaPattern of FORMA_RUNTIME_CONTAMINATION_PATTERNS) {
    formaPattern.lastIndex = 0;
    const formaMatch = formaPattern.exec(text);
    if (formaMatch) {
      violations.push({
        severity: 'ERROR',
        category: 'gpl-forma-contamination',
        file: relativePath,
        detail: `严禁 GPL-3.0 的 Forma 进入运行期代码：${formaMatch[0]}`,
      });
      break;
    }
  }

  const codeWithoutComments = stripCodeCommentsForComplianceScan(text);
  for (const powerPattern of POWERXXX_RUNTIME_CONTAMINATION_PATTERNS) {
    powerPattern.lastIndex = 0;
    const powerMatch = powerPattern.exec(codeWithoutComments);
    if (powerMatch) {
      violations.push({
        severity: 'ERROR',
        category: 'refs-powerxxx-contamination',
        file: relativePath,
        detail: `严禁运行期源码硬引用离线参考库 refs/PowerXXX 路径：${powerMatch[0]}`,
      });
      break;
    }
  }

  const normalizedRel = normalizeRelativePath(relativePath).toLowerCase();
  const isDevEditorOwnedFile =
    /(?:^|\/)(?:editor|ft-editor)\//.test(normalizedRel) ||
    /\.(?:ft-)?editor\.dev\.(?:js|mjs)$/.test(normalizedRel) ||
    /(?:^|\/)core\/aidebugsnapshotcontract\.js$/.test(normalizedRel);
  if (!isDevEditorOwnedFile) {
    for (const gizmoPattern of AI_DEBUG_GIZMOS_RUNTIME_PATTERNS) {
      gizmoPattern.lastIndex = 0;
      const gizmoMatch = gizmoPattern.exec(codeWithoutComments);
      if (gizmoMatch) {
        violations.push({
          severity: 'ERROR',
          category: 'ai-debug-gizmos-runtime-leak',
          file: relativePath,
          detail: `运行期源码严禁引入开发态 AI Debug Gizmos（仅允许 L1 core/AiDebugSnapshotContract.js）：${gizmoMatch[0]}`,
        });
        break;
      }
    }
    for (const editorPattern of EDITOR_RUNTIME_IMPORT_PATTERNS) {
      editorPattern.lastIndex = 0;
      let editorMatch;
      while ((editorMatch = editorPattern.exec(codeWithoutComments)) !== null) {
        if (/^import\s*\(\s*["'][^"']*\.(?:ft-)?editor\.dev\.(?:js|mjs)(?:[?#][^"']*)?["']$/i.test(editorMatch[0])) continue;
        violations.push({
          severity: 'ERROR',
          category: 'editor-runtime-leak',
          file: relativePath,
          detail: `运行期源码严禁直接引入开发态编辑器模块（正式包 0 KB 剥离将致 404；开发加载器请命名为 *.editor.dev.js 或 *.ft-editor.dev.js）：${editorMatch[0]}`,
        });
        break;
      }
    }
  }

  const isInsideStaticDevServerModule = /(?:^|\/)static-dev-server\//.test(normalizedRel);
  if (!isInsideStaticDevServerModule) {
    for (const devServerPattern of STATIC_DEV_SERVER_RUNTIME_PATTERNS) {
      devServerPattern.lastIndex = 0;
      const devServerMatch = devServerPattern.exec(codeWithoutComments);
      if (devServerMatch) {
        violations.push({
          severity: 'ERROR',
          category: 'static-dev-server-runtime-leak',
          file: relativePath,
          detail: `浏览器运行期源码严禁引入 Node 开发服务器模块 static-dev-server（仅允许 tools/dev-server.mjs 使用）：${devServerMatch[0]}`,
        });
        break;
      }
    }
  }

  SHARED_ASSETS_HARDCODE_PATTERN.lastIndex = 0;
  const absoluteAssetMatch = SHARED_ASSETS_HARDCODE_PATTERN.exec(text);
  if (absoluteAssetMatch) {
    violations.push({
      severity: 'ERROR',
      category: 'hardcoded-commercial-path',
      file: relativePath,
      detail: `运行期源码硬编码本机商业资产绝对路径：${absoluteAssetMatch[0]}`,
    });
  }

  return violations;
}

/**
 * 核对仓库 .gitignore 是否具备商业资产与临时目录屏蔽规则。
 * @param {string} gitignoreText - .gitignore 原文（缺失时为空字符串）。
 * @param {boolean} isGameRepository - 是否为游戏工程仓（非游戏仓跳过商业模型目录强制要求）。
 * @returns {Array<{ severity: string, category: string, file: string, detail: string }>} 缺失规则列表。
 */
export function auditGitignoreRules(gitignoreText, isGameRepository = true) {
  const findings = [];
  const text = String(gitignoreText || '');
  if (!text.trim()) {
    findings.push({
      severity: 'ERROR',
      category: 'missing-gitignore',
      file: '.gitignore',
      detail: '仓库缺少 .gitignore 文件',
    });
    return findings;
  }
  for (const rule of REQUIRED_GITIGNORE_PATTERNS) {
    if (rule.id === 'commercial-models' && !isGameRepository) continue;
    if (!rule.matcher.test(text)) {
      findings.push({
        severity: rule.id === 'commercial-models' ? 'ERROR' : 'WARN',
        category: 'gitignore-rule-missing',
        file: '.gitignore',
        detail: `缺少必备屏蔽规则：${rule.label}`,
      });
    }
  }
  return findings;
}

/**
 * 对单个仓库执行完整的商业资产零泄漏、GPL-3.0 隔离、CDN 拦截与 .gitignore 门禁扫描。
 * @param {object} options - 扫描配置。
 * @param {string} options.repositoryRoot - 目标仓库根目录。
 * @param {string} [options.gitRef] - 可选历史 commit 引用。
 * @param {string[]} [options.whitelist] - 可选媒体白名单路径前缀。
 * @param {boolean} [options.isGameRepository] - 是否按游戏仓库执行商业目录规则（默认自动判断）。
 * @returns {{
 *   repositoryName: string,
 *   repositoryRoot: string,
 *   gitRef: string,
 *   passed: boolean,
 *   trackedFileCount: number,
 *   stagedFileCount: number,
 *   errorCount: number,
 *   warningCount: number,
 *   violations: Array<{ severity: string, category: string, file: string, detail: string }>
 * }} 扫描报告。
 */
export function runComplianceGateScan(options) {
  const repositoryRoot = path.resolve(options.repositoryRoot);
  const repositoryName = path.basename(repositoryRoot);
  const gitRef = String(options.gitRef || '').trim();
  const whitelist = Array.isArray(options.whitelist) ? options.whitelist : [];
  const { trackedFiles, stagedFiles, isGitRepository } = collectRepositoryTrackedFiles(repositoryRoot, gitRef);

  const uniqueFiles = Array.from(new Set([...trackedFiles, ...stagedFiles]));
  const isGameRepository =
    typeof options.isGameRepository === 'boolean'
      ? options.isGameRepository
      : fs.existsSync(path.join(repositoryRoot, 'index.html')) ||
        fs.existsSync(path.join(repositoryRoot, 'engine', 'index.html'));

  const violations = [];

  if (!isGitRepository) {
    violations.push({
      severity: 'WARN',
      category: 'not-git-repo',
      file: '.',
      detail: '目标目录不是 Git 仓库，已跳过 git ls-files 检查',
    });
  }

  // 1. 核对 .gitignore 必备隔离规则
  let gitignoreText = '';
  if (gitRef && isGitRepository) {
    try {
      gitignoreText = execFileSync('git', ['-C', repositoryRoot, 'show', `${gitRef}:.gitignore`], {
        encoding: 'utf8',
      });
    } catch {
      gitignoreText = '';
    }
  } else {
    const gitignorePath = path.join(repositoryRoot, '.gitignore');
    if (fs.existsSync(gitignorePath)) {
      gitignoreText = fs.readFileSync(gitignorePath, 'utf8');
    }
  }
  violations.push(...auditGitignoreRules(gitignoreText, isGameRepository));

  // 1.5 检查内嵌记忆大脑 SimpleFileBrain/ 是否误建嵌套 .git 仓库（决策 #25 严禁嵌套子仓）
  if (!gitRef && fs.existsSync(path.join(repositoryRoot, 'SimpleFileBrain', '.git'))) {
    violations.push({
      severity: 'ERROR',
      category: 'brain-nested-git',
      file: 'SimpleFileBrain/.git',
      detail: '内嵌项目记忆大脑 SimpleFileBrain/ 严禁包含嵌套 .git 仓库',
    });
  }

  // 2. 扫描追踪文件与暂存区：商业二进制媒体、SharedAssets 混入、粘贴截图残留
  for (const relativePath of uniqueFiles) {
    const lowerPath = relativePath.toLowerCase();
    const extension = path.posix.extname(lowerPath);

    if (PASTE_ARTIFACT_PATH_PATTERN.test(relativePath)) {
      violations.push({
        severity: 'ERROR',
        category: 'debug-artifact-leak',
        file: relativePath,
        detail: '检测到工具调试截图/粘贴残留目录入库（.dsh-vision-toolkit）',
      });
      continue;
    }

    // 决策 #25：项目内嵌记忆大脑 SimpleFileBrain/ 放行纯文本记忆档案（.md/.txt/.json/.csv/.gitignore），严格拦截任何二进制商业/媒体资产（不受根目录 LICENSE 白名单豁免）
    if (isEmbeddedBrainPath(lowerPath)) {
      if (BLOCKED_BRAIN_BINARY_EXTENSIONS.includes(extension)) {
        violations.push({
          severity: 'ERROR',
          category: 'brain-binary-asset-leak',
          file: relativePath,
          detail: `内嵌记忆大脑 SimpleFileBrain/ 严禁混入二进制商业/媒体资产（${extension}）`,
        });
      }
      continue;
    }

    if (lowerPath.startsWith('sharedassets/') || lowerPath.includes('/sharedassets/')) {
      violations.push({
        severity: 'ERROR',
        category: 'shared-assets-tracked',
        file: relativePath,
        detail: 'SharedAssets 商业公共库严禁提交至公开 Git 仓库',
      });
      continue;
    }

    // 特别检查商业贴图目录（assets/textures/synty 或 assets/textures/*.png/.ktx2）
    const isCommercialTexture =
      (lowerPath.includes('assets/textures/') || lowerPath.includes('synty/')) &&
      (extension === '.png' || extension === '.jpg' || extension === '.jpeg' || extension === '.webp' || extension === '.ktx2');

    if (
      (BLOCKED_COMMERCIAL_EXTENSIONS.includes(extension) || isCommercialTexture) &&
      !isWhitelistedMediaPath(relativePath, uniqueFiles, whitelist)
    ) {
      violations.push({
        severity: 'ERROR',
        category: 'commercial-asset-leak',
        file: relativePath,
        detail: `检测到非白名单商业/大型媒体文件入库（${extension || 'media'}）`,
      });
      continue;
    }

    // 3. 仅在工作区模式（非历史 tree）或通过 git show 扫描运行期源码的 CDN / GPL / 硬编码路径
    if (isRuntimeCodeFile(relativePath)) {
      let fileContent = '';
      if (gitRef && isGitRepository) {
        try {
          fileContent = execFileSync('git', ['-C', repositoryRoot, 'show', `${gitRef}:${relativePath}`], {
            encoding: 'utf8',
            maxBuffer: 4 * 1024 * 1024,
          });
        } catch {
          fileContent = '';
        }
      } else {
        const absolutePath = path.join(repositoryRoot, relativePath);
        if (fs.existsSync(absolutePath)) {
          try {
            const fileStat = fs.statSync(absolutePath);
            if (fileStat.isFile() && fileStat.size <= 2 * 1024 * 1024) {
              fileContent = fs.readFileSync(absolutePath, 'utf8');
            }
          } catch {
            fileContent = '';
          }
        }
      }
      if (fileContent) {
        violations.push(...scanRuntimeSourceText(relativePath, fileContent));
      }
    }
  }

  if (!gitRef && options.sourceCopyGuard !== false) {
    const copyReport = scanCrossRepoSourceCopies(repositoryRoot, {
      forbidVendorCopy: Boolean(options.forbidVendorCopy),
      sourceRepos: options.sourceRepos,
    });
    violations.push(...copyReport.violations);
  }
  const errorCount = violations.filter((item) => item.severity === 'ERROR').length;
  const warningCount = violations.filter((item) => item.severity === 'WARN').length;

  return {
    repositoryName,
    repositoryRoot,
    gitRef,
    passed: errorCount === 0,
    trackedFileCount: trackedFiles.length,
    stagedFileCount: stagedFiles.length,
    errorCount,
    warningCount,
    violations,
  };
}

/**
 * 扫描目标游戏仓库（src/ 源码与 ft-engine.sync.json 清单）中对 FTEngine 历史过渡薄壳目录的旧路径引用。
 * 精准区分旧薄壳路径（如 FTEngine/box-render/...、FTEngine/ft-pbr/...）与新 13-Domain 标准路径（如 FTEngine/rendering/box-render/...），杜绝假阳性。
 * @param {string} repositoryRoot - 目标游戏仓库根目录。
 * @param {object} [options] - 可选配置。
 * @param {string[]} [options.scanDirs=['src']] - 扫描源码子目录（相对仓库根，默认 ['src']）。
 * @param {boolean} [options.checkSyncManifest=true] - 是否同步审计根目录 ft-engine.sync.json 的 modules 列表。
 * @returns {{
 *   repositoryName: string,
 *   repositoryRoot: string,
 *   passed: boolean,
 *   scannedFileCount: number,
 *   totalReferences: number,
 *   matchedShimNames: string[],
 *   references: Array<{ file: string, line: number, shim: string, rawSpecifier: string, source: 'import' | 'sync-manifest' }>
 * }} 扫描报告（totalReferences === 0 即 PASS）。
 */
export function scanLegacyShimImports(repositoryRoot, options = {}) {
  const resolvedRoot = path.resolve(repositoryRoot);
  const repositoryName = path.basename(resolvedRoot);
  const scanDirs = Array.isArray(options.scanDirs) && options.scanDirs.length > 0 ? options.scanDirs : ['src', 'engine'];
  const checkSyncManifest = options.checkSyncManifest !== false;
  const references = [];
  const matchedShims = new Set();
  let scannedFileCount = 0;

  const walkSourceDirectory = (currentDirectory) => {
    if (!fs.existsSync(currentDirectory)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(currentDirectory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const lowerName = entry.name.toLowerCase();
      if (['node_modules', '.git', '.trash', 'tmp', 'vendor', 'simplefilebrain'].includes(lowerName)) {
        continue;
      }
      const fullPath = path.join(currentDirectory, entry.name);
      if (entry.isDirectory()) {
        walkSourceDirectory(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(lowerName);
      if (!['.js', '.mjs', '.cjs', '.ts', '.html', '.htm'].includes(ext)) continue;

      scannedFileCount += 1;
      const relPath = normalizeRelativePath(path.relative(resolvedRoot, fullPath));
      let rawText = '';
      try {
        rawText = fs.readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }
      const stripped = ext === '.html' || ext === '.htm'
        ? rawText
        : stripCodeCommentsForComplianceScan(rawText);
      const lines = stripped.split(/\r?\n/);
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        const lineText = lines[lineIdx];
        LEGACY_SHIM_IMPORT_SPECIFIER_PATTERN.lastIndex = 0;
        let match;
        while ((match = LEGACY_SHIM_IMPORT_SPECIFIER_PATTERN.exec(lineText)) !== null) {
          const specifier = String(match[1] || '').trim().replace(/\\/g, '/');
          const shimMatch = LEGACY_SHIM_PATH_MATCH_PATTERN.exec(specifier);
          if (shimMatch) {
            const shimName = shimMatch[1].toLowerCase();
            matchedShims.add(shimName);
            references.push({
              file: relPath,
              line: lineIdx + 1,
              shim: shimName,
              rawSpecifier: specifier,
              source: 'import',
            });
          }
        }
      }
    }
  };

  for (const dirName of scanDirs) {
    walkSourceDirectory(path.join(resolvedRoot, dirName));
  }

  // 同步审计根目录 ft-engine.sync.json 是否仍在 modules 中声明旧 1 段薄壳名
  if (checkSyncManifest) {
    const manifestPath = path.join(resolvedRoot, 'ft-engine.sync.json');
    if (fs.existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        const modules = Array.isArray(parsed?.modules) ? parsed.modules : [];
        for (const modSpec of modules) {
          const normalizedMod = String(modSpec || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
          if (LEGACY_SHIM_DIRECTORY_SET.has(normalizedMod)) {
            matchedShims.add(normalizedMod);
            references.push({
              file: 'ft-engine.sync.json',
              line: 1,
              shim: normalizedMod,
              rawSpecifier: String(modSpec),
              source: 'sync-manifest',
            });
          }
        }
      } catch {
        // 忽略损坏 JSON，由 sync-ft-engine 自身校验报错
      }
    }
  }

  return {
    repositoryName,
    repositoryRoot: resolvedRoot,
    passed: references.length === 0,
    scannedFileCount,
    totalReferences: references.length,
    matchedShimNames: Array.from(matchedShims).sort(),
    references,
  };
}
