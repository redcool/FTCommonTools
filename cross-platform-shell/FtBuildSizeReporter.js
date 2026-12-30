// FtBuildSizeReporter.js — 离线产物包体构成分析器（<=240L，零跨模块 import，零第三方依赖）。
// 职责：按 engineJs / gameJs / models / textures / audio / dataJson / other 七大类别汇总字节数、占比、
// Top-15 最大文件及 5 大跨端平台包体预算预警，输出结构化 JSON 供 Unity 风格构建界面直接渲染。

import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

export const BUILD_SIZE_CATEGORIES = Object.freeze([
  'engineJs',
  'gameJs',
  'models',
  'textures',
  'audio',
  'dataJson',
  'other',
]);

const MB = 1024 * 1024;

export const PLATFORM_SIZE_BUDGETS = Object.freeze({
  web_static: Object.freeze({ label: 'Web / HTML5 离线包', warnBytes: 30 * MB, limitBytes: 80 * MB }),
  android_capacitor: Object.freeze({ label: 'Android (Capacitor / AAB)', warnBytes: 80 * MB, limitBytes: 150 * MB }),
  ios_capacitor: Object.freeze({ label: 'iOS (Capacitor / Xcode)', warnBytes: 80 * MB, limitBytes: 200 * MB }),
  desktop_tauri: Object.freeze({ label: 'PC / Steam / SteamDeck (Tauri 2)', warnBytes: 250 * MB, limitBytes: 1024 * MB }),
  minigame_adapter: Object.freeze({ label: '微信 / 抖音小游戏主包', warnBytes: Math.round(3.5 * MB), limitBytes: 4 * MB }),
});

const MODEL_EXTENSIONS = new Set(['.glb', '.gltf', '.ftvm', '.ftvg', '.obj', '.fbx']);
const TEXTURE_EXTENSIONS = new Set(['.ktx2', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.dds', '.hdr', '.exr', '.bmp']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.ogg', '.wav', '.m4a', '.aac', '.flac', '.ftaud']);
const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.wgsl', '.wasm']);

/** 按相对 POSIX 路径判定产物文件所属的 7 大包体类别。 */
export function classifyBuildAssetCategory(relativePosixPath) {
  const norm = String(relativePosixPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const lower = norm.toLowerCase();
  const ext = path.posix.extname(lower);

  if (ext === '.json') return 'dataJson';
  if (lower.endsWith('.ftwater.bin')) return 'textures';
  if (lower.endsWith('.mlet.bin')) return 'models';
  if (MODEL_EXTENSIONS.has(ext)) return 'models';
  if (TEXTURE_EXTENSIONS.has(ext)) return 'textures';
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
  if (ext === '.bin') {
    if (/(?:^|\/)(?:glb|models?|hlod|ftvm|meshes)(?:\/|$)/.test(lower)) return 'models';
    if (/(?:^|\/)(?:textures?|water|luts?)(?:\/|$)/.test(lower)) return 'textures';
  }
  if (CODE_EXTENSIONS.has(ext)) {
    const isEngineOrCommon =
      lower.startsWith('_ft_engine/') ||
      lower.startsWith('_ft_common/') ||
      lower.startsWith('vendor/ftengine/') ||
      lower.startsWith('vendor/ftcommontools/');
    return isEngineOrCommon ? 'engineJs' : 'gameJs';
  }
  return 'other';
}

export function formatBytesHuman(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < MB) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / MB).toFixed(2)} MB`;
}

async function listFilesWithSize(rootDir) {
  const items = [];
  async function walk(curDir) {
    const entries = await readdir(curDir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(curDir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const st = await stat(full);
        const rel = path.relative(rootDir, full).replace(/\\/g, '/');
        items.push({ path: rel, bytes: st.size, category: classifyBuildAssetCategory(rel) });
      }
    }
  }
  await walk(rootDir);
  return items;
}

/** 分析离线产物目录包体构成、Top-N 大文件与目标平台预算状态。 */
export async function analyzeBuildOutputSize(outputDirectory, options = {}) {
  const resolvedRoot = path.resolve(outputDirectory);
  const profile = String(options.profile || 'web_static').trim().toLowerCase();
  const topN = Math.max(1, Math.min(50, Math.floor(Number(options.topN) || 15)));
  const preset = PLATFORM_SIZE_BUDGETS[profile] || PLATFORM_SIZE_BUDGETS.web_static;
  const limitBytes = Number(options.budgetOverrideBytes) > 0 ? Math.floor(Number(options.budgetOverrideBytes)) : preset.limitBytes;
  const warnBytes = Math.min(limitBytes, Number(options.warnOverrideBytes) > 0 ? Math.floor(Number(options.warnOverrideBytes)) : preset.warnBytes);

  const allFiles = await listFilesWithSize(resolvedRoot);
  const totalBytes = allFiles.reduce((acc, f) => acc + f.bytes, 0);

  const bucketAccum = {};
  for (const cat of BUILD_SIZE_CATEGORIES) {
    bucketAccum[cat] = { bytes: 0, fileCount: 0, ratio: 0, percent: 0, formatted: '0 B' };
  }
  for (const file of allFiles) {
    const bucket = bucketAccum[file.category] || bucketAccum.other;
    bucket.bytes += file.bytes;
    bucket.fileCount += 1;
  }
  for (const cat of BUILD_SIZE_CATEGORIES) {
    const b = bucketAccum[cat];
    b.ratio = totalBytes > 0 ? Number((b.bytes / totalBytes).toFixed(4)) : 0;
    b.percent = totalBytes > 0 ? Number(((b.bytes / totalBytes) * 100).toFixed(2)) : 0;
    b.formatted = formatBytesHuman(b.bytes);
  }

  const sortedDesc = [...allFiles].sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  const topFiles = sortedDesc.slice(0, topN).map((item) => ({
    path: item.path,
    category: item.category,
    bytes: item.bytes,
    formatted: formatBytesHuman(item.bytes),
    ratio: totalBytes > 0 ? Number((item.bytes / totalBytes).toFixed(4)) : 0,
    percent: totalBytes > 0 ? Number(((item.bytes / totalBytes) * 100).toFixed(2)) : 0,
  }));

  const usageRatio = limitBytes > 0 ? Number((totalBytes / limitBytes).toFixed(4)) : 0;
  const warnings = [];
  let status = 'ok';
  if (totalBytes > limitBytes) {
    status = 'exceeded';
    warnings.push(
      `包体总大小 ${formatBytesHuman(totalBytes)} 超过 ${preset.label} 预算红线 ${formatBytesHuman(limitBytes)}（超出 ${formatBytesHuman(totalBytes - limitBytes)}）`
    );
  } else if (totalBytes >= warnBytes) {
    status = 'warning';
    warnings.push(
      `包体总大小 ${formatBytesHuman(totalBytes)} 已接近 ${preset.label} 预警水位 ${formatBytesHuman(warnBytes)}（上限 ${formatBytesHuman(limitBytes)}）`
    );
  }
  if (profile === 'minigame_adapter' && bucketAccum.engineJs.bytes + bucketAccum.gameJs.bytes > 2 * MB) {
    warnings.push('小游戏主包 JS 代码超过 2 MB，建议启用分包加载（subpackages）');
  }

  return {
    profile,
    profileLabel: preset.label,
    outputDirectory: resolvedRoot,
    totalFiles: allFiles.length,
    totalBytes,
    totalFormatted: formatBytesHuman(totalBytes),
    categories: bucketAccum,
    topFiles,
    budget: {
      warnBytes,
      limitBytes,
      usageRatio,
      status,
      warnings,
    },
    analyzedAt: new Date().toISOString(),
  };
}
