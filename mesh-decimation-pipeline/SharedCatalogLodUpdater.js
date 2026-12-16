// SharedCatalogLodUpdater.js — 将减面管线产出的 LOD0/LOD1/LOD2 元数据回写至 SharedAssets/catalog.json 与 CATALOG.md，并渲染减面前后对比报告。
// 遵循 FTCommonTools 零跨模块引用原则：本模块独立维护 catalog.json 读写与 Markdown 渲染，不跨目录 import。

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { computeDecimationComparison } from './DecimationManifestContract.js';

const SHARED_ASSETS_URL_PREFIX = '/shared-assets';

/**
 * 将相对路径规范化为正斜杠形式。
 * @param {string} rawRelativePath - 相对路径。
 * @returns {string} 规范化路径。
 */
function normalizeRelativePath(rawRelativePath) {
  return String(rawRelativePath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');
}

/**
 * 格式化字节体积为易读文本。
 * @param {number | undefined} byteSize - 字节数。
 * @returns {string} 格式化后的体积。
 */
function formatByteSize(byteSize) {
  if (!Number.isFinite(byteSize) || byteSize < 0) return '-';
  if (byteSize < 1024) return `${byteSize} B`;
  if (byteSize < 1024 * 1024) return `${(byteSize / 1024).toFixed(1)} KB`;
  return `${(byteSize / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 纯函数：将减面报告中的所有 LOD 产物合并写入 SharedAssets catalog 对象。
 * @param {object} catalog - 原 catalog.json 对象。
 * @param {object} decimationReport - blender_mesh_decimator.py 输出的报告对象。
 * @param {string} sharedRootDirectory - SharedAssets 绝对根目录。
 * @param {string} [timestampIso] - 更新时间戳。
 * @returns {{ catalog: object, updatedAssetIds: string[] }} 更新后的 catalog 与命中资产 ID 列表。
 */
export function mergeDecimationReportIntoCatalog(
  catalog,
  decimationReport,
  sharedRootDirectory,
  timestampIso = new Date().toISOString()
) {
  const resolvedSharedRoot = path.resolve(sharedRootDirectory);
  const existingEntries = Array.isArray(catalog?.entries)
    ? catalog.entries.map((entry) => ({ ...entry }))
    : [];
  const updatedAssetIds = [];

  for (const targetReport of decimationReport?.targets || []) {
    const inputRelative = normalizeRelativePath(path.relative(resolvedSharedRoot, path.resolve(targetReport.inputPath)));
    const matchedEntry = existingEntries.find((entry) => {
      if (targetReport.assetId && entry.id === targetReport.assetId) return true;
      return entry.glbPath === inputRelative || entry.outputPath === inputRelative;
    });

    if (!matchedEntry) {
      continue;
    }

    const lodByLevel = new Map(
      (Array.isArray(matchedEntry.lods) ? matchedEntry.lods : []).map((lodItem) => [lodItem.level, lodItem])
    );

    for (const lodResult of targetReport.lods || []) {
      const lodRelative = normalizeRelativePath(path.relative(resolvedSharedRoot, path.resolve(lodResult.outputPath)));
      if (lodRelative.startsWith('..') || path.isAbsolute(lodRelative)) {
        continue;
      }
      const comparison = computeDecimationComparison(targetReport.before, lodResult, lodResult.targetRatio);
      lodByLevel.set(lodResult.level, {
        level: lodResult.level,
        ratio: lodResult.targetRatio,
        actualRatio: comparison.actualRatio,
        profile: lodResult.profile || targetReport.profile || 'default',
        glbPath: lodRelative,
        url: `${SHARED_ASSETS_URL_PREFIX}/${lodRelative}`,
        triangleCount: lodResult.triangleCount,
        vertexCount: lodResult.vertexCount,
        byteSize: lodResult.byteSize,
        triangleReductionPercent: comparison.triangleReductionPercent,
        sizeReductionPercent: comparison.sizeReductionPercent,
        uvLayerCount: lodResult.uvLayerCount,
        hasInvalidUv: Boolean(lodResult.hasInvalidUv),
        ...(Number.isInteger(lodResult.nonManifoldEdges) ? { nonManifoldEdges: lodResult.nonManifoldEdges } : {}),
        ...(Number.isInteger(lodResult.anchorVertexCount) ? { anchorVertexCount: lodResult.anchorVertexCount } : {}),
        ...(Number.isFinite(lodResult.anchorRetainedRatio) ? { anchorRetainedRatio: lodResult.anchorRetainedRatio } : {}),
        ...(Array.isArray(lodResult.wheelProtectedObjects) && lodResult.wheelProtectedObjects.length > 0
          ? { wheelProtectedObjects: lodResult.wheelProtectedObjects }
          : {}),
        updatedAt: timestampIso,
      });
    }

    matchedEntry.lods = Array.from(lodByLevel.values()).sort((left, right) =>
      String(left.level).localeCompare(String(right.level))
    );
    matchedEntry.updatedAt = timestampIso;
    updatedAssetIds.push(matchedEntry.id);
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
 * 渲染更新后的 `SharedAssets/CATALOG.md`（与公共资产管线保持完全一致的表格布局）。
 * @param {object} catalog - 总索引对象。
 * @returns {string} Markdown 内容。
 */
export function renderCatalogMarkdownWithLods(catalog) {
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
                `\`${lodEntry.level}\`: ${lodEntry.triangleCount ?? '?'} tris (${formatByteSize(lodEntry.byteSize)})`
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
 * 格式化缩减百分比（正数表示体积/面数缩减显示 `-45.1%`，负数表示增加显示 `+3.2%`，零显示 `0.0%`）。
 * @param {number} reductionPercent - 缩减百分比。
 * @returns {string} 带符号的百分比文本。
 */
function formatReductionDelta(reductionPercent) {
  if (!Number.isFinite(reductionPercent) || Math.abs(reductionPercent) < 0.05) return '0.0%';
  return reductionPercent > 0
    ? `-${reductionPercent.toFixed(1)}%`
    : `+${Math.abs(reductionPercent).toFixed(1)}%`;
}

/**
 * 生成人类可读的减面前后对比 Markdown 报告（面数、顶点数、体积与 UV/蒙皮健康度）。
 * @param {object} decimationReport - 减面报告 JSON 对象。
 * @returns {string} Markdown 报告正文。
 */
function sanitizeManifestLabel(rawPath) {
  const text = String(rawPath || 'CLI').trim().replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(text) || text.startsWith('/')) {
    const parts = text.split('/').filter(Boolean);
    return parts.slice(-2).join('/');
  }
  return text;
}

export function renderDecimationComparisonMarkdown(decimationReport) {
  const lines = [
    '# 离线网格减面与多级 LOD 对比报告',
    '',
    `> 清单来源：\`${sanitizeManifestLabel(decimationReport?.manifestPath)}\``,
    '',
    '| 资产 ID / 文件 | 档位 | Profile | 目标比例 | 实际比例 | 三角面数（前 → 后） | 顶点数（前 → 后） | 文件体积（前 → 后） | UV / 轮毂保护 / 非流形校验 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const targetReport of decimationReport?.targets || []) {
    const label = targetReport.assetId || path.basename(targetReport.inputPath || '');
    const before = targetReport.before || {};
    for (const lodResult of targetReport.lods || []) {
      const comparison = computeDecimationComparison(before, lodResult, lodResult.targetRatio);
      const profileName = lodResult.profile || targetReport.profile || 'default';
      const uvCheck = lodResult.hasInvalidUv ? '❌ UV 异常' : `✅ UV×${lodResult.uvLayerCount ?? 0}`;
      const skinCheck = before.isSkinned ? ` / 权重偏差 ${lodResult.maxBoneWeightDeviation}` : '';
      const wheelList = Array.isArray(lodResult.wheelProtectedObjects) && lodResult.wheelProtectedObjects.length > 0
        ? ` / 轮毂保护:${lodResult.wheelProtectedObjects.join(',')}`
        : '';
      const anchorInfo = Number.isInteger(lodResult.anchorVertexCount) && lodResult.anchorVertexCount > 0
        ? ` / 锚点${lodResult.anchorVertexCount}(保${(Number(lodResult.anchorRetainedRatio || 0) * 100).toFixed(1)}%)`
        : '';
      const nmCheck = Number.isInteger(lodResult.nonManifoldEdges) ? ` / NM=${lodResult.nonManifoldEdges}` : '';
      lines.push(
        `| \`${label}\` | \`${lodResult.level}\` | \`${profileName}\` | ${lodResult.targetRatio.toFixed(2)} | ${comparison.actualRatio.toFixed(3)} | ` +
          `${before.triangleCount} → **${lodResult.triangleCount}** (${formatReductionDelta(comparison.triangleReductionPercent)}) | ` +
          `${before.vertexCount} → ${lodResult.vertexCount} (${formatReductionDelta(comparison.vertexReductionPercent)}) | ` +
          `${formatByteSize(before.byteSize)} → **${formatByteSize(lodResult.byteSize)}** (${formatReductionDelta(comparison.sizeReductionPercent)}) | ` +
          `${uvCheck}${skinCheck}${wheelList}${anchorInfo}${nmCheck} |`
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

/**
 * 读取并回写 `SharedAssets/catalog.json` 与 `SharedAssets/CATALOG.md`。
 * @param {string} sharedRootDirectory - SharedAssets 根目录。
 * @param {object} decimationReport - 减面报告对象。
 * @returns {Promise<{ updatedAssetIds: string[], catalogJsonPath: string, catalogMarkdownPath: string }>} 回写结果。
 */
export async function updateSharedCatalogWithDecimationReport(sharedRootDirectory, decimationReport) {
  const resolvedRoot = path.resolve(sharedRootDirectory);
  const catalogJsonPath = path.join(resolvedRoot, 'catalog.json');
  const catalogMarkdownPath = path.join(resolvedRoot, 'CATALOG.md');

  if (!existsSync(catalogJsonPath)) {
    throw new Error(`未找到 SharedAssets 索引文件，无法回写 LOD 元数据：${catalogJsonPath}`);
  }

  const currentCatalog = JSON.parse(await readFile(catalogJsonPath, 'utf8'));
  const { catalog: updatedCatalog, updatedAssetIds } = mergeDecimationReportIntoCatalog(
    currentCatalog,
    decimationReport,
    resolvedRoot
  );

  await mkdir(resolvedRoot, { recursive: true });
  await writeFile(catalogJsonPath, `${JSON.stringify(updatedCatalog, null, 2)}\n`, 'utf8');
  await writeFile(catalogMarkdownPath, renderCatalogMarkdownWithLods(updatedCatalog), 'utf8');

  return { updatedAssetIds, catalogJsonPath, catalogMarkdownPath };
}
