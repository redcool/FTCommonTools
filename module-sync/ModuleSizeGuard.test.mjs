// ModuleSizeGuard.test.mjs — FTCommonTools 文件规模防膨胀门禁（SPEC-ENG-KISS-001）与
// Phase L2C（v0.0.1.40）拆解核心子单元独立单测、0 反向导入校验及全仓合规自检。

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const COMMON_TOOLS_ROOT = path.resolve(CURRENT_DIR, '..');

/** SPEC-ENG-KISS-001 单文件非测试源码硬上限（行） */
const DEFAULT_MAX_SOURCE_LINES = 600;

/** 本轮及历史重构的主调度器强制上限（行） */
const REFACTORED_ORCHESTRATOR_LIMITS = Object.freeze({
  'hlod-bake-pipeline/ChunkHlodMeshMerger.js': 550,
  'ktx2-pipeline/OceanSequenceBaker.js': 550,
  'ktx2-pipeline/TerrainSplatPacker.js': 480,
  'sync-ft-engine/SyncFtEngineCore.js': 550,
  'scene-graph/DenseSoAStore.js': 260,
  'scene-graph/TransformSoAStore.js': 340,
  'scene-grid-ir/SceneGridSchemaAndValidator.js': 340,
  'scene-grid-ir/SdfMarchingCubesAndSquares.js': 360,
  'scene-grid-ir/SceneGridFourWayCompiler.js': 360,
  'arena-hazard-director/HazardCatalogAndPresets.js': 340,
  'arena-hazard-director/WastelandHazardDirector.js': 360,
  'asset-vault-mcp/GlbQuickAuditor.js': 360,
  'asset-vault-mcp/AssetVaultManifestHelpers.js': 360,
  'asset-vault-mcp/AssetVaultIndexer.js': 360,
  'asset-vault-mcp/AssetVaultQueryEngine.js': 360,
  'asset-vault-mcp/AssetVaultMcpServer.js': 360,
  'static-dev-server/EditorSyncRouter.js': 240,
  'ft-instance/FtInstanceBatchKernel.js': 220,
  'ft-instance/ThreeFtInstanceAdapter.js': 180,
  'gpu-hiz/HiZPyramidCore.js': 240,
  'gpu-hiz/WebGpuHiZPyramid.js': 250,
  'spatial-index/StaticFlatBvh.js': 220,
  'spatial-index/FlatBvhSahBuilder.js': 350,
  'spatial-index/FlatBvhTraversalMath.js': 460,
  'spatial-index/ZonePortalGraph.js': 370,
  'spatial-index/UnifiedSceneSpatialIndex.js': 480,
  'spatial-index/MultiScaleSpatialGrid.js': 590,
  'virtual-mesh/FtvmBinaryFormat.js': 375,
  'virtual-mesh/VirtualMeshQemSimplifier.js': 250,
  'virtual-mesh/VirtualMeshDagBuilder.js': 240,
  'virtual-mesh/VirtualMeshDagSelector.js': 350,
  'virtual-mesh/VirtualMeshPageArena.js': 260,
  'virtual-mesh/VirtualMeshSoftwareRasterizer.js': 280,
  'virtual-mesh/VirtualMeshWgslShaders.js': 400,
  'virtual-mesh/VirtualMeshPbrResolveWgsl.js': 410,
  'virtual-mesh/VirtualMeshMegabufferPacker.js': 190,
  'virtual-mesh/WebGpuVirtualMeshPagePool.js': 415,
  'virtual-mesh/WebGpuVirtualMeshSceneStreamer.js': 185,
  'virtual-mesh/WebGpuVirtualMeshCsm.js': 290,
  'virtual-mesh/FtvmGlbReader.js': 125,
  'virtual-mesh/ft-vm-bake.mjs': 290,
  'virtual-mesh/ThreeVirtualMeshAdapter.js': 320,
  'virtual-mesh/WebGpuVirtualMeshRenderer.js': 450,
  'virtual-mesh/bake-virtual-mesh.mjs': 120,
});

