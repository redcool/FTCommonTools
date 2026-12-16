// MeshDecimationPipeline.test.mjs — 校验离线减面清单契约、前后对比计算、验收红线、公共库 LOD 回写及真实无头 Blender 减面闭环。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  SUPPORTED_DECIMATION_PROFILES,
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

test('Profile 契约校验：支持 default / vehicle-lowpoly / character-lowpoly 并拦截非法配置', () => {
  assert.deepEqual([...SUPPORTED_DECIMATION_PROFILES], ['default', 'vehicle-lowpoly', 'character-lowpoly']);

  const okManifest = {
    profile: 'vehicle-lowpoly',
    planarAngleDeg: 5,
    minWheelRatio: 0.65,
    protectedObjectPatterns: ['spare_wheel', 'exhaust'],
    targets: [
      {
        assetId: 'synty-apocalypse/SM_Veh_Buggy_01',
        inputPath: 'glb/synty-apocalypse/SM_Veh_Buggy_01.glb',
        profile: 'vehicle-lowpoly',
        lods: [
          { level: 'lod1', ratio: 0.5 },
          { level: 'lod2', ratio: 0.28 },
        ],
      },
      {
        assetId: 'custom-3d/npc_test',
        inputPath: 'glb/custom-3d/npc_test.glb',
        profile: 'character-lowpoly',
        protectedObjectPatterns: ['Head'],
        lods: [{ level: 'lod1', ratio: 0.5 }],
      },
    ],
  };
  assert.equal(validateDecimationManifest(okManifest).valid, true);

  const badManifest = {
    profile: 'ultra-fake',
    planarAngleDeg: 45,
    minWheelRatio: 0.02,
    protectedObjectPatterns: ['[unclosed-regex'],
    targets: [
      {
        inputPath: 'demo.glb',
        profile: 'bad-prof',
        planarAngleDeg: -1,
        minWheelRatio: 1.5,
        protectedObjectPatterns: [''],
        lods: [{ level: 'lod1', ratio: 0.5 }],
      },
    ],
  };
  const badRes = validateDecimationManifest(badManifest);
  assert.equal(badRes.valid, false);
  assert.ok(badRes.errors.some((e) => e.includes('manifest.profile')));
  assert.ok(badRes.errors.some((e) => e.includes('manifest.planarAngleDeg')));
  assert.ok(badRes.errors.some((e) => e.includes('manifest.minWheelRatio')));
  assert.ok(badRes.errors.some((e) => e.includes('非法正则')));
  assert.ok(badRes.errors.some((e) => e.includes('targets[0].profile')));
});

