// SyntyGlbPipeline.test.mjs — 校验资产清单契约、SharedAssets 公共库索引、解包缓存跳过、开发挂载与项目依赖同步闭环。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validatePipelineManifest, validateProjectAssetDependencies } from './ManifestContract.js';
import { resolveProjectDependencyPaths, syncProjectSharedAssets } from './ProjectAssetSync.js';
import {
  checkSharedCatalogCacheHit,
  createEmptySharedAssetsCatalog,
  readSharedAssetsCatalog,
  renderSharedCatalogMarkdown,
  upsertSharedCatalogEntry,
  writeSharedAssetsCatalog,
} from './SharedAssetsCatalog.js';
import {
  buildTextureOptimizePlans,
  executeSharedAssetsPipeline,
  planSharedPipelineExecution,
} from './SharedAssetsPipelineOrchestrator.js';
import {
  createSharedAssetsMountHandler,
  resolveSharedAssetHttpRequest,
} from './StaticAssetMount.js';

const moduleDirectory = fileURLToPath(new URL('./', import.meta.url));
const extractorScriptPath = path.join(moduleDirectory, 'unitypackage_extractor.py');
const boundsExtractorScriptPath = path.join(moduleDirectory, 'unitypackage_bounds_extractor.py');

test('清单校验器接受完整合法的 Synty 导出清单并返回准确条目统计', () => {
  const sampleManifest = {
    projectRoot: '..',
    packages: [
      { packagePath: 'pack.unitypackage', extractDirectory: 'tmp/extract', files: ['Characters.fbx'] },
    ],
    textures: [
      {
        source: 'tmp/extract/atlas.png',
        output: 'assets/textures/atlas.png',
        optimize: { format: 'jpg', maximumEdge: 2048, quality: 3 },
      },
    ],
    characters: [
      {
        sourceFbx: 'tmp/extract/Characters.fbx',
        meshName: 'SM_Chr_Wanderer_Male_01',
        outputGlb: 'assets/models/hero.glb',
        retargetHipsLocation: true,
        animations: [{ name: 'Idle', sourceFbx: 'tmp/extract/A_Idle.fbx' }],
      },
    ],
    staticAssets: [
      { sourceFbx: 'tmp/extract/SM_Prop_Car.fbx', outputGlb: 'assets/models/car.glb', mergeParts: true },
    ],
  };

  const result = validatePipelineManifest(sampleManifest);
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.summary, {
    packageCount: 1,
    textureCount: 1,
    characterCount: 1,
    staticAssetCount: 1,
  });
});

test('清单校验器能够拦截缺失关键字段与非法图集格式的错误配置', () => {
  const invalidManifest = {
    packages: [{ packagePath: 'only.unitypackage', extractDirectory: '', files: [] }],
    textures: [{ source: 'atlas.png', output: 'out.png', optimize: { format: 'bmp', maximumEdge: -10 } }],
    characters: [{ sourceFbx: 'Characters.fbx', animations: [{ name: 'Run' }] }],
  };
  const result = validatePipelineManifest(invalidManifest);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((message) => message.includes('extractDirectory')));
  assert.ok(result.errors.some((message) => message.includes('outputGlb')));
  assert.ok(result.errors.some((message) => message.includes('animations[0]')));
  assert.ok(result.errors.some((message) => message.includes('format 仅支持 jpg 或 webp')));
  assert.ok(result.errors.some((message) => message.includes('maximumEdge')));
});