/** 本轮抽离的 6 个纯核心子单元（各自强制 <= 600 行，且严禁反向导入调度器） */
const EXTRACTED_CORE_SUBUNITS = Object.freeze([
  {
    file: 'hlod-bake-pipeline/GlbStaticMeshCodec.js',
    forbiddenImports: ['ChunkHlodMeshMerger.js', 'SpatialMeshDecimator.js', 'ChunkHlodBaker.js'],
  },
  {
    file: 'hlod-bake-pipeline/SpatialMeshDecimator.js',
    forbiddenImports: ['ChunkHlodMeshMerger.js', 'GlbStaticMeshCodec.js', 'ChunkHlodBaker.js'],
  },
  {
    file: 'ktx2-pipeline/JonswapOceanSpectrum.js',
    forbiddenImports: ['OceanSequenceBaker.js', 'OceanKtx2ArrayEncoder.js'],
  },
  {
    file: 'ktx2-pipeline/OceanKtx2ArrayEncoder.js',
    forbiddenImports: ['OceanSequenceBaker.js'],
  },
  {
    file: 'sync-ft-engine/EngineModuleClosureResolver.js',
    forbiddenImports: ['SyncFtEngineCore.js', 'EngineLegacyShimScanner.js'],
  },
  {
    file: 'sync-ft-engine/EngineLegacyShimScanner.js',
    forbiddenImports: ['SyncFtEngineCore.js', 'EngineModuleClosureResolver.js'],
  },
  {
    file: 'ktx2-pipeline/VfxProceduralPatterns.js',
    forbiddenImports: ['generate-vfx-textures.mjs', 'Ktx2TexturePacker.js'],
  },
  {
    file: 'ktx2-pipeline/TerrainSplatGenerator.js',
    forbiddenImports: ['TerrainSplatPacker.js', 'Ktx2TexturePacker.js'],
  },
  {
    file: 'static-dev-server/VirtualMountAndImportMap.js',
    forbiddenImports: ['StaticDevServer.js', 'EditorSaveEndpoint.js'],
  },
  {
    file: 'cross-platform-shell/WorkspaceClosurePacker.js',
    forbiddenImports: ['WebBundlePackager.js', 'ShellOrchestrator.js'],
  },
  {
    file: 'qa-automation-toolkit/ImportMapBundleAuditor.js',
    forbiddenImports: ['ReleaseBundleAuditor.js', 'QaSuiteOrchestrator.js'],
  },
  {
    file: 'qa-automation-toolkit/SourceCopyGuard.js',
    forbiddenImports: ['ComplianceGateScanner.js', 'QaSuiteOrchestrator.js'],
  },
  {
    file: 'qa-automation-toolkit/ReleaseDevAndDocsAuditor.js',
    forbiddenImports: ['ReleaseBundleAuditor.js', 'QaSuiteOrchestrator.js', 'ImportMapBundleAuditor.js'],
  },
  {
    file: 'anim-texture/AnimTextureV2Math.js',
    forbiddenImports: ['AnimTextureV2Codec.js', 'ThreeBoneTextureAdapter.js', 'MultiClipBlendTree.js'],
  },
  {
    file: 'anim-texture/AnimTextureV2Codec.js',
    forbiddenImports: ['ThreeBoneTextureAdapter.js', 'MultiClipBlendTree.js'],
  },
  {
    file: 'input-actions/InputModifierPipeline.js',
    forbiddenImports: ['InputTriggerProcessor.js', 'InputMappingContextStack.js', 'InputActionResolver.js'],
  },
  {
    file: 'input-actions/InputTriggerProcessor.js',
    forbiddenImports: ['InputMappingContextStack.js', 'InputActionResolver.js'],
  },
  {
    file: 'input-actions/InputAssistProfile.js',
    forbiddenImports: ['TouchGestureEngine.js', 'InputTriggerProcessor.js', 'InputMappingContextStack.js', 'InputActionResolver.js'],
  },
  {
    file: 'input-actions/TouchGestureEngine.js',
    forbiddenImports: ['InputTriggerProcessor.js', 'InputMappingContextStack.js', 'InputActionResolver.js'],
  },
  {
    file: 'input-actions/InputMappingContextStack.js',
    forbiddenImports: ['InputActionResolver.js'],
  },
  {
    file: 'core-math/TwoBoneIkAndDamperMath.js',
    forbiddenImports: ['DeterministicRandomGenerator.js', 'InterpolationAndSpring.js', 'VectorMath.js', 'GeometryIntersection.js', 'SpatialHashGrid.js'],
  },
  {
    file: 'scene-graph/DenseSoAStore.js',
    forbiddenImports: ['TransformSoAStore.js', 'Transform.js', 'GameObject.js', 'SceneGraphWorld.js'],
  },
  {
    file: 'scene-graph/TransformSoAStore.js',
    forbiddenImports: ['Transform.js', 'GameObject.js', 'SceneGraphWorld.js'],
  },
  {
    file: 'static-dev-server/EditorSyncRouter.js',
    forbiddenImports: ['StaticDevServer.js', 'VirtualMountAndImportMap.js'],
  },
  {
    file: 'scene-grid-ir/SceneGridSchemaAndValidator.js',
    forbiddenImports: ['SceneGridFourWayCompiler.js', 'SdfMarchingCubesAndSquares.js'],
  },
  {
    file: 'scene-grid-ir/SdfMarchingCubesAndSquares.js',
    forbiddenImports: ['SceneGridFourWayCompiler.js', 'SceneGridSchemaAndValidator.js'],
  },
  {
    file: 'arena-hazard-director/HazardCatalogAndPresets.js',
    forbiddenImports: ['WastelandHazardDirector.js'],
  },
  {
    file: 'asset-vault-mcp/GlbQuickAuditor.js',
    forbiddenImports: ['AssetVaultManifestHelpers.js', 'AssetVaultIndexer.js', 'AssetVaultQueryEngine.js', 'AssetVaultMcpServer.js'],
  },
  {
    file: 'asset-vault-mcp/AssetVaultManifestHelpers.js',
    forbiddenImports: ['AssetVaultIndexer.js', 'AssetVaultQueryEngine.js', 'AssetVaultMcpServer.js'],
  },
  {
    file: 'asset-vault-mcp/AssetVaultIndexer.js',
    forbiddenImports: ['AssetVaultQueryEngine.js', 'AssetVaultMcpServer.js'],
  },
  {
    file: 'asset-vault-mcp/AssetVaultQueryEngine.js',
    forbiddenImports: ['AssetVaultMcpServer.js'],
  },
]);

