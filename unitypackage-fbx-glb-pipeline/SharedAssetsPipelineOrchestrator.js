// SharedAssetsPipelineOrchestrator.js — 公共资源库（SharedAssets）查库优先资产管线编排器。
// 核心流程：校验清单 -> 查 catalog.json 命中则跳过 -> 仅解包缺失 raw -> 仅转换缺失 GLB/贴图 -> 可选 ffmpeg 图集优化 -> 自动更新 catalog.json 与 CATALOG.md。

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { validatePipelineManifest } from './ManifestContract.js';
import {
  buildSharedAssetId,
  checkSharedCatalogCacheHit,
  normalizeCatalogRelativePath,
  readSharedAssetsCatalog,
  upsertSharedCatalogEntry,
  writeSharedAssetsCatalog,
} from './SharedAssetsCatalog.js';

const execFileAsync = promisify(execFile);
const pipelineModuleDirectory = path.dirname(fileURLToPath(import.meta.url));
const extractorScriptPath = path.join(pipelineModuleDirectory, 'unitypackage_extractor.py');
const exporterScriptPath = path.join(pipelineModuleDirectory, 'fbx_to_glb_exporter.py');

/**
 * 推导单个清单条目在公共资源库中的规范元数据（id、pack、name、相对输出路径）。
 * @param {object} entry - 清单中的 texture / staticAsset / character 条目。
 * @param {'texture' | 'static' | 'character'} kind - 资产类别。
 * @param {string} sharedRootDirectory - SharedAssets 绝对根目录。
 * @param {string} projectRootDirectory - 清单项目根目录。
 * @returns {{ id: string, pack: string, name: string, outputRelativePath: string, rawRelativePath: string }} 规范元数据。
 */
export function resolveSharedAssetDescriptor(entry, kind, sharedRootDirectory, projectRootDirectory) {
  const pack = String(entry.pack || 'general').trim();
  const sourceField = kind === 'texture' ? entry.source : entry.sourceFbx;
  const sourceBasename = path.basename(sourceField);
  const sourceStem = path.parse(sourceBasename).name;
  const name = String(entry.name || entry.meshName || sourceStem).trim();
  const id = entry.id || buildSharedAssetId(kind === 'character' ? 'characters' : pack, name);

  const explicitOutput = kind === 'texture' ? entry.output : entry.outputGlb;
  let outputRelativePath = '';
  if (explicitOutput) {
    const candidatePath = path.isAbsolute(explicitOutput)
      ? explicitOutput
      : path.resolve(sharedRootDirectory, explicitOutput);
    const relativeToShared = path.relative(sharedRootDirectory, candidatePath);
    if (!relativeToShared.startsWith('..') && !path.isAbsolute(relativeToShared)) {
      outputRelativePath = normalizeCatalogRelativePath(relativeToShared);
    } else {
      const relativeToProject = path.resolve(projectRootDirectory, explicitOutput);
      const fromShared = path.relative(sharedRootDirectory, relativeToProject);
      if (!fromShared.startsWith('..') && !path.isAbsolute(fromShared)) {
        outputRelativePath = normalizeCatalogRelativePath(fromShared);
      } else {
        outputRelativePath = buildDefaultSharedOutputRelativePath(kind, pack, name, sourceBasename);
      }
    }
  } else {
    outputRelativePath = buildDefaultSharedOutputRelativePath(kind, pack, name, sourceBasename);
  }

  const rawRelativePath = normalizeCatalogRelativePath(`raw/${pack}/${sourceBasename}`);
  return { id, pack, name, outputRelativePath, rawRelativePath };
}

/**
 * 生成公共资源库标准目录相对路径。
 * @param {'texture' | 'static' | 'character'} kind - 资产类别。
 * @param {string} pack - 资源包短名。
 * @param {string} name - 资产主名。
 * @param {string} sourceBasename - 原始文件名。
 * @returns {string} 标准相对路径。
 */
