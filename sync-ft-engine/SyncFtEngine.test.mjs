// SyncFtEngine.test.mjs — FTCommonTools v0.0.1.26 sync-ft-engine 统一递归同步模块专项单测（零外部依赖）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LOCK_FILE_NAME,
  resolveModuleDependencyClosure,
  shouldIncludeEngineFile,
  syncFtEngineToProject,
} from './index.js';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(CURRENT_DIR, 'sync-ft-engine.mjs');

function writeTextFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createMockEngineAndProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-sync-engine-'));
  const engineDir = path.join(root, 'FTEngine');
  const projectDir = path.join(root, 'SampleGame');
  fs.mkdirSync(engineDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  writeTextFile(path.join(engineDir, 'package.json'), JSON.stringify({ name: 'ft-engine', version: '0.0.1.28' }, null, 2));
  writeTextFile(path.join(engineDir, 'LICENSE'), 'MIT License\n');

  // 模块 A：vfx-runtime -> 相对引用 scene-spatial 与 ft-animation，含嵌套子目录 .wgsl/.json/README.md 及应排除的 tests/tmp/媒体
  writeTextFile(
    path.join(engineDir, 'vfx-runtime', 'index.js'),
    "import { SpatialGrid } from '../scene-spatial/index.js';\nimport { AnimPlayer } from '../ft-animation/core/Player.mjs';\nexport { SpatialGrid, AnimPlayer };\n"
  );
  writeTextFile(path.join(engineDir, 'vfx-runtime', 'shaders', 'particle.wgsl'), '@compute fn main() {}\n');
  writeTextFile(path.join(engineDir, 'vfx-runtime', 'presets', 'default.json'), '{"stages":5}\n');
  writeTextFile(path.join(engineDir, 'vfx-runtime', 'README.md'), '# vfx-runtime\n');
  writeTextFile(path.join(engineDir, 'vfx-runtime', 'Vfx.test.mjs'), 'export const ignored = true;\n');
  writeTextFile(path.join(engineDir, 'vfx-runtime', 'tests', 'unit.test.mjs'), 'export const ignored2 = true;\n');
  writeTextFile(path.join(engineDir, 'vfx-runtime', 'tmp', 'scratch.js'), 'export const scratch = true;\n');
  writeTextFile(path.join(engineDir, 'vfx-runtime', '.trash', 'old.js'), 'export const old = true;\n');
  fs.writeFileSync(path.join(engineDir, 'vfx-runtime', 'leaked.glb'), Buffer.from('glTF'));
  fs.writeFileSync(path.join(engineDir, 'vfx-runtime', 'preview.png'), Buffer.from('PNG'));

  // 模块 B：scene-spatial（被 vfx-runtime 自动闭合，且与 ft-animation 故意形成轻微循环引用测试防死循环）
  writeTextFile(
    path.join(engineDir, 'scene-spatial', 'index.js'),
    "export const SpatialGrid = { name: 'grid' };\nexport * from '../ft-animation/index.js';\n"
  );

  // 模块 C：ft-animation（含子目录 core/Player.mjs）
  writeTextFile(path.join(engineDir, 'ft-animation', 'index.js'), "export { AnimPlayer } from './core/Player.mjs';\n");
  writeTextFile(
    path.join(engineDir, 'ft-animation', 'core', 'Player.mjs'),
    "import { SpatialGrid } from '../../scene-spatial/index.js';\nexport class AnimPlayer { static ref = SpatialGrid; }\n"
  );

  // 模块 D：ft-editor（由 includeDevEditor 控制）
  writeTextFile(path.join(engineDir, 'ft-editor', 'index.js'), 'export const editor = true;\n');
  writeTextFile(path.join(engineDir, 'ft-editor', 'panels', 'Outliner.js'), 'export const outliner = true;\n');

  writeTextFile(
    path.join(projectDir, 'ft-engine.sync.json'),
    JSON.stringify(
      {
        enginePath: '../FTEngine',
        targetDir: 'vendor/FTEngine',
        modules: ['vfx-runtime'],
        includeDevEditor: true,
      },
      null,
      2
    )
  );

  return { root, engineDir, projectDir };
}