/**
 * 存量历史超 600 行文件显式豁免清单（只减不增水位锁死）：
 * - physics-core/ 下 3 份为 FTEngine/physics/core/ 跨仓 SHA-256 同源镜像锁死文件；
 * - 其余 9 份为历史 630~898 行存量文件，严禁继续膨胀（超过登记行上限立即失败）。
 * 一切未列入此表的现有与未来新增非测试 .js/.mjs 文件一律受 600 行硬门禁约束。
 */
const LEGACY_SHRINK_ONLY_ALLOWLIST = Object.freeze({
  // 跨仓 SHA-256 镜像锁死文件（physics-core/）
  'physics-core/CollisionShapes.js': 1354,
  'physics-core/XpbdParticleSolver.js': 1002,
  'physics-core/TriangleFlatBvh.js': 858,
  // 历史存量 601~898 行文件（只减不增）
  'ktx2-pipeline/Ktx2ContainerCodec.js': 898,
  'qa-automation-toolkit/HeadlessSmokeRunner.js': 883,
  'anim-texture/SocketRegistry.js': 857,
  'ktx2-pipeline/NormalMapXyEncoder.js': 823,
  'qa-automation-toolkit/ComplianceGateScanner.js': 701,
  'meshlet-bake-pipeline/MeshletBinaryBaker.js': 695,
  'qa-automation-toolkit/QaProbeProtocol.js': 688,
  'ktx2-pipeline/Ktx2TexturePacker.js': 668,
  'ktx2-pipeline/LutAndMatcapGenerator.js': 630,
});

const FORBIDDEN_BINARY_EXTENSIONS = new Set([
  '.glb',
  '.gltf',
  '.fbx',
  '.unitypackage',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.ktx2',
  '.mp3',
  '.mp4',
  '.wav',
  '.ogg',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.wasm',
]);

/**
 * 统计源码逻辑行数（去除单一尾换行后按 \r?\n 切分）。
 * @param {string} sourceText - 源码字符串。
 * @returns {number} 逻辑行数。
 */
function countSourceLines(sourceText) {
  if (!sourceText) return 0;
  const trimmed = sourceText.replace(/\r?\n$/, '');
  return trimmed ? trimmed.split(/\r?\n/).length : 0;
}

/**
 * 递归枚举 FTCommonTools 内所有非隐藏、非忽略文件（POSIX 相对路径）。
 * @param {string} rootDirectory - 根目录。
 * @returns {Promise<string[]>} 相对路径列表。
 */
