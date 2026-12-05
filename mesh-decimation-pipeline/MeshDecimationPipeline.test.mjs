// MeshDecimationPipeline.test.mjs — 校验离线减面清单契约、前后对比计算、验收红线、公共库 LOD 回写及真实无头 Blender 减面闭环。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computeDecimationComparison,
  evaluateDecimationAcceptance,
  resolveLodOutputPath,
  validateDecimationManifest,
} from './DecimationManifestContract.js';
import { executeMeshDecimationPipeline } from './MeshDecimationOrchestrator.js';
import {
  mergeDecimationReportIntoCatalog,
  renderDecimationComparisonMarkdown,
} from './SharedCatalogLodUpdater.js';

test('减面清单校验器放行合法配置并拦截越界比例、重复档位与非法保护模式', () => {
  const validManifest = {
    projectRoot: '..',
    sharedRoot: '../SharedAssets',
    targets: [
      {
        assetId: 'synty-apocalypse/SM_Veh_Buggy_01',
        inputPath: 'glb/synty-apocalypse/SM_Veh_Buggy_01.glb',
        delimit: ['UV', 'SEAM'],
        lods: [
          { level: 'lod0', ratio: 1.0 },
          { level: 'lod1', ratio: 0.5 },
          { level: 'lod2', ratio: 0.25 },
        ],
      },
    ],
  };
  const validResult = validateDecimationManifest(validManifest);
  assert.equal(validResult.valid, true);
  assert.deepEqual(validResult.summary, { targetCount: 1, totalLodCount: 3 });

  const invalidManifest = {
    targets: [
      {
        inputPath: '',
        delimit: ['UV', 'INVALID_MODE'],
        lods: [
          { level: 'lod1', ratio: 0 },
          { level: 'lod1', ratio: 1.5 },
        ],
      },
    ],
  };
  const invalidResult = validateDecimationManifest(invalidManifest);
  assert.equal(invalidResult.valid, false);
  assert.ok(invalidResult.errors.some((message) => message.includes('inputPath')));
  assert.ok(invalidResult.errors.some((message) => message.includes('INVALID_MODE')));
  assert.ok(invalidResult.errors.some((message) => message.includes('重复档位')));
  assert.ok(invalidResult.errors.some((message) => message.includes('ratio')));
});

test('LOD 路径推导、对比指标计算与验收红线判定逻辑准确', () => {
  assert.equal(
    resolveLodOutputPath('/assets/SM_Veh_Buggy_01.glb', '/assets/out', 'LOD1'),
    path.join('/assets/out', 'SM_Veh_Buggy_01.lod1.glb')
  );

  const comparison = computeDecimationComparison(
    { triangleCount: 2000, vertexCount: 1200, byteSize: 200000 },
    { triangleCount: 1000, vertexCount: 650, byteSize: 105000 },
    0.5
  );
  assert.equal(comparison.actualRatio, 0.5);
  assert.equal(comparison.triangleReductionPercent, 50);
  assert.equal(comparison.sizeReductionPercent, 47.5);

  const passingReport = {
    assetId: 'demo/buggy',
    before: { triangleCount: 2000, vertexCount: 1200, byteSize: 200000, uvLayerCount: 1, uvBounds: [0, 0, 1, 1], isSkinned: true },
    lods: [
      {
        level: 'lod1',
        targetRatio: 0.5,
        triangleCount: 1000,
        vertexCount: 650,
        byteSize: 105000,
        uvLayerCount: 1,
        uvBounds: [0.01, 0.01, 0.99, 0.99],
        hasInvalidUv: false,
        isSkinned: true,
        maxBoneWeightDeviation: 0.0001,
      },
    ],
  };
  assert.equal(evaluateDecimationAcceptance(passingReport).passed, true);

  // 破坏性样本：未收敛 + UV 越界 + 蒙皮权重未归一化
  const failingReport = {
    assetId: 'demo/broken',
    before: { triangleCount: 2000, vertexCount: 1200, byteSize: 200000, uvLayerCount: 1, uvBounds: [0, 0, 1, 1], isSkinned: true },
    lods: [
      {
        level: 'lod2',
        targetRatio: 0.25,
        triangleCount: 1800,
        vertexCount: 1100,
        byteSize: 190000,
        uvLayerCount: 1,
        uvBounds: [-0.2, 0, 1.3, 1],
        hasInvalidUv: false,
        isSkinned: true,
        maxBoneWeightDeviation: 0.25,
      },
    ],
  };
  const failedResult = evaluateDecimationAcceptance(failingReport);
  assert.equal(failedResult.passed, false);
  assert.ok(failedResult.issues.some((issue) => issue.includes('面数未按目标收敛')));
  assert.ok(failedResult.issues.some((issue) => issue.includes('UV 超出原始图集包络')));
  assert.ok(failedResult.issues.some((issue) => issue.includes('蒙皮骨骼权重未归一化')));
});