function buildDefaultSharedOutputRelativePath(kind, pack, name, sourceBasename) {
  if (kind === 'texture') {
    return normalizeCatalogRelativePath(`textures/${pack}/${sourceBasename}`);
  }
  if (kind === 'character') {
    return normalizeCatalogRelativePath(`glb/characters/${name}.glb`);
  }
  return normalizeCatalogRelativePath(`glb/${pack}/${name}.glb`);
}

/**
 * 根据贴图 optimize 配置计算优化变体的目标相对路径与参数。
 * @param {string} baseTextureRelativePath - 原始无损图集相对路径（如 `textures/synty-apocalypse/Atlas.png`）。
 * @param {object | object[] | undefined} optimizeSpec - 优化配置。
 * @returns {Array<{ format: string, maximumEdge: number, quality: number, relativePath: string }>} 变体构建计划。
 */
export function buildTextureOptimizePlans(baseTextureRelativePath, optimizeSpec) {
  if (!optimizeSpec) return [];
  const specList = Array.isArray(optimizeSpec) ? optimizeSpec : [optimizeSpec];
  const parsed = path.posix.parse(normalizeCatalogRelativePath(baseTextureRelativePath));

  return specList.map((spec) => {
    const format = spec.format === 'webp' ? 'webp' : 'jpg';
    const maximumEdge = Number.isFinite(spec.maximumEdge) ? Number(spec.maximumEdge) : 2048;
    const quality = Number.isFinite(spec.quality) ? Number(spec.quality) : (format === 'webp' ? 82 : 3);
    const suffix = typeof spec.suffix === 'string' && spec.suffix.trim()
      ? spec.suffix.trim()
      : `_${maximumEdge}`;
    const targetFileName = `${parsed.name}${suffix}.${format}`;
    const relativePath = normalizeCatalogRelativePath(
      parsed.dir ? `${parsed.dir}/${targetFileName}` : targetFileName
    );
    return { format, maximumEdge, quality, relativePath };
  });
}

/**
 * 在执行任何磁盘解包或 Blender 启动前，先对照 catalog.json 计算缓存命中与待处理队列（纯逻辑可单测）。
 * @param {object} options - 规划参数。
 * @param {object} options.manifest - 已校验的清单对象。
 * @param {object} options.catalog - 当前公共库索引对象。
 * @param {string} options.sharedRootDirectory - SharedAssets 绝对目录。
 * @param {string} options.projectRootDirectory - 清单项目绝对目录。
 * @param {boolean} [options.force] - 是否忽略缓存强制重做。
 * @returns {object} 分组后的执行计划。
 */
export function planSharedPipelineExecution(options) {
  const { manifest, catalog, sharedRootDirectory, projectRootDirectory, force = false } = options;

  const plan = {
    cachedTextures: [],
    pendingTextures: [],
    cachedStaticAssets: [],
    pendingStaticAssets: [],
    cachedCharacters: [],
    pendingCharacters: [],
  };

  for (const textureEntry of manifest.textures || []) {
    const descriptor = resolveSharedAssetDescriptor(textureEntry, 'texture', sharedRootDirectory, projectRootDirectory);
    const optimizePlans = buildTextureOptimizePlans(descriptor.outputRelativePath, textureEntry.optimize);
    const cacheCheck = force
      ? { hit: false, entry: null }
      : checkSharedCatalogCacheHit(catalog, sharedRootDirectory, {
          id: descriptor.id,
          outputPath: descriptor.outputRelativePath,
        });
    const allPlannedVariantsExist =
      cacheCheck.hit &&
      optimizePlans.every((variantPlan) => existsSync(path.resolve(sharedRootDirectory, variantPlan.relativePath)));

    if (allPlannedVariantsExist) {
      plan.cachedTextures.push({ entry: textureEntry, descriptor, optimizePlans, catalogEntry: cacheCheck.entry });
    } else {
      plan.pendingTextures.push({ entry: textureEntry, descriptor, optimizePlans });
    }
  }

  for (const staticEntry of manifest.staticAssets || []) {
    const descriptor = resolveSharedAssetDescriptor(staticEntry, 'static', sharedRootDirectory, projectRootDirectory);
    const cacheCheck = force
      ? { hit: false, entry: null }
      : checkSharedCatalogCacheHit(catalog, sharedRootDirectory, {
          id: descriptor.id,
          glbPath: descriptor.outputRelativePath,
        });

    if (cacheCheck.hit) {
      plan.cachedStaticAssets.push({ entry: staticEntry, descriptor, catalogEntry: cacheCheck.entry });
    } else {
      plan.pendingStaticAssets.push({ entry: staticEntry, descriptor });
    }
  }

  for (const characterEntry of manifest.characters || []) {
    const descriptor = resolveSharedAssetDescriptor(characterEntry, 'character', sharedRootDirectory, projectRootDirectory);
    const cacheCheck = force
      ? { hit: false, entry: null }
      : checkSharedCatalogCacheHit(catalog, sharedRootDirectory, {
          id: descriptor.id,
          glbPath: descriptor.outputRelativePath,
        });

    if (cacheCheck.hit) {
      plan.cachedCharacters.push({ entry: characterEntry, descriptor, catalogEntry: cacheCheck.entry });
    } else {
      plan.pendingCharacters.push({ entry: characterEntry, descriptor });
    }
  }

  return plan;
}