async function collectAllRepoFiles(rootDirectory) {
  const results = [];
  async function walk(currentDir, prefix) {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (['.git', 'node_modules', 'tmp', 'examples', 'target'].includes(entry.name)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  }
  await walk(rootDirectory, '');
  results.sort();
  return results;
}

test('1. 全仓非测试源码 <= 600 行防膨胀门禁 + 3 大主调度器 <= 550 行 + 6 核心子单元 <= 600 行', async () => {
  const allFiles = await collectAllRepoFiles(COMMON_TOOLS_ROOT);
  const nonTestSources = allFiles.filter(
    (rel) =>
      (rel.endsWith('.js') || rel.endsWith('.mjs')) &&
      !rel.endsWith('.test.mjs') &&
      !rel.endsWith('.test.js')
  );

  assert.ok(nonTestSources.length >= 60, `预期至少 60 个非测试源码文件，实际为 ${nonTestSources.length}`);

  const violations = [];
  for (const rel of nonTestSources) {
    const content = await readFile(path.join(COMMON_TOOLS_ROOT, rel), 'utf8');
    const lines = countSourceLines(content);

    if (Object.hasOwn(REFACTORED_ORCHESTRATOR_LIMITS, rel)) {
      const cap = REFACTORED_ORCHESTRATOR_LIMITS[rel];
      if (lines > cap) {
        violations.push(`${rel}: ${lines}L 超过主调度器硬上限 ${cap}L`);
      }
      continue;
    }

    if (Object.hasOwn(LEGACY_SHRINK_ONLY_ALLOWLIST, rel)) {
      const ceiling = LEGACY_SHRINK_ONLY_ALLOWLIST[rel];
      if (lines > ceiling) {
        violations.push(`${rel}: ${lines}L 超过存量只减不增水位 ${ceiling}L`);
      }
      continue;
    }

    if (lines > DEFAULT_MAX_SOURCE_LINES) {
      violations.push(`${rel}: ${lines}L 超过 SPEC-ENG-KISS-001 600 行硬上限`);
    }
  }

  for (const allowlistedFile of Object.keys(LEGACY_SHRINK_ONLY_ALLOWLIST)) {
    assert.equal(
      existsSync(path.join(COMMON_TOOLS_ROOT, allowlistedFile)),
      true,
      `豁免清单存在失效路径：${allowlistedFile}`
    );
  }

  for (const subunit of EXTRACTED_CORE_SUBUNITS) {
    assert.equal(
      existsSync(path.join(COMMON_TOOLS_ROOT, subunit.file)),
      true,
      `缺失本轮抽离的核心子单元：${subunit.file}`
    );
  }

  assert.deepEqual(violations, [], `发现文件规模膨胀违规：\n${violations.join('\n')}`);
});

test('2. KISS 有向无环架构纪律 + 安全红线自检（0 反向导入调度器、CROSS_IMPORT=0、CT_BIN=0、DRIVE_HITS=0）', async () => {
  const allFiles = await collectAllRepoFiles(COMMON_TOOLS_ROOT);

  // CT_BIN = 0：严禁任何二进制媒体或可执行产物混入 FTCommonTools
  const binaryHits = allFiles.filter((rel) => FORBIDDEN_BINARY_EXTENSIONS.has(path.posix.extname(rel).toLowerCase()));
  assert.deepEqual(binaryHits, [], `FTCommonTools 严禁包含二进制资产：${binaryHits.join(', ')}`);

  // DRIVE_HITS = 0：本轮重构的 9 个文件（3 调度器 + 6 子单元）严禁任何盘符，全仓严禁工作区/资产盘符（D-Z:\）
  const workspaceDrivePattern = /(?:^|['"`\s])[D-Zd-z]:\\/;
  const anyDrivePattern = /(?:^|['"`\s])[A-Za-z]:\\/;
  const driveViolations = [];
  const refactoredFiles = new Set([
    ...Object.keys(REFACTORED_ORCHESTRATOR_LIMITS),
    ...EXTRACTED_CORE_SUBUNITS.map((item) => item.file),
  ]);

  for (const rel of allFiles) {
    if ((!rel.endsWith('.js') && !rel.endsWith('.mjs')) || rel.endsWith('.test.mjs') || rel.endsWith('.test.js')) {
      continue;
    }
    const raw = await readFile(path.join(COMMON_TOOLS_ROOT, rel), 'utf8');
    const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\r\n]*/g, '$1');
    if (refactoredFiles.has(rel) && anyDrivePattern.test(stripped)) {
      driveViolations.push(`${rel} 含硬编码盘符路径`);
    } else if (workspaceDrivePattern.test(stripped)) {
      driveViolations.push(`${rel} 含工作区/资产硬编码盘符路径`);
    }
  }
  assert.deepEqual(driveViolations, [], `发现硬编码盘符违规：\n${driveViolations.join('\n')}`);

  // 6 核心子单元：0 反向导入主调度器、0 跨模块 ../ 导入
  const importPattern = /^\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
  const dagViolations = [];
  for (const subunit of EXTRACTED_CORE_SUBUNITS) {
    const raw = await readFile(path.join(COMMON_TOOLS_ROOT, subunit.file), 'utf8');
    if (raw.startsWith('// Compat forwarding shim')) continue;
    const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const match of stripped.matchAll(importPattern)) {
      const specifier = match[1];
      if (specifier.startsWith('../')) {
        dagViolations.push(`${subunit.file} 违规跨模块导入：${specifier}`);
      }
      for (const forbidden of subunit.forbiddenImports) {
        if (specifier.endsWith(`/${forbidden}`) || specifier === `./${forbidden}`) {
          dagViolations.push(`${subunit.file} 违规反向或耦合导入：${specifier}`);
        }
      }
    }
  }
  assert.deepEqual(dagViolations, [], `发现有向无环架构违规：\n${dagViolations.join('\n')}`);
});

test('3. hlod-bake-pipeline 拆分子单元（GlbStaticMeshCodec / SpatialMeshDecimator）独立单测与 100% 导出等价', async () => {
  const codec = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'hlod-bake-pipeline/GlbStaticMeshCodec.js')).href);
  const decimator = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'hlod-bake-pipeline/SpatialMeshDecimator.js')).href);
  const merger = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'hlod-bake-pipeline/ChunkHlodMeshMerger.js')).href);
  const facade = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'hlod-bake-pipeline/index.js')).href);

  // 100% 既有符号绑定等价校验
  for (const name of [
    'GLB_MAGIC',
    'GLB_VERSION',
    'GLB_CHUNK_TYPE_JSON',
    'GLB_CHUNK_TYPE_BIN',
    'HLOD_MATERIAL_BUCKETS',
    'DEFAULT_CHUNK_SIZE_METERS',
    'DEFAULT_HLOD_RING_RANGE_METERS',
    'multiplyMatrix4',
    'composeTransformMatrix4',
    'parseGlbStaticMeshes',
    'validateGlbBuffer',
    'createSubdividedBoxMesh',
  ]) {
    assert.strictEqual(merger[name], codec[name], `ChunkHlodMeshMerger.${name} 必须与 GlbStaticMeshCodec 严格同引用`);
    assert.strictEqual(facade[name], codec[name], `hlod-bake-pipeline/index.js.${name} 必须与 GlbStaticMeshCodec 严格同引用`);
  }
  assert.strictEqual(merger.decimateBucketMesh, decimator.decimateBucketMesh);
  assert.strictEqual(facade.decimateBucketMesh, decimator.decimateBucketMesh);

  // 纯计算边界与兜底单测
  assert.equal(codec.alignUp4(1), 4);
  assert.equal(codec.alignUp4(8), 8);
  assert.throws(() => codec.toUint8Array('invalid'), /ArrayBuffer/);

  const identity = codec.composeTransformMatrix4(null);
  const translated = codec.composeTransformMatrix4({ position: [10, 2, -5], rotationDeg: [0, 90, 0], scale: [2, 2, 2] });
  const product = codec.multiplyMatrix4(identity, translated);
  assert.equal(product[12], 10);
  assert.equal(product[13], 2);
  assert.equal(product[14], -5);

  const badGlb = codec.validateGlbBuffer(new Uint8Array(8));
  assert.equal(badGlb.valid, false);
  assert.ok(badGlb.errors.length > 0);

  // 包围体与法线零面积兜底
  const emptyBounds = decimator.computeBoundsFromPositions(new Float32Array(0));
  assert.deepEqual(emptyBounds.aabb, { min: [0, 0, 0], max: [0, 0, 0] });
  assert.equal(emptyBounds.boundingSphere.radius, 0);

  const degenerateNormals = decimator.recomputeVertexNormals(
    new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0]),
    new Uint32Array([0, 1, 2])
  );
  assert.deepEqual(Array.from(degenerateNormals), [0, 1, 0, 0, 1, 0, 0, 1, 0]);

  const emptyDecimated = decimator.decimateBucketMesh({
    positions: new Float32Array(0),
    uvs: new Float32Array(0),
    indices: new Uint32Array(0),
  });
  assert.equal(emptyDecimated.hlodTriangles, 0);

  const box = codec.createSubdividedBoxMesh({ size: [8, 6, 8], segments: 4 });
  const decimated = decimator.decimateBucketMesh(box, { targetRatio: 0.25 });
  assert.ok(decimated.sourceTriangles >= 192);
  assert.ok(decimated.hlodTriangles > 0 && decimated.hlodTriangles < decimated.sourceTriangles * 0.45);
});

