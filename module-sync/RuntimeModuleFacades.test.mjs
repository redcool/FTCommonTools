// RuntimeModuleFacades.test.mjs — 验证 FTCommonTools 全部 16 个统一 index.js 门面（原 7 + 新 9）、
// 细粒度旧路径 100% 向后兼容、全仓零跨模块依赖纪律与 module-sync 无损同步兼容性。

import '../static-dev-server/FtWorkspaceLoader.mjs';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OFFLINE_ONLY_MODULE_NAMES, syncCommonToolsToProject } from './ModuleSynchronizer.js';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const COMMON_TOOLS_ROOT = path.resolve(CURRENT_DIR, '..');

/**
 * 全部 16 个带统一 index.js 门面的模块及其核心必填导出契约（原 7 + 新增 9）。
 */
const UNIFIED_FACADE_CONTRACTS = Object.freeze([
  // 原有 7 个统一门面模块
  { moduleName: 'core-math', requiredExports: ['addVector3', 'clampScalar', 'composeTranslationRotationScaleMatrix4'] },
  { moduleName: 'data-memory', requiredExports: ['createAlignedStructLayout', 'createAlignedStructBuffer', 'createResourceRegistry'] },
  { moduleName: 'physics-core', requiredExports: ['COLLISION_LAYERS', 'DEFAULT_PHYSICS_MATERIALS'] },
  { moduleName: 'net-sync', requiredExports: ['CANONICAL_HERO_IDS', 'PACKET_TYPES'] },
  { moduleName: 'ktx2-pipeline', requiredExports: ['FT_REQUIRED_KVD_KEYS', 'ASTC_BLOCK_OPTIONS'] },
  { moduleName: 'hlod-bake-pipeline', requiredExports: ['DEFAULT_CHUNK_SIZE_METERS', 'GLB_MAGIC'] },
  { moduleName: 'sync-ft-engine', requiredExports: ['FT_ENGINE_LEGACY_SHIM_DIRECTORIES', 'computeAggregateContentSha256'] },
  // 本轮新增 9 个高频多文件模块统一门面（DESIGN-ENG-TOOLS-001 §4.6）
  {
    moduleName: 'anim-texture',
    requiredExports: [
      'createBoneTextureAtlas',
      'createPlaybackState',
      'createMultiClipBlendState',
      'createSocketRegistry',
      'createBoneSpringChainSolver',
      'createInstancedAnimCrowd',
    ],
  },
  {
    moduleName: 'input-actions',
    requiredExports: [
      'ACTION_NAME',
      'resolveActionSnapshot',
      'createKeyboardInputSource',
      'createGamepadInputSource',
      'createInputActionResolver',
    ],
  },
  {
    moduleName: 'cross-platform-shell',
    requiredExports: [
      'validateAndNormalizeShellConfig',
      'createRuntimeShellBridge',
      'packageReleaseWebBundle',
      'generateTauriShellSkeleton',
      'generateCapacitorShellSkeleton',
      'runCrossPlatformShellOrchestrator',
    ],
  },
  {
    moduleName: 'audio-mixer',
    requiredExports: ['normalizeBusVolumes', 'WebAudioMixer'],
  },
  {
    moduleName: 'world-streaming',
    requiredExports: [
      'WORLD_STREAMING_GRID_MODES',
      'createWorldStreamingConfig',
      'planChunkStreamingDelta',
      'createWorldStreamingOrchestrator',
    ],
  },
  {
    moduleName: 'responsive-viewport',
    requiredExports: ['PRESENTATION_MODE', 'resolveViewportLayout', 'createViewportListener'],
  },
  {
    moduleName: 'floating-joystick',
    requiredExports: ['createIdleJoystickState', 'resolveJoystickVector', 'createFloatingJoystickListener'],
  },
  {
    moduleName: 'csv-binary-table',
    requiredExports: ['COLUMN_TYPE', 'parseCsvTable', 'encodeBinaryTable', 'compileCsvTableWithSchema'],
  },
  {
    moduleName: 'structured-logger',
    requiredExports: ['LOG_LEVEL', 'StructuredLogger', 'formatLogRecord'],
  },
  // Phase M1-B 新增 3 个中层通用插件统一门面（DESIGN-ENG-ARCH-3.0 v0.1.1.0）
  {
    moduleName: 'scene-graph',
    requiredExports: [
      'DenseSoAStore',
      'TransformSoAStore',
      'Transform',
      'Component',
      'GameObject',
      'SceneGraphWorld',
      'createDenseSoAStore',
      'createTransformSoAStore',
      'createSceneGraphWorld',
    ],
  },
  {
    moduleName: 'compute-shader',
    requiredExports: ['computeDispatchDimensions', 'createComputeKernelRegistry', 'dispatchComputeOrFallback', 'composeShaderSource', 'CS_LIB_WGSL'],
  },
  {
    moduleName: 'worker-job-system',
    requiredExports: ['createWorkerJobSystem', 'createZeroCopyJobChannel', 'createXpbdZeroCopyChannel', 'handleWorkerJobMessage'],
  },
  // 决策 #96 战线 3 新增多尺度迭代网格场景 IR 与单 JSON 四路编译器统一门面
  {
    moduleName: 'scene-grid-ir',
    requiredExports: [
      'SCENE_GRID_IR_SCHEMA_VERSION',
      'createSceneGridIRTemplate',
      'validateSceneGridIR',
      'validateL0Connectivity',
      'extractMarchingSquaresContours',
      'extractSparseSdfSurfaceMesh',
      'compileSceneGridIR',
    ],
  },
  // 决策 #96 中台通用敌我双伤场景事件导演器统一门面
  {
    moduleName: 'arena-hazard-director',
    requiredExports: [
      'HAZARD_IDS',
      'HAZARD_PHASE',
      'WASTELAND_HAZARD_CATALOG',
      'getHazardDefinition',
      'listScheduledHazardIds',
      'resolveFactionHazardModifier',
      'validateHazardCatalog',
      'createWastelandHazardDirector',
    ],
  },
  // 决策 #109 仓外 SharedAssets 零依赖标准 stdio AssetVault MCP Server 统一门面
  {
    moduleName: 'asset-vault-mcp',
    requiredExports: [
      'ASSET_VAULT_TOOLS',
      'MCP_PROTOCOL_VERSION',
      'resolveSharedAssetsRoot',
      'resolveSafeVaultPath',
      'parseGlbHeaderAndMetrics',
      'auditGlbFile',
      'createAssetVaultIndex',
      'queryVaultStats',
      'queryVaultPacks',
      'querySearchAssets',
      'queryAssetBounds',
      'queryUiSprites',
      'queryPreviews',
      'createAssetVaultMcpServer',
    ],
  },
  // FTCommonTools v0.1.7.0 通用 GPU 实例化与零 GC SoA 批裁剪组件
  {
    moduleName: 'ft-instance',
    requiredExports: [
      'extractFrustumPlanesInto',
      'createFtInstanceBatchKernel',
      'createThreeFtInstanceRenderer',
    ],
  },
  // FTCommonTools v0.1.9.0 VirtualMesh 虚拟网格（Rust 邻接图 Cluster DAG + 64m 增量分块烘焙 + Range 流式页池 + 软光栅 + 原生 WebGPU VisBuffer）
  {
    moduleName: 'virtual-mesh',
    requiredExports: [
      'FTVM_MAGIC',
      'parseFtvmHeaderAndTables',
      'decodeClusterFromPageBytes',
      'encodeMultiLodMeshesToFtvm',
      'createVirtualMeshDagSelector',
      'createVirtualMeshPageArena',
      'createVirtualMeshSoftwareRasterizer',
      'createThreeVirtualMeshRenderer',
      'packFtvmAssetsToGpuMegabuffer',
      'createWebGpuVirtualMeshRenderer',
      'DEFAULT_FT_PBR_MATERIALS',
      'computeTexelSnappedCsmMatrices',
      'createWebGpuVirtualMeshCsm',
      'buildPagedAssetMetadata',
      'createWebGpuVirtualMeshPagePool',
      'fetchFtvmHeaderAndRootRange',
      'loadVirtualMeshSceneFromManifest',
      'WGSL_VIRTUAL_MESH_INSTANCE_CULL_COMPUTE',
      'WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE',
      'WGSL_VIRTUAL_MESH_VISBUFFER_VERT',
      'WGSL_VIRTUAL_MESH_VISBUFFER_FRAG',
      'WGSL_VIRTUAL_MESH_RESOLVE_VERT',
      'WGSL_VIRTUAL_MESH_RESOLVE_FRAG',
      'WGSL_VIRTUAL_MESH_FT_PBR_RESOLVE_FRAG',
      'WGSL_VIRTUAL_MESH_SHADOW_CULL_COMPUTE',
      'WGSL_VIRTUAL_MESH_SHADOW_VERT',
    ],
  },
  // FTCommonTools v0.2.1.0 通用 CPU/WebGPU 保守 Hi-Z 遮挡金字塔组件
  {
    moduleName: 'gpu-hiz',
    requiredExports: [
      'projectSphereToScreenBounds',
      'createHiZOcclusionPyramid',
      'createTwoPhaseOcclusionTracker',
      'WGSL_HIZ_DEPTH_TO_R32_COMPUTE',
      'WGSL_HIZ_DOWNSAMPLE_COMPUTE',
      'WGSL_HIZ_CLEAR_COMPUTE',
      'createWebGpuHiZPyramid',
    ],
  },
  // FTCommonTools v0.2.1.0 通用场景空间索引底盘（FlatBVH + 三尺度 3D 网格 + ZonePortal）
  {
    moduleName: 'spatial-index',
    requiredExports: [
      'buildStaticFlatBvh',
      'deserializeStaticFlatBvh',
      'extractFrustumPlanesFromMatrix',
      'createMultiScaleSpatialGrid',
      'createZonePortalGraph',
      'createUnifiedSceneSpatialIndex',
      'SPATIAL_ENTITY_CATEGORIES',
    ],
  },
]);