/**
 * 使用 ffmpeg 生成 JPG 或 WebP 压缩图集变体，保留原始无损图集供高配或二次加工复用。
 * @param {object} options - 压缩参数。
 * @param {string} options.sourceAbsolutePath - 原始 PNG 绝对路径。
 * @param {string} options.targetAbsolutePath - 目标压缩图集绝对路径。
 * @param {'jpg' | 'webp'} options.format - 输出格式。
 * @param {number} options.maximumEdge - 最长边像素上限。
 * @param {number} options.quality - 质量参数（JPG 为 ffmpeg `-q:v` 1..31，WebP 为 `-quality` 0..100）。
 * @param {string} [options.ffmpegExecutable] - ffmpeg 可执行文件。
 * @returns {Promise<{ byteSize: number }>} 压缩产物大小。
 */
export async function optimizeTextureWithFfmpeg(options) {
  const {
    sourceAbsolutePath,
    targetAbsolutePath,
    format,
    maximumEdge,
    quality,
    ffmpegExecutable = process.env.FEITU_FFMPEG || 'ffmpeg',
  } = options;

  await mkdir(path.dirname(targetAbsolutePath), { recursive: true });
  const scaleFilter = `scale='min(${maximumEdge},iw)':'min(${maximumEdge},ih)':flags=lanczos`;
  const argumentsList = ['-y', '-v', 'error', '-i', sourceAbsolutePath, '-vf', scaleFilter];

  if (format === 'webp') {
    argumentsList.push('-c:v', 'libwebp', '-quality', String(quality), targetAbsolutePath);
  } else {
    argumentsList.push('-q:v', String(quality), targetAbsolutePath);
  }

  await execFileAsync(ffmpegExecutable, argumentsList, { maxBuffer: 32 * 1024 * 1024 });
  const outputStat = await stat(targetAbsolutePath);
  return { byteSize: outputStat.size };
}

/**
 * 执行完整的公共资源库资产构建管线（查库跳过 -> 增量解包 -> 增量转换 -> 图集压缩 -> 回写索引）。
 * @param {object} options - 执行配置。
 * @param {string} options.manifestPath - 清单文件路径。
 * @param {string} [options.sharedRootDirectory] - 覆盖 SharedAssets 目录（默认取清单 sharedRoot）。
 * @param {boolean} [options.force] - 强制重建所有条目。
 * @param {boolean} [options.dryRun] - 仅规划不落盘。
 * @param {string} [options.pythonExecutable] - Python 可执行程序，默认 `python`。
 * @param {string} [options.blenderExecutable] - Blender 可执行程序，默认 `blender`。
 * @param {string} [options.ffmpegExecutable] - FFmpeg 可执行程序，默认 `ffmpeg`。
 * @returns {Promise<object>} 执行摘要。
 */