test('4. ktx2-pipeline 拆分子单元（JonswapOceanSpectrum / OceanKtx2ArrayEncoder）独立单测与 100% 导出等价', async () => {
  const spectrum = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'ktx2-pipeline/JonswapOceanSpectrum.js')).href);
  const encoder = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'ktx2-pipeline/OceanKtx2ArrayEncoder.js')).href);
  const baker = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'ktx2-pipeline/OceanSequenceBaker.js')).href);
  const facade = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'ktx2-pipeline/index.js')).href);

  // 100% 既有符号绑定等价校验
  for (const name of [
    'OCEAN_DEFAULT_FRAME_COUNT',
    'OCEAN_CHANNEL_LAYOUT',
    'OCEAN_COLOR_SPACE',
    'OCEAN_PRESET_TIERS',
    'buildPeriodicJonswapWaveComponents',
    'synthesizeJonswapOceanFrames',
  ]) {
    assert.strictEqual(baker[name], spectrum[name], `OceanSequenceBaker.${name} 必须与 JonswapOceanSpectrum 严格同引用`);
    assert.strictEqual(facade[name], spectrum[name], `ktx2-pipeline/index.js.${name} 必须与 JonswapOceanSpectrum 严格同引用`);
  }
  for (const name of ['detectBlenderCli', 'packOceanFramesToKtx2Array', 'packOceanFramesToNativeAstcKtx2Array']) {
    assert.strictEqual(baker[name], encoder[name], `OceanSequenceBaker.${name} 必须与 OceanKtx2ArrayEncoder 严格同引用`);
    assert.strictEqual(facade[name], encoder[name], `ktx2-pipeline/index.js.${name} 必须与 OceanKtx2ArrayEncoder 严格同引用`);
  }

  // 纯无状态 JONSWAP 频谱确定性与异常兜底
  const wavesA = spectrum.buildPeriodicJonswapWaveComponents({ seed: 42 });
  const wavesB = spectrum.buildPeriodicJonswapWaveComponents({ seed: 42 });
  assert.deepEqual(wavesA, wavesB);
  assert.ok(wavesA.length >= 20);

  assert.throws(() => spectrum.synthesizeJonswapOceanFrames({ width: 0, height: 8 }), /尺寸非法/);
  assert.throws(() => spectrum.synthesizeJonswapOceanFrames({ width: 8, height: 8, frameCount: 0 }), /frameCount 非法/);

  const synth = spectrum.synthesizeJonswapOceanFrames({ width: 8, height: 8, frameCount: 4, seed: 11 });
  assert.equal(synth.frames.length, 4);
  assert.equal(synth.loopClosureMaxDelta, 0);

  const mip1 = spectrum.downsampleOceanSingleLayer(synth.frames[0], 8, 8);
  assert.equal(mip1.width, 4);
  assert.equal(mip1.height, 4);
  assert.equal(mip1.rgba.byteLength, 4 * 4 * 4);

  // 编码器边界校验与透明降级 null
  assert.throws(() => encoder.packOceanFramesToKtx2Array({ frames: [], width: 8, height: 8 }), /不能为空/);
  assert.throws(
    () => encoder.packOceanFramesToKtx2Array({ frames: [new Uint8Array(4)], width: 8, height: 8 }),
    /缓冲长度非法/
  );
  const packed = encoder.packOceanFramesToKtx2Array({
    frames: synth.frames,
    width: 8,
    height: 8,
    astcBlockSize: '8x8',
  });
  assert.equal(packed.frameCount, 4);
  assert.equal(packed.levelCount, 4);
  assert.ok(packed.ktx2Buffer.byteLength > 80);

  assert.equal(
    await encoder.packOceanFramesToNativeAstcKtx2Array({ frames: synth.frames, width: 8, height: 8, astcencPath: '' }),
    null
  );
  assert.equal(
    await encoder.tryBakeOceanViaBlender({ width: 8, height: 8, frameCount: 4, blenderInfo: { available: false, version: null } }),
    null
  );

  // TerrainSplatGenerator 拆分子单元 100% 绑定等价与纯函数契约校验（v0.0.1.42）
  const terrainGen = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'ktx2-pipeline/TerrainSplatGenerator.js')).href);
  const terrainPacker = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'ktx2-pipeline/TerrainSplatPacker.js')).href);
  for (const name of [
    'TERRAIN_ORM_CHANNEL_ORDER',
    'TERRAIN_SPLAT_LAYER_COUNT',
    'TERRAIN_LOW_POWER_VRAM_BUDGET_BYTES',
    'DEFAULT_WASTELAND_SPLAT_LAYERS',
    'assertTerrainOrmChannelOrder',
    'assertTerrainWeightProfile',
    'normalizeAndValidateSplatWeights',
    'generateProceduralTerrainLayerTextures',
    'generateProceduralBaseAndWeightMaps',
    'generateSharedMicroNoiseTextures',
  ]) {
    assert.strictEqual(terrainPacker[name], terrainGen[name], `TerrainSplatPacker.${name} 必须与 TerrainSplatGenerator 严格同引用`);
    assert.strictEqual(facade[name], terrainGen[name], `ktx2-pipeline/index.js.${name} 必须与 TerrainSplatGenerator 严格同引用`);
  }
  assert.throws(() => terrainGen.assertTerrainOrmChannelOrder('ROM'), /ORM/);
  assert.throws(() => terrainGen.assertTerrainWeightProfile('etc1s'), /uastc/);
  const norm = terrainGen.normalizeAndValidateSplatWeights(new Uint8Array([0, 0, 0, 0, 100, 100, 100, 100]), 2, 1);
  assert.equal(norm.zeroWeightFallbackCount, 1);
  assert.equal(norm.normalizedRgba[0] + norm.normalizedRgba[1] + norm.normalizedRgba[2] + norm.normalizedRgba[3], 255);
  assert.equal(norm.normalizedRgba[4] + norm.normalizedRgba[5] + norm.normalizedRgba[6] + norm.normalizedRgba[7], 255);
});