/**
 * 9 个新增门面的细粒度旧路径向后兼容抽样对照表（确保引用同一绑定）。
 */
const BACKWARD_COMPAT_CHECKS = Object.freeze([
  ['anim-texture', 'BoneTextureCodec.js', 'createBoneTextureAtlas'],
  ['anim-texture', 'ThreeBoneTextureAdapter.js', 'createInstancedAnimCrowd'],
  ['input-actions', 'InputActionResolver.js', 'createInputActionResolver'],
  ['cross-platform-shell', 'RuntimeShellBridge.js', 'createRuntimeShellBridge'],
  ['audio-mixer', 'WebAudioMixer.js', 'WebAudioMixer'],
  ['world-streaming', 'WorldStreamingOrchestrator.js', 'createWorldStreamingOrchestrator'],
  ['world-streaming', 'WorldStreamingMath.js', 'WORLD_STREAMING_GRID_MODES'],
  ['responsive-viewport', 'ViewportLayout.js', 'resolveViewportLayout'],
  ['floating-joystick', 'JoystickMath.js', 'resolveJoystickVector'],
  ['csv-binary-table', 'BinaryTableCodec.js', 'encodeBinaryTable'],
  ['structured-logger', 'StructuredLogger.js', 'StructuredLogger'],
  ['scene-grid-ir', 'SceneGridFourWayCompiler.js', 'compileSceneGridIR'],
  ['arena-hazard-director', 'WastelandHazardDirector.js', 'createWastelandHazardDirector'],
  ['asset-vault-mcp', 'AssetVaultMcpServer.js', 'createAssetVaultMcpServer'],
  ['asset-vault-mcp', 'GlbQuickAuditor.js', 'auditGlbFile'],
]);

