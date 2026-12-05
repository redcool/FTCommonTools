// SharedAssetsCatalog.js — 工作区公共资源库（SharedAssets）总索引 catalog.json 与 CATALOG.md 的纯逻辑读写与渲染模块。
// 设计目标：全工作室统一资产索引契约，查库跳过重复转换，零跨模块依赖。

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const SHARED_ASSETS_CATALOG_SCHEMA_VERSION = 1;
export const SHARED_ASSETS_URL_PREFIX = '/shared-assets';

/**
 * 规范化公共资源库内的相对路径（统一正斜杠、去除首尾斜杠并拦截越界段）。
 * @param {string} rawRelativePath - 原始相对路径。
 * @returns {string} 规范化后的相对路径。
 */
export function normalizeCatalogRelativePath(rawRelativePath) {
  if (typeof rawRelativePath !== 'string' || !rawRelativePath.trim()) {
    throw new Error('公共资源库相对路径不能为空');
  }
  const normalized = rawRelativePath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '..' || segment === '.')) {
    throw new Error(`公共资源库相对路径禁止包含相对跳转段：${rawRelativePath}`);
  }
  return normalized;
}

/**
 * 根据相对路径构造标准 `/shared-assets/...` 开发与发版统一 URL。
 * @param {string} relativePath - 相对 SharedAssets 根目录的路径。
 * @returns {string} 统一访问 URL。
 */
export function buildSharedAssetUrl(relativePath) {
  return `${SHARED_ASSETS_URL_PREFIX}/${normalizeCatalogRelativePath(relativePath)}`;
}

/**
 * 构造空的公共资源库总索引对象。
 * @param {string} [timestampIso] - 可选时间戳（便于测试确定性输出）。
 * @returns {object} 空索引结构。
 */
export function createEmptySharedAssetsCatalog(timestampIso = new Date().toISOString()) {
  return {
    schemaVersion: SHARED_ASSETS_CATALOG_SCHEMA_VERSION,
    updatedAt: timestampIso,
    entries: [],
  };
}

/**
 * 根据资产类别、资源包名与资产名生成稳定的公共资产 ID（如 `synty-apocalypse/SM_Prop_Car_Wrecked_01`）。
 * @param {string} packName - 资源包短名。
 * @param {string} assetName - 资产主名（不含扩展名）。
 * @returns {string} 规范化的资产 ID。
 */
export function buildSharedAssetId(packName, assetName) {
  const cleanPack = String(packName || 'general').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const cleanName = String(assetName || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleanName) {
    throw new Error('构建资产 ID 时 assetName 不能为空');
  }
  return `${cleanPack}/${cleanName}`;
}

/**
 * 在总索引中查找匹配资产条目（支持按 id、outputPath/glbPath 或 pack+name+kind 检索）。
 * @param {object} catalog - 总索引对象。
 * @param {{ id?: string, outputPath?: string, glbPath?: string, pack?: string, name?: string, kind?: string }} query - 查询条件。
 * @returns {object | null} 命中的条目或 null。
 */
export function findSharedCatalogEntry(catalog, query) {
  const entries = Array.isArray(catalog?.entries) ? catalog.entries : [];
  if (!query || typeof query !== 'object') return null;

  if (query.id) {
    const byId = entries.find((entry) => entry.id === query.id);
    if (byId) return byId;
  }

  const targetRelativePath = query.outputPath || query.glbPath;
  if (targetRelativePath) {
    const normalizedTarget = normalizeCatalogRelativePath(targetRelativePath);
    const byPath = entries.find(
      (entry) => entry.outputPath === normalizedTarget || entry.glbPath === normalizedTarget
    );
    if (byPath) return byPath;
  }

  if (query.pack && query.name) {
    const byPackAndName = entries.find(
      (entry) =>
        entry.pack === query.pack &&
        entry.name === query.name &&
        (!query.kind || entry.kind === query.kind)
    );
    if (byPackAndName) return byPackAndName;
  }

  return null;
}