test('清单校验器支持 SharedAssets 公共库模式、模块化 meshNames 与项目依赖清单校验', () => {
  const sharedManifest = {
    sharedRoot: '../SharedAssets',
    packages: [{ packagePath: 'pack.unitypackage', pack: 'synty-apocalypse', files: ['SM_Prop_Car.fbx'] }],
    textures: [{ source: 'Atlas.png', pack: 'synty-apocalypse', optimize: [{ format: 'jpg', maximumEdge: 2048 }, { format: 'webp', maximumEdge: 1024 }] }],
    characters: [
      {
        sourceFbx: 'SM_Veh_Mech_01.fbx',
        pack: 'synty-mech',
        name: 'SM_Veh_Mech_03_Tactical',
        meshNames: ['geo_c_chest', 'geo_c_head_03'],
        mergeMeshes: true,
      },
    ],
    staticAssets: [{ sourceFbx: 'SM_Prop_Car.fbx', pack: 'synty-apocalypse', mergeParts: true }],
  };
  const sharedValidation = validatePipelineManifest(sharedManifest);
  assert.equal(sharedValidation.valid, true);

  const invalidMeshNamesValidation = validatePipelineManifest({
    sharedRoot: '../SharedAssets',
    characters: [{ sourceFbx: 'SM_Veh_Mech_01.fbx', name: 'BrokenMech', meshNames: [] }],
  });
  assert.equal(invalidMeshNamesValidation.valid, false);
  assert.ok(invalidMeshNamesValidation.errors.some((message) => message.includes('meshNames')));

  const depsValidation = validateProjectAssetDependencies({
    mode: 'hardlink',
    assets: [
      'glb/synty-apocalypse/SM_Prop_Car.glb',
      { id: 'synty-apocalypse/Atlas', variant: 'jpg' },
    ],
  });
  assert.equal(depsValidation.valid, true);
  assert.equal(depsValidation.summary.assetCount, 2);

  const invalidDeps = validateProjectAssetDependencies({ mode: 'symlink', assets: [] });
  assert.equal(invalidDeps.valid, false);
});