test('SharedCatalogLodUpdater 可将 LOD 元数据合并回写并生成对比 Markdown 报告', () => {
  const sharedRoot = path.resolve('/fake-shared');
  const catalog = {
    schemaVersion: 1,
    updatedAt: '2026-12-05T10:00:00.000Z',
    entries: [
      {
        id: 'synty-apocalypse/SM_Veh_Buggy_01',
        kind: 'static',
        pack: 'synty-apocalypse',
        name: 'SM_Veh_Buggy_01',
        glbPath: 'glb/synty-apocalypse/SM_Veh_Buggy_01.glb',
        outputPath: 'glb/synty-apocalypse/SM_Veh_Buggy_01.glb',
        url: '/shared-assets/glb/synty-apocalypse/SM_Veh_Buggy_01.glb',
        triangleCount: 19024,
        vertexCount: 11095,
        byteSize: 1520000,
      },
    ],
  };
  const report = {
    manifestPath: 'decimation.manifest.json',
    targets: [
      {
        assetId: 'synty-apocalypse/SM_Veh_Buggy_01',
        inputPath: path.join(sharedRoot, 'glb', 'synty-apocalypse', 'SM_Veh_Buggy_01.glb'),
        before: { triangleCount: 19024, vertexCount: 11095, byteSize: 1520000, uvLayerCount: 1, isSkinned: false },
        lods: [
          {
            level: 'lod1',
            targetRatio: 0.5,
            outputPath: path.join(sharedRoot, 'glb', 'synty-apocalypse', 'SM_Veh_Buggy_01.lod1.glb'),
            triangleCount: 9512,
            vertexCount: 6000,
            byteSize: 780000,
            uvLayerCount: 1,
            hasInvalidUv: false,
          },
        ],
      },
    ],
  };

  const merged = mergeDecimationReportIntoCatalog(catalog, report, sharedRoot, '2026-12-05T14:00:00.000Z');
  assert.deepEqual(merged.updatedAssetIds, ['synty-apocalypse/SM_Veh_Buggy_01']);
  assert.equal(merged.catalog.entries[0].lods.length, 1);
  assert.equal(
    merged.catalog.entries[0].lods[0].url,
    '/shared-assets/glb/synty-apocalypse/SM_Veh_Buggy_01.lod1.glb'
  );

  const markdown = renderDecimationComparisonMarkdown(report);
  assert.match(markdown, /SM_Veh_Buggy_01/);
  assert.match(markdown, /19024 → \*\*9512\*\*/);
});