/**
 * 判断某资产是否已存在于索引中且磁盘实体文件完整可用（用于查库跳过重复转换）。
 * @param {object} catalog - 总索引对象。
 * @param {string} sharedRootDirectory - SharedAssets 磁盘根目录。
 * @param {{ id?: string, outputPath?: string, glbPath?: string, pack?: string, name?: string, kind?: string }} query - 查询条件。
 * @returns {{ hit: boolean, entry: object | null, absoluteOutputPath: string | null }} 缓存命中结果。
 */
export function checkSharedCatalogCacheHit(catalog, sharedRootDirectory, query) {
  const entry = findSharedCatalogEntry(catalog, query);
  if (!entry) {
    return { hit: false, entry: null, absoluteOutputPath: null };
  }
  const relativeOutputPath = entry.outputPath || entry.glbPath;
  if (!relativeOutputPath) {
    return { hit: false, entry, absoluteOutputPath: null };
  }
  const absoluteOutputPath = path.resolve(sharedRootDirectory, relativeOutputPath);
  if (!existsSync(absoluteOutputPath)) {
    return { hit: false, entry, absoluteOutputPath };
  }
  // 若条目包含优化贴图变体，校验全部变体文件均存在，避免残缺缓存被误复用
  if (Array.isArray(entry.variants) && entry.variants.length > 0) {
    const allVariantsExist = entry.variants.every((variant) =>
      variant?.path ? existsSync(path.resolve(sharedRootDirectory, variant.path)) : false
    );
    if (!allVariantsExist) {
      return { hit: false, entry, absoluteOutputPath };
    }
  }
  return { hit: true, entry, absoluteOutputPath };
}

/**
 * 新增或更新公共资源索引条目（按 kind -> pack -> id 稳定排序，避免无意义 diff 抖动）。
 * @param {object} catalog - 原索引对象。
 * @param {object} incomingEntry - 待写入的条目对象。
 * @param {string} [timestampIso] - 更新时间戳。
 * @returns {object} 更新后的新索引对象。
 */
export function upsertSharedCatalogEntry(catalog, incomingEntry, timestampIso = new Date().toISOString()) {
  if (!incomingEntry || typeof incomingEntry !== 'object') {
    throw new Error('待写入的公共资源条目必须为对象');
  }
  const entryId = incomingEntry.id || buildSharedAssetId(incomingEntry.pack, incomingEntry.name);
  const relativeOutputPath = incomingEntry.outputPath || incomingEntry.glbPath;
  if (!relativeOutputPath) {
    throw new Error(`公共资源条目 ${entryId} 缺少 outputPath 或 glbPath`);
  }
  const normalizedOutputPath = normalizeCatalogRelativePath(relativeOutputPath);

  const existingEntries = Array.isArray(catalog?.entries) ? catalog.entries : [];
  const existingEntry = existingEntries.find((entry) => entry.id === entryId);

  const mergedEntry = {
    ...(existingEntry || {}),
    ...incomingEntry,
    id: entryId,
    outputPath: normalizedOutputPath,
    url: buildSharedAssetUrl(normalizedOutputPath),
    status: incomingEntry.status || 'ready',
    updatedAt: timestampIso,
  };

  if (mergedEntry.kind === 'static' || mergedEntry.kind === 'character') {
    mergedEntry.glbPath = normalizedOutputPath;
  }
  if (mergedEntry.rawPath) {
    mergedEntry.rawPath = normalizeCatalogRelativePath(mergedEntry.rawPath);
  }
  if (Array.isArray(mergedEntry.variants)) {
    mergedEntry.variants = mergedEntry.variants.map((variant) => ({
      ...variant,
      path: normalizeCatalogRelativePath(variant.path),
      url: buildSharedAssetUrl(variant.path),
    }));
  }
  if (Array.isArray(mergedEntry.lods)) {
    mergedEntry.lods = mergedEntry.lods.map((lodEntry) => ({
      ...lodEntry,
      glbPath: normalizeCatalogRelativePath(lodEntry.glbPath),
      url: buildSharedAssetUrl(lodEntry.glbPath),
    }));
  }

  const nextEntries = existingEntries.filter((entry) => entry.id !== entryId);
  nextEntries.push(mergedEntry);
  nextEntries.sort((left, right) => {
    const kindDiff = String(left.kind || '').localeCompare(String(right.kind || ''));
    if (kindDiff !== 0) return kindDiff;
    const packDiff = String(left.pack || '').localeCompare(String(right.pack || ''));
    if (packDiff !== 0) return packDiff;
    return String(left.id || '').localeCompare(String(right.id || ''));
  });

  return {
    schemaVersion: SHARED_ASSETS_CATALOG_SCHEMA_VERSION,
    updatedAt: timestampIso,
    entries: nextEntries,
  };
}

