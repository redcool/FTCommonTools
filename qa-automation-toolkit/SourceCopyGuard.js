// SourceCopyGuard.js — ComplianceGateScanner 纯核心子单元（零跨模块 import，零第三方依赖）。
// 职责：执行跨仓防源码拷贝红灯门禁（原始字节 + 去注释归一化双层 SHA-256 哈希查重），内置 3 道精准防误报护栏：
//   1. 豁免 <512B 或去注释有效代码行 <15 行的薄桶/重导出门面文件（如 index.js）；
//   2. 放行第三方 vendor/three/**、vendor/jsm/** 与测试/临时/记忆/示例目录；
//   3. 分级阻断：
//      - M1 起对「FTEngine <-> FTCommonTools 互拷」及「游戏仓非 vendor/ 路径私拷中台源码」直接 ERROR 红灯阻断；
//      - M1~M4 默认对既有游戏仓 vendor/FTEngine/** & vendor/FTCommonTools/** 打 WARNING（不误伤 5 仓现行运行态）；
//      - 开启 forbidVendorCopy=true（--forbid-vendor-copy，M5 切仓后启用）全面升级为 ERROR 红灯阻断。

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SOURCE_COPY_MIN_BYTES = 512;
export const SOURCE_COPY_MIN_EFFECTIVE_LINES = 15;

const SOURCE_CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts']);
const IGNORED_DIRECTORY_SEGMENTS = new Set([
  '.git',
  'node_modules',
  'tmp',
  '.trash',
  'simplefilebrain',
  'docs',
  'examples',
  'dist',
  'dist-web',
]);
const THIRD_PARTY_VENDOR_PATTERN = /(?:^|\/)vendor\/(?:three|jsm)\//i;
const LEGACY_MIDDLEWARE_VENDOR_PATTERN = /(?:^|\/)vendor\/(?:ftengine|ftcommontools)\//i;

function normalizePosixPath(rawPath) {
  return String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * 剥离注释与多余空白并抽取有效非空代码行，用于识别改名/加注释变体拷贝并做薄桶行数判定。
 * @param {string} sourceText - 原始 JS/MJS 源码。
 * @returns {{ normalizedText: string, effectiveLineCount: number }} 归一化文本与有效代码行数。
 */
export function normalizeSourceForCopyHash(sourceText) {
  const withoutComments = String(sourceText || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\r\n]*/g, '$1');
  const effectiveLines = withoutComments
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .filter((line) => line.length > 0);
  return {
    normalizedText: effectiveLines.join('\n'),
    effectiveLineCount: effectiveLines.length,
  };
}

/**
 * 计算单份源码的双层 SHA-256 指纹（rawSha256 + normalizedSha256），同时应用薄桶护栏。
 * @param {Buffer} rawBuffer - 原始文件字节。
 * @returns {{ eligible: boolean, byteLength: number, effectiveLineCount: number, rawSha256: string, normalizedSha256: string }} 指纹对象。
 */
export function computeDualSourceFingerprint(rawBuffer) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer || '');
  const byteLength = buf.byteLength;
  if (byteLength < SOURCE_COPY_MIN_BYTES) {
    return { eligible: false, byteLength, effectiveLineCount: 0, rawSha256: '', normalizedSha256: '' };
  }
  const { normalizedText, effectiveLineCount } = normalizeSourceForCopyHash(buf.toString('utf8'));
  if (effectiveLineCount < SOURCE_COPY_MIN_EFFECTIVE_LINES) {
    return { eligible: false, byteLength, effectiveLineCount, rawSha256: '', normalizedSha256: '' };
  }
  return {
    eligible: true,
    byteLength,
    effectiveLineCount,
    rawSha256: createHash('sha256').update(buf).digest('hex'),
    normalizedSha256: createHash('sha256').update(normalizedText, 'utf8').digest('hex'),
  };
}

