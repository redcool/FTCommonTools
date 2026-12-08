// bake-meshlets.mjs — 离线 .mlet.bin Sidecar 批量预切编排器与 CLI（对接 FTEngine/gpu-driven-render v0.0.1.8）。
// 用法示例：
//   node bake-meshlets.mjs --shared-root ../../SharedAssets --ids forma/steelbone_watchtower,synty-apocalypse/SM_Bld_AutoRepair_01 --skip-existing --update-catalog
//   node bake-meshlets.mjs --shared-root ../../SharedAssets --all-static --single-sided --skip-existing --update-catalog

import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGlbGeometryFromFile } from './GlbGeometryParser.js';
import {
  MESHLET_FLAGS,
  buildMeshletsFromGeometry,
  decodeMeshletAssetBinary,
  encodeMeshletAssetBinary,
  validateMeshletAsset,
} from './MeshletBinaryBaker.js';
import { updateSharedCatalogWithMeshlets } from './SharedCatalogMeshletUpdater.js';

function normalizeRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+/g, '/');
}

/**
 * 推导单个资产的 .mlet.bin 输出路径（保留 pack 子目录结构，便于零冲突多项目复用）。
 */
export function resolveMeshletOutputPath(sharedRoot, outputDir, entry) {
  const relGlb = normalizeRel(entry.glbPath || entry.outputPath || '');
  const packName = entry.pack || (relGlb.startsWith('glb/') ? relGlb.split('/')[1] : 'misc');
  const baseName = path.basename(relGlb || `${entry.name || entry.id}.glb`, '.glb');
  return path.join(path.resolve(outputDir || path.join(sharedRoot, 'meshlets')), packName, `${baseName}.mlet.bin`);
}

/**
 * 对单件 GLB 资产执行离线 Meshlet 预切，支持 `--skip-existing` 查库跳过幂等更新。
 */
export async function bakeSingleGlbToMeshlet({
  assetId,
  sourceGlbPath,
  outputMeshletPath,
  sharedRoot,
  skipExisting = true,
  force = false,
  singleSided = false,
  materialBucketOverride = null,
}) {
  const absSrc = path.resolve(sourceGlbPath);
  const absOut = path.resolve(outputMeshletPath);
  const sourceGlbRelative = sharedRoot ? normalizeRel(path.relative(path.resolve(sharedRoot), absSrc)) : absSrc;

  if (skipExisting && !force && existsSync(absOut)) {
    try {
      const [srcStat, outStat] = await Promise.all([stat(absSrc), stat(absOut)]);
      if (outStat.size >= 32 && outStat.mtimeMs >= srcStat.mtimeMs) {
        const existingBytes = await readFile(absOut);
        const decoded = decodeMeshletAssetBinary(existingBytes);
        const check = validateMeshletAsset(decoded);
        const hasDoubleSidedFlag = (decoded.flags & MESHLET_FLAGS.DOUBLE_SIDED) !== 0;
        const flagCompatible = !(singleSided && hasDoubleSidedFlag);
        if (check.ok && flagCompatible) {
          return {
            assetId,
            status: 'skipped',
            sourceGlbPath: absSrc,
            sourceGlbRelative,
            meshletPath: absOut,
            byteSize: outStat.size,
            meshletCount: decoded.meshletCount,
            triangleCount: decoded.triangleCount,
            vertexCount: decoded.vertexCount,
            materialBucket: decoded.materialBucket,
            flags: decoded.flags,
            cullableConeCount: check.cullableConeCount,
            singleSidedForced: Boolean(singleSided),
            formatVersion: 1,
          };
        }
      }
    } catch {
      // 现有产物校验失败则自动重切覆盖
    }
  }

  const parsed = await parseGlbGeometryFromFile(absSrc);
  const effectiveDoubleSided = singleSided ? false : parsed.metadata.doubleSided;
  const meshletAsset = buildMeshletsFromGeometry(parsed, {
    materialBucket: materialBucketOverride ?? parsed.metadata.materialBucket,
    alphaCutoff: parsed.metadata.alphaCutoff,
    doubleSided: effectiveDoubleSided,
    isSkinned: parsed.metadata.isSkinned,
    normalAwareClustering: Boolean(singleSided),
  });

  const binary = encodeMeshletAssetBinary(meshletAsset);
  const decodedCheck = decodeMeshletAssetBinary(binary);
  const validation = validateMeshletAsset(decodedCheck);
  if (!validation.ok) {
    throw new Error(`资产 ${assetId || absSrc} 生成的 .mlet.bin 自检失败：${validation.errors.join('; ')}`);
  }

  await mkdir(path.dirname(absOut), { recursive: true });
  await writeFile(absOut, new Uint8Array(binary));

  return {
    assetId,
    status: 'baked',
    sourceGlbPath: absSrc,
    sourceGlbRelative,
    meshletPath: absOut,
    byteSize: binary.byteLength,
    meshletCount: meshletAsset.meshletCount,
    triangleCount: meshletAsset.triangleCount,
    vertexCount: meshletAsset.vertexCount,
    materialBucket: meshletAsset.materialBucket,
    flags: meshletAsset.flags,
    cullableConeCount: validation.cullableConeCount,
    singleSidedForced: Boolean(singleSided),
    formatVersion: 1,
  };
}

/**
 * 批量对 SharedAssets 目录中的目标资产预切 .mlet.bin Sidecar，并可选回写 catalog.json & CATALOG.md。
 */