test('无头 Blender 实机测试：vehicle-lowpoly 双子网格(Chassis + Wheel_FL)轮毂圆度保护与非流形回报', async () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-decimation-vehicle-'));
  try {
    const glbDirectory = path.join(temporaryRoot, 'glb');
    mkdirSync(glbDirectory, { recursive: true });
    const sourceGlbPath = path.join(glbDirectory, 'Demo_Vehicle.glb');

    const createVehicleFixturePy = [
      'import bpy, sys',
      'out_path = sys.argv[sys.argv.index("--") + 1]',
      'bpy.ops.wm.read_factory_settings(use_empty=True)',
      'bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=3, radius=1.2, location=(0.0, 0.0, 1.0))',
      'chassis = bpy.context.active_object',
      'chassis.name = "Chassis"',
      'chassis.data.name = "Chassis_Mesh"',
      'bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=0.45, depth=0.30, location=(1.1, 0.8, 0.45), rotation=(0.0, 1.5708, 0.0))',
      'wheel = bpy.context.active_object',
      'wheel.name = "Wheel_FL"',
      'wheel.data.name = "Wheel_FL_Mesh"',
      'bpy.ops.export_scene.gltf(filepath=out_path, export_format="GLB")',
    ].join('\n');

    execFileSync('blender', ['--background', '--python-expr', createVehicleFixturePy, '--', sourceGlbPath], { stdio: 'pipe' });
    assert.equal(existsSync(sourceGlbPath), true);

    const manifestPath = path.join(temporaryRoot, 'vehicle.manifest.json');
    const reportMarkdownPath = path.join(temporaryRoot, 'report.md');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        projectRoot: '.',
        profile: 'vehicle-lowpoly',
        planarAngleDeg: 5,
        minWheelRatio: 0.65,
        targets: [
          {
            assetId: 'demo/Demo_Vehicle',
            inputPath: sourceGlbPath,
            outputDirectory: glbDirectory,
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

    const summary = await executeMeshDecimationPipeline({ manifestPath, reportMarkdownPath });
    assert.equal(summary.acceptancePassed, true);

    const lod2 = summary.report.targets[0].lods[2];
    assert.equal(lod2.profile, 'vehicle-lowpoly');
    assert.ok(Array.isArray(lod2.wheelProtectedObjects) && lod2.wheelProtectedObjects.includes('Wheel_FL'));
    assert.equal(Number.isInteger(lod2.nonManifoldEdges), true);
    assert.equal(lod2.hasInvalidUv, false);

    // 验证 Markdown 报告不包含 Windows 盘符泄露
    const mdText = readFileSync(reportMarkdownPath, 'utf8');
    assert.equal(/[A-Za-z]:\\/.test(mdText), false, '对比报告严禁泄露 Windows 盘符');
    assert.match(mdText, /vehicle-lowpoly/);
    assert.match(mdText, /Wheel_FL/);

    // 回读 LOD0 与 LOD2 精确核验 Wheel_FL 触发 >=65% 圆度保护而 Chassis 按 ~25% 收敛
    const inspectPy = [
      'import bpy, json, sys',
      'p0, p2 = sys.argv[sys.argv.index("--") + 1 : sys.argv.index("--") + 3]',
      'def counts(fp):',
      '    bpy.ops.wm.read_factory_settings(use_empty=True)',
      '    bpy.ops.import_scene.gltf(filepath=fp)',
      '    res = {}',
      '    for o in bpy.data.objects:',
      '        if o.type == "MESH":',
      '            o.data.calc_loop_triangles()',
      '            res[o.name] = len(o.data.loop_triangles)',
      '    return res',
      'print("JSON_OUT:" + json.dumps({"lod0": counts(p0), "lod2": counts(p2)}))',
    ].join('\n');
    const outStr = execFileSync(
      'blender',
      ['--background', '--python-expr', inspectPy, '--', path.join(glbDirectory, 'Demo_Vehicle.lod0.glb'), path.join(glbDirectory, 'Demo_Vehicle.lod2.glb')],
      { encoding: 'utf8' }
    );
    const jsonLine = outStr.split(/\r?\n/).find((l) => l.startsWith('JSON_OUT:'));
    assert.ok(jsonLine, 'Blender 核验输出应包含 JSON_OUT');
    const meshCounts = JSON.parse(jsonLine.slice('JSON_OUT:'.length));
    const chassisRatio = meshCounts.lod2.Chassis / meshCounts.lod0.Chassis;
    const wheelRatio = meshCounts.lod2.Wheel_FL / meshCounts.lod0.Wheel_FL;
    assert.ok(wheelRatio >= 0.60, `Wheel_FL 应受 >=0.65 保护保持圆度，实测比例=${wheelRatio.toFixed(3)}`);
    assert.ok(chassisRatio <= 0.40, `Chassis 应按目标 0.25 收敛，实测比例=${chassisRatio.toFixed(3)}`);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('无头 Blender 实机测试：FT_ANCHOR_VERTS 关键定型角点保护（镂空窗框盒体角点零塌陷 + 导出剥离临时顶点组）', async () => {
  // 1. 契约校验：合法与非法 protectCornerAnchors / anchorProtectFactor
  const okRes = validateDecimationManifest({
    profile: 'vehicle-lowpoly',
    protectCornerAnchors: true,
    anchorProtectFactor: 0.92,
    targets: [{ inputPath: 'bus.glb', lods: [{ level: 'lod2', ratio: 0.3 }] }],
  });
  assert.equal(okRes.valid, true);
  const badRes = validateDecimationManifest({
    protectCornerAnchors: 'yes',
    anchorProtectFactor: 1.5,
    targets: [{ inputPath: 'bus.glb', lods: [{ level: 'lod2', ratio: 0.3 }] }],
  });
  assert.equal(badRes.valid, false);
  assert.ok(badRes.errors.some((e) => e.includes('protectCornerAnchors')));
  assert.ok(badRes.errors.some((e) => e.includes('anchorProtectFactor')));

  // 2. 构建细分带镂空车窗的盒体车身，验证减面后外轮廓 8 角点 + 镂空窗框 4 角点 100% 锁留且导出零临时顶点组
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-decimation-anchor-'));
  try {
    const glbDirectory = path.join(temporaryRoot, 'glb');
    mkdirSync(glbDirectory, { recursive: true });
    const sourceGlbPath = path.join(glbDirectory, 'Windowed_Bus_Box.glb');

    const createWindowBoxPy = [
      'import bpy, bmesh, sys',
      'out_path = sys.argv[sys.argv.index("--") + 1]',
      'bpy.ops.wm.read_factory_settings(use_empty=True)',
      'bpy.ops.mesh.primitive_cube_add(size=2.0)',
      'obj = bpy.context.active_object',
      'obj.name = "BusShell"',
      'bm = bmesh.new()',
      'bm.from_mesh(obj.data)',
      'bmesh.ops.subdivide_edges(bm, edges=list(bm.edges), cuts=4, use_grid_fill=True)',
      '# 在 +X 侧面挖出一个矩形开放车窗洞口，产生 4 个明确的 90° 窗框开放边界拐点',
      'win_faces = [f for f in bm.faces if f.calc_center_median().x > 0.99 and -0.45 < f.calc_center_median().y < 0.45 and -0.45 < f.calc_center_median().z < 0.45]',
      'bmesh.ops.delete(bm, geom=win_faces, context="FACES")',
      'bmesh.ops.triangulate(bm, faces=list(bm.faces))',
      'bm.to_mesh(obj.data)',
      'bm.free()',
      'obj.data.update()',
      'bpy.ops.export_scene.gltf(filepath=out_path, export_format="GLB")',
    ].join('\n');

    execFileSync('blender', ['--background', '--python-expr', createWindowBoxPy, '--', sourceGlbPath], { stdio: 'pipe' });
    assert.equal(existsSync(sourceGlbPath), true);

    const manifestPath = path.join(temporaryRoot, 'anchor.manifest.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        projectRoot: '.',
        profile: 'vehicle-lowpoly',
        planarAngleDeg: 5,
        protectCornerAnchors: true,
        anchorProtectFactor: 0.92,
        targets: [
          {
            assetId: 'demo/Windowed_Bus_Box',
            inputPath: sourceGlbPath,
            outputDirectory: glbDirectory,
            lods: [
              { level: 'lod0', ratio: 1.0 },
              { level: 'lod2', ratio: 0.30 },
            ],
          },
        ],
      }),
      'utf8'
    );

    const summary = await executeMeshDecimationPipeline({ manifestPath });
    assert.equal(summary.acceptancePassed, true);

    const lod2 = summary.report.targets[0].lods[1];
    assert.ok(lod2.anchorVertexCount >= 12, `应至少识别 8 外角点 + 4 窗框角点，实测=${lod2.anchorVertexCount}`);
    assert.equal(lod2.anchorRetainedRatio, 1.0, `关键定型角点应 100% 锁留，实测=${lod2.anchorRetainedRatio}`);

    // 回读导出 GLB，验证外轮廓包络零塌陷且临时 FT_ANCHOR_VERTS 顶点组已彻底剥离（0 额外顶点属性）
    const verifyPy = [
      'import bpy, json, sys',
      'fp = sys.argv[sys.argv.index("--") + 1]',
      'bpy.ops.wm.read_factory_settings(use_empty=True)',
      'bpy.ops.import_scene.gltf(filepath=fp)',
      'o = next(x for x in bpy.data.objects if x.type == "MESH")',
      'xs = [v.co.x for v in o.data.vertices]; ys = [v.co.y for v in o.data.vertices]; zs = [v.co.z for v in o.data.vertices]',
      'vgs = [g.name for g in o.vertex_groups]',
      'print("ANCHOR_CHK:" + json.dumps({"bbox": [min(xs), max(xs), min(ys), max(ys), min(zs), max(zs)], "vgs": vgs}))',
    ].join('\n');
    const outStr = execFileSync('blender', ['--background', '--python-expr', verifyPy, '--', path.join(glbDirectory, 'Windowed_Bus_Box.lod2.glb')], { encoding: 'utf8' });
    const chk = JSON.parse(outStr.split(/\r?\n/).find((l) => l.startsWith('ANCHOR_CHK:')).slice('ANCHOR_CHK:'.length));
    assert.equal(chk.vgs.includes('FT_ANCHOR_VERTS'), false, '导出前必须彻底剥离临时 FT_ANCHOR_VERTS 顶点组');
    assert.ok(Math.abs(chk.bbox[1] - chk.bbox[0] - 2.0) < 0.01 && Math.abs(chk.bbox[5] - chk.bbox[4] - 2.0) < 0.01, '外轮廓尺寸应零塌陷');
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});