test('无头 Blender 实机减面闭环：UV 保护、蒙皮权重归一化、LOD0/1/2 收敛与公共库回写', async () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-decimation-e2e-'));
  try {
    const sharedRoot = path.join(temporaryRoot, 'SharedAssets');
    const glbDirectory = path.join(sharedRoot, 'glb', 'demo-pack');
    mkdirSync(glbDirectory, { recursive: true });
    const sourceGlbPath = path.join(glbDirectory, 'Skinned_UV_Sphere.glb');

    // 使用真实 Blender 生成一个带 UV 与双骨权重组的球体 GLB 作为测试夹具
    const createFixturePython = [
      'import bpy, sys',
      'output_path = sys.argv[sys.argv.index("--") + 1]',
      'bpy.ops.wm.read_factory_settings(use_empty=True)',
      'bpy.ops.mesh.primitive_uv_sphere_add(segments=32, ring_count=16, radius=1.0)',
      'mesh_object = bpy.context.active_object',
      'mesh_object.name = "DemoSkinnedMesh"',
      'bpy.ops.object.armature_add(enter_editmode=True)',
      'armature = bpy.context.active_object',
      'bone_root = armature.data.edit_bones[0]',
      'bone_root.name = "Root"',
      'bone_top = armature.data.edit_bones.new("Top")',
      'bone_top.head = (0.0, 0.0, 0.5)',
      'bone_top.tail = (0.0, 0.0, 1.0)',
      'bone_top.parent = bone_root',
      'bpy.ops.object.mode_set(mode="OBJECT")',
      'vg_root = mesh_object.vertex_groups.new(name="Root")',
      'vg_top = mesh_object.vertex_groups.new(name="Top")',
      'for vertex in mesh_object.data.vertices:',
      '    top_weight = max(0.0, min(1.0, (vertex.co.z + 1.0) * 0.5))',
      '    vg_root.add([vertex.index], 1.0 - top_weight, "REPLACE")',
      '    vg_top.add([vertex.index], top_weight, "REPLACE")',
      'mesh_object.parent = armature',
      'mod = mesh_object.modifiers.new("Armature", "ARMATURE")',
      'mod.object = armature',
      'bpy.ops.export_scene.gltf(filepath=output_path, export_format="GLB", export_skins=True)',
    ].join('\n');

    execFileSync('blender', ['--background', '--python-expr', createFixturePython, '--', sourceGlbPath], {
      stdio: 'pipe',
    });
    assert.equal(existsSync(sourceGlbPath), true);

    // 写入初始 SharedAssets/catalog.json 供回写验证
    writeFileSync(
      path.join(sharedRoot, 'catalog.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          updatedAt: '2026-12-05T12:00:00.000Z',
          entries: [
            {
              id: 'demo-pack/Skinned_UV_Sphere',
              kind: 'static',
              pack: 'demo-pack',
              name: 'Skinned_UV_Sphere',
              glbPath: 'glb/demo-pack/Skinned_UV_Sphere.glb',
              outputPath: 'glb/demo-pack/Skinned_UV_Sphere.glb',
              url: '/shared-assets/glb/demo-pack/Skinned_UV_Sphere.glb',
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );

    const manifestPath = path.join(temporaryRoot, 'decimation.manifest.json');
    const reportMarkdownPath = path.join(temporaryRoot, 'report.md');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        projectRoot: '.',
        sharedRoot,
        targets: [
          {
            assetId: 'demo-pack/Skinned_UV_Sphere',
            inputPath: sourceGlbPath,
            outputDirectory: glbDirectory,
            delimit: ['UV', 'SEAM'],
            preserveSkinWeights: true,
            lods: [
              { level: 'lod0', ratio: 1.0 },
              { level: 'lod1', ratio: 0.5 },
              { level: 'lod2', ratio: 0.25 },
            ],
          },
        ],
      }),
      'utf8'
    );

    const summary = await executeMeshDecimationPipeline({
      manifestPath,
      sharedRootDirectory: sharedRoot,
      reportMarkdownPath,
    });

    assert.equal(summary.acceptancePassed, true);
    assert.equal(summary.totalLodCount, 3);
    assert.deepEqual(summary.updatedAssetIds, ['demo-pack/Skinned_UV_Sphere']);

    const lods = summary.report.targets[0].lods;
    assert.ok(lods[1].triangleCount < lods[0].triangleCount, 'LOD1 面数应显著低于 LOD0');
    assert.ok(lods[2].triangleCount < lods[1].triangleCount, 'LOD2 面数应显著低于 LOD1');
    assert.equal(lods[2].hasInvalidUv, false);
    assert.ok(lods[2].maxBoneWeightDeviation <= 0.001, '蒙皮权重须保持归一化');

    // 验证 catalog.json 与 CATALOG.md 自动回写生效
    const updatedCatalog = JSON.parse(readFileSync(path.join(sharedRoot, 'catalog.json'), 'utf8'));
    assert.equal(updatedCatalog.entries[0].lods.length, 3);
    assert.equal(existsSync(path.join(sharedRoot, 'CATALOG.md')), true);
    assert.equal(existsSync(reportMarkdownPath), true);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});