test('5. sync-ft-engine 拆分子单元（EngineModuleClosureResolver / EngineLegacyShimScanner）独立单测与 100% 导出等价', async () => {
  const resolver = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'sync-ft-engine/EngineModuleClosureResolver.js')).href);
  const scanner = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'sync-ft-engine/EngineLegacyShimScanner.js')).href);
  const core = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'sync-ft-engine/SyncFtEngineCore.js')).href);
  const facade = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'sync-ft-engine/index.js')).href);

  // 100% 既有符号绑定等价校验
  for (const name of [
    'extractRelativeWorkerUrlSpecifiers',
    'isValidEngineModuleName',
    'shouldIncludeEngineFile',
    'discoverAvailableEngineModules',
    'extractCrossModuleDependenciesFromSource',
    'resolveModuleDependencyClosure',
  ]) {
    assert.strictEqual(core[name], resolver[name], `SyncFtEngineCore.${name} 必须与 EngineModuleClosureResolver 严格同引用`);
    assert.strictEqual(facade[name], resolver[name], `sync-ft-engine/index.js.${name} 必须与 EngineModuleClosureResolver 严格同引用`);
  }
  for (const name of [
    'DEFAULT_SYNC_MANIFEST_NAME',
    'DEFAULT_LOCK_FILE_NAME',
    'DEFAULT_TARGET_DIRECTORY',
    'SYNC_LOCK_SCHEMA_VERSION',
    'FT_ENGINE_LEGACY_SHIM_DIRECTORIES',
    'computeBufferSha256',
    'computeAggregateContentSha256',
    'readEnginePackageVersion',
    'formatSyncReportText',
    'scanProjectLegacyShimImports',
  ]) {
    assert.strictEqual(core[name], scanner[name], `SyncFtEngineCore.${name} 必须与 EngineLegacyShimScanner 严格同引用`);
    assert.strictEqual(facade[name], scanner[name], `sync-ft-engine/index.js.${name} 必须与 EngineLegacyShimScanner 严格同引用`);
  }

  // 纯模块名与文件白名单单测
  assert.equal(resolver.isValidEngineModuleName('rendering/box-render'), true);
  assert.equal(resolver.isValidEngineModuleName('Plugins/rapier3d'), true);
  assert.equal(resolver.isValidEngineModuleName('../escape'), false);
  assert.equal(resolver.isValidEngineModuleName('a/b/c'), false);
  assert.equal(resolver.isValidEngineModuleName('tests'), false);

  assert.equal(resolver.shouldIncludeEngineFile('shader.wgsl'), true);
  assert.equal(resolver.shouldIncludeEngineFile('README.md'), true);
  assert.equal(resolver.shouldIncludeEngineFile('foo.test.mjs'), false);
  assert.equal(resolver.shouldIncludeEngineFile('model.glb'), false);
  assert.equal(resolver.shouldIncludeEngineFile('.hidden.js'), false);

  const workerSpecs = resolver.extractRelativeWorkerUrlSpecifiers(
    `const w = new Worker(new URL('../physics/sim.worker.js?v=1', import.meta.url));`
  );
  assert.deepEqual(workerSpecs, ['../physics/sim.worker.js']);

  const crossDeps = resolver.extractCrossModuleDependenciesFromSource(
    `import { a } from '../rendering/box-render/index.js'; import { b } from '../core/Bus.js';`,
    'world',
    'Chunk.js',
    new Set(['core', 'rendering', 'rendering/box-render', 'rendering/pipeline'])
  );
  assert.deepEqual(crossDeps, ['core', 'rendering/box-render']);

  // 指纹确定性与报告格式化单测
  const hashA = scanner.computeBufferSha256(Buffer.from('ft-engine-v2'));
  assert.equal(hashA.length, 64);
  const agg1 = scanner.computeAggregateContentSha256([
    { relativePath: 'b.js', sha256: '222' },
    { relativePath: 'a.js', sha256: '111' },
  ]);
  const agg2 = scanner.computeAggregateContentSha256([
    { relativePath: 'a.js', sha256: '111' },
    { relativePath: 'b.js', sha256: '222' },
  ]);
  assert.equal(agg1, agg2);
  assert.equal(await scanner.readEnginePackageVersion(path.join(COMMON_TOOLS_ROOT, '__nonexistent_dir__')), '0.0.0');
  assert.equal(scanner.FT_ENGINE_LEGACY_SHIM_DIRECTORIES.length, 23);

  const summaryText = scanner.formatSyncReportText({
    mode: 'check',
    ok: false,
    engineVersion: '0.2.0.0',
    targetDir: 'vendor/FTEngine',
    syncedModules: ['core'],
    topologyHints: ['hint-1'],
    fileCount: 3,
    contentSha256: agg1,
    missingFiles: ['core/a.js'],
    driftedFiles: [],
    lockMismatch: true,
    lockMismatchReason: 'missing lock',
    staleFiles: ['old.js'],
  });
  assert.match(summaryText, /mode=check ok=false/);
  assert.match(summaryText, /lockDetail: missing lock/);
  assert.match(summaryText, /staleFiles \(not deleted\): 1/);
});

