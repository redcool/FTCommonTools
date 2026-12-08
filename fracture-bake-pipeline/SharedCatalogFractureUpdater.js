// SharedCatalogFractureUpdater.js — 将离线预破碎 VAT 破碎包元数据写入 SharedAssets/catalog.json 与 CATALOG.md。
// 严格遵循 FTCommonTools 零跨模块 import 原则。

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SHARED_ASSETS_URL_PREFIX = '/shared-assets';

function normalizeRel(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+/g, '/');
}

function formatByteSize(byteSize) {
  if (!Number.isFinite(byteSize) || byteSize < 0) return '-';
  if (byteSize < 1024) return `${byteSize} B`;
  if (byteSize < 1024 * 1024) return `${(byteSize / 1024).toFixed(1)} KB`;
  return `${(byteSize / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 纯函数：将预破碎烘焙包合并写入 catalog 对象（同时登记独立 kind='fracture' 条目并在源静态资产上挂接 fracturePack 字段）。
 */
export function mergeFractureBakeResultsIntoCatalog(
  catalog,
  fractureResults,
  sharedRootDirectory,
  timestampIso = new Date().toISOString()
) {
  const resolvedRoot = path.resolve(sharedRootDirectory);
  const existingEntries = Array.isArray(catalog?.entries)
    ? catalog.entries.map((entry) => ({ ...entry }))
    : [];
  const updatedIds = [];

  for (const item of fractureResults || []) {
    if (!item || !item.piecesGlbPath || !item.fvatBinPath) continue;
    const relPieces = normalizeRel(
      path.isAbsolute(item.piecesGlbPath)
        ? path.relative(resolvedRoot, path.resolve(item.piecesGlbPath))
        : item.piecesGlbPath
    );
    const relFvat = normalizeRel(
      path.isAbsolute(item.fvatBinPath)
        ? path.relative(resolvedRoot, path.resolve(item.fvatBinPath))
        : item.fvatBinPath
    );
    const relManifest = item.manifestPath
      ? normalizeRel(
          path.isAbsolute(item.manifestPath)
            ? path.relative(resolvedRoot, path.resolve(item.manifestPath))
            : item.manifestPath
        )
      : '';

    if (relPieces.startsWith('..') || relFvat.startsWith('..')) continue;

    const fractureId = item.fractureId || `fractures/${item.name}`;
    const fractureEntry = {
      id: fractureId,
      kind: 'fracture',
      pack: 'fractures',
      name: item.name,
      sourceAssetId: item.sourceAssetId || '',
      mode: item.mode || 'blender',
      outputPath: relPieces,
      glbPath: relPieces,
      url: `${SHARED_ASSETS_URL_PREFIX}/${relPieces}`,
      byteSize: item.piecesByteSize,
      fvatPath: relFvat,
      fvatUrl: `${SHARED_ASSETS_URL_PREFIX}/${relFvat}`,
      fvatByteSize: item.fvatByteSize,
      manifestPath: relManifest || undefined,
      manifestUrl: relManifest ? `${SHARED_ASSETS_URL_PREFIX}/${relManifest}` : undefined,
      pieceCount: item.pieceCount,
      frameCount: item.frameCount,
      fps: item.fps,
      encoding: item.encoding || 'float16',
      maxDisplacement: item.maxDisplacement,
      note: item.note || `预破碎 VAT 破碎包（${item.pieceCount} 碎片 × ${item.frameCount} 帧 @ ${item.fps}fps，${item.encoding || 'float16'}）`,
      status: 'ready',
      updatedAt: timestampIso,
    };

    const existingIdx = existingEntries.findIndex((e) => e.id === fractureId);
    if (existingIdx >= 0) existingEntries[existingIdx] = fractureEntry;
    else existingEntries.push(fractureEntry);
    updatedIds.push(fractureId);

    // 若源静态资产在目录中，附带挂接 fracturePack 引用便于业务一键发现
    if (item.sourceAssetId) {
      const srcEntry = existingEntries.find((e) => e.id === item.sourceAssetId);
      if (srcEntry) {
        srcEntry.fracturePack = {
          id: fractureId,
          piecesUrl: fractureEntry.url,
          fvatUrl: fractureEntry.fvatUrl,
          pieceCount: item.pieceCount,
          frameCount: item.frameCount,
          fps: item.fps,
          encoding: fractureEntry.encoding,
          updatedAt: timestampIso,
        };
        srcEntry.updatedAt = timestampIso;
      }
    }
  }

  existingEntries.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return {
    catalog: {
      schemaVersion: catalog?.schemaVersion || 1,
      updatedAt: timestampIso,
      entries: existingEntries,
    },
    updatedIds,
  };
}

/**
 * 渲染 SharedAssets/CATALOG.md（完整保留贴图/静态+LOD+Meshlet/角色/破碎包与动画）。
 */
export function renderCatalogMarkdownWithFractures(catalog) {
  const entries = Array.isArray(catalog?.entries) ? catalog.entries : [];
  const staticEntries = entries.filter((entry) => entry.kind === 'static');
  const characterEntries = entries.filter((entry) => entry.kind === 'character');
  const textureEntries = entries.filter((entry) => entry.kind === 'texture');
  const fractureEntries = entries.filter((entry) => entry.kind === 'fracture');
  const otherEntries = entries.filter(
    (entry) => !['static', 'character', 'texture', 'fracture'].includes(entry.kind)
  );
  const meshletReadyCount = entries.filter((entry) => Boolean(entry.meshletBin?.url)).length;

  const lines = [
    '# 工作区公共资源库目录（`openGamePrj/SharedAssets/CATALOG.md`）',
    '',
    '> 本文件由 `FTCommonTools` 公共资产管线自动生成，请勿手工编辑。  ',
    '> ⚠️ 本目录仅存本机，严禁提交至任何公开 Git 仓库；所有游戏须保持无资产程序化回退能力。  ',
    `> 最近更新：\`${catalog?.updatedAt || ''}\` · 总条目：**${entries.length}**（静态资产 ${staticEntries.length} / 角色 ${characterEntries.length} / 贴图 ${textureEntries.length} / 预破碎 VAT ${fractureEntries.length} / 其他 ${otherEntries.length} · 已预切 Meshlet Sidecar：**${meshletReadyCount}**）`,
    '',
    '## 快速复用说明',
    '',
    '- **开发期零拷贝直读**：游戏 `tools/dev-server.mjs` 挂载 `StaticAssetMount.js` 后，直接加载下表中的 `URL`（如 `/shared-assets/glb/synty-apocalypse/SM_Prop_Car_Wrecked_01.glb`）。',
    '- **GPU-Driven `.mlet.bin` Sidecar**：对接 `FTEngine/gpu-driven-render` v0.0.1.8，运行时通过 `meshletBin.url` 直读预切 64-Tri Meshlet。',
    '- **预破碎 `.fvat.bin` VAT 破碎包**：零运行期物理开销，1 DrawCall 驱动碎片爆裂/坍塌/倒放与定格残骸。',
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

  if (fractureEntries.length > 0) {
    lines.push('## 4. 离线预破碎 VAT 破碎包（`fractures/`）', '');
    lines.push('| 资产 ID | 源资产 | 碎片 GLB URL | 轨迹 `.fvat.bin` URL | 规格（碎片 × 帧 / 编码） |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const entry of fractureEntries) {
      lines.push(
        `| \`${entry.id}\` | \`${entry.sourceAssetId || '-'}\` | \`${entry.url}\` (${formatByteSize(entry.byteSize)}) | \`${entry.fvatUrl}\` (${formatByteSize(entry.fvatByteSize)}) | ${entry.pieceCount} pcs × ${entry.frameCount}f @ ${entry.fps}fps (${entry.encoding}) |`
      );
    }
    lines.push('');
  }

  if (otherEntries.length > 0) {
    lines.push('## 5. 其他资产（含公共骨骼动作库 `animations/`）', '');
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
 * 读取并回写 SharedAssets/catalog.json 与 CATALOG.md。
 */
export async function updateSharedCatalogWithFractures(
  sharedRootDirectory,
  fractureResults,
  timestampIso = new Date().toISOString()
) {
  const resolvedRoot = path.resolve(sharedRootDirectory);
  const catalogJsonPath = path.join(resolvedRoot, 'catalog.json');
  const catalogMarkdownPath = path.join(resolvedRoot, 'CATALOG.md');

  if (!existsSync(catalogJsonPath)) {
    throw new Error(`未找到 SharedAssets 索引文件：${catalogJsonPath}`);
  }

  const currentCatalog = JSON.parse(await readFile(catalogJsonPath, 'utf8'));
  const { catalog: updatedCatalog, updatedIds } = mergeFractureBakeResultsIntoCatalog(
    currentCatalog,
    fractureResults,
    resolvedRoot,
    timestampIso
  );

  await mkdir(resolvedRoot, { recursive: true });
  await writeFile(catalogJsonPath, `${JSON.stringify(updatedCatalog, null, 2)}\n`, 'utf8');
  await writeFile(catalogMarkdownPath, renderCatalogMarkdownWithFractures(updatedCatalog), 'utf8');

  return {
    updatedIds,
    catalogJsonPath,
    catalogMarkdownPath,
    totalEntries: updatedCatalog.entries.length,
  };
}