export async function executeSharedAssetsPipeline(options) {
  const absoluteManifestPath = path.resolve(options.manifestPath);
  const manifestDirectory = path.dirname(absoluteManifestPath);
  const manifest = JSON.parse(await readFile(absoluteManifestPath, 'utf8'));

  const projectRootDirectory = path.resolve(manifestDirectory, manifest.projectRoot || '..');
  const sharedRootDirectory = options.sharedRootDirectory
    ? path.resolve(options.sharedRootDirectory)
    : manifest.sharedRoot
      ? path.resolve(projectRootDirectory, manifest.sharedRoot)
      : '';

  if (!sharedRootDirectory) {
    throw new Error('必须通过 --shared-root 或清单内的 sharedRoot 指定 SharedAssets 根目录');
  }

  // 在清单校验前注入解析后的 sharedRoot，支持 CLI 覆盖无 sharedRoot 字段的清单
  const validation = validatePipelineManifest({ ...manifest, sharedRoot: sharedRootDirectory });
  if (!validation.valid) {
    throw new Error(`资产清单校验失败：\n- ${validation.errors.join('\n- ')}`);
  }

  let catalog = await readSharedAssetsCatalog(sharedRootDirectory);
  const plan = planSharedPipelineExecution({
    manifest,
    catalog,
    sharedRootDirectory,
    projectRootDirectory,
    force: Boolean(options.force),
  });

  const pendingTotal =
    plan.pendingTextures.length + plan.pendingStaticAssets.length + plan.pendingCharacters.length;
  const cachedTotal =
    plan.cachedTextures.length + plan.cachedStaticAssets.length + plan.cachedCharacters.length;

  if (options.dryRun) {
    return {
      dryRun: true,
      sharedRootDirectory,
      cachedCount: cachedTotal,
      pendingCount: pendingTotal,
      extractedPackageCount: 0,
      blenderInvoked: false,
      catalogUpdated: false,
      plan,
    };
  }

  // 全量命中索引与磁盘缓存时，直接短路返回，不启动 Python 解包与 Blender 进程
  if (pendingTotal === 0) {
    return {
      dryRun: false,
      sharedRootDirectory,
      cachedCount: cachedTotal,
      pendingCount: 0,
      extractedPackageCount: 0,
      blenderInvoked: false,
      catalogUpdated: false,
      plan,
    };
  }

  const pythonExecutable = options.pythonExecutable || process.env.FEITU_PYTHON || 'python';
  const blenderExecutable = options.blenderExecutable || process.env.FEITU_BLENDER || 'blender';
  const ffmpegExecutable = options.ffmpegExecutable || process.env.FEITU_FFMPEG || 'ffmpeg';

  const packageSourceByPack = new Map();
  for (const packageEntry of manifest.packages || []) {
    if (packageEntry.pack) {
      packageSourceByPack.set(packageEntry.pack, path.basename(packageEntry.packagePath));
    }
  }

  // 步骤 1：仅对配置了 packages 的清单执行增量解包（已存在的 raw 文件由解包器直接跳过）
  let extractedPackageCount = 0;
  if (Array.isArray(manifest.packages) && manifest.packages.length > 0) {
    const extractorArguments = [
      extractorScriptPath,
      '--manifest',
      absoluteManifestPath,
      '--shared-root',
      sharedRootDirectory,
    ];
    if (options.force) {
      extractorArguments.push('--force');
    } else {
      extractorArguments.push('--skip-existing');
    }
    await execFileAsync(pythonExecutable, extractorArguments, {
      cwd: projectRootDirectory,
      maxBuffer: 64 * 1024 * 1024,
    });
    extractedPackageCount = manifest.packages.length;
  }

  // 步骤 2：处理待入库的原始贴图拷贝与可选 ffmpeg 压缩变体（无需启动 Blender）
  for (const pendingTexture of plan.pendingTextures) {
    const { entry, descriptor, optimizePlans } = pendingTexture;
    const sourceAbsolutePath = resolveRawOrProjectFilePath(
      entry.source,
      descriptor.pack,
      sharedRootDirectory,
      projectRootDirectory
    );
    const targetAbsolutePath = path.resolve(sharedRootDirectory, descriptor.outputRelativePath);
    await mkdir(path.dirname(targetAbsolutePath), { recursive: true });
    await copyFile(sourceAbsolutePath, targetAbsolutePath);
    const originalStat = await stat(targetAbsolutePath);

    const variantRecords = [];
    for (const variantPlan of optimizePlans) {
      const variantAbsolutePath = path.resolve(sharedRootDirectory, variantPlan.relativePath);
      const optimizeResult = await optimizeTextureWithFfmpeg({
        sourceAbsolutePath: targetAbsolutePath,
        targetAbsolutePath: variantAbsolutePath,
        format: variantPlan.format,
        maximumEdge: variantPlan.maximumEdge,
        quality: variantPlan.quality,
        ffmpegExecutable,
      });
      variantRecords.push({
        format: variantPlan.format,
        maximumEdge: variantPlan.maximumEdge,
        quality: variantPlan.quality,
        path: variantPlan.relativePath,
        byteSize: optimizeResult.byteSize,
      });
    }

    catalog = upsertSharedCatalogEntry(catalog, {
      id: descriptor.id,
      kind: 'texture',
      pack: descriptor.pack,
      name: descriptor.name,
      sourcePackage: packageSourceByPack.get(descriptor.pack) || '',
      rawPath: descriptor.rawRelativePath,
      outputPath: descriptor.outputRelativePath,
      byteSize: originalStat.size,
      variants: variantRecords,
      status: 'ready',
    });
  }

  // 步骤 3：仅当存在待转换静态资产或蒙皮角色时，才启动无头 Blender 批处理
  let blenderInvoked = false;
  if (plan.pendingStaticAssets.length > 0 || plan.pendingCharacters.length > 0) {
    const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'ft-shared-pipeline-'));
    try {
      const filteredManifestPath = path.join(temporaryDirectory, 'pending-manifest.json');
      const reportJsonPath = path.join(temporaryDirectory, 'export-report.json');

      const filteredManifest = {
        projectRoot: projectRootDirectory,
        sharedRoot: sharedRootDirectory,
        materialName: manifest.materialName || 'Mat_SharedAtlas',
        roughness: manifest.roughness ?? 0.78,
        metallic: manifest.metallic ?? 0.08,
        textures: [],
        staticAssets: plan.pendingStaticAssets.map(({ entry, descriptor }) => ({
          ...entry,
          id: descriptor.id,
          pack: descriptor.pack,
          name: descriptor.name,
          outputGlb: descriptor.outputRelativePath,
        })),
        characters: plan.pendingCharacters.map(({ entry, descriptor }) => ({
          ...entry,
          id: descriptor.id,
          pack: descriptor.pack,
          name: descriptor.name,
          outputGlb: descriptor.outputRelativePath,
        })),
      };

      await writeFile(filteredManifestPath, `${JSON.stringify(filteredManifest, null, 2)}\n`, 'utf8');

      const blenderArguments = [
        '--background',
        '--python',
        exporterScriptPath,
        '--',
        '--manifest',
        filteredManifestPath,
        '--shared-root',
        sharedRootDirectory,
        '--report-json',
        reportJsonPath,
      ];
      if (options.force) {
        blenderArguments.push('--force');
      }

      await execFileAsync(blenderExecutable, blenderArguments, {
        cwd: projectRootDirectory,
        maxBuffer: 128 * 1024 * 1024,
      });
      blenderInvoked = true;

      const exportReport = JSON.parse(await readFile(reportJsonPath, 'utf8'));
      const staticMetricsById = new Map((exportReport.staticAssets || []).map((record) => [record.id, record]));
      const characterMetricsById = new Map((exportReport.characters || []).map((record) => [record.id, record]));

      for (const { entry, descriptor } of plan.pendingStaticAssets) {
        const metrics = staticMetricsById.get(descriptor.id) || {};
        const targetAbsolutePath = path.resolve(sharedRootDirectory, descriptor.outputRelativePath);
        const fileStat = await stat(targetAbsolutePath);
        catalog = upsertSharedCatalogEntry(catalog, {
          id: descriptor.id,
          kind: 'static',
          pack: descriptor.pack,
          name: descriptor.name,
          sourcePackage: packageSourceByPack.get(descriptor.pack) || '',
          rawPath: descriptor.rawRelativePath,
          outputPath: descriptor.outputRelativePath,
          glbPath: descriptor.outputRelativePath,
          mergeParts: Boolean(entry.mergeParts),
          atlasKey: entry.atlasKey || '',
          byteSize: metrics.byteSize ?? fileStat.size,
          triangleCount: metrics.triangleCount,
          vertexCount: metrics.vertexCount,
          meshCount: metrics.meshCount,
          dimensions: metrics.dimensions,
          status: 'ready',
        });
      }

      for (const { entry, descriptor } of plan.pendingCharacters) {
        const metrics = characterMetricsById.get(descriptor.id) || {};
        const targetAbsolutePath = path.resolve(sharedRootDirectory, descriptor.outputRelativePath);
        const fileStat = await stat(targetAbsolutePath);
        catalog = upsertSharedCatalogEntry(catalog, {
          id: descriptor.id,
          kind: 'character',
          pack: descriptor.pack,
          name: descriptor.name,
          meshName: entry.meshName || '',
          sourcePackage: packageSourceByPack.get(descriptor.pack) || '',
          rawPath: descriptor.rawRelativePath,
          outputPath: descriptor.outputRelativePath,
          glbPath: descriptor.outputRelativePath,
          animations: metrics.animations || (entry.animations || []).map((clip) => clip.name),
          byteSize: metrics.byteSize ?? fileStat.size,
          triangleCount: metrics.triangleCount,
          vertexCount: metrics.vertexCount,
          meshCount: metrics.meshCount,
          dimensions: metrics.dimensions,
          status: 'ready',
        });
      }
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }

  const catalogFiles = await writeSharedAssetsCatalog(sharedRootDirectory, catalog);
  return {
    dryRun: false,
    sharedRootDirectory,
    cachedCount: cachedTotal,
    pendingCount: pendingTotal,
    extractedPackageCount,
    blenderInvoked,
    catalogUpdated: true,
    catalogJsonPath: catalogFiles.catalogJsonPath,
    catalogMarkdownPath: catalogFiles.catalogMarkdownPath,
    totalCatalogEntries: catalog.entries.length,
    plan,
  };
}

/**
 * 定位待读取原始资产文件（优先 <sharedRoot>/raw/<pack>/，回退到 projectRoot 相对路径）。
 * @param {string} rawSourcePath - 清单中的源路径或文件名。
 * @param {string} packName - 资源包短名。
 * @param {string} sharedRootDirectory - SharedAssets 根目录。
 * @param {string} projectRootDirectory - 清单项目根目录。
 * @returns {string} 解析后的绝对文件路径。
 */
function resolveRawOrProjectFilePath(rawSourcePath, packName, sharedRootDirectory, projectRootDirectory) {
  if (path.isAbsolute(rawSourcePath)) {
    return rawSourcePath;
  }
  const candidates = [
    path.resolve(sharedRootDirectory, 'raw', packName, rawSourcePath),
    path.resolve(sharedRootDirectory, 'raw', packName, path.basename(rawSourcePath)),
    path.resolve(sharedRootDirectory, rawSourcePath),
    path.resolve(projectRootDirectory, rawSourcePath),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`未找到原始资产文件：${rawSourcePath}（已检查 SharedAssets/raw/${packName}/ 与项目根目录）`);
}