export async function bakeMeshletsBatch(options = {}) {
  const sharedRoot = path.resolve(options.sharedRoot || '.');
  const outputDir = path.resolve(options.outputDir || path.join(sharedRoot, 'meshlets'));
  const catalogPath = path.join(sharedRoot, 'catalog.json');
  const skipExisting = options.skipExisting !== false;
  const force = Boolean(options.force);
  const singleSided = Boolean(options.singleSided);
  const updateCatalog = Boolean(options.updateCatalog);

  if (!existsSync(catalogPath)) {
    throw new Error(`未找到 SharedAssets/catalog.json：${catalogPath}`);
  }
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  const allEntries = Array.isArray(catalog.entries) ? catalog.entries : [];

  let targets = [];
  if (Array.isArray(options.ids) && options.ids.length > 0) {
    const idSet = new Set(options.ids);
    targets = allEntries.filter((e) => idSet.has(e.id));
  } else if (options.pack) {
    targets = allEntries.filter((e) => e.kind === 'static' && e.pack === options.pack);
  } else if (options.allStatic) {
    targets = allEntries.filter((e) => e.kind === 'static');
  } else if (Number.isInteger(options.limit) && options.limit > 0) {
    targets = allEntries.filter((e) => e.kind === 'static').slice(0, options.limit);
  } else {
    targets = allEntries.filter((e) => e.kind === 'static');
  }

  const results = [];
  let bakedCount = 0;
  let skippedCount = 0;

  for (const entry of targets) {
    const relGlb = entry.glbPath || entry.outputPath;
    if (!relGlb || !String(relGlb).toLowerCase().endsWith('.glb')) continue;
    const absGlb = path.join(sharedRoot, relGlb);
    if (!existsSync(absGlb)) {
      throw new Error(`catalog 条目 ${entry.id} 指向的 GLB 不存在：${absGlb}`);
    }
    const outPath = resolveMeshletOutputPath(sharedRoot, outputDir, entry);
    const res = await bakeSingleGlbToMeshlet({
      assetId: entry.id,
      sourceGlbPath: absGlb,
      outputMeshletPath: outPath,
      sharedRoot,
      skipExisting,
      force,
      singleSided,
    });
    results.push(res);
    if (res.status === 'skipped') skippedCount += 1;
    else bakedCount += 1;
  }

  let catalogUpdate = null;
  if (updateCatalog && results.length > 0) {
    catalogUpdate = await updateSharedCatalogWithMeshlets(sharedRoot, results);
  }

  return {
    sharedRoot,
    outputDir,
    totalProcessed: results.length,
    bakedCount,
    skippedCount,
    results,
    catalogUpdate,
  };
}

function parseCliArgs(argv) {
  const opts = {
    sharedRoot: '',
    outputDir: '',
    ids: [],
    pack: '',
    allStatic: false,
    limit: 0,
    skipExisting: true,
    force: false,
    singleSided: false,
    updateCatalog: false,
    report: '',
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--shared-root' && argv[i + 1]) opts.sharedRoot = argv[++i];
    else if (token === '--output-dir' && argv[i + 1]) opts.outputDir = argv[++i];
    else if (token === '--ids' && argv[i + 1]) {
      opts.ids = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (token === '--pack' && argv[i + 1]) opts.pack = argv[++i].trim();
    else if (token === '--all-static') opts.allStatic = true;
    else if (token === '--limit' && argv[i + 1]) opts.limit = parseInt(argv[++i], 10) || 0;
    else if (token === '--skip-existing') opts.skipExisting = true;
    else if (token === '--force') {
      opts.force = true;
      opts.skipExisting = false;
    } else if (token === '--single-sided') opts.singleSided = true;
    else if (token === '--update-catalog') opts.updateCatalog = true;
    else if (token === '--report' && argv[i + 1]) opts.report = argv[++i];
    else if (token === '--json') opts.json = true;
  }
  return opts;
}

async function runCliIfDirect() {
  const currentFilePath = fileURLToPath(import.meta.url);
  if (process.argv[1] && path.resolve(process.argv[1]) !== path.resolve(currentFilePath)) {
    return;
  }

  const opts = parseCliArgs(process.argv.slice(2));
  if (!opts.sharedRoot) {
    process.stderr.write(
      '用法：node bake-meshlets.mjs --shared-root <SharedAssets目录> [--output-dir <输出目录>] ' +
        '[--ids id1,id2 | --pack <包名> | --all-static | --limit N] [--single-sided] [--skip-existing] [--force] [--update-catalog] [--report <json路径>]\n'
    );
    process.exitCode = 1;
    return;
  }

  const summary = await bakeMeshletsBatch(opts);
  if (opts.report) {
    await mkdir(path.dirname(path.resolve(opts.report)), { recursive: true });
    await writeFile(path.resolve(opts.report), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(
      `[meshlet-bake-pipeline] 处理完成：总计 ${summary.totalProcessed} 件（新切 ${summary.bakedCount} / 查库跳过 ${summary.skippedCount}）\n`
    );
    if (summary.catalogUpdate) {
      process.stdout.write(
        `[meshlet-bake-pipeline] 已更新 catalog.json & CATALOG.md（写入 ${summary.catalogUpdate.updatedAssetIds.length} 条 meshletBin 元数据）\n`
      );
    }
  }
}

runCliIfDirect().catch((err) => {
  process.stderr.write(`[meshlet-bake-pipeline] ERROR: ${err.message}\n`);
  process.exitCode = 1;
});