test('unitypackage_extractor.py 可列出、提取并支持 --shared-root 原始缓存跳过', () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-synty-pipeline-'));
  try {
    const fakePackagePath = path.join(temporaryRoot, 'sample.unitypackage');
    const sharedRoot = path.join(temporaryRoot, 'SharedAssets');
    const manifestPath = path.join(temporaryRoot, 'manifest.json');

    const createFixtureCode = [
      'import io, sys, tarfile',
      'pkg_path = sys.argv[1]',
      'with tarfile.open(pkg_path, "w:gz") as tf:',
      '    for guid, pathname, payload in [',
      '        ("aaaa1111", "Assets/Demo/Models/SM_Prop_Crate_01.fbx", b"FBX_BYTES"),',
      '        ("bbbb2222", "Assets/Demo/Textures/Atlas.png", b"PNG_BYTES"),',
      '    ]:',
      '        for name, data in [(f"{guid}/pathname", pathname.encode()), (f"{guid}/asset", payload)]:',
      '            info = tarfile.TarInfo(name)',
      '            info.size = len(data)',
      '            tf.addfile(info, io.BytesIO(data))',
    ].join('\n');
    execFileSync('python', ['-c', createFixtureCode, fakePackagePath], { stdio: 'pipe' });

    const listedOutput = execFileSync(
      'python',
      [extractorScriptPath, '--package', fakePackagePath, '--list', '--filter', '.fbx'],
      { encoding: 'utf8' }
    );
    assert.ok(listedOutput.includes('SM_Prop_Crate_01.fbx'));
    assert.ok(!listedOutput.includes('Atlas.png'));

    writeFileSync(
      manifestPath,
      JSON.stringify({
        projectRoot: '.',
        packages: [
          {
            packagePath: fakePackagePath,
            pack: 'synty-demo',
            files: ['SM_Prop_Crate_01.fbx', 'Atlas.png'],
          },
        ],
      }),
      'utf8'
    );

    // 首次解包进入 SharedAssets/raw/synty-demo/
    execFileSync('python', [extractorScriptPath, '--manifest', manifestPath, '--shared-root', sharedRoot], {
      stdio: 'pipe',
    });
    const rawFbxPath = path.join(sharedRoot, 'raw', 'synty-demo', 'SM_Prop_Crate_01.fbx');
    const rawPngPath = path.join(sharedRoot, 'raw', 'synty-demo', 'Atlas.png');
    assert.equal(readFileSync(rawFbxPath, 'utf8'), 'FBX_BYTES');
    assert.equal(readFileSync(rawPngPath, 'utf8'), 'PNG_BYTES');

    // 二次解包命中原始缓存跳过（即便包体不再读取也能命中）
    const secondRunOutput = execFileSync(
      'python',
      [extractorScriptPath, '--manifest', manifestPath, '--shared-root', sharedRoot],
      { encoding: 'utf8' }
    );
    assert.match(secondRunOutput, /命中原始缓存跳过/);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('SharedAssetsCatalog 支持读写 catalog.json、生成 CATALOG.md 与查库缓存校验', async () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-shared-catalog-'));
  try {
    const glbRelativePath = 'glb/synty-apocalypse/SM_Prop_Car_Wrecked_01.glb';
    const glbAbsolutePath = path.join(temporaryRoot, glbRelativePath);
    mkdirSync(path.dirname(glbAbsolutePath), { recursive: true });
    writeFileSync(glbAbsolutePath, Buffer.from([0x67, 0x6c, 0x54, 0x46]));

    let catalog = createEmptySharedAssetsCatalog('2026-12-05T12:00:00.000Z');
    catalog = upsertSharedCatalogEntry(
      catalog,
      {
        id: 'synty-apocalypse/SM_Prop_Car_Wrecked_01',
        kind: 'static',
        pack: 'synty-apocalypse',
        name: 'SM_Prop_Car_Wrecked_01',
        glbPath: glbRelativePath,
        byteSize: 4096,
        triangleCount: 1800,
        vertexCount: 950,
        dimensions: [2.1, 4.3, 1.5],
      },
      '2026-12-05T12:00:00.000Z'
    );

    const written = await writeSharedAssetsCatalog(temporaryRoot, catalog);
    assert.equal(existsSync(written.catalogJsonPath), true);
    assert.equal(existsSync(written.catalogMarkdownPath), true);

    const reloaded = await readSharedAssetsCatalog(temporaryRoot);
    assert.equal(reloaded.entries.length, 1);
    assert.equal(reloaded.entries[0].url, '/shared-assets/glb/synty-apocalypse/SM_Prop_Car_Wrecked_01.glb');

    const hitResult = checkSharedCatalogCacheHit(reloaded, temporaryRoot, {
      id: 'synty-apocalypse/SM_Prop_Car_Wrecked_01',
    });
    assert.equal(hitResult.hit, true);

    const markdown = renderSharedCatalogMarkdown(reloaded);
    assert.match(markdown, /SM_Prop_Car_Wrecked_01/);
    assert.match(markdown, /1800 tris/);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('SharedAssetsPipelineOrchestrator 实测入库贴图优化变体并在二次运行时查库全量跳过', async () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-shared-orch-'));
  try {
    const sharedRoot = path.join(temporaryRoot, 'SharedAssets');
    const rawPackDirectory = path.join(sharedRoot, 'raw', 'synty-demo');
    mkdirSync(rawPackDirectory, { recursive: true });

    // 使用 ffmpeg 生成一张真实 64x64 测试 PNG 图集，验证真实 JPG/WebP 压缩链路
    const sourcePngPath = path.join(rawPackDirectory, 'Demo_Atlas_01.png');
    execFileSync(
      'ffmpeg',
      ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=orange:s=64x64', '-frames:v', '1', sourcePngPath],
      { stdio: 'pipe' }
    );

    const manifestPath = path.join(temporaryRoot, 'manifest.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        projectRoot: '.',
        sharedRoot,
        textures: [
          {
            source: 'Demo_Atlas_01.png',
            pack: 'synty-demo',
            optimize: [
              { format: 'jpg', maximumEdge: 32, quality: 3 },
              { format: 'webp', maximumEdge: 32, quality: 80 },
            ],
          },
        ],
        staticAssets: [],
        characters: [],
      }),
      'utf8'
    );

    const optimizePlans = buildTextureOptimizePlans('textures/synty-demo/Demo_Atlas_01.png', [
      { format: 'jpg', maximumEdge: 32 },
    ]);
    assert.equal(optimizePlans[0].relativePath, 'textures/synty-demo/Demo_Atlas_01_32.jpg');

    // 首次执行：应入库原图 + JPG + WebP 并写入 catalog.json / CATALOG.md
    const firstSummary = await executeSharedAssetsPipeline({ manifestPath, sharedRootDirectory: sharedRoot });
    assert.equal(firstSummary.pendingCount, 1);
    assert.equal(firstSummary.cachedCount, 0);
    assert.equal(firstSummary.blenderInvoked, false);
    assert.equal(firstSummary.catalogUpdated, true);
    assert.equal(existsSync(path.join(sharedRoot, 'textures', 'synty-demo', 'Demo_Atlas_01.png')), true);
    assert.equal(existsSync(path.join(sharedRoot, 'textures', 'synty-demo', 'Demo_Atlas_01_32.jpg')), true);
    assert.equal(existsSync(path.join(sharedRoot, 'textures', 'synty-demo', 'Demo_Atlas_01_32.webp')), true);

    // 二次执行：查 catalog.json 命中缓存，零重复转换直接跳过
    const secondSummary = await executeSharedAssetsPipeline({ manifestPath, sharedRootDirectory: sharedRoot });
    assert.equal(secondSummary.cachedCount, 1);
    assert.equal(secondSummary.pendingCount, 0);
    assert.equal(secondSummary.catalogUpdated, false);

    // 规划器测试：确认查库规划输出一致
    const catalog = await readSharedAssetsCatalog(sharedRoot);
    const plan = planSharedPipelineExecution({
      manifest: JSON.parse(readFileSync(manifestPath, 'utf8')),
      catalog,
      sharedRootDirectory: sharedRoot,
      projectRootDirectory: temporaryRoot,
    });
    assert.equal(plan.cachedTextures.length, 1);
    assert.equal(plan.pendingTextures.length, 0);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('StaticAssetMount 正确挂载 /shared-assets/*、阻止路径穿越并在缺库时返回 404 回退', async () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-shared-mount-'));
  const sharedRoot = path.join(temporaryRoot, 'SharedAssets');
  const glbPath = path.join(sharedRoot, 'glb', 'synty-apocalypse', 'crate.glb');
  mkdirSync(path.dirname(glbPath), { recursive: true });
  writeFileSync(glbPath, Buffer.from([0x67, 0x6c, 0x54, 0x46]));

  // 纯路径解析单测
  const traversalCheck = resolveSharedAssetHttpRequest('/shared-assets/..%2fsecret.txt', {
    sharedRootDirectory: sharedRoot,
  });
  assert.equal(traversalCheck.matched, true);
  assert.equal(traversalCheck.forbidden, true);

  const unrelatedCheck = resolveSharedAssetHttpRequest('/index.html', { sharedRootDirectory: sharedRoot });
  assert.equal(unrelatedCheck.matched, false);

  const handleSharedAssets = createSharedAssetsMountHandler({ sharedRootDirectory: sharedRoot });
  const server = http.createServer(async (request, response) => {
    if (await handleSharedAssets(request, response)) return;
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('game-app-route');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const assetResponse = await fetch(`${baseUrl}/shared-assets/glb/synty-apocalypse/crate.glb`);
    assert.equal(assetResponse.status, 200);
    assert.equal(assetResponse.headers.get('content-type'), 'model/gltf-binary');

    const missingResponse = await fetch(`${baseUrl}/shared-assets/glb/synty-apocalypse/missing.glb`);
    assert.equal(missingResponse.status, 404);

    const escapeResponse = await fetch(`${baseUrl}/shared-assets/..%2f..%2fpackage.json`);
    assert.equal(escapeResponse.status, 403);

    const passthroughResponse = await fetch(`${baseUrl}/index.html`);
    assert.equal(passthroughResponse.status, 200);
    assert.equal(await passthroughResponse.text(), 'game-app-route');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('ProjectAssetSync 支持按依赖清单（含 ID、variant、LOD）执行硬链接与拷贝同步', async () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-shared-sync-'));
  try {
    const sharedRoot = path.join(temporaryRoot, 'SharedAssets');
    const glbRelative = 'glb/synty-apocalypse/SM_Veh_Buggy_01.glb';
    const lod1Relative = 'glb/synty-apocalypse/SM_Veh_Buggy_01.lod1.glb';
    const jpgRelative = 'textures/synty-apocalypse/Atlas_1024.jpg';

    mkdirSync(path.join(sharedRoot, 'glb', 'synty-apocalypse'), { recursive: true });
    mkdirSync(path.join(sharedRoot, 'textures', 'synty-apocalypse'), { recursive: true });
    writeFileSync(path.join(sharedRoot, glbRelative), Buffer.from('GLB_LOD0_DATA'));
    writeFileSync(path.join(sharedRoot, lod1Relative), Buffer.from('GLB_LOD1_DATA'));
    writeFileSync(path.join(sharedRoot, jpgRelative), Buffer.from('JPG_ATLAS_DATA'));

    let catalog = createEmptySharedAssetsCatalog('2026-12-05T12:00:00.000Z');
    catalog = upsertSharedCatalogEntry(catalog, {
      id: 'synty-apocalypse/SM_Veh_Buggy_01',
      kind: 'static',
      pack: 'synty-apocalypse',
      name: 'SM_Veh_Buggy_01',
      glbPath: glbRelative,
      byteSize: 13,
      lods: [{ level: 'lod1', ratio: 0.5, glbPath: lod1Relative, byteSize: 13, triangleCount: 500 }],
    });
    catalog = upsertSharedCatalogEntry(catalog, {
      id: 'synty-apocalypse/Atlas',
      kind: 'texture',
      pack: 'synty-apocalypse',
      name: 'Atlas',
      outputPath: 'textures/synty-apocalypse/Atlas.png',
      byteSize: 100,
      variants: [{ format: 'jpg', maximumEdge: 1024, path: jpgRelative, byteSize: 14 }],
    });
    await writeSharedAssetsCatalog(sharedRoot, catalog);

    const depsManifest = {
      projectRoot: '.',
      sharedRoot,
      targetDirectory: 'project-hardlink',
      mode: 'hardlink',
      assets: [
        glbRelative,
        { id: 'synty-apocalypse/SM_Veh_Buggy_01', lod: 'lod1' },
        { id: 'synty-apocalypse/Atlas', variant: 'jpg' },
      ],
    };

    const resolved = resolveProjectDependencyPaths(depsManifest, catalog);
    assert.equal(resolved.length, 3);

    const depsManifestPath = path.join(temporaryRoot, 'assets.deps.json');
    writeFileSync(depsManifestPath, JSON.stringify(depsManifest), 'utf8');

    // 模式 1：hardlink（验证与源文件同 inode 零冗余占空间）
    const hardlinkReport = await syncProjectSharedAssets({ dependenciesManifestPath: depsManifestPath });
    assert.equal(hardlinkReport.syncedFiles.length, 3);
    const linkedPath = path.join(temporaryRoot, 'project-hardlink', lod1Relative);
    assert.equal(readFileSync(linkedPath, 'utf8'), 'GLB_LOD1_DATA');
    assert.equal(statSync(linkedPath).ino, statSync(path.join(sharedRoot, lod1Relative)).ino);

    // 模式 2：copy（发版独立自包含目录）
    const distTargetDirectory = path.join(temporaryRoot, 'dist-web', 'shared-assets');
    const copyReport = await syncProjectSharedAssets({
      dependenciesManifestPath: depsManifestPath,
      targetDirectory: distTargetDirectory,
      mode: 'copy',
    });
    assert.equal(copyReport.syncedFiles.length, 3);
    assert.equal(readFileSync(path.join(distTargetDirectory, jpgRelative), 'utf8'), 'JPG_ATLAS_DATA');
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('unitypackage_bounds_extractor.py 解析 .prefab YAML Collider/Transform 并合并 GLB 精确 AABB 且零盘符', () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-synty-bounds-'));
  try {
    const sharedRoot = path.join(temporaryRoot, 'SharedAssets');
    const glbRoot = path.join(sharedRoot, 'glb', 'synty-modular-kit');
    const apocDir = path.join(glbRoot, 'apocalypse');
    const dungDir = path.join(glbRoot, 'dungeons');
    mkdirSync(apocDir, { recursive: true });
    mkdirSync(dungDir, { recursive: true });

    const apocPkg = path.join(temporaryRoot, 'apocalypse.unitypackage');
    const dungPkg = path.join(temporaryRoot, 'dungeons.unitypackage');
    const outJson = path.join(sharedRoot, 'synty-boundaries.json');

    // 构造含真实 Unity YAML（BoxCollider + MeshCollider + Transform + MeshFilter GUID）与旧版二进制 prefab + 合法 GLB 2.0 夹具
    const fixtureBuilder = [
      'import io, json, struct, sys, tarfile',
      'apoc_pkg, dung_pkg, apoc_glb, dung_glb = sys.argv[1:5]',
      'fbx_guid = "11112222333344445555666677778888"',
      'yaml_prefab = (',
      '  "%YAML 1.1\\n%TAG !u! tag:unity3d.com,2011:\\n"',
      '  "--- !u!4 &4001\\nTransform:\\n  m_GameObject: {fileID: 1001}\\n  m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}\\n  m_LocalPosition: {x: 0, y: 0, z: 0}\\n  m_LocalScale: {x: 1, y: 1, z: 1}\\n  m_Father: {fileID: 0}\\n"',
      '  "--- !u!65 &6501\\nBoxCollider:\\n  m_GameObject: {fileID: 1001}\\n  m_IsTrigger: 0\\n  m_Size: {x: 4.0, y: 3.0, z: 0.5}\\n  m_Center: {x: 0, y: 1.5, z: 0}\\n"',
      '  "--- !u!64 &6401\\nMeshCollider:\\n  m_GameObject: {fileID: 1001}\\n  m_Convex: 1\\n  m_Mesh: {fileID: 4300000, guid: " + fbx_guid + ", type: 3}\\n"',
      '  "--- !u!33 &3301\\nMeshFilter:\\n  m_GameObject: {fileID: 1001}\\n  m_Mesh: {fileID: 4300000, guid: " + fbx_guid + ", type: 3}\\n"',
      ').encode("utf-8")',
      'with tarfile.open(apoc_pkg, "w:gz") as tf:',
      '    for guid, pn, data in [',
      '        (fbx_guid, "Assets/PolygonApocalypse/Models/SM_Bld_Wall_Test_01.fbx", b"FBX"),',
      '        ("aaaa0000111122223333444455556666", "Assets/PolygonApocalypse/Prefabs/SM_Bld_Wall_Test_01.prefab", yaml_prefab),',
      '    ]:',
      '        for name, buf in [(f"{guid}/pathname", pn.encode()), (f"{guid}/asset", data)]:',
      '            ti = tarfile.TarInfo(name); ti.size = len(buf); tf.addfile(ti, io.BytesIO(buf))',
      'with tarfile.open(dung_pkg, "w:gz") as tf:',
      '    for guid, pn, data in [',
      '        ("bbbb0000111122223333444455556666", "Assets/PolygonDungeons/Models/SM_Env_Wall_Archway_01.fbx", b"FBX"),',
      '        ("cccc0000111122223333444455556666", "Assets/PolygonDungeons/Prefabs/SM_Env_Wall_Archway_01.prefab", b"\\x00\\x00\\x00UNITY_BIN_5.0"),',
      '    ]:',
      '        for name, buf in [(f"{guid}/pathname", pn.encode()), (f"{guid}/asset", data)]:',
      '            ti = tarfile.TarInfo(name); ti.size = len(buf); tf.addfile(ti, io.BytesIO(buf))',
      'def write_box_glb(out_path, w, h, d, tx=0.0):',
      '    pts = [(-w/2,0,-d/2),(w/2,0,-d/2),(w/2,h,-d/2),(-w/2,h,-d/2),(-w/2,0,d/2),(w/2,0,d/2),(w/2,h,d/2),(-w/2,h,d/2)]',
      '    idx = [0,1,2, 0,2,3, 4,5,6, 4,6,7]',
      '    pbin = b"".join(struct.pack("<fff", *p) for p in pts)',
      '    ibin = b"".join(struct.pack("<H", i) for i in idx)',
      '    bin_chunk = pbin + ibin',
      '    bin_chunk += b"\\x00" * ((4 - len(bin_chunk) % 4) % 4)',
      '    gltf = {"asset":{"version":"2.0"},"scene":0,"scenes":[{"nodes":[0]}],"nodes":[{"name":"Root","translation":[tx,0,0],"mesh":0}],',
      '            "materials":[{"name":"Mat0"}],"meshes":[{"primitives":[{"attributes":{"POSITION":0},"indices":1,"material":0}]}],',
      '            "buffers":[{"byteLength":len(bin_chunk)}],',
      '            "bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":len(pbin)},{"buffer":0,"byteOffset":len(pbin),"byteLength":len(ibin)}],',
      '            "accessors":[{"bufferView":0,"componentType":5126,"count":8,"type":"VEC3","min":[-w/2,0,-d/2],"max":[w/2,h,d/2]},',
      '                         {"bufferView":1,"componentType":5123,"count":12,"type":"SCALAR"}]}',
      '    jbytes = json.dumps(gltf, separators=(",",":")).encode("utf-8")',
      '    jbytes += b" " * ((4 - len(jbytes) % 4) % 4)',
      '    total = 12 + 8 + len(jbytes) + 8 + len(bin_chunk)',
      '    with open(out_path, "wb") as f:',
      '        f.write(struct.pack("<III", 0x46546C67, 2, total))',
      '        f.write(struct.pack("<II", len(jbytes), 0x4E4F534A) + jbytes)',
      '        f.write(struct.pack("<II", len(bin_chunk), 0x004E4942) + bin_chunk)',
      'write_box_glb(apoc_glb, 4.0, 3.0, 0.5, tx=0.25)',
      'write_box_glb(dung_glb, 5.0, 4.0, 1.0, tx=0.0)',
    ].join('\n');

    const apocGlb = path.join(apocDir, 'SM_Bld_Wall_Test_01.glb');
    const dungGlb = path.join(dungDir, 'SM_Env_Wall_Archway_01.glb');
    execFileSync('python', ['-c', fixtureBuilder, apocPkg, dungPkg, apocGlb, dungGlb], { stdio: 'pipe' });

    execFileSync(
      'python',
      [
        boundsExtractorScriptPath,
        '--package-map', `apocalypse=${apocPkg}`,
        '--package-map', `dungeons=${dungPkg}`,
        '--glb-root', glbRoot,
        '--shared-root', sharedRoot,
        '--output', outJson,
      ],
      { encoding: 'utf8' }
    );

    const rawText = readFileSync(outJson, 'utf8');
    assert.equal(/[A-Za-z]:[\\/]/.test(rawText), false, '输出 JSON 禁止包含任何绝对盘符');
    const parsed = JSON.parse(rawText);
    assert.equal(parsed.assetCount, 2);
    assert.deepEqual(parsed.packs, ['apocalypse', 'dungeons']);

    const wall = parsed.assets.find((item) => item.name === 'SM_Bld_Wall_Test_01');
    assert.ok(wall);
    assert.equal(wall.prefabFormat, 'unity-yaml');
    assert.equal(wall.category, 'wall');
    assert.equal(wall.snapGrid, 4);
    assert.deepEqual(wall.size, [4, 3, 0.5]);
    assert.deepEqual(wall.min, [-1.75, 0, -0.25]);
    assert.deepEqual(wall.max, [2.25, 3, 0.25]);
    assert.equal(wall.minY, 0);
    assert.equal(wall.triangleCount, 4);
    assert.equal(wall.materialCount, 1);
    assert.equal(wall.unityBoxColliders.length, 1);
    assert.deepEqual(wall.unityBoxColliders[0].size, [4, 3, 0.5]);
    assert.deepEqual(wall.unityBoxColliders[0].center, [0, 1.5, 0]);
    assert.equal(wall.unityMeshColliders.length, 1);
    assert.equal(wall.unityMeshColliders[0].convex, true);
    assert.equal(wall.unityTransforms.length, 1);
    assert.equal(wall.fbxRefs[0].assetPath, 'Assets/PolygonApocalypse/Models/SM_Bld_Wall_Test_01.fbx');

    const arch = parsed.assets.find((item) => item.name === 'SM_Env_Wall_Archway_01');
    assert.ok(arch);
    assert.equal(arch.prefabFormat, 'unity-binary');
    assert.equal(arch.category, 'underground');
    assert.equal(arch.snapGrid, 5);
    assert.deepEqual(arch.size, [5, 4, 1]);
    assert.equal(arch.fbxRefs[0].assetPath, 'Assets/PolygonDungeons/Models/SM_Env_Wall_Archway_01.fbx');
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});