function shouldSkipCopyScanRelativePath(relPosix) {
  const lower = relPosix.toLowerCase();
  if (lower.endsWith('.test.mjs') || lower.endsWith('.test.js') || lower.endsWith('.test.cjs')) {
    return true;
  }
  const ext = path.posix.extname(lower);
  if (!SOURCE_CODE_EXTENSIONS.has(ext)) return true;
  const segments = lower.split('/');
  for (const seg of segments.slice(0, -1)) {
    if (IGNORED_DIRECTORY_SEGMENTS.has(seg) || seg.startsWith('simplefilebrain_')) return true;
  }
  if (THIRD_PARTY_VENDOR_PATTERN.test(lower)) return true;
  return false;
}

function collectEligibleSourceFiles(repoRoot) {
  const resolvedRoot = path.resolve(repoRoot);
  if (!fs.existsSync(resolvedRoot)) return [];
  const files = [];
  function walk(currentDir) {
    let entries = [];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const lowerName = entry.name.toLowerCase();
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORY_SEGMENTS.has(lowerName) || lowerName.startsWith('simplefilebrain_')) continue;
        walk(path.join(currentDir, entry.name));
      } else if (entry.isFile()) {
        const full = path.join(currentDir, entry.name);
        const rel = normalizePosixPath(path.relative(resolvedRoot, full));
        if (!shouldSkipCopyScanRelativePath(rel)) {
          files.push({ rel, full });
        }
      }
    }
  }
  walk(resolvedRoot);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return files;
}

/**
 * 为一组中台真源仓（FTEngine / FTCommonTools）构建双层 SHA-256 哈希索引。
 * @param {Array<{ name: string, root: string }>} sourceRepos - 真源仓列表。
 * @returns {{ byRawHash: Map<string, { repoName: string, file: string }>, byNormalizedHash: Map<string, { repoName: string, file: string }>, indexedFileCount: number }} 哈希索引。
 */
export function buildCanonicalSourceHashIndex(sourceRepos) {
  const byRawHash = new Map();
  const byNormalizedHash = new Map();
  let indexedFileCount = 0;

  for (const repo of sourceRepos || []) {
    if (!repo || !repo.root || !fs.existsSync(repo.root)) continue;
    const files = collectEligibleSourceFiles(repo.root);
    for (const item of files) {
      let buf;
      try {
        buf = fs.readFileSync(item.full);
      } catch {
        continue;
      }
      const fp = computeDualSourceFingerprint(buf);
      if (!fp.eligible) continue;
      indexedFileCount += 1;
      const meta = { repoName: repo.name, file: item.rel };
      if (!byRawHash.has(fp.rawSha256)) byRawHash.set(fp.rawSha256, meta);
      if (!byNormalizedHash.has(fp.normalizedSha256)) byNormalizedHash.set(fp.normalizedSha256, meta);
    }
  }

  return { byRawHash, byNormalizedHash, indexedFileCount };
}

/**
 * 扫描目标仓库是否存在非法跨仓拷贝中台（FTEngine / FTCommonTools）源码的行为。
 * @param {string} repositoryRoot - 目标仓库根目录。
 * @param {object} [options] - 扫描配置。
 * @param {Array<{ name: string, root: string }>} [options.sourceRepos] - 显式覆盖中台真源仓列表（默认自动探测同级 FTEngine & FTCommonTools）。
 * @param {boolean} [options.forbidVendorCopy=false] - M5 开关：为 true 时将游戏仓 vendor/FTEngine & vendor/FTCommonTools 升级为 ERROR 红灯。
 * @param {string[]} [options.candidateRelativeFiles] - 可选限定扫描的相对文件路径列表（默认扫描整个目标仓源码）。
 * @returns {{
 *   repositoryName: string,
 *   passed: boolean,
 *   indexedCanonicalFiles: number,
 *   scannedFiles: number,
 *   errorCount: number,
 *   warningCount: number,
 *   violations: Array<{ severity: 'ERROR' | 'WARNING', category: string, file: string, detail: string }>
 * }} 扫描报告。
 */
