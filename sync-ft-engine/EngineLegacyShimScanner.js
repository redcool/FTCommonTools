// EngineLegacyShimScanner.js — FTEngine 内容指纹计算、版本读取、报告格式化与 23 个历史薄壳 0 引用扫描核心单元。
// 遵循 SPEC-ENG-KISS-001 规范：零反向导入调度器、模块内自洽、零跨模块 import、无隐式全局可变状态。

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_SYNC_MANIFEST_NAME = 'ft-engine.sync.json';
export const DEFAULT_LOCK_FILE_NAME = '.ft-engine-sync-lock.json';
export const DEFAULT_TARGET_DIRECTORY = 'vendor/FTEngine';
export const SYNC_LOCK_SCHEMA_VERSION = 1;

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
 * 计算 Buffer 的 SHA-256 十六进制摘要。
 * @param {Buffer | Uint8Array} buffer - 文件字节缓冲。
 * @returns {string} 小写十六进制 SHA-256 字符串。
 */
export function computeBufferSha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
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
