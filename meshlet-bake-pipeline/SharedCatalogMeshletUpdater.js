// SharedCatalogMeshletUpdater.js — 将离线预切的 .mlet.bin Sidecar 元数据回写至 SharedAssets/catalog.json 与 CATALOG.md。
// 严格遵循 FTCommonTools 零跨模块 import 原则。

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SHARED_ASSETS_URL_PREFIX = '/shared-assets';

function normalizeRelativePath(rawRelativePath) {
  return String(rawRelativePath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');
}

function formatByteSize(byteSize) {
  if (!Number.isFinite(byteSize) || byteSize < 0) return '-';
  if (byteSize < 1024) return `${byteSize} B`;
  if (byteSize < 1024 * 1024) return `${(byteSize / 1024).toFixed(1)} KB`;
  return `${(byteSize / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 纯函数：将 Meshlet 预切结果合并写入 catalog 对象对应资产的 `meshletBin` 字段。
 * @param {object} catalog - 原 catalog.json 对象。
 * @param {Array<object>} bakedItems - 单条包含 assetId/meshletPath/byteSize/meshletCount/triangleCount/vertexCount/materialBucket/flags。
 * @param {string} sharedRootDirectory - SharedAssets 根目录。
 * @param {string} [timestampIso] - 更新时间戳。
 * @returns {{ catalog: object, updatedAssetIds: string[] }}
 */
export function mergeMeshletBakeResultsIntoCatalog(
  catalog,
  bakedItems,
  sharedRootDirectory,
  timestampIso = new Date().toISOString()
) {
  const resolvedRoot = path.resolve(sharedRootDirectory);
  const existingEntries = Array.isArray(catalog?.entries)
    ? catalog.entries.map((entry) => ({ ...entry }))
    : [];
  const updatedAssetIds = [];

  for (const item of bakedItems || []) {
    if (!item || !item.meshletPath) continue;
    const relativeMeshlet = normalizeRelativePath(
      path.isAbsolute(item.meshletPath)
        ? path.relative(resolvedRoot, path.resolve(item.meshletPath))
        : item.meshletPath
    );
    if (relativeMeshlet.startsWith('..') || path.isAbsolute(relativeMeshlet)) {
      continue;
    }

    const matched = existingEntries.find((entry) => {
      if (item.assetId && entry.id === item.assetId) return true;
      if (item.sourceGlbRelative) {
        const normSrc = normalizeRelativePath(item.sourceGlbRelative);
        return entry.glbPath === normSrc || entry.outputPath === normSrc;
      }
      return false;
    });

    if (!matched) continue;

    matched.meshletBin = {
      path: relativeMeshlet,
      url: `${SHARED_ASSETS_URL_PREFIX}/${relativeMeshlet}`,
      byteSize: item.byteSize,
      meshletCount: item.meshletCount,
      triangleCount: item.triangleCount,
      vertexCount: item.vertexCount,
      materialBucket: item.materialBucket,
      flags: item.flags,
      formatVersion: item.formatVersion ?? 1,
      updatedAt: item.updatedAt || timestampIso,
    };
    matched.updatedAt = timestampIso;
    updatedAssetIds.push(matched.id);
  }

  return {
    catalog: {
      schemaVersion: catalog?.schemaVersion || 1,
      updatedAt: timestampIso,
      entries: existingEntries,
    },
    updatedAssetIds,
  };
}

/**
 * 渲染 SharedAssets/CATALOG.md（兼容贴图/静态/角色/其他全类别，同时完整呈现 LOD 档位与 Meshlet Sidecar 信息）。
 */
export function renderCatalogMarkdownWithMeshlets(catalog) {
  const entries = Array.isArray(catalog?.entries) ? catalog.entries : [];
  const staticEntries = entries.filter((entry) => entry.kind === 'static');
  const characterEntries = entries.filter((entry) => entry.kind === 'character');
  const textureEntries = entries.filter((entry) => entry.kind === 'texture');
  const otherEntries = entries.filter(
    (entry) => !['static', 'character', 'texture'].includes(entry.kind)
  );
  const meshletReadyCount = entries.filter((entry) => Boolean(entry.meshletBin?.url)).length;

  const lines = [
    '# 工作区公共资源库目录（`openGamePrj/SharedAssets/CATALOG.md`）',
    '',
    '> 本文件由 `FTCommonTools` 公共资产管线自动生成，请勿手工编辑。  ',
    '> ⚠️ 本目录仅存本机，严禁提交至任何公开 Git 仓库；所有游戏须保持无资产程序化回退能力。  ',
    `> 最近更新：\`${catalog?.updatedAt || ''}\` · 总条目：**${entries.length}**（静态资产 ${staticEntries.length} / 角色 ${characterEntries.length} / 贴图 ${textureEntries.length} / 其他 ${otherEntries.length} · 已预切 Meshlet Sidecar：**${meshletReadyCount}**）`,
    '',
    '## 快速复用说明',
    '',
    '- **开发期零拷贝直读**：游戏 `tools/dev-server.mjs` 挂载 `StaticAssetMount.js` 后，直接加载下表中的 `URL`（如 `/shared-assets/glb/synty-apocalypse/SM_Prop_Car_Wrecked_01.glb`）。',
    '- **GPU-Driven `.mlet.bin` Sidecar**：对接 `FTEngine/gpu-driven-render` v0.0.1.8，运行时通过 `meshletBin.url`（如 `/shared-assets/meshlets/...mlet.bin`）直读预切 64-Tri Meshlet。',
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
    lines.push('| 资产 ID | 资源包 | URL | 面数 / 顶点 | 体积 | 尺寸 (m) | LOD 档位 | Meshlet Sidecar (`.mlet.bin`) |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const entry of staticEntries) {
      const geometryText = Number.isFinite(entry.triangleCount)
        ? `${entry.triangleCount} tris / ${entry.vertexCount ?? '-'} verts`
        : '-';
      const dimensionsText = Array.isArray(entry.dimensions)
        ? entry.dimensions.map((axis) => Number(axis).toFixed(2)).join('×')
        : '-';
      const lodText = Array.isArray(entry.lods) && entry.lods.length > 0
        ? entry.lods
            .map((lodEntry) => `\`${lodEntry.level}\`: ${lodEntry.triangleCount ?? '?'} tris (${formatByteSize(lodEntry.byteSize)})`)
            .join('<br>')
        : '-';
      const meshletText = entry.meshletBin?.url
        ? `\`${entry.meshletBin.url}\` (${entry.meshletBin.meshletCount} mlets / ${formatByteSize(entry.meshletBin.byteSize)})`
        : '-';
      lines.push(
        `| \`${entry.id}\` | \`${entry.pack || '-'}\` | \`${entry.url}\` | ${geometryText} | ${formatByteSize(entry.byteSize)} | ${dimensionsText} | ${lodText} | ${meshletText} |`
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
        ? entry.lods
            .map((lodEntry) => `\`${lodEntry.level}\`: ${lodEntry.triangleCount ?? '?'} tris (${formatByteSize(lodEntry.byteSize)})`)
            .join('<br>')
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
 * 读取并回写 `SharedAssets/catalog.json` 与 `SharedAssets/CATALOG.md`。
 */
export async function updateSharedCatalogWithMeshlets(sharedRootDirectory, bakedItems, timestampIso = new Date().toISOString()) {
  const resolvedRoot = path.resolve(sharedRootDirectory);
  const catalogJsonPath = path.join(resolvedRoot, 'catalog.json');
  const catalogMarkdownPath = path.join(resolvedRoot, 'CATALOG.md');

  if (!existsSync(catalogJsonPath)) {
    throw new Error(`未找到 SharedAssets 索引文件：${catalogJsonPath}`);
  }

  const currentCatalog = JSON.parse(await readFile(catalogJsonPath, 'utf8'));
  const { catalog: updatedCatalog, updatedAssetIds } = mergeMeshletBakeResultsIntoCatalog(
    currentCatalog,
    bakedItems,
    resolvedRoot,
    timestampIso
  );

  await mkdir(resolvedRoot, { recursive: true });
  await writeFile(catalogJsonPath, `${JSON.stringify(updatedCatalog, null, 2)}\n`, 'utf8');
  await writeFile(catalogMarkdownPath, renderCatalogMarkdownWithMeshlets(updatedCatalog), 'utf8');

  return {
    updatedAssetIds,
    catalogJsonPath,
    catalogMarkdownPath,
    totalEntries: updatedCatalog.entries.length,
  };
}