export function scanCrossRepoSourceCopies(repositoryRoot, options = {}) {
  const resolvedTarget = path.resolve(repositoryRoot);
  const repositoryName = path.basename(resolvedTarget);
  const parentWorkspace = path.dirname(resolvedTarget);

  const defaultSourceRepos = [
    { name: 'FTEngine', root: path.join(parentWorkspace, 'FTEngine') },
    { name: 'FTCommonTools', root: path.join(parentWorkspace, 'FTCommonTools') },
  ];
  const configuredSources = Array.isArray(options.sourceRepos) ? options.sourceRepos : defaultSourceRepos;
  // 自动排除被扫描目标自身，避免自匹配（FTEngine 仅比对 FTCommonTools，游戏仓同时比对两座中台）
  const activeSources = configuredSources.filter(
    (repo) => repo && repo.root && path.resolve(repo.root) !== resolvedTarget && fs.existsSync(repo.root)
  );

  if (activeSources.length === 0) {
    return {
      repositoryName,
      passed: true,
      indexedCanonicalFiles: 0,
      scannedFiles: 0,
      errorCount: 0,
      warningCount: 0,
      violations: [],
    };
  }

  const index = buildCanonicalSourceHashIndex(activeSources);
  const forbidVendorCopy = Boolean(options.forbidVendorCopy);
  const isMiddlewareRepo =
    repositoryName.toLowerCase() === 'ftengine' || repositoryName.toLowerCase() === 'ftcommontools';

  const targetFiles = Array.isArray(options.candidateRelativeFiles)
    ? options.candidateRelativeFiles
        .map((rel) => normalizePosixPath(rel))
        .filter((rel) => !shouldSkipCopyScanRelativePath(rel))
        .map((rel) => ({ rel, full: path.join(resolvedTarget, rel) }))
        .filter((item) => fs.existsSync(item.full) && fs.statSync(item.full).isFile())
    : collectEligibleSourceFiles(resolvedTarget);

  const violations = [];
  let scannedFiles = 0;

  for (const item of targetFiles) {
    let buf;
    try {
      buf = fs.readFileSync(item.full);
    } catch {
      continue;
    }
    const fp = computeDualSourceFingerprint(buf);
    if (!fp.eligible) continue;
    scannedFiles += 1;

    const rawHit = index.byRawHash.get(fp.rawSha256);
    const normHit = rawHit ? null : index.byNormalizedHash.get(fp.normalizedSha256);
    const hit = rawHit || normHit;
    if (!hit) continue;

    const matchKind = rawHit ? 'raw-sha256' : 'normalized-sha256';
    const lowerRel = item.rel.toLowerCase();
    const isLegacyVendorMiddleware = LEGACY_MIDDLEWARE_VENDOR_PATTERN.test(lowerRel);

    if (!isMiddlewareRepo && isLegacyVendorMiddleware && !forbidVendorCopy) {
      violations.push({
        severity: 'WARN',
        category: 'legacy-vendor-middleware-copy',
        file: item.rel,
        detail: `检测到 M1~M4 过渡期 vendor 拷贝（${matchKind} 命中 ${hit.repoName}/${hit.file}）；Phase M5 切换零拷贝并开启 --forbid-vendor-copy 后将转为红灯阻断`,
      });
    } else {
      violations.push({
        severity: 'ERROR',
        category: isMiddlewareRepo ? 'cross-middleware-source-copy' : 'forbidden-source-copy',
        file: item.rel,
        detail: `检测到违规跨仓源码拷贝（${matchKind} 命中唯一真源 ${hit.repoName}/${hit.file}，违反三层零拷贝铁律）`,
      });
    }
  }

  const errorCount = violations.filter((v) => v.severity === 'ERROR').length;
  const warningCount = violations.filter((v) => v.severity === 'WARN').length;
  return {
    repositoryName,
    passed: errorCount === 0,
    indexedCanonicalFiles: index.indexedFileCount,
    scannedFiles,
    errorCount,
    warningCount,
    violations,
  };
}