test('1. 依赖自动闭合（含子目录跨模块 import 与循环免疫）与文件白名单过滤规则', async () => {
  const { root, engineDir } = createMockEngineAndProject();
  try {
    assert.equal(shouldIncludeEngineFile('shaders/particle.wgsl'), true);
    assert.equal(shouldIncludeEngineFile('presets/default.json'), true);
    assert.equal(shouldIncludeEngineFile('README.md'), true);
    assert.equal(shouldIncludeEngineFile('core/Player.mjs'), true);
    assert.equal(shouldIncludeEngineFile('tests/unit.test.mjs'), false);
    assert.equal(shouldIncludeEngineFile('tmp/scratch.js'), false);
    assert.equal(shouldIncludeEngineFile('.trash/old.js'), false);
    assert.equal(shouldIncludeEngineFile('Vfx.test.mjs'), false);
    assert.equal(shouldIncludeEngineFile('leaked.glb'), false);
    assert.equal(shouldIncludeEngineFile('preview.png'), false);

    const closure = await resolveModuleDependencyClosure(engineDir, ['vfx-runtime']);
    assert.deepEqual(closure.requestedModules, ['vfx-runtime']);
    assert.deepEqual([...closure.autoAddedModules].sort(), ['ft-animation', 'scene-spatial']);
    assert.deepEqual([...closure.resolvedModules].sort(), ['ft-animation', 'scene-spatial', 'vfx-runtime']);
    assert.ok(closure.topologyHints.some((hint) => hint.includes('scene-spatial')));
    assert.ok(closure.topologyHints.some((hint) => hint.includes('ft-animation')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('2. 递归同步、--dry-run 零写入、确定性 .ft-engine-sync-lock.json 与 --check 漂移拦截（退出码非 0）', async () => {
  const { root, projectDir } = createMockEngineAndProject();
  try {
    // a. --dry-run 严禁在磁盘创建 vendor/FTEngine
    const dryReport = await syncFtEngineToProject({ projectRootDirectory: projectDir, dryRun: true });
    assert.equal(dryReport.ok, true);
    assert.equal(dryReport.mode, 'dry-run');
    assert.equal(dryReport.engineVersion, '0.0.1.28');
    assert.equal(fs.existsSync(path.join(projectDir, 'vendor', 'FTEngine')), false);
    assert.ok(dryReport.syncedModules.includes('ft-editor'));
    assert.ok(dryReport.syncedModules.includes('scene-spatial'));
    assert.ok(dryReport.syncedModules.includes('ft-animation'));

    // b. 执行真实同步
    const syncReport = await syncFtEngineToProject({ projectRootDirectory: projectDir });
    assert.equal(syncReport.ok, true);
    assert.equal(syncReport.mode, 'sync');
    assert.equal(syncReport.lockUpdated, true);

    const vendorDir = path.join(projectDir, 'vendor', 'FTEngine');
    assert.equal(fs.existsSync(path.join(vendorDir, 'vfx-runtime', 'shaders', 'particle.wgsl')), true);
    assert.equal(fs.existsSync(path.join(vendorDir, 'vfx-runtime', 'presets', 'default.json')), true);
    assert.equal(fs.existsSync(path.join(vendorDir, 'vfx-runtime', 'README.md')), true);
    assert.equal(fs.existsSync(path.join(vendorDir, 'ft-animation', 'core', 'Player.mjs')), true);
    assert.equal(fs.existsSync(path.join(vendorDir, 'ft-editor', 'panels', 'Outliner.js')), true);
    // 严格排除 tests/tmp/.trash/*.test.*/商业媒体
    assert.equal(fs.existsSync(path.join(vendorDir, 'vfx-runtime', 'Vfx.test.mjs')), false);
    assert.equal(fs.existsSync(path.join(vendorDir, 'vfx-runtime', 'tests')), false);
    assert.equal(fs.existsSync(path.join(vendorDir, 'vfx-runtime', 'tmp')), false);
    assert.equal(fs.existsSync(path.join(vendorDir, 'vfx-runtime', '.trash')), false);
    assert.equal(fs.existsSync(path.join(vendorDir, 'vfx-runtime', 'leaked.glb')), false);
    assert.equal(fs.existsSync(path.join(vendorDir, 'vfx-runtime', 'preview.png')), false);

    // 验证锁文件完整字段
    const lockData = JSON.parse(fs.readFileSync(path.join(vendorDir, DEFAULT_LOCK_FILE_NAME), 'utf8'));
    assert.equal(lockData.engineVersion, '0.0.1.28');
    assert.equal(lockData.fileCount, syncReport.fileCount);
    assert.equal(lockData.contentSha256, syncReport.contentSha256);
    assert.equal(lockData.files.length, syncReport.fileCount);

    // c. CLI --check --json 同步完立即全绿（exit 0）
    const checkStdout = execFileSync(process.execPath, [CLI_PATH, '--project', projectDir, '--check', '--json'], {
      encoding: 'utf8',
    });
    const checkJson = JSON.parse(checkStdout);
    assert.equal(checkJson.ok, true);
    assert.equal(checkJson.missingFiles.length, 0);
    assert.equal(checkJson.driftedFiles.length, 0);
    assert.equal(checkJson.lockMismatch, false);

    // d. 篡改已同步文件 -> CLI --check 必须以非 0 退出码拦截漂移
    fs.appendFileSync(path.join(vendorDir, 'vfx-runtime', 'shaders', 'particle.wgsl'), '// drifted\n', 'utf8');
    let failedExit = 0;
    let driftStdout = '';
    try {
      execFileSync(process.execPath, [CLI_PATH, '--project', projectDir, '--check', '--json'], {
        encoding: 'utf8',
      });
    } catch (err) {
      failedExit = err.status;
      driftStdout = String(err.stdout || '');
    }
    assert.equal(failedExit, 1, '--check 发现漂移时退出码必须为 1');
    const driftJson = JSON.parse(driftStdout);
    assert.equal(driftJson.ok, false);
    assert.deepEqual(driftJson.driftedFiles, ['vfx-runtime/shaders/particle.wgsl']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('3. 路径穿越 targetDir 拦截与真实 FTEngine 只读 --dry-run 兼容性冒烟', async () => {
  const { root, projectDir } = createMockEngineAndProject();
  try {
    await assert.rejects(
      () =>
        syncFtEngineToProject({
          projectRootDirectory: projectDir,
          manifestOverride: {
            enginePath: '../FTEngine',
            targetDir: '../escape-dir',
            modules: ['vfx-runtime'],
          },
          dryRun: true,
        }),
      /路径穿越|项目目录内部/
    );

    // 若同级存在真实 FTEngine 仓库，执行纯只读 --dry-run 冒烟校验（严禁改动 FTEngine）
    const realEngineDir = path.resolve(CURRENT_DIR, '..', '..', 'FTEngine');
    if (fs.existsSync(path.join(realEngineDir, 'package.json'))) {
      const realDry = await syncFtEngineToProject({
        projectRootDirectory: projectDir,
        engineDirectoryOverride: realEngineDir,
        manifestOverride: {
          enginePath: realEngineDir,
          targetDir: 'vendor/FTEngine',
          modules: ['ft-animation', 'weather-daytime'],
          includeDevEditor: false,
        },
        dryRun: true,
      });
      assert.equal(realDry.ok, true);
      assert.ok(realDry.fileCount >= 4);
      assert.ok(realDry.engineVersion && realDry.engineVersion !== '0.0.0');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