test('1. 全部 26 个统一 index.js 门面均可无错动态导入且核心符号完整定义', async () => {
  assert.equal(UNIFIED_FACADE_CONTRACTS.length, 26);

  for (const contract of UNIFIED_FACADE_CONTRACTS) {
    const facadePath = path.join(COMMON_TOOLS_ROOT, contract.moduleName, 'index.js');
    assert.equal(existsSync(facadePath), true, `缺失统一门面文件：${contract.moduleName}/index.js`);

    const moduleNamespace = await import(pathToFileURL(facadePath).href);
    const exportedKeys = Object.keys(moduleNamespace);
    assert.ok(exportedKeys.length > 0, `${contract.moduleName}/index.js 导出为空`);

    for (const symbolName of contract.requiredExports) {
      assert.notEqual(
        moduleNamespace[symbolName],
        undefined,
        `${contract.moduleName}/index.js 缺失核心导出符号：${symbolName}`
      );
    }
  }
});

test('2. 新增 9 个薄 index.js 门面与既有细粒度子文件导入保持 100% 同一绑定向后兼容', async () => {
  for (const [moduleName, subFile, exportName] of BACKWARD_COMPAT_CHECKS) {
    const facadeNs = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, moduleName, 'index.js')).href);
    const directNs = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, moduleName, subFile)).href);
    assert.strictEqual(
      facadeNs[exportName],
      directNs[exportName],
      `${moduleName}/index.js 导出的 ${exportName} 必须与 ${subFile} 严格同引用`
    );
  }
});

