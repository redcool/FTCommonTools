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
  extractRelativeWorkerUrlSpecifiers,
  resolveModuleDependencyClosure,
  scanProjectLegacyShimImports,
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
          modules: ['animation/ft-animation', 'world/weather-daytime'],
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

test('4. sync-ft-engine v2 两段子域闭合：旧薄壳 box-render -> ../rendering/box-render 精准闭合且绝不拉爆 rendering/pipeline 与其他域', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-sync-v2-subdomain-'));
  try {
    const engineDir = path.join(root, 'FTEngine');
    const projectDir = path.join(root, 'MiniGame');
    fs.mkdirSync(engineDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    writeTextFile(path.join(engineDir, 'package.json'), JSON.stringify({ name: 'ft-engine', version: '0.0.1.33' }, null, 2));

    // 1 段顶级域 core / physics / ai
    writeTextFile(path.join(engineDir, 'core', 'index.js'), 'export const CoreBus = {};\n');
    writeTextFile(path.join(engineDir, 'physics', 'index.js'), 'export const PhysicsWorld = {};\n');
    writeTextFile(path.join(engineDir, 'ai', 'index.js'), 'export const AiBrain = {};\n');

    // 2 段多子域容器 rendering/{box-render, sky, pipeline}，其中 pipeline(L3) 引用 physics 与 ai
    writeTextFile(
      path.join(engineDir, 'rendering', 'box-render', 'index.js'),
      "import { CoreBus } from '../../core/index.js';\nexport const BoxLight = { CoreBus };\n"
    );
    writeTextFile(
      path.join(engineDir, 'rendering', 'sky', 'index.js'),
      "import { BoxLight } from '../box-render/index.js';\nexport const SkyDome = { BoxLight };\n"
    );
    writeTextFile(
      path.join(engineDir, 'rendering', 'pipeline', 'index.js'),
      "import { PhysicsWorld } from '../../physics/index.js';\nimport { AiBrain } from '../../ai/index.js';\nexport const FtWorldRenderPipeline = { PhysicsWorld, AiBrain };\n"
    );

    // 旧目录薄兼容重导出壳 box-render -> ../rendering/box-render/index.js
    writeTextFile(
      path.join(engineDir, 'box-render', 'index.js'),
      "export * from '../rendering/box-render/index.js';\n"
    );

    // a. 请求旧薄壳 box-render：仅闭合 rendering/box-render + core，绝不拉入 rendering/、rendering/pipeline、rendering/sky、physics、ai
    const closureViaShell = await resolveModuleDependencyClosure(engineDir, ['box-render']);
    assert.deepEqual([...closureViaShell.resolvedModules].sort(), ['box-render', 'core', 'rendering/box-render']);
    assert.equal(closureViaShell.resolvedModules.includes('rendering'), false);
    assert.equal(closureViaShell.resolvedModules.includes('rendering/pipeline'), false);
    assert.equal(closureViaShell.resolvedModules.includes('rendering/sky'), false);
    assert.equal(closureViaShell.resolvedModules.includes('physics'), false);
    assert.equal(closureViaShell.resolvedModules.includes('ai'), false);

    // b. 直接按 2 段子域请求 rendering/sky + 1 段 physics：自动闭合兄弟子域 rendering/box-render 与 core，仍不拉入 pipeline/ai
    writeTextFile(
      path.join(projectDir, 'ft-engine.sync.json'),
      JSON.stringify({
        enginePath: '../FTEngine',
        targetDir: 'vendor/FTEngine',
        modules: ['rendering/sky', 'physics'],
        includeDevEditor: false,
      })
    );
    const syncReport = await syncFtEngineToProject({ projectRootDirectory: projectDir });
    assert.equal(syncReport.ok, true);
    assert.deepEqual([...syncReport.syncedModules].sort(), ['core', 'physics', 'rendering/box-render', 'rendering/sky']);
    const vendorDir = path.join(projectDir, 'vendor', 'FTEngine');
    assert.equal(fs.existsSync(path.join(vendorDir, 'rendering', 'sky', 'index.js')), true);
    assert.equal(fs.existsSync(path.join(vendorDir, 'rendering', 'box-render', 'index.js')), true);
    assert.equal(fs.existsSync(path.join(vendorDir, 'rendering', 'pipeline')), false);
    assert.equal(fs.existsSync(path.join(vendorDir, 'ai')), false);

    const checkReport = await syncFtEngineToProject({ projectRootDirectory: projectDir, check: true });
    assert.equal(checkReport.ok, true);
    assert.equal(checkReport.exitCode, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('5. sync-ft-engine v2 双轨 includeDevEditor（editor/ + ft-editor/）与 includeDevEditor=false 隔离拦截', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-sync-v2-editor-'));
  try {
    const engineDir = path.join(root, 'FTEngine');
    const projectDir = path.join(root, 'DualEditorGame');
    fs.mkdirSync(engineDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    writeTextFile(path.join(engineDir, 'package.json'), JSON.stringify({ name: 'ft-engine', version: '0.0.1.33' }, null, 2));
    writeTextFile(path.join(engineDir, 'core', 'index.js'), 'export const Core = 1;\n');
    writeTextFile(path.join(engineDir, 'editor', 'index.js'), 'export const EditorV2 = true;\n');
    writeTextFile(path.join(engineDir, 'ft-editor', 'index.js'), "export * from '../editor/index.js';\n");
    writeTextFile(path.join(engineDir, 'bad-runtime', 'index.js'), "import { EditorV2 } from '../editor/index.js';\nexport { EditorV2 };\n");

    // a. includeDevEditor=true 时双轨并存同步 editor/ 与过渡薄壳 ft-editor/
    const dualDry = await syncFtEngineToProject({
      projectRootDirectory: projectDir,
      manifestOverride: {
        enginePath: '../FTEngine',
        targetDir: 'vendor/FTEngine',
        modules: ['core'],
        includeDevEditor: true,
      },
      dryRun: true,
    });
    assert.equal(dualDry.ok, true);
    assert.ok(dualDry.syncedModules.includes('editor'));
    assert.ok(dualDry.syncedModules.includes('ft-editor'));

    // b. includeDevEditor=false 且运行期模块违规 import ../editor/ 时必须抛错阻断
    await assert.rejects(
      () =>
        syncFtEngineToProject({
          projectRootDirectory: projectDir,
          manifestOverride: {
            enginePath: '../FTEngine',
            targetDir: 'vendor/FTEngine',
            modules: ['bad-runtime'],
            includeDevEditor: false,
          },
          dryRun: true,
        }),
      /禁止依赖开发期编辑器模块/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('6. sync-ft-engine v2 离线 Worker URL 依赖闭合：自动识别 new URL(...worker.js, import.meta.url) 跨子域引用且不拉爆无关域', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-sync-v2-worker-'));
  try {
    const engineDir = path.join(root, 'FTEngine');
    const projectDir = path.join(root, 'WorkerGame');
    fs.mkdirSync(engineDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    writeTextFile(path.join(engineDir, 'package.json'), JSON.stringify({ name: 'ft-engine', version: '0.1.0.0' }, null, 2));

    // core 含共享 worker 脚本；rendering/{terrain, pipeline} 为独立 2 段子域
    writeTextFile(path.join(engineDir, 'core', 'index.js'), 'export const Core = true;\n');
    writeTextFile(path.join(engineDir, 'core', 'workers', 'flowfield.worker.js'), 'self.onmessage = () => {};\n');
    writeTextFile(path.join(engineDir, 'rendering', 'terrain', 'index.js'), 'export const Terrain = true;\n');
    writeTextFile(path.join(engineDir, 'rendering', 'terrain', 'height.worker.mjs'), 'self.onmessage = () => {};\n');
    writeTextFile(path.join(engineDir, 'rendering', 'pipeline', 'index.js'), 'export const Pipeline = true;\n');

    // ai 通过 new URL(..., import.meta.url) 跨模块引用 core 与 rendering/terrain 的 Worker 脚本
    const aiSource = [
      "const flowWorkerUrl = new URL('../core/workers/flowfield.worker.js', import.meta.url);",
      "const terrainWorker = new Worker(new URL('../rendering/terrain/height.worker.mjs', import.meta.url), { type: 'module' });",
      'export { flowWorkerUrl, terrainWorker };',
    ].join('\n');
    writeTextFile(path.join(engineDir, 'ai', 'index.js'), aiSource);

    const extracted = extractRelativeWorkerUrlSpecifiers(aiSource);
    assert.deepEqual(extracted, [
      '../core/workers/flowfield.worker.js',
      '../rendering/terrain/height.worker.mjs',
    ]);

    const closure = await resolveModuleDependencyClosure(engineDir, ['ai']);
    assert.deepEqual([...closure.resolvedModules].sort(), ['ai', 'core', 'rendering/terrain']);
    assert.equal(closure.resolvedModules.includes('rendering'), false);
    assert.equal(closure.resolvedModules.includes('rendering/pipeline'), false);

    const report = await syncFtEngineToProject({
      projectRootDirectory: projectDir,
      manifestOverride: {
        enginePath: '../FTEngine',
        targetDir: 'vendor/FTEngine',
        modules: ['ai'],
        includeDevEditor: false,
      },
    });
    assert.equal(report.ok, true);
    assert.equal(fs.existsSync(path.join(projectDir, 'vendor', 'FTEngine', 'core', 'workers', 'flowfield.worker.js')), true);
    assert.equal(fs.existsSync(path.join(projectDir, 'vendor', 'FTEngine', 'rendering', 'terrain', 'height.worker.mjs')), true);
    assert.equal(fs.existsSync(path.join(projectDir, 'vendor', 'FTEngine', 'rendering', 'pipeline')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('8. sync-ft-engine 2 段子目录父域闭包修复（R1-DEF-11）：editor/viewport 引用 ../Editor*.js 自动闭合父域 editor 且不拉爆已登记 2 段兄弟域', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-sync-parent-closure-'));
  try {
    const engineDir = path.join(root, 'FTEngine');
    const projectDir = path.join(root, 'ParentClosureGame');
    fs.mkdirSync(engineDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    writeTextFile(path.join(engineDir, 'package.json'), JSON.stringify({ name: 'ft-engine', version: '0.3.1.0' }, null, 2));

    // editor 顶层含直属脚本 + 无 index.js 的 viewport 子目录反向引用 ../EditorCameraMath.js
    writeTextFile(path.join(engineDir, 'editor', 'EditorCameraMath.js'), 'export const cam = 1;\n');
    writeTextFile(path.join(engineDir, 'editor', 'GizmoAxisPicker.js'), 'export const gizmo = 2;\n');
    writeTextFile(
      path.join(engineDir, 'editor', 'viewport', 'ViewportMeshBatcher.js'),
      "import { cam } from '../EditorCameraMath.js';\nimport { gizmo } from '../GizmoAxisPicker.js';\nimport { helper } from './ViewportMath.js';\nexport { cam, gizmo, helper };\n"
    );
    writeTextFile(path.join(engineDir, 'editor', 'viewport', 'ViewportMath.js'), 'export const helper = 3;\n');

    // 同时验证已登记 2 段兄弟域 rendering/box-render -> ../common/Gpu.js 仍精准只拉 rendering/common 不拉爆 rendering
    writeTextFile(path.join(engineDir, 'rendering', 'common', 'index.js'), 'export const gpu = true;\n');
    writeTextFile(
      path.join(engineDir, 'rendering', 'box-render', 'index.js'),
      "import { gpu } from '../common/index.js';\nexport { gpu };\n"
    );
    writeTextFile(path.join(engineDir, 'rendering', 'pipeline', 'index.js'), 'export const heavy = true;\n');

    const editorClosure = await resolveModuleDependencyClosure(engineDir, ['editor/viewport'], {
      allowDevEditorClosure: true,
    });
    assert.ok(editorClosure.resolvedModules.includes('editor'), 'editor/viewport 必须自动闭合父域 editor');
    assert.ok(editorClosure.autoAddedModules.includes('editor'));

    const syncReport = await syncFtEngineToProject({
      projectRootDirectory: projectDir,
      manifestOverride: {
        enginePath: '../FTEngine',
        targetDir: 'vendor/FTEngine',
        modules: ['editor/viewport', 'rendering/box-render'],
        includeDevEditor: false,
      },
    });
    assert.equal(syncReport.ok, true);
    assert.equal(fs.existsSync(path.join(projectDir, 'vendor', 'FTEngine', 'editor', 'EditorCameraMath.js')), true);
    assert.equal(fs.existsSync(path.join(projectDir, 'vendor', 'FTEngine', 'editor', 'GizmoAxisPicker.js')), true);
    assert.equal(fs.existsSync(path.join(projectDir, 'vendor', 'FTEngine', 'editor', 'viewport', 'ViewportMeshBatcher.js')), true);
    assert.equal(fs.existsSync(path.join(projectDir, 'vendor', 'FTEngine', 'rendering', 'common', 'index.js')), true);
    assert.equal(fs.existsSync(path.join(projectDir, 'vendor', 'FTEngine', 'rendering', 'pipeline')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('7. sync-ft-engine --check-legacy-shims 精准区分新 13-Domain 路径与历史薄壳旧路径', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-sync-legacy-shims-'));
  try {
    const cleanDir = path.join(root, 'CleanGame');
    const dirtyDir = path.join(root, 'DirtyGame');
    writeTextFile(
      path.join(cleanDir, 'src', 'main.js'),
      "import { BoxScanVolume } from '../vendor/FTEngine/rendering/box-render/BoxScanVolume.js';\nexport { BoxScanVolume };\n"
    );
    writeTextFile(
      path.join(cleanDir, 'ft-engine.sync.json'),
      JSON.stringify({ modules: ['core', 'rendering/box-render'] })
    );
    const cleanReport = await scanProjectLegacyShimImports(cleanDir);
    assert.equal(cleanReport.ok, true);
    assert.equal(cleanReport.exitCode, 0);
    assert.equal(cleanReport.totalReferences, 0);

    writeTextFile(
      path.join(dirtyDir, 'src', 'old.js'),
      "import { Old } from '../vendor/FTEngine/vfx-runtime/SharedVfxPool.js';\nexport { Old };\n"
    );
    writeTextFile(
      path.join(dirtyDir, 'ft-engine.sync.json'),
      JSON.stringify({ modules: ['vfx-runtime'] })
    );
    const dirtyReport = await scanProjectLegacyShimImports(dirtyDir);
    assert.equal(dirtyReport.ok, false);
    assert.equal(dirtyReport.exitCode, 1);
    assert.equal(dirtyReport.totalReferences, 2);
    assert.deepEqual(dirtyReport.matchedShimNames, ['vfx-runtime']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('9. 两行变量 Worker URL（new URL("./...Worker.js", import.meta.url)）精准纳入 2 段闭包且不误拉非 JS 数据或注释', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-sync-worker-url-vars-'));
  try {
    const engineDir = path.join(root, 'FTEngine');
    const projectDir = path.join(root, 'WorkerVarGame');
    fs.mkdirSync(engineDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    writeTextFile(path.join(engineDir, 'package.json'), JSON.stringify({ name: 'ft-engine', version: '0.4.0.0' }, null, 2));

    // 1. 被测场景：rendering/graphics 通过两行变量引用 ../common/Ktx2Header.js 与 ../../core/worker-jobs/Ktx2DecodeWorker.js
    writeTextFile(
      path.join(engineDir, 'rendering', 'common', 'index.js'),
      'export const checkKtx2Header = () => true;\n'
    );
    writeTextFile(
      path.join(engineDir, 'core', 'worker-jobs', 'index.js'),
      "export * from './Ktx2DecodeWorker.js';\n"
    );
    writeTextFile(
      path.join(engineDir, 'core', 'worker-jobs', 'Ktx2DecodeWorker.js'),
      "import { checkKtx2Header } from '../../rendering/common/index.js';\nself.onmessage = () => self.postMessage(checkKtx2Header());\n"
    );
    writeTextFile(
      path.join(engineDir, 'core', 'WorkerJobSystem.js'),
      [
        "// 示例注释：new URL('../heavy/ShouldIgnoreWorker.js', import.meta.url)",
        "const scriptUrl = new URL('./worker-jobs/Ktx2DecodeWorker.js?v=1', import.meta.url);",
        "const dataUrl = new URL('../heavy/atlas.png', import.meta.url);",
        "export const boot = () => new Worker(scriptUrl, { type: 'module' });",
        'export { dataUrl };',
      ].join('\n')
    );
    writeTextFile(
      path.join(engineDir, 'rendering', 'graphics', 'index.js'),
      [
        "const workerScript = new URL('../../core/worker-jobs/Ktx2DecodeWorker.js', import.meta.url);",
        "const rawJson = new URL('../../heavy/table.json', import.meta.url);",
        "export const spawnDecodeWorker = () => new Worker(workerScript, { type: 'module' });",
        'export { rawJson };',
      ].join('\n')
    );
    writeTextFile(path.join(engineDir, 'heavy', 'index.js'), 'export const HEAVY = true;\n');
    writeTextFile(path.join(engineDir, 'rendering', 'pipeline', 'index.js'), 'export const PIPELINE = true;\n');

    // 验证两行变量提取器忽略注释与非 JS 资源，精准命中 *Worker.js
    const extracted = extractRelativeWorkerUrlSpecifiers(
      fs.readFileSync(path.join(engineDir, 'core', 'WorkerJobSystem.js'), 'utf8')
    );
    assert.deepEqual(extracted, ['./worker-jobs/Ktx2DecodeWorker.js']);

    // 请求 rendering/graphics：必须精准闭合 core/worker-jobs + rendering/common，绝不拉爆 core / rendering / rendering/pipeline / heavy
    const closure = await resolveModuleDependencyClosure(engineDir, ['rendering/graphics']);
    assert.deepEqual(
      [...closure.resolvedModules].sort(),
      ['core/worker-jobs', 'rendering/common', 'rendering/graphics']
    );
    assert.equal(closure.resolvedModules.includes('heavy'), false);
    assert.equal(closure.resolvedModules.includes('rendering'), false);
    assert.equal(closure.resolvedModules.includes('rendering/pipeline'), false);
    assert.equal(closure.resolvedModules.includes('core'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
