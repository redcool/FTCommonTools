// synty-glb-pipeline 单元测试：校验清单契约与 Python .unitypackage 解包工具的真实解包闭环。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validatePipelineManifest } from './ManifestContract.js';

const moduleDirectory = fileURLToPath(new URL('./', import.meta.url));
const extractorScriptPath = path.join(moduleDirectory, 'unitypackage_extractor.py');

test('清单校验器接受完整合法的 Synty 导出清单并返回准确条目统计', () => {
  const sampleManifest = {
    projectRoot: '..',
    packages: [
      { packagePath: 'pack.unitypackage', extractDirectory: 'tmp/extract', files: ['Characters.fbx'] },
    ],
    textures: [{ source: 'tmp/extract/atlas.png', output: 'assets/textures/atlas.png' }],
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

test('清单校验器能够拦截缺失关键字段的非法配置', () => {
  const invalidManifest = {
    packages: [{ packagePath: 'only.unitypackage', extractDirectory: '', files: [] }],
    characters: [{ sourceFbx: 'Characters.fbx', animations: [{ name: 'Run' }] }],
  };
  const result = validatePipelineManifest(invalidManifest);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((message) => message.includes('extractDirectory')));
  assert.ok(result.errors.some((message) => message.includes('outputGlb')));
  assert.ok(result.errors.some((message) => message.includes('animations[0]')));
});

test('unitypackage_extractor.py 可列出并精准提取标准 tar.gz 格式 .unitypackage 中的资产', () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-synty-pipeline-'));
  try {
    const fakePackagePath = path.join(temporaryRoot, 'sample.unitypackage');
    const outputDirectory = path.join(temporaryRoot, 'out');
    const manifestPath = path.join(temporaryRoot, 'manifest.json');

    // 使用 Python tarfile 构造最小真实 .unitypackage 夹具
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
            extractDirectory: outputDirectory,
            files: ['SM_Prop_Crate_01.fbx', 'Atlas.png'],
          },
        ],
      }),
      'utf8'
    );

    execFileSync('python', [extractorScriptPath, '--manifest', manifestPath], { stdio: 'pipe' });
    assert.equal(readFileSync(path.join(outputDirectory, 'SM_Prop_Crate_01.fbx'), 'utf8'), 'FBX_BYTES');
    assert.equal(readFileSync(path.join(outputDirectory, 'Atlas.png'), 'utf8'), 'PNG_BYTES');
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});
