// module-sync 单元测试：验证运行期模块过滤规则与向临时工程目录同步闭环。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  resolveRuntimeModuleNames,
  shouldCopyRuntimeFile,
  syncCommonToolsToProject,
} from './ModuleSynchronizer.js';

const toolsRootDirectory = fileURLToPath(new URL('../', import.meta.url));

test('过滤规则自动剔除离线构建工具目录、测试文件与 Readme', () => {
  const modules = resolveRuntimeModuleNames([
    '.git',
    'tmp',
    'examples',
    'unitypackage-fbx-glb-pipeline',
    'mesh-decimation-pipeline',
    'meshlet-bake-pipeline',
    'fracture-bake-pipeline',
    'ktx2-pipeline',
    'hlod-bake-pipeline',
    'module-sync',
    'core-math',
    'anim-texture',
    'csv-binary-table',
  ]);
  assert.deepEqual(modules, ['anim-texture', 'core-math', 'csv-binary-table']);
  assert.equal(shouldCopyRuntimeFile('anim-texture/BoneTextureCodec.js'), true);
  assert.equal(shouldCopyRuntimeFile('anim-texture/AnimTexture.test.mjs'), false);
  assert.equal(shouldCopyRuntimeFile('anim-texture/Readme.md'), false);
});

test('syncCommonToolsToProject 将指定运行期模块完整同步到目标工程 vendor/FTCommonTools', async () => {
  const temporaryProjectRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-module-sync-'));
  try {
    const result = await syncCommonToolsToProject({
      sourceRootDirectory: toolsRootDirectory,
      targetProjectRoot: temporaryProjectRoot,
      modules: ['anim-texture', 'csv-binary-table'],
    });
    assert.deepEqual(result.syncedModules, ['anim-texture', 'csv-binary-table']);
    assert.equal(existsSync(path.join(result.targetVendorDirectory, 'LICENSE')), true);
    assert.equal(existsSync(path.join(result.targetVendorDirectory, 'anim-texture', 'BoneTextureCodec.js')), true);
    assert.equal(existsSync(path.join(result.targetVendorDirectory, 'anim-texture', 'AnimTexture.test.mjs')), false);
    assert.equal(existsSync(path.join(result.targetVendorDirectory, 'unitypackage-fbx-glb-pipeline')), false);
    assert.equal(existsSync(path.join(result.targetVendorDirectory, 'mesh-decimation-pipeline')), false);
    assert.equal(existsSync(path.join(result.targetVendorDirectory, 'meshlet-bake-pipeline')), false);
    assert.equal(existsSync(path.join(result.targetVendorDirectory, 'fracture-bake-pipeline')), false);
    assert.equal(existsSync(path.join(result.targetVendorDirectory, 'ktx2-pipeline')), false);
    assert.equal(existsSync(path.join(result.targetVendorDirectory, 'hlod-bake-pipeline')), false);
  } finally {
    rmSync(temporaryProjectRoot, { recursive: true, force: true });
  }
});