test('3. 全仓 35 模块零跨模块 import 与门面纯度红线审计（绝不重导出测试文件、零 Three.js/DOM 静态依赖）', async () => {
  const rootEntries = await readdir(COMMON_TOOLS_ROOT, { withFileTypes: true });
  const moduleDirectories = rootEntries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'examples' && entry.name !== 'tmp' && entry.name !== 'docs')
    .map((entry) => entry.name)
    .sort();

  assert.equal(moduleDirectories.length, 35, `预期 35 个模块目录，实际为 ${moduleDirectories.length}`);

  const offlineSet = new Set(OFFLINE_ONLY_MODULE_NAMES);
  const crossModuleImportPattern = /^\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]\.\.\/([^/'"]+)/gm;
  const externalForbiddenImportPattern = /^\s*(?:import|export)\s+(?:[^'"\n]*?\s+from\s+)?['"](?:three|three\/|jsdom)/im;

  // 允许的唯一离线串联特例：离线区块烘焙器 hlod-bake-pipeline/ChunkHlodBaker.js 调用同仓离线 ktx2-pipeline
  const allowedOfflineBridgeSet = new Set(['hlod-bake-pipeline/ChunkHlodBaker.js->ktx2-pipeline']);

  const violations = [];
  for (const moduleName of moduleDirectories) {
    const moduleDir = path.join(COMMON_TOOLS_ROOT, moduleName);
    const files = await readdir(moduleDir, { withFileTypes: true });
    for (const fileEntry of files) {
      if (!fileEntry.isFile()) continue;
      if (!fileEntry.name.endsWith('.js') && !fileEntry.name.endsWith('.mjs')) continue;
      if (fileEntry.name.endsWith('.test.mjs') || fileEntry.name.endsWith('.test.js')) continue;

      const relativeFile = `${moduleName}/${fileEntry.name}`;
      const rawSource = await readFile(path.join(moduleDir, fileEntry.name), 'utf8');
      if (rawSource.startsWith('// Compat forwarding shim')) continue;
      // 剥离块注释与行注释，仅审计真实顶层 ESM import/export 语句，避免把审计规则文档/正则注释误判为静态依赖
      const source = rawSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

      // 门面文件自身严禁引用测试文件、严禁跨目录、严禁包含业务逻辑之外的跨模块 import
      if (fileEntry.name === 'index.js') {
        if (/\.test\.(?:m?js)/i.test(source)) {
          violations.push(`${relativeFile} 违规重导出测试文件`);
        }
        if (/from\s+['"]\.\.\//.test(source)) {
          violations.push(`${relativeFile} 违规跨模块相对路径导出`);
        }
      }

      if (externalForbiddenImportPattern.test(source)) {
        violations.push(`${relativeFile} 违规静态引入禁止的外部运行期依赖（three/jsdom）`);
      }

      for (const match of source.matchAll(crossModuleImportPattern)) {
        const targetModule = match[1];
        const edgeKey = `${relativeFile}->${targetModule}`;
        if (!offlineSet.has(moduleName) || !allowedOfflineBridgeSet.has(edgeKey)) {
          violations.push(`${relativeFile} 存在跨模块静态引用 -> ../${targetModule}`);
        }
      }
    }
  }

  assert.deepEqual(violations, [], `发现跨模块或门面纯度违规：\n${violations.join('\n')}`);
});

test('4. module-sync 无损同步全部新增运行期 index.js 门面并继续严格剔除离线模块', async () => {
  const tempProjectRoot = await mkdtemp(path.join(os.tmpdir(), 'ft-facades-sync-'));
  try {
    const result = await syncCommonToolsToProject({
      sourceRootDirectory: COMMON_TOOLS_ROOT,
      targetProjectRoot: tempProjectRoot,
    });

    const expectedSyncedFacades = [
      'core-math',
      'data-memory',
      'physics-core',
      'net-sync',
      'anim-texture',
      'input-actions',
      'audio-mixer',
      'world-streaming',
      'responsive-viewport',
      'floating-joystick',
      'csv-binary-table',
      'structured-logger',
      'scene-grid-ir',
      'arena-hazard-director',
    ];

    for (const moduleName of expectedSyncedFacades) {
      assert.ok(result.syncedModules.includes(moduleName), `运行期同步遗漏模块：${moduleName}`);
      const syncedFacadePath = path.join(result.targetVendorDirectory, moduleName, 'index.js');
      assert.equal(existsSync(syncedFacadePath), true, `同步后缺失门面文件：${syncedFacadePath}`);
    }

    assert.equal(
      result.syncedModules.includes('cross-platform-shell'),
      false,
      '离线/跨端构建壳 cross-platform-shell 必须继续由 OFFLINE_ONLY_MODULE_NAMES 隔离'
    );
    assert.equal(
      result.syncedModules.includes('asset-vault-mcp'),
      false,
      '离线资产库服务 asset-vault-mcp 必须继续由 OFFLINE_ONLY_MODULE_NAMES 隔离'
    );
  } finally {
    await rm(tempProjectRoot, { recursive: true, force: true });
  }
});

test('5. 双仓单一真源治理门禁：package.json 版本号合规、net-sync 标注 @deprecated-in-favor-of 且 100% 保持兼容导出', async () => {
  const pkg = JSON.parse(await readFile(path.join(COMMON_TOOLS_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'ft-common-tools');
  assert.equal(pkg.version, '0.2.10.0');
  assert.equal(pkg.exports['./*'], './*');
  assert.equal(pkg.type, 'module');

  const netSyncIndexSource = await readFile(path.join(COMMON_TOOLS_ROOT, 'net-sync', 'index.js'), 'utf8');
  assert.match(netSyncIndexSource, /@deprecated-in-favor-of\s+FTEngine\/network\//);

  const netSyncReadme = await readFile(path.join(COMMON_TOOLS_ROOT, 'net-sync', 'Readme.md'), 'utf8');
  assert.match(netSyncReadme, /@deprecated-in-favor-of\s+FTEngine\/network\//);

  const rootReadme = await readFile(path.join(COMMON_TOOLS_ROOT, 'README.md'), 'utf8');
  assert.match(rootReadme, /双仓单一真源与职责边界表/);
  assert.match(rootReadme, /@deprecated-in-favor-of\s+FTEngine\/network\//);

  // 确保标注 @deprecated 后 net-sync 既有运行期导出 100% 保持兼容
  const netSyncNs = await import(pathToFileURL(path.join(COMMON_TOOLS_ROOT, 'net-sync', 'index.js')).href);
  for (const symbolName of [
    'encodePacket',
    'decodePacket',
    'createSnapshotInterpolator',
    'createClientPredictionRollback',
    'createLoopbackTransportPair',
  ]) {
    assert.equal(typeof netSyncNs[symbolName], 'function', `net-sync 必须保持向后兼容导出：${symbolName}`);
  }
});