/**
 * 将字节数格式化为易读的 KB/MB 字符串。
 * @param {number | undefined} byteSize - 字节数。
 * @returns {string} 格式化后的体积文本。
 */
export function formatByteSize(byteSize) {
  if (!Number.isFinite(byteSize) || byteSize < 0) return '-';
  if (byteSize < 1024) return `${byteSize} B`;
  if (byteSize < 1024 * 1024) return `${(byteSize / 1024).toFixed(1)} KB`;
  return `${(byteSize / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 将总索引对象渲染为人类与 Agent 易读的 `SharedAssets/CATALOG.md`。
 * @param {object} catalog - 总索引对象。
 * @returns {string} Markdown 文本。
 */
export function renderSharedCatalogMarkdown(catalog) {
  const entries = Array.isArray(catalog?.entries) ? catalog.entries : [];
  const staticEntries = entries.filter((entry) => entry.kind === 'static');
  const characterEntries = entries.filter((entry) => entry.kind === 'character');
  const textureEntries = entries.filter((entry) => entry.kind === 'texture');
  const otherEntries = entries.filter(
    (entry) => !['static', 'character', 'texture'].includes(entry.kind)
  );

  const lines = [
    '# 工作区公共资源库目录（`openGamePrj/SharedAssets/CATALOG.md`）',
    '',
    '> 本文件由 `FTCommonTools` 公共资产管线自动生成，请勿手工编辑。  ',
    '> ⚠️ 本目录仅存本机，严禁提交至任何公开 Git 仓库；所有游戏须保持无资产程序化回退能力。  ',
    `> 最近更新：\`${catalog?.updatedAt || ''}\` · 总条目：**${entries.length}**（静态资产 ${staticEntries.length} / 角色 ${characterEntries.length} / 贴图 ${textureEntries.length} / 其他 ${otherEntries.length}）`,
    '',
    '## 快速复用说明',
    '',
    '- **开发期零拷贝直读**：游戏 `tools/dev-server.mjs` 挂载 `StaticAssetMount.js` 后，直接加载下表中的 `URL`（如 `/shared-assets/glb/synty-apocalypse/SM_Prop_Car_Wrecked_01.glb`）。',
    '- **DSH / 发版按清单裁剪**：在项目维护 `assets.deps.json` 后运行 `sync-project-shared-assets.mjs`（硬链接零占空间或精准拷贝）。',
    '',
  ];

  if (textureEntries.length > 0) {
    lines.push('## 1. 共享贴图与压缩图集（`textures/`）', '');
    lines.push('| 资产 ID | 资源包 | 原始文件与 URL | 体积 | 优化变体（JPG/WebP） |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const entry of textureEntries) {
      const variantsText = Array.isArray(entry.variants) && entry.variants.length > 0
        ? entry.variants
            .map((variant) => `\`${variant.url}\` (${formatByteSize(variant.byteSize)})`)
            .join('<br>')
        : '-';
      lines.push(
        `| \`${entry.id}\` | \`${entry.pack || '-'}\` | \`${entry.url}\` | ${formatByteSize(entry.byteSize)} | ${variantsText} |`
      );
    }
    lines.push('');
  }

  if (staticEntries.length > 0) {
    lines.push('## 2. 静态道具 / 载具 / 武器（`glb/`）', '');
    lines.push('| 资产 ID | 资源包 | URL | 面数 / 顶点 | 体积 | 尺寸 (m) | LOD 档位 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const entry of staticEntries) {
      const geometryText = Number.isFinite(entry.triangleCount)
        ? `${entry.triangleCount} tris / ${entry.vertexCount ?? '-'} verts`
        : '-';
      const dimensionsText = Array.isArray(entry.dimensions)
        ? entry.dimensions.map((axis) => Number(axis).toFixed(2)).join('×')
        : '-';
      const lodText = Array.isArray(entry.lods) && entry.lods.length > 0
        ? entry.lods
            .map(
              (lodEntry) =>
                `${lodEntry.level}: ${lodEntry.triangleCount ?? '?'} tris (${formatByteSize(lodEntry.byteSize)})`
            )
            .join('<br>')
        : '-';
      lines.push(
        `| \`${entry.id}\` | \`${entry.pack || '-'}\` | \`${entry.url}\` | ${geometryText} | ${formatByteSize(entry.byteSize)} | ${dimensionsText} | ${lodText} |`
      );
    }
    lines.push('');
  }

  if (characterEntries.length > 0) {
    lines.push('## 3. 蒙皮角色与动作预设（`glb/characters/`）', '');
    lines.push('| 资产 ID | 资源包 | URL | 面数 / 顶点 | 体积 | 动作列表 | LOD 档位 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const entry of characterEntries) {
      const geometryText = Number.isFinite(entry.triangleCount)
        ? `${entry.triangleCount} tris / ${entry.vertexCount ?? '-'} verts`
        : '-';
      const animationsText = Array.isArray(entry.animations) && entry.animations.length > 0
        ? entry.animations.join(', ')
        : '-';
      const lodText = Array.isArray(entry.lods) && entry.lods.length > 0
        ? entry.lods.map((lodEntry) => `${lodEntry.level}: ${lodEntry.triangleCount ?? '?'} tris`).join('<br>')
        : '-';
      lines.push(
        `| \`${entry.id}\` | \`${entry.pack || '-'}\` | \`${entry.url}\` | ${geometryText} | ${formatByteSize(entry.byteSize)} | ${animationsText} | ${lodText} |`
      );
    }
    lines.push('');
  }

  if (otherEntries.length > 0) {
    lines.push('## 4. 其他资产', '');
    lines.push('| 资产 ID | 类别 | URL | 体积 |');
    lines.push('| --- | --- | --- | --- |');
    for (const entry of otherEntries) {
      lines.push(
        `| \`${entry.id}\` | \`${entry.kind || '-'}\` | \`${entry.url}\` | ${formatByteSize(entry.byteSize)} |`
      );
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * 从磁盘读取 `SharedAssets/catalog.json`；若尚未创建则返回空索引对象。
 * @param {string} sharedRootDirectory - SharedAssets 根目录路径。
 * @returns {Promise<object>} 总索引对象。
 */
export async function readSharedAssetsCatalog(sharedRootDirectory) {
  const catalogJsonPath = path.join(path.resolve(sharedRootDirectory), 'catalog.json');
  if (!existsSync(catalogJsonPath)) {
    return createEmptySharedAssetsCatalog();
  }
  const rawContent = await readFile(catalogJsonPath, 'utf8');
  const parsed = JSON.parse(rawContent);
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
    throw new Error(`公共资源库索引格式损坏：${catalogJsonPath}`);
  }
  return parsed;
}

/**
 * 将总索引同时写入 `SharedAssets/catalog.json` 与 `SharedAssets/CATALOG.md`。
 * @param {string} sharedRootDirectory - SharedAssets 根目录路径。
 * @param {object} catalog - 总索引对象。
 * @returns {Promise<{ catalogJsonPath: string, catalogMarkdownPath: string }>} 写入路径。
 */
export async function writeSharedAssetsCatalog(sharedRootDirectory, catalog) {
  const resolvedRoot = path.resolve(sharedRootDirectory);
  await mkdir(resolvedRoot, { recursive: true });
  const catalogJsonPath = path.join(resolvedRoot, 'catalog.json');
  const catalogMarkdownPath = path.join(resolvedRoot, 'CATALOG.md');

  await writeFile(catalogJsonPath, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  await writeFile(catalogMarkdownPath, renderSharedCatalogMarkdown(catalog), 'utf8');

  return { catalogJsonPath, catalogMarkdownPath };
}