test('6. 双仓 physics-core 6/6 SHA-256 跨仓防漂移自动断言（仅当 ../FTEngine/physics/core 存在时执行，零静态跨仓 import）', async () => {
  const mirroredFiles = [
    'CollisionShapes.js',
    'ContinuousCollisionSweeper.js',
    'ForceFieldMath.js',
    'PhysicsCoreContracts.js',
    'TriangleFlatBvh.js',
    'XpbdParticleSolver.js',
  ];
  const localPhysicsCoreDir = path.join(COMMON_TOOLS_ROOT, 'physics-core');
  const enginePhysicsCoreDir = path.resolve(COMMON_TOOLS_ROOT, '..', 'FTEngine', 'physics', 'core');

  for (const fileName of mirroredFiles) {
    assert.equal(
      existsSync(path.join(localPhysicsCoreDir, fileName)),
      true,
      `FTCommonTools/physics-core 缺失核心镜像文件：${fileName}`
    );
  }

  if (!existsSync(enginePhysicsCoreDir)) {
    return;
  }

  const mismatches = [];
  for (const fileName of mirroredFiles) {
    const localPath = path.join(localPhysicsCoreDir, fileName);
    const enginePath = path.join(enginePhysicsCoreDir, fileName);
    if (!existsSync(enginePath)) {
      mismatches.push(`${fileName}: FTEngine/physics/core 缺失镜像文件`);
      continue;
    }
    const localSha = createHash('sha256').update(await readFile(localPath)).digest('hex');
    const engineSha = createHash('sha256').update(await readFile(enginePath)).digest('hex');
    if (localSha !== engineSha) {
      mismatches.push(`${fileName}: FTCommonTools=${localSha.slice(0, 12)} vs FTEngine=${engineSha.slice(0, 12)}`);
    }
  }
  assert.deepEqual(mismatches, [], `发现 physics-core 跨仓镜像 SHA-256 漂移：\n${mismatches.join('\n')}`);
});
