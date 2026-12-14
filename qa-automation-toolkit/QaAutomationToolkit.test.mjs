// QaAutomationToolkit.test.mjs — qa-automation-toolkit 全量单元测试（覆盖商业资产零泄漏门禁、
// 语法/单测执行器、统一 QA 探针协议与显存单调增长算法、以及跨端发行包离线体检器）。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  FT_ENGINE_LEGACY_SHIM_DIRECTORIES,
  auditGitignoreRules,
  isRuntimeCodeFile,
  runComplianceGateScan,
  scanLegacyShimImports,
  scanRuntimeSourceText,
} from './ComplianceGateScanner.js';
import {
  MAX_PASS_TEXTURE_UNITS,
  analyzeMemoryGrowthSeries,
  assertPassTextureUnitsBudget,
  buildBrowserProbeInjectionScript,
  createStandardQaProbe,
  normalizeFtProfilerSnapshot,
  normalizeProbeMetrics,
} from './QaProbeProtocol.js';
import {
  auditJsOfflineWgslReferences,
  auditJsOfflineWorkerReferences,
  auditReleaseBundle,
  auditWorkerScriptBareSpecifiers,
} from './ReleaseBundleAuditor.js';
import {
  evaluateEditorDomInspection,
  FALLBACK_MIME_TYPES,
  isEditorAssetRequestUrl,
  startFallbackStaticServer,
} from './HeadlessSmokeRunner.js';
import { formatQaReportMarkdown } from './QaSuiteOrchestrator.js';
import { runRepositorySyntaxAndTests } from './WorkspaceTestRunner.js';

function createTemporaryGitRepo(prefix) {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'qa@test.local'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'QA Bot'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

test('ComplianceGateScanner catches commercial GLB/MP3/debug-screenshot leaks, CDN, GPL Forma, and missing .gitignore rules', () => {
  const repoDir = createTemporaryGitRepo('ft-qa-gate-');
  try {
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'assets', 'models'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'assets', 'audio'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.dsh-vision-toolkit', 'pasted'), { recursive: true });

    fs.writeFileSync(path.join(repoDir, '.gitignore'), 'tmp/\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'index.html'),
      '<!doctype html><script src="https://unpkg.com/three@0.170.0/build/three.min.js"></script>',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'bad.js'),
      'import { buildMesh } from "../../Forma/runtime.js";\nexport const p = "F:\\\\Assets\\\\synty.glb";\n',
      'utf8'
    );
    fs.writeFileSync(path.join(repoDir, 'assets', 'models', 'synty_soldier.glb'), Buffer.from('glTF'));
    fs.writeFileSync(path.join(repoDir, 'assets', 'audio', 'bgm.mp3'), Buffer.from('ID3'));
    fs.writeFileSync(path.join(repoDir, '.dsh-vision-toolkit', 'pasted', 'shot.png'), Buffer.from('PNG'));

    execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });

    const report = runComplianceGateScan({ repositoryRoot: repoDir });
    assert.equal(report.passed, false);
    const categories = new Set(report.violations.map((v) => v.category));
    assert.equal(categories.has('commercial-asset-leak'), true);
    assert.equal(categories.has('debug-artifact-leak'), true);
    assert.equal(categories.has('external-cdn'), true);
    assert.equal(categories.has('gpl-forma-contamination'), true);
    assert.equal(categories.has('hardcoded-commercial-path'), true);
    assert.equal(categories.has('gitignore-rule-missing'), true);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('ComplianceGateScanner passes clean repo with CC0 licensed GLB and complete .gitignore', () => {
  const repoDir = createTemporaryGitRepo('ft-qa-clean-');
  try {
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'assets', 'models'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.gitignore'),
      '.trash/\ntmp/\nassets/models/synty/\n*.unitypackage\n',
      'utf8'
    );
    fs.writeFileSync(path.join(repoDir, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src', 'main.js'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'assets', 'models', 'LICENSE-kenney-car-kit.txt'), 'CC0 1.0', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'assets', 'models', 'sedan.glb'), Buffer.from('glTF'));

    execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
    const report = runComplianceGateScan({ repositoryRoot: repoDir });
    assert.equal(report.passed, true);
    assert.equal(report.errorCount, 0);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('scanRuntimeSourceText & auditGitignoreRules handle pure text checks cleanly', () => {
  const clean = scanRuntimeSourceText('src/app.js', 'import { vec3 } from "../vendor/FTCommonTools/core-math/index.js";');
  assert.equal(clean.length, 0);
  const missing = auditGitignoreRules('', true);
  assert.equal(missing[0].category, 'missing-gitignore');
  // 兼容带前导斜杠的 /.trash/ 与 /tmp/ 写法（零 WARN）
  const leadingSlashClean = auditGitignoreRules('/.trash/\n/tmp/\nassets/models/\n', true);
  assert.equal(leadingSlashClean.length, 0);
});

test('QaProbeProtocol normalizes metrics, detects monotonic GPU memory leak, and produces valid browser injection JS', () => {
  const probe = createStandardQaProbe({
    getRenderer: () => ({ info: { render: { calls: 42, triangles: 12345 }, memory: { geometries: 18, textures: 7 } } }),
    getFps: () => 59.84,
    getAssetMode: () => 'procedural-fallback',
    getErrorCount: () => 0,
    getHeldKeyCount: () => 0,
  });
  const metrics = probe.getMetrics();
  assert.equal(metrics.fps, 59.8);
  assert.equal(metrics.drawCalls, 42);
  assert.equal(metrics.triangles, 12345);
  assert.equal(metrics.renderer.info.memory.geometries, 18);
  assert.equal(metrics.renderer.info.memory.textures, 7);
  assert.equal(metrics.assetMode, 'procedural-fallback');

  const normalizedEmpty = normalizeProbeMetrics(null);
  assert.equal(normalizedEmpty.renderer.info.memory.geometries, 0);

  // 稳定显存序列不误报
  const stable = analyzeMemoryGrowthSeries([
    { round: 1, geometries: 20, textures: 5 },
    { round: 2, geometries: 21, textures: 5 },
    { round: 3, geometries: 20, textures: 5 },
    { round: 4, geometries: 20, textures: 5 },
    { round: 5, geometries: 21, textures: 5 },
  ]);
  assert.equal(stable.leaked, false);

  // 连续单调增长显存序列准确告警
  const leaking = analyzeMemoryGrowthSeries([
    { round: 1, geometries: 20, textures: 5 },
    { round: 2, geometries: 25, textures: 5 },
    { round: 3, geometries: 30, textures: 5 },
    { round: 4, geometries: 35, textures: 5 },
    { round: 5, geometries: 40, textures: 5 },
    { round: 6, geometries: 45, textures: 5 },
  ]);
  assert.equal(leaking.leaked, true);
  assert.equal(leaking.geometriesDelta, 25);

  // 校验注入浏览器脚本语法完全合法
  const scriptSource = buildBrowserProbeInjectionScript();
  assert.doesNotThrow(() => new Function(scriptSource));
});

test('WorkspaceTestRunner runs node --check and node --test and aggregates pass/fail cleanly', () => {
  const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-runner-'));
  try {
    fs.mkdirSync(path.join(tempRepo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tempRepo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(tempRepo, 'src', 'math.js'), 'export const add = (a, b) => a + b;\n', 'utf8');
    fs.writeFileSync(
      path.join(tempRepo, 'tests', 'math.test.mjs'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from '../src/math.js'; test('adds', () => assert.equal(add(1, 2), 3));\n",
      'utf8'
    );
    const result = runRepositorySyntaxAndTests({ repositoryRoot: tempRepo });
    assert.equal(result.passed, true);
    assert.equal(result.checkedScriptCount, 2);
    assert.equal(result.testSummary.passed, 1);
  } finally {
    fs.rmSync(tempRepo, { recursive: true, force: true });
  }
});

test('ReleaseBundleAuditor verifies offline assets and flags broken links, CDN, and test leftovers', () => {
  const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-bundle-'));
  try {
    fs.mkdirSync(path.join(bundleDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(bundleDir, 'src', 'app.js'), 'console.log("ok");\n', 'utf8');
    fs.writeFileSync(
      path.join(bundleDir, 'index.html'),
      '<!doctype html><script type="module" src="./src/app.js"></script>',
      'utf8'
    );
    const cleanReport = auditReleaseBundle({ bundleDirectory: bundleDir, targetPlatform: 'tauri' });
    assert.equal(cleanReport.passed, true);
    assert.equal(cleanReport.checkedReferenceCount, 1);

    // 注入断链、外部 CDN 和测试文件残留
    fs.writeFileSync(path.join(bundleDir, 'leak.test.mjs'), 'export {};\n', 'utf8');
    fs.writeFileSync(
      path.join(bundleDir, 'index.html'),
      '<!doctype html><script src="./missing.js"></script><link rel="stylesheet" href="https://cdn.example.com/a.css">',
      'utf8'
    );
    const badReport = auditReleaseBundle({ bundleDirectory: bundleDir, targetPlatform: 'capacitor' });
    assert.equal(badReport.passed, false);
    const cats = new Set(badReport.issues.map((i) => i.category));
    assert.equal(cats.has('test-file-leftover'), true);
    assert.equal(cats.has('broken-offline-reference'), true);
    assert.equal(cats.has('external-cdn-in-bundle'), true);

    const md = formatQaReportMarkdown({
      generatedAt: '2026-12-06T01:10:00Z',
      command: 'bundle',
      passed: false,
      projects: [],
      bundle: badReport,
    });
    assert.ok(md.includes('跨端发行包体检结果'));
  } finally {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
});

test('ReleaseBundleAuditor auto-drills into dist-web when given a cross-platform shell parent directory', () => {
  const shellParentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-shell-parent-'));
  try {
    const distWebDir = path.join(shellParentDir, 'dist-web');
    fs.mkdirSync(path.join(distWebDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(shellParentDir, 'shell-build-report.json'), JSON.stringify({ ok: true }), 'utf8');
    fs.writeFileSync(path.join(distWebDir, 'src', 'main.js'), 'console.log("ok");\n', 'utf8');
    fs.writeFileSync(
      path.join(distWebDir, 'index.html'),
      '<!doctype html><script type="module" src="./src/main.js"></script>',
      'utf8'
    );

    const report = auditReleaseBundle({ bundleDirectory: shellParentDir, targetPlatform: 'tauri' });
    assert.equal(report.passed, true);
    assert.equal(report.autoDrilledDown, true);
    assert.equal(report.requestedDirectory, path.resolve(shellParentDir));
    assert.equal(report.bundleDirectory, path.resolve(distWebDir));
    assert.equal(report.checkedReferenceCount, 1);

    const md = formatQaReportMarkdown({
      generatedAt: '2026-12-06T18:20:00Z',
      command: 'bundle',
      passed: true,
      projects: [],
      bundle: report,
    });
    assert.ok(md.includes('自动下钻'));
    assert.ok(md.includes('dist-web'));
  } finally {
    fs.rmSync(shellParentDir, { recursive: true, force: true });
  }
});

test('ComplianceGateScanner allows pure text docs inside embedded SimpleFileBrain while blocking binary media and nested git, and ReleaseBundleAuditor flags SimpleFileBrain leftovers', () => {
  const repositoryDirectory = createTemporaryGitRepo('ft-qa-embedded-brain-');
  const bundleDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-brain-bundle-'));
  try {
    fs.mkdirSync(path.join(repositoryDirectory, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repositoryDirectory, 'SimpleFileBrain', 'Agent_Inbox'), { recursive: true });
    fs.mkdirSync(path.join(repositoryDirectory, 'SimpleFileBrain', 'GameDesign'), { recursive: true });
    fs.mkdirSync(path.join(repositoryDirectory, 'SimpleFileBrain', 'ArtDirection'), { recursive: true });

    fs.writeFileSync(
      path.join(repositoryDirectory, '.gitignore'),
      '.trash/\ntmp/\nassets/models/synty/\n*.unitypackage\n',
      'utf8'
    );
    fs.writeFileSync(path.join(repositoryDirectory, 'LICENSE'), 'MIT License\n', 'utf8');
    fs.writeFileSync(path.join(repositoryDirectory, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(path.join(repositoryDirectory, 'src', 'main.js'), 'export const ready = true;\n', 'utf8');

    // 1. 内嵌 SimpleFileBrain/ 纯文本记忆文档（即使讨论商业包路径、Forma 或外部链接）应零误报通过
    fs.writeFileSync(
      path.join(repositoryDirectory, 'SimpleFileBrain', 'Agent_Inbox', 'board.md'),
      '# 看板\n禁止提交 F:\\Assets\\synty.glb 与 https://cdn.example.com 或 Forma/runtime.js\n',
      'utf8'
    );
    fs.writeFileSync(path.join(repositoryDirectory, 'SimpleFileBrain', 'GameDesign', 'table.csv'), 'id,name\n1,steel\n', 'utf8');
    fs.writeFileSync(path.join(repositoryDirectory, 'SimpleFileBrain', 'GameDesign', 'meta.json'), '{"ok":true}\n', 'utf8');
    fs.writeFileSync(path.join(repositoryDirectory, 'SimpleFileBrain', 'GameDesign', 'notes.txt'), 'SharedAssets 规则说明\n', 'utf8');

    execFileSync('git', ['add', '-A'], { cwd: repositoryDirectory, stdio: 'ignore' });
    const cleanReport = runComplianceGateScan({ repositoryRoot: repositoryDirectory });
    assert.equal(cleanReport.passed, true);
    assert.equal(cleanReport.errorCount, 0);
    assert.equal(cleanReport.warningCount, 0);

    // 2. 往 SimpleFileBrain/ 误塞 .png / .glb / .mp3 二进制资产（即使仓库根目录有 LICENSE）必须严格拦截
    fs.writeFileSync(path.join(repositoryDirectory, 'SimpleFileBrain', 'ArtDirection', 'leaked.png'), Buffer.from('PNG'));
    fs.writeFileSync(path.join(repositoryDirectory, 'SimpleFileBrain', 'ArtDirection', 'leaked.glb'), Buffer.from('glTF'));
    fs.writeFileSync(path.join(repositoryDirectory, 'SimpleFileBrain', 'ArtDirection', 'leaked.mp3'), Buffer.from('ID3'));
    execFileSync('git', ['add', '-A'], { cwd: repositoryDirectory, stdio: 'ignore' });

    const leakedReport = runComplianceGateScan({ repositoryRoot: repositoryDirectory });
    assert.equal(leakedReport.passed, false);
    const leakedViolations = leakedReport.violations.filter((item) => item.category === 'brain-binary-asset-leak');
    assert.equal(leakedViolations.length, 3);

    // 3. ReleaseBundleAuditor 必须拦截遗漏进 dist-web/ 的 SimpleFileBrain 目录
    fs.mkdirSync(path.join(bundleDirectory, 'SimpleFileBrain', 'Agent_Inbox'), { recursive: true });
    fs.writeFileSync(path.join(bundleDirectory, 'index.html'), '<!doctype html><div>ok</div>', 'utf8');
    fs.writeFileSync(path.join(bundleDirectory, 'SimpleFileBrain', 'Agent_Inbox', 'board.md'), '# leak\n', 'utf8');
    const bundleReport = auditReleaseBundle({ bundleDirectory, targetPlatform: 'web' });
    assert.equal(bundleReport.passed, false);
    assert.equal(bundleReport.issues.some((item) => item.category === 'simplefilebrain-leftover'), true);
  } finally {
    fs.rmSync(repositoryDirectory, { recursive: true, force: true });
    fs.rmSync(bundleDirectory, { recursive: true, force: true });
  }
});

test('ReleaseBundleAuditor blocks release with ERROR if any ft-editor directory (including empty) or *.ft-editor.dev.js leaks into bundle', () => {
  const bundleWithFiles = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-editor-leak-files-'));
  const bundleWithEmptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-editor-leak-empty-'));
  try {
    // 1. 含嵌套 vendor/FTEngine/ft-editor 文件与 *.ft-editor.dev.js 残留
    fs.mkdirSync(path.join(bundleWithFiles, 'vendor', 'FTEngine', 'ft-editor'), { recursive: true });
    fs.mkdirSync(path.join(bundleWithFiles, 'src'), { recursive: true });
    fs.writeFileSync(path.join(bundleWithFiles, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(path.join(bundleWithFiles, 'src', 'main.js'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(bundleWithFiles, 'vendor', 'FTEngine', 'ft-editor', 'FtEditorWorkbench.js'), 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(bundleWithFiles, 'src', 'overlay.ft-editor.dev.js'), 'export {};\n', 'utf8');

    const filesReport = auditReleaseBundle({ bundleDirectory: bundleWithFiles, targetPlatform: 'tauri' });
    assert.equal(filesReport.passed, false);
    assert.equal(filesReport.issues.some((item) => item.severity === 'ERROR' && item.category === 'ft-editor-leftover'), true);
    assert.equal(filesReport.issues.some((item) => item.severity === 'ERROR' && item.category === 'ft-editor-dev-script-leftover'), true);

    // 2. 即便是空的 ft-editor/ 目录残留也必须报 ERROR 阻断发版
    fs.mkdirSync(path.join(bundleWithEmptyDir, 'vendor', 'FTEngine', 'ft-editor'), { recursive: true });
    fs.mkdirSync(path.join(bundleWithEmptyDir, 'content', 'data', 'stories'), { recursive: true });
    fs.writeFileSync(path.join(bundleWithEmptyDir, 'index.html'), '<!doctype html><div>ok</div>', 'utf8');
    fs.writeFileSync(path.join(bundleWithEmptyDir, 'content', 'data', 'stories', 'ch0_zhangyuan_arrival.story.json'), '{"id":"ch0"}\n', 'utf8');

    const emptyDirReport = auditReleaseBundle({ bundleDirectory: bundleWithEmptyDir, targetPlatform: 'web' });
    assert.equal(emptyDirReport.passed, false);
    assert.equal(emptyDirReport.issues.some((item) => item.severity === 'ERROR' && item.category === 'ft-editor-leftover'), true);

    // 3. 剥离 ft-editor/ 后保留运行期 content/data/stories/*.story.json 必须零误报 PASS
    fs.rmSync(path.join(bundleWithEmptyDir, 'vendor'), { recursive: true, force: true });
    const cleanStoryReport = auditReleaseBundle({ bundleDirectory: bundleWithEmptyDir, targetPlatform: 'web' });
    assert.equal(cleanStoryReport.passed, true);
    assert.equal(cleanStoryReport.issues.length, 0);
  } finally {
    fs.rmSync(bundleWithFiles, { recursive: true, force: true });
    fs.rmSync(bundleWithEmptyDir, { recursive: true, force: true });
  }
});

test('ReleaseBundleAuditor allows all 9 runtime declarative JSON dirs while blocking editor-layouts (files/empty dir) and ftInspector/__ftEditor dev references', () => {
  const cleanBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-9dirs-clean-'));
  const badLayoutsBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-layouts-leak-'));
  const badEmptyLayoutBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-layouts-empty-'));
  const badDevRefBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-devref-leak-'));
  try {
    // 1. 含全部 9 类运行期声明式 JSON 的纯净正式包必须 0 报错通过
    const runtimeNineDirs = [
      ['worlds', 'world.manifest.json'],
      ['scenes', 'east_gate.scene.json'],
      ['prefabs', 'crate.prefab.json'],
      ['stories', 'ch0.story.json'],
      ['animations', 'door.anim.json'],
      ['vfx', 'dust.vfx.json'],
      ['weather', 'ash.weather.json'],
      ['daytime', 'cycle.daytime.json'],
      ['audio', 'ambience.audio.json'],
    ];
    fs.mkdirSync(path.join(cleanBundle, 'src'), { recursive: true });
    fs.mkdirSync(path.join(cleanBundle, 'vendor', 'FTEngine'), { recursive: true });
    fs.writeFileSync(path.join(cleanBundle, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(path.join(cleanBundle, 'src', 'main.js'), 'export const runtimeReady = true;\n', 'utf8');
    fs.writeFileSync(path.join(cleanBundle, 'vendor', 'FTEngine', '.ft-engine-sync-lock.json'), '{"engineVersion":"0.0.1.28"}\n', 'utf8');
    for (const [dirName, fileName] of runtimeNineDirs) {
      const targetDir = path.join(cleanBundle, 'content', 'data', dirName);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, fileName), JSON.stringify({ kind: dirName }) + '\n', 'utf8');
    }
    const cleanReport = auditReleaseBundle({ bundleDirectory: cleanBundle, targetPlatform: 'tauri' });
    assert.equal(cleanReport.passed, true);
    assert.equal(cleanReport.issues.length, 0);

    // 2. content/data/editor-layouts/*.layout.json 泄漏必须报 ERROR 阻断
    fs.mkdirSync(path.join(badLayoutsBundle, 'content', 'data', 'editor-layouts'), { recursive: true });
    fs.writeFileSync(path.join(badLayoutsBundle, 'index.html'), '<!doctype html><div>ok</div>', 'utf8');
    fs.writeFileSync(path.join(badLayoutsBundle, 'content', 'data', 'editor-layouts', 'default.layout.json'), '{"dock":1}\n', 'utf8');
    const layoutsReport = auditReleaseBundle({ bundleDirectory: badLayoutsBundle, targetPlatform: 'web' });
    assert.equal(layoutsReport.passed, false);
    assert.equal(layoutsReport.issues.some((item) => item.severity === 'ERROR' && item.category === 'editor-layouts-leftover'), true);

    // 3. 空的 content/data/editor-layouts/ 目录残留也必须报 ERROR 阻断
    fs.mkdirSync(path.join(badEmptyLayoutBundle, 'content', 'data', 'editor-layouts'), { recursive: true });
    fs.writeFileSync(path.join(badEmptyLayoutBundle, 'index.html'), '<!doctype html><div>ok</div>', 'utf8');
    const emptyLayoutReport = auditReleaseBundle({ bundleDirectory: badEmptyLayoutBundle, targetPlatform: 'web' });
    assert.equal(emptyLayoutReport.passed, false);
    assert.equal(emptyLayoutReport.issues.some((item) => item.severity === 'ERROR' && item.category === 'editor-layouts-leftover'), true);

    // 4. 正式包脚本或 HTML 含 ftInspector / __ftEditor 开发态入口引用必须报 ERROR 阻断
    fs.mkdirSync(path.join(badDevRefBundle, 'src'), { recursive: true });
    fs.writeFileSync(path.join(badDevRefBundle, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script><script>window.ftInspector = true;</script>', 'utf8');
    fs.writeFileSync(path.join(badDevRefBundle, 'src', 'main.js'), 'globalThis.__ftEditor?.open();\n', 'utf8');
    const devRefReport = auditReleaseBundle({ bundleDirectory: badDevRefBundle, targetPlatform: 'capacitor' });
    assert.equal(devRefReport.passed, false);
    const devRefIssues = devRefReport.issues.filter((item) => item.severity === 'ERROR' && item.category === 'ft-editor-dev-reference-leftover');
    assert.equal(devRefIssues.length, 2);
  } finally {
    fs.rmSync(cleanBundle, { recursive: true, force: true });
    fs.rmSync(badLayoutsBundle, { recursive: true, force: true });
    fs.rmSync(badEmptyLayoutBundle, { recursive: true, force: true });
    fs.rmSync(badDevRefBundle, { recursive: true, force: true });
  }
});

test('ComplianceGateScanner gpl-forma-contamination enforces word/path boundaries (zero false positive on DeformableHeightField/Format/Performance while blocking real Forma imports)', () => {
  // 正向放行：含 forma 子串的合法英文命名绝不能触发误报
  const safeSources = [
    "import { DeformableHeightField } from './DeformableHeightField.js';",
    "import { PerformanceMonitor } from '../core/PerformanceMonitor.js';",
    "import { FormatHelper, formatDate } from './FormatHelper.js';",
    "import { InformationPanel } from './InformationPanel.js';",
    "const cfg = require('./format.js');",
  ];
  for (const sourceText of safeSources) {
    const findings = scanRuntimeSourceText('src/terrain.js', sourceText);
    assert.equal(
      findings.some((item) => item.category === 'gpl-forma-contamination'),
      false,
      `不应误报合法代码：${sourceText}`
    );
  }

  // 反向严防：真实 GPL Forma 模块/路径/WASM 引入必须 100% 拦截
  const contaminatedSources = [
    'import { buildMesh } from "../../Forma/runtime.js";',
    'const forma = require("forma");',
    'import "../vendor/forma-bridge.mjs";',
    'const m = await import("./FormaRuntime.js");',
    'const wasmPath = "/forma/mesh-kernel.wasm";',
  ];
  for (const badSource of contaminatedSources) {
    const findings = scanRuntimeSourceText('src/bad.js', badSource);
    assert.equal(
      findings.some((item) => item.category === 'gpl-forma-contamination'),
      true,
      `必须拦截真实 Forma 污染：${badSource}`
    );
  }
});

test('ReleaseBundleAuditor blocks dual-track editor/ (files + empty dir), *.editor.dev.mjs, and undeclared Plugins/ while allowing declared Plugins', () => {
  const badEditorBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-new-editor-'));
  const badEmptyEditorBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-empty-editor-'));
  const pluginBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-plugin-bundle-'));
  try {
    // 1. 新版 editor/ 文件与 *.editor.dev.mjs 残留必须报 ERROR
    fs.mkdirSync(path.join(badEditorBundle, 'vendor', 'FTEngine', 'editor'), { recursive: true });
    fs.mkdirSync(path.join(badEditorBundle, 'src'), { recursive: true });
    fs.writeFileSync(path.join(badEditorBundle, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(path.join(badEditorBundle, 'src', 'main.js'), 'export const ok = 1;\n', 'utf8');
    fs.writeFileSync(path.join(badEditorBundle, 'src', 'host.editor.dev.mjs'), 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(badEditorBundle, 'vendor', 'FTEngine', 'editor', 'index.js'), 'export {};\n', 'utf8');

    const editorReport = auditReleaseBundle({ bundleDirectory: badEditorBundle, targetPlatform: 'tauri' });
    assert.equal(editorReport.passed, false);
    assert.equal(editorReport.issues.some((item) => item.severity === 'ERROR' && item.category === 'editor-leftover'), true);
    assert.equal(editorReport.issues.some((item) => item.severity === 'ERROR' && item.category === 'ft-editor-dev-script-leftover'), true);

    // 2. 空的 editor/ 目录残留也必须报 ERROR
    fs.mkdirSync(path.join(badEmptyEditorBundle, 'vendor', 'FTEngine', 'editor'), { recursive: true });
    fs.writeFileSync(path.join(badEmptyEditorBundle, 'index.html'), '<!doctype html><div>ok</div>', 'utf8');
    const emptyEditorReport = auditReleaseBundle({ bundleDirectory: badEmptyEditorBundle, targetPlatform: 'web' });
    assert.equal(emptyEditorReport.passed, false);
    assert.equal(emptyEditorReport.issues.some((item) => item.severity === 'ERROR' && item.category === 'editor-leftover'), true);

    // 3. 未声明 Plugins/rapier3d/ 必须报 ERROR；在 build-manifest.json 或 allowedPlugins 声明后精准放行
    fs.mkdirSync(path.join(pluginBundle, 'vendor', 'FTEngine', 'Plugins', 'rapier3d'), { recursive: true });
    fs.writeFileSync(path.join(pluginBundle, 'index.html'), '<!doctype html><div>ok</div>', 'utf8');
    fs.writeFileSync(path.join(pluginBundle, 'vendor', 'FTEngine', 'Plugins', 'rapier3d', 'index.js'), 'export const rapier = 1;\n', 'utf8');

    const undeclaredPluginReport = auditReleaseBundle({ bundleDirectory: pluginBundle, targetPlatform: 'tauri' });
    assert.equal(undeclaredPluginReport.passed, false);
    assert.equal(undeclaredPluginReport.issues.some((item) => item.severity === 'ERROR' && item.category === 'undeclared-plugin-leftover'), true);

    const allowedPluginReport = auditReleaseBundle({
      bundleDirectory: pluginBundle,
      targetPlatform: 'tauri',
      allowedPlugins: ['rapier3d'],
    });
    assert.equal(allowedPluginReport.passed, true);
    assert.equal(allowedPluginReport.issues.length, 0);

    // 通过 build-manifest.json 声明 enabledPlugins 也自动放行
    fs.writeFileSync(path.join(pluginBundle, 'build-manifest.json'), JSON.stringify({ enabledPlugins: ['rapier3d'] }), 'utf8');
    const manifestAllowedReport = auditReleaseBundle({ bundleDirectory: pluginBundle, targetPlatform: 'tauri' });
    assert.equal(manifestAllowedReport.passed, true);
  } finally {
    fs.rmSync(badEditorBundle, { recursive: true, force: true });
    fs.rmSync(badEmptyEditorBundle, { recursive: true, force: true });
    fs.rmSync(pluginBundle, { recursive: true, force: true });
  }
});

test('HeadlessSmokeRunner --editor-check evaluator asserts 0 normal editor requests, #ftEdCanvas >= 0.80 agent ratio, 1:1 pixel ratio, and __ftEditor.commandBridge', () => {
  assert.equal(isEditorAssetRequestUrl('http://127.0.0.1:4180/vendor/FTEngine/editor/index.js'), true);
  assert.equal(isEditorAssetRequestUrl('http://127.0.0.1:4180/vendor/FTEngine/ft-editor/Workbench.js'), true);
  assert.equal(isEditorAssetRequestUrl('http://127.0.0.1:4180/src/host.ft-editor.dev.js'), true);
  assert.equal(isEditorAssetRequestUrl('http://127.0.0.1:4180/src/main.js'), false);

  // 1. 普通 URL：0 条编辑器请求 PASS，出现任意 editor/ 请求 FAIL
  const normalClean = evaluateEditorDomInspection({
    mode: 'normal',
    editorRequestUrls: ['http://127.0.0.1:4180/src/main.js'],
  });
  assert.equal(normalClean.passed, true);
  assert.equal(normalClean.editorRequestCount, 0);

  const normalLeaked = evaluateEditorDomInspection({
    mode: 'normal',
    editorRequestUrls: ['http://127.0.0.1:4180/vendor/FTEngine/editor/index.js'],
  });
  assert.equal(normalLeaked.passed, false);
  assert.equal(normalLeaked.editorRequestCount, 1);

  // 2. ?ftEditor=1&layout=agent 达标（占比 84.38% >= 80%，DPR 2x 严格 1:1，commandBridge 存活）
  const agentPass = evaluateEditorDomInspection({
    mode: 'editor-agent',
    viewportWidth: 1280,
    viewportHeight: 800,
    canvas: { found: true, rectWidth: 1200, rectHeight: 720, bufferWidth: 2400, bufferHeight: 1440 },
    editorBridge: { hasFtEditor: true, hasCommandBridge: true, commandBridgeMethods: ['selectEntity', 'setCamera'] },
    editorRequestUrls: ['http://127.0.0.1:4180/vendor/FTEngine/editor/index.js'],
  });
  assert.equal(agentPass.passed, true);
  assert.ok(agentPass.areaRatio >= 0.8);
  assert.equal(agentPass.aspectRatioError, 0);

  // 3. 复现 SP-28 / BUG-V26-02：Agent 模式占比不足 0.80、画布拉伸误差 > 0.02、缺少 commandBridge 全部阻断
  const agentFail = evaluateEditorDomInspection({
    mode: 'editor-agent',
    viewportWidth: 1280,
    viewportHeight: 800,
    canvas: { found: true, rectWidth: 900, rectHeight: 600, bufferWidth: 900, bufferHeight: 700 },
    editorBridge: { hasFtEditor: true, hasCommandBridge: false, commandBridgeMethods: [] },
  });
  assert.equal(agentFail.passed, false);
  assert.equal(agentFail.failures.length, 3);
});

test('QaProbeProtocol prefers window.__ftProfiler.getSnapshot() 6-group frozen contract, feeds analyzeMemoryGrowthSeries, and smoothly falls back when absent', () => {
  const sampleProfilerSnapshot = {
    schemaVersion: '2.0.0',
    backend: 'webgl2',
    qualityPreset: 'high',
    drsScale: 0.875,
    fps: 58.6,
    frameTimeMs: { avg: 17.06, p95: 19.4 },
    drawCalls: 94,
    triangles: 48200,
    memory: { jsHeapMb: 42.5 },
    gpuMemory: { geometries: 31, textures: 14, textureSlotsUsed: 14 },
    soakDelta: { geometries: 0, textures: 0 },
    viewport: { width: 1280, height: 800, canvasAreaRatio: 1 },
    streaming: { pendingJobs: 1, mainThreadUploadMs: 1.2 },
    ai: { activeAgents: 40, flowFieldWorkerMs: 0.8 },
    domains: { renderMs: 9.2, physicsMs: 2.1, aiMs: 1.4, audioMs: 0.3 },
    contextLostCount: 0,
    contextRestoredCount: 0,
    errorCount: 0,
  };

  // 1. normalizeFtProfilerSnapshot 与 normalizeProbeMetrics 完整保留全部 6 组冻结字段并映射标准指标
  const extracted = normalizeFtProfilerSnapshot(sampleProfilerSnapshot);
  assert.equal(extracted.schemaVersion, '2.0.0');
  assert.equal(extracted.backend, 'webgl2');
  assert.equal(extracted.qualityPreset, 'high');
  assert.equal(extracted.drsScale, 0.875);
  assert.deepEqual(extracted.gpuMemory, { geometries: 31, textures: 14, textureSlotsUsed: 14 });
  assert.deepEqual(extracted.domains, { renderMs: 9.2, physicsMs: 2.1, aiMs: 1.4, audioMs: 0.3 });

  const normalized = normalizeProbeMetrics(sampleProfilerSnapshot);
  assert.equal(normalized.adapterSource, 'ft-profiler');
  assert.equal(normalized.fps, 58.6);
  assert.equal(normalized.drawCalls, 94);
  assert.equal(normalized.triangles, 48200);
  assert.equal(normalized.renderer.info.memory.geometries, 31);
  assert.equal(normalized.renderer.info.memory.textures, 14);
  assert.equal(normalized.profiler.qualityPreset, 'high');
  assert.equal(normalized.profiler.contextLostCount, 0);

  // 2. analyzeMemoryGrowthSeries 直接无缝消费 __ftProfiler 快照序列
  const profilerSoakStable = analyzeMemoryGrowthSeries([
    { gpuMemory: { geometries: 31, textures: 14 } },
    { gpuMemory: { geometries: 31, textures: 14 } },
    { gpuMemory: { geometries: 31, textures: 14 } },
    { gpuMemory: { geometries: 31, textures: 14 } },
  ]);
  assert.equal(profilerSoakStable.leaked, false);
  assert.equal(profilerSoakStable.geometriesDelta, 0);

  const profilerSoakLeak = analyzeMemoryGrowthSeries([
    { gpuMemory: { geometries: 30, textures: 14 } },
    { gpuMemory: { geometries: 35, textures: 14 } },
    { gpuMemory: { geometries: 40, textures: 14 } },
    { gpuMemory: { geometries: 45, textures: 14 } },
    { gpuMemory: { geometries: 50, textures: 14 } },
  ]);
  assert.equal(profilerSoakLeak.leaked, true);
  assert.equal(profilerSoakLeak.geometriesDelta, 20);

  // 3. 在沙盒模拟浏览器环境中验证注入脚本优先读取 __ftProfiler，缺失时平滑降级 legacy/__FEITU_DEBUG__
  const runInjectionWithWindow = (mockWin) => {
    const mockDoc = { addEventListener() {} };
    const fn = new Function('window', 'document', buildBrowserProbeInjectionScript());
    fn(mockWin, mockDoc);
    return mockWin.__FT_QA_PROBE__.getMetrics();
  };

  const withProfilerWin = {
    addEventListener() {},
    requestAnimationFrame() {},
    __ftProfiler: { getSnapshot: () => sampleProfilerSnapshot },
    __FEITU_DEBUG__: { fps: 12, drawCalls: 999 },
  };
  const mProfiler = runInjectionWithWindow(withProfilerWin);
  assert.equal(mProfiler.adapterSource, 'ft-profiler');
  assert.equal(mProfiler.fps, 58.6);
  assert.equal(mProfiler.drawCalls, 94);
  assert.equal(mProfiler.renderer.info.memory.geometries, 31);
  assert.equal(mProfiler.profiler.backend, 'webgl2');

  const withoutProfilerWin = {
    addEventListener() {},
    requestAnimationFrame() {},
    __FEITU_DEBUG__: { fps: 47, drawCalls: 66, triangles: 8800 },
  };
  const mFallback = runInjectionWithWindow(withoutProfilerWin);
  assert.equal(mFallback.adapterSource, 'legacy:__FEITU_DEBUG__+webgl-hook');
  assert.equal(mFallback.fps, 47);
  assert.equal(mFallback.drawCalls, 66);
  assert.equal(mFallback.profiler, null);
});

test('HeadlessSmokeRunner fallback static server serves .wgsl and .ktx2 with accurate MIME types', async () => {
  assert.equal(FALLBACK_MIME_TYPES['.wgsl'], 'text/plain; charset=utf-8');
  assert.equal(FALLBACK_MIME_TYPES['.ktx2'], 'image/ktx2');

  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-mime-'));
  const server = await startFallbackStaticServer(siteDir, false);
  try {
    fs.writeFileSync(path.join(siteDir, 'shader.wgsl'), '@vertex fn vs() {}\n', 'utf8');
    fs.writeFileSync(path.join(siteDir, 'tex.ktx2'), Buffer.from([0xab, 0x4b, 0x54, 0x58]));

    const wgslRes = await fetch(new URL('shader.wgsl', server.url));
    assert.equal(wgslRes.status, 200);
    assert.equal(wgslRes.headers.get('content-type'), 'text/plain; charset=utf-8');

    const ktx2Res = await fetch(new URL('tex.ktx2', server.url));
    assert.equal(ktx2Res.status, 200);
    assert.equal(ktx2Res.headers.get('content-type'), 'image/ktx2');
  } finally {
    await server.close();
    fs.rmSync(siteDir, { recursive: true, force: true });
  }
});

test('ReleaseBundleAuditor audits offline Worker URL existence and blocks bare specifiers (e.g. three) inside Module Worker scripts', () => {
  const cleanWorkerBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-worker-ok-'));
  const badWorkerBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-worker-bad-'));
  try {
    // 1. 正常离线 Worker 包：目标 worker 存在且仅使用相对 ESM 导入 -> PASS
    fs.mkdirSync(path.join(cleanWorkerBundle, 'src', 'workers'), { recursive: true });
    fs.writeFileSync(path.join(cleanWorkerBundle, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(
      path.join(cleanWorkerBundle, 'src', 'main.js'),
      "const w = new Worker(new URL('./workers/flow.worker.js', import.meta.url), { type: 'module' });\nexport { w };\n",
      'utf8'
    );
    fs.writeFileSync(path.join(cleanWorkerBundle, 'src', 'workers', 'math.js'), 'export const add = (a, b) => a + b;\n', 'utf8');
    fs.writeFileSync(
      path.join(cleanWorkerBundle, 'src', 'workers', 'flow.worker.js'),
      "import { add } from './math.js';\nself.onmessage = (e) => self.postMessage(add(e.data, 1));\n",
      'utf8'
    );

    const refCheckOk = auditJsOfflineWorkerReferences(
      cleanWorkerBundle,
      'src/main.js',
      fs.readFileSync(path.join(cleanWorkerBundle, 'src', 'main.js'), 'utf8')
    );
    assert.equal(refCheckOk.checkedWorkerReferences, 1);
    assert.equal(refCheckOk.missingWorkerReferences.length, 0);
    assert.deepEqual(
      auditWorkerScriptBareSpecifiers('src/workers/flow.worker.js', "import { add } from './math.js';"),
      []
    );

    const okReport = auditReleaseBundle({ bundleDirectory: cleanWorkerBundle, targetPlatform: 'tauri' });
    assert.equal(okReport.passed, true);
    assert.equal(okReport.issues.length, 0);

    // 2. 故障离线 Worker 包：缺失 worker.mjs（404） + 另一个 worker 脚本含 bare specifier 'three' -> 双双 ERROR 阻断
    fs.mkdirSync(path.join(badWorkerBundle, 'src', 'workers'), { recursive: true });
    fs.writeFileSync(path.join(badWorkerBundle, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(
      path.join(badWorkerBundle, 'src', 'main.js'),
      [
        "const missingUrl = new URL('./workers/missing.worker.mjs', import.meta.url);",
        "const badWorker = new Worker(new URL('./workers/bad-job.js', import.meta.url), { type: 'module' });",
        'export { missingUrl, badWorker };',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(badWorkerBundle, 'src', 'workers', 'bad-job.js'),
      "import * as THREE from 'three';\n// import 'commented-out-should-ignore';\nself.onmessage = () => THREE.Vector3;\n",
      'utf8'
    );

    const badReport = auditReleaseBundle({ bundleDirectory: badWorkerBundle, targetPlatform: 'tauri' });
    assert.equal(badReport.passed, false);
    assert.equal(
      badReport.issues.some((item) => item.severity === 'ERROR' && item.category === 'broken-offline-worker-reference'),
      true
    );
    const bareIssues = badReport.issues.filter(
      (item) => item.severity === 'ERROR' && item.category === 'worker-bare-specifier-forbidden'
    );
    assert.equal(bareIssues.length, 1);
    assert.match(bareIssues[0].detail, /three/);
  } finally {
    fs.rmSync(cleanWorkerBundle, { recursive: true, force: true });
    fs.rmSync(badWorkerBundle, { recursive: true, force: true });
  }
});

test('ComplianceGateScanner blocks commercial .ktx2 leaks and runtime refs/PowerXXX references without false positives on manifests or comments', () => {
  const repoDir = createTemporaryGitRepo('ft-qa-ktx2-power-');
  try {
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'assets', 'textures'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.gitignore'), '.trash/\ntmp/\nassets/models/synty/\n*.unitypackage\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'index.html'), '<!doctype html><script type="module" src="./src/ok.js"></script>', 'utf8');

    // 正向安全：纯文本清单 .json/.md 与含 PowerGrass 字样的普通设计注释/合规类名必须 0 误报
    fs.writeFileSync(path.join(repoDir, 'assets', 'textures', 'ktx2-manifest.json'), '{"textures":[]}\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'src', 'ok.js'),
      '// 借鉴 PowerGrass 草浪与 PowerPost SimpleBloom 思路（仅离线参考，零外部依赖）\nexport class PowerWaterAdapter { static ready = true; }\n',
      'utf8'
    );
    execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
    const cleanReport = runComplianceGateScan({ repositoryRoot: repoDir });
    assert.equal(cleanReport.passed, true);
    assert.equal(cleanReport.errorCount, 0);

    // 反向拦截：商业 .ktx2 二进制与运行期 refs/PowerXXX / PowerPBS 硬路径引用必须报 ERROR
    fs.writeFileSync(path.join(repoDir, 'assets', 'textures', 'ocean_64f.ktx2'), Buffer.from([0xab, 0x4b, 0x54, 0x58]));
    fs.writeFileSync(
      path.join(repoDir, 'src', 'bad-ref.js'),
      'import { lit } from "../../refs/PowerXXX/PowerPBS/lit.js";\nexport const x = lit;\n',
      'utf8'
    );
    execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
    const badReport = runComplianceGateScan({ repositoryRoot: repoDir });
    assert.equal(badReport.passed, false);
    const cats = new Set(badReport.violations.map((v) => v.category));
    assert.equal(cats.has('commercial-asset-leak'), true);
    assert.equal(cats.has('refs-powerxxx-contamination'), true);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('QaProbeProtocol supports per-pass passTextureUnits (max <= 16 assertion), postProcess, and sdfText zero-GC extension fields', () => {
  assert.equal(MAX_PASS_TEXTURE_UNITS, 16);

  const okBudget = assertPassTextureUnitsBudget({ forward: 15, water: 8, box: 6, post: 5 });
  assert.equal(okBudget.passed, true);
  assert.equal(okBudget.maxUsedUnits, 15);
  assert.equal(okBudget.exceededPasses.length, 0);

  const badBudget = assertPassTextureUnitsBudget({ forward: 17, water: 8, box: 6, post: 18 });
  assert.equal(badBudget.passed, false);
  assert.equal(badBudget.maxUsedUnits, 18);
  assert.equal(badBudget.exceededPasses.length, 2);

  const snapshot = {
    schemaVersion: '2.1.0',
    backend: 'webgl2',
    qualityPreset: 'high',
    drsScale: 0.75,
    fps: 60,
    drawCalls: 88,
    triangles: 42000,
    gpuMemory: { geometries: 22, textures: 15 },
    passTextureUnits: { forward: 15, water: 6, box: 4, post: 5 },
    postProcess: { rtRebuildCount: 0, drsUvClampActive: true, bloomLevels: 4, gtaoActive: true },
    sdfText: { atlasBytes: 262144, activeGlyphCount: 96, lruEvictions: 0, drawCalls: 1 },
  };
  const normalized = normalizeProbeMetrics(snapshot);
  assert.deepEqual(normalized.profiler.passTextureUnits, { forward: 15, water: 6, box: 4, post: 5 });
  assert.equal(normalized.profiler.postProcess.rtRebuildCount, 0);
  assert.equal(normalized.profiler.postProcess.drsUvClampActive, true);
  assert.equal(normalized.profiler.postProcess.bloomLevels, 4);
  assert.equal(normalized.profiler.postProcess.gtaoActive, true);
  assert.equal(normalized.profiler.sdfText.atlasBytes, 262144);
  assert.equal(normalized.profiler.sdfText.drawCalls, 1);

  // 浏览器注入脚本透传 passTextureUnits / postProcess / sdfText
  const mockWin = {
    addEventListener() {},
    requestAnimationFrame() {},
    __ftProfiler: { getSnapshot: () => snapshot },
  };
  const fn = new Function('window', 'document', buildBrowserProbeInjectionScript());
  fn(mockWin, { addEventListener() {} });
  const browserMetrics = mockWin.__FT_QA_PROBE__.getMetrics();
  assert.deepEqual(browserMetrics.profiler.passTextureUnits, { forward: 15, water: 6, box: 4, post: 5 });
  assert.equal(browserMetrics.profiler.sdfText.activeGlyphCount, 96);
});

test('ReleaseBundleAuditor audits standalone .wgsl relative URLs and blocks missing offline WGSL shaders (404 prevention)', () => {
  const cleanWgslBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-wgsl-ok-'));
  const brokenWgslBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-wgsl-bad-'));
  try {
    // 1. 正常离线包：独立 .wgsl 文件存在 -> PASS
    fs.mkdirSync(path.join(cleanWgslBundle, 'src', 'shaders'), { recursive: true });
    fs.writeFileSync(path.join(cleanWgslBundle, 'index.html'), '<!doctype html><script type="module" src="./src/sspr.js"></script>', 'utf8');
    fs.writeFileSync(
      path.join(cleanWgslBundle, 'src', 'sspr.js'),
      "const wgslUrl = new URL('./shaders/sspr.wgsl', import.meta.url);\nexport { wgslUrl };\n",
      'utf8'
    );
    fs.writeFileSync(path.join(cleanWgslBundle, 'src', 'shaders', 'sspr.wgsl'), '@compute fn main() {}\n', 'utf8');

    const okRef = auditJsOfflineWgslReferences(
      cleanWgslBundle,
      'src/sspr.js',
      fs.readFileSync(path.join(cleanWgslBundle, 'src', 'sspr.js'), 'utf8')
    );
    assert.equal(okRef.checkedWgslReferences, 1);
    assert.equal(okRef.missingWgslReferences.length, 0);
    const okReport = auditReleaseBundle({ bundleDirectory: cleanWgslBundle, targetPlatform: 'tauri' });
    assert.equal(okReport.passed, true);

    // 2. 缺失 .wgsl -> ERROR broken-offline-wgsl-reference 阻断发版
    fs.mkdirSync(path.join(brokenWgslBundle, 'src'), { recursive: true });
    fs.writeFileSync(path.join(brokenWgslBundle, 'index.html'), '<!doctype html><script type="module" src="./src/sdf.js"></script>', 'utf8');
    fs.writeFileSync(
      path.join(brokenWgslBundle, 'src', 'sdf.js'),
      "export async function load() { return fetch('./shaders/missing-sdf.wgsl'); }\n",
      'utf8'
    );
    const badReport = auditReleaseBundle({ bundleDirectory: brokenWgslBundle, targetPlatform: 'web' });
    assert.equal(badReport.passed, false);
    assert.equal(
      badReport.issues.some((item) => item.severity === 'ERROR' && item.category === 'broken-offline-wgsl-reference'),
      true
    );
  } finally {
    fs.rmSync(cleanWgslBundle, { recursive: true, force: true });
    fs.rmSync(brokenWgslBundle, { recursive: true, force: true });
  }
});

test('ReleaseBundleAuditor & ComplianceGateScanner enforce AI Debug Gizmos 0 KB stripping while allowing L1 core/AiDebugSnapshotContract.js', () => {
  const cleanBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-aigizmo-ok-'));
  const leakedBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-aigizmo-bad-'));
  try {
    // 1. 合法包：包含 L1 core/AiDebugSnapshotContract.js 必须 100% 放行
    fs.mkdirSync(path.join(cleanBundle, 'vendor', 'FTEngine', 'core'), { recursive: true });
    fs.mkdirSync(path.join(cleanBundle, 'src'), { recursive: true });
    fs.writeFileSync(path.join(cleanBundle, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(
      path.join(cleanBundle, 'vendor', 'FTEngine', 'core', 'AiDebugSnapshotContract.js'),
      'export const AI_DEBUG_SNAPSHOT_VERSION = 1;\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(cleanBundle, 'src', 'main.js'),
      "import { AI_DEBUG_SNAPSHOT_VERSION } from '../vendor/FTEngine/core/AiDebugSnapshotContract.js';\nexport { AI_DEBUG_SNAPSHOT_VERSION };\n",
      'utf8'
    );
    const okBundleReport = auditReleaseBundle({ bundleDirectory: cleanBundle, targetPlatform: 'web' });
    assert.equal(okBundleReport.passed, true, JSON.stringify(okBundleReport.issues));
    assert.equal(
      scanRuntimeSourceText('src/main.js', fs.readFileSync(path.join(cleanBundle, 'src', 'main.js'), 'utf8')).length,
      0
    );

    // 2. 泄漏包：含 AiDebugGizmosOverlay.js、_debug_ai/ 目录与源码违规 import 全部阻断
    fs.mkdirSync(path.join(leakedBundle, 'src', '_debug_ai'), { recursive: true });
    fs.writeFileSync(path.join(leakedBundle, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(path.join(leakedBundle, 'src', 'AiDebugGizmosOverlay.js'), 'export class AiDebugGizmosOverlay {}\n', 'utf8');
    fs.writeFileSync(path.join(leakedBundle, 'src', '_debug_ai', 'cone.js'), 'export const cone = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(leakedBundle, 'src', 'main.js'),
      "import { AiDebugGizmosOverlay } from './AiDebugGizmosOverlay.js';\nconsole.log(AiDebugGizmosOverlay);\n",
      'utf8'
    );
    const badBundleReport = auditReleaseBundle({ bundleDirectory: leakedBundle, targetPlatform: 'web' });
    assert.equal(badBundleReport.passed, false);
    assert.equal(
      badBundleReport.issues.some((i) => i.category === 'ai-debug-gizmos-leftover'),
      true
    );
    assert.equal(
      badBundleReport.issues.some((i) => i.category === 'ai-debug-gizmos-reference-leftover'),
      true
    );

    const runtimeViolations = scanRuntimeSourceText(
      'src/main.js',
      "import { AiDebugGizmosOverlay } from '../vendor/FTEngine/editor/AiDebugGizmosOverlay.js';\n"
    );
    assert.equal(runtimeViolations.some((v) => v.category === 'ai-debug-gizmos-runtime-leak'), true);
  } finally {
    fs.rmSync(cleanBundle, { recursive: true, force: true });
    fs.rmSync(leakedBundle, { recursive: true, force: true });
  }
});

test('ComplianceGateScanner scanLegacyShimImports passes on clean 13-Domain imports and flags legacy shim paths', () => {
  assert.ok(FT_ENGINE_LEGACY_SHIM_DIRECTORIES.length >= 19);
  const cleanProject = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-shims-ok-'));
  const legacyProject = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-shims-bad-'));
  try {
    // 1. 正向：纯新 13-Domain 路径（含 rendering/box-render、animation/character-camera-rig 等同名子域）必须 0 误报 PASS
    fs.mkdirSync(path.join(cleanProject, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(cleanProject, 'src', 'game.js'),
      [
        "import { BoxScanVolume } from '../vendor/FTEngine/rendering/box-render/BoxScanVolume.js';",
        "import { ThirdPersonFollowCamera } from '../vendor/FTEngine/animation/character-camera-rig/ThirdPersonFollowCamera.js';",
        "import { FtPbrShaderCore } from '../vendor/FTEngine/rendering/pbr/FtPbrShaderCore.js';",
        '// 注释中提到 FTEngine/ft-pbr/ 不应误报',
        'export { BoxScanVolume, ThirdPersonFollowCamera, FtPbrShaderCore };',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(cleanProject, 'ft-engine.sync.json'),
      JSON.stringify({ modules: ['core', 'rendering/box-render', 'rendering/pbr', 'ai'] }),
      'utf8'
    );
    const cleanReport = scanLegacyShimImports(cleanProject);
    assert.equal(cleanReport.passed, true);
    assert.equal(cleanReport.totalReferences, 0);

    // 2. 负向：检出 src/ 旧薄壳 import 与 ft-engine.sync.json 旧 1 段模块名
    fs.mkdirSync(path.join(legacyProject, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(legacyProject, 'src', 'legacy.js'),
      [
        "import { x } from '../vendor/FTEngine/ft-pbr/FtPbrShaderCore.js';",
        "import { y } from '../vendor/FTEngine/box-render/BoxScanVolume.js';",
        "import { z } from '../vendor/FTEngine/ai-kit/index.js';",
        'export { x, y, z };',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(legacyProject, 'ft-engine.sync.json'),
      JSON.stringify({ modules: ['ft-pbr', 'core', 'terrain-system'] }),
      'utf8'
    );
    const badReport = scanLegacyShimImports(legacyProject);
    assert.equal(badReport.passed, false);
    assert.equal(badReport.totalReferences, 5);
    assert.deepEqual(badReport.matchedShimNames, ['ai-kit', 'box-render', 'ft-pbr', 'terrain-system']);
  } finally {
    fs.rmSync(cleanProject, { recursive: true, force: true });
    fs.rmSync(legacyProject, { recursive: true, force: true });
  }
});

test('ReleaseBundleAuditor & ComplianceGateScanner block static-dev-server leak in dist-web and browser src/ while allowing tools/', () => {
  const leakedBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-devserver-bundle-'));
  try {
    fs.mkdirSync(path.join(leakedBundle, 'src'), { recursive: true });
    fs.mkdirSync(path.join(leakedBundle, 'vendor', 'FTCommonTools', 'static-dev-server'), { recursive: true });
    fs.writeFileSync(path.join(leakedBundle, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(
      path.join(leakedBundle, 'src', 'main.js'),
      "import { startStaticDevServer } from '../vendor/FTCommonTools/static-dev-server/StaticDevServer.js';\nconsole.log(startStaticDevServer);\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(leakedBundle, 'vendor', 'FTCommonTools', 'static-dev-server', 'StaticDevServer.js'),
      'export const x = 1;\n',
      'utf8'
    );

    const audit = auditReleaseBundle({ bundleDirectory: leakedBundle, targetPlatform: 'web' });
    assert.equal(audit.passed, false);
    assert.equal(audit.issues.some((item) => item.category === 'static-dev-server-leftover'), true);
    assert.equal(audit.issues.some((item) => item.category === 'static-dev-server-reference-leftover'), true);

    // 浏览器运行期 src/ 静态导入 static-dev-server 必须阻断
    const srcLeak = scanRuntimeSourceText(
      'src/bootstrap.js',
      "import { createEditorSaveHandler } from '../vendor/FTCommonTools/static-dev-server/EditorSaveEndpoint.js';\n"
    );
    assert.equal(srcLeak.some((v) => v.category === 'static-dev-server-runtime-leak'), true);

    // tools/dev-server.mjs 不在运行期扫描范围（放行开发工具），且 static-dev-server 内部自身文件不误报
    assert.equal(isRuntimeCodeFile('tools/dev-server.mjs'), false);
    const selfScan = scanRuntimeSourceText(
      'vendor/FTCommonTools/static-dev-server/StaticDevServer.js',
      "import { createEditorSaveHandler } from './EditorSaveEndpoint.js';\n"
    );
    assert.equal(selfScan.length, 0);
  } finally {
    fs.rmSync(leakedBundle, { recursive: true, force: true });
  }
});

test('ComplianceGateScanner & ReleaseBundleAuditor block runtime src/ imports of editor/viewport/* and editor/workbench/* while allowing *.editor.dev.js and core/AiDebugSnapshotContract.js (R1-DEF-09)', () => {
  const bundleWithDeadEditorRef = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-editor-viewport-ref-'));
  try {
    // 1. 负向：非开发加载器 src/main.js 直接导入 editor/viewport/* 与 editor/workbench/* 必须被 ComplianceGateScanner 拦截
    const viewportLeak = scanRuntimeSourceText(
      'src/main.js',
      "import { createViewportMath } from '../vendor/FTEngine/editor/viewport/ViewportMathAndPicking.js';\nconsole.log(createViewportMath);\n"
    );
    assert.equal(viewportLeak.some((v) => v.category === 'editor-runtime-leak'), true);

    const workbenchLeak = scanRuntimeSourceText(
      'src/ui/Hud.js',
      "const mod = await import('../vendor/FTEngine/editor/workbench/FtEditorWorkbenchPanelsRenderer.js');\nconsole.log(mod);\n"
    );
    assert.equal(workbenchLeak.some((v) => v.category === 'editor-runtime-leak'), true);

    // 2. 正向：合法 *.editor.dev.js、*.ft-editor.dev.js 与 L1 core/AiDebugSnapshotContract.js 必须放行
    const allowedDevLoader1 = scanRuntimeSourceText(
      'src/dev/FtEditorBoot.editor.dev.js',
      "import { mount } from '../../vendor/FTEngine/editor/viewport/ViewportMathAndPicking.js';\nexport { mount };\n"
    );
    assert.equal(allowedDevLoader1.length, 0);

    const allowedDevLoader2 = scanRuntimeSourceText(
      'src/editor/FeiTuEditorHost.ft-editor.dev.js',
      "import { mount } from '../../vendor/FTEngine/editor/FtEditorWorkbench.js';\nexport { mount };\n"
    );
    assert.equal(allowedDevLoader2.length, 0);

    const allowedContract = scanRuntimeSourceText(
      'vendor/FTEngine/core/AiDebugSnapshotContract.js',
      'export const AI_DEBUG_SCHEMA = 1;\n'
    );
    assert.equal(allowedContract.length, 0);

    // 3. 负向：已剥离 editor/ 的 dist-web 中若残留 src/main.js -> editor/viewport/* 引用，ReleaseBundleAuditor 必须报 ERROR 阻断发版
    fs.mkdirSync(path.join(bundleWithDeadEditorRef, 'src'), { recursive: true });
    fs.writeFileSync(path.join(bundleWithDeadEditorRef, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(
      path.join(bundleWithDeadEditorRef, 'src', 'main.js'),
      "import { pick } from '../vendor/FTEngine/editor/viewport/ViewportMathAndPicking.js';\nconsole.log(pick);\n",
      'utf8'
    );

    const audit = auditReleaseBundle({ bundleDirectory: bundleWithDeadEditorRef, targetPlatform: 'web' });
    assert.equal(audit.passed, false);
    assert.equal(audit.issues.some((item) => item.severity === 'ERROR' && item.category === 'ft-editor-dev-reference-leftover'), true);
  } finally {
    fs.rmSync(bundleWithDeadEditorRef, { recursive: true, force: true });
  }
});

test('ReleaseBundleAuditor & ComplianceGateScanner allow sanctioned *.editor.dev.js and *.ft-editor.dev.js dynamic loader specifiers while blocking direct editor/* imports (R2-DEF-08)', () => {
  const cleanDevLoaderBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-r2def08-clean-'));
  const bypassBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-r2def08-bypass-'));
  try {
    // 1. 正向：dist-web 中 src/main.js 按需动态引用 GW FeiTuEditorHost.ft-editor.dev.js 与 RPG FtEditorWorkbenchLoader.editor.dev.js 绝不误拦
    fs.mkdirSync(path.join(cleanDevLoaderBundle, 'src'), { recursive: true });
    fs.writeFileSync(path.join(cleanDevLoaderBundle, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(
      path.join(cleanDevLoaderBundle, 'src', 'main.js'),
      [
        "async function loadDev(isLocal) {",
        "  if (!isLocal) return null;",
        "  const modA = await import('./editor/FeiTuEditorHost.ft-editor.dev.js').catch(() => null);",
        "  const modB = await import('./editor/FtEditorWorkbenchLoader.editor.dev.js').catch(() => null);",
        "  return { modA, modB };",
        "}",
        "export { loadDev };",
      ].join('\n'),
      'utf8'
    );
    const cleanAudit = auditReleaseBundle({ bundleDirectory: cleanDevLoaderBundle, targetPlatform: 'web' });
    assert.equal(cleanAudit.passed, true, `合法 *.ft-editor.dev.js / *.editor.dev.js 动态加载器不得被误拦：${JSON.stringify(cleanAudit.issues)}`);

    // ComplianceGateScanner 对上述动态 import('...*.ft-editor.dev.js') 亦放行，但静态 import 仍阻断（防止发行包 404）
    const dynamicDevScan = scanRuntimeSourceText(
      'src/main.js',
      "if (isLocal) { import('./editor/FeiTuEditorHost.ft-editor.dev.js').catch(() => null); }\n"
    );
    assert.equal(dynamicDevScan.length, 0);

    const staticDevImportScan = scanRuntimeSourceText(
      'src/main.js',
      "import { boot } from './editor/FeiTuEditorHost.ft-editor.dev.js';\nconsole.log(boot);\n"
    );
    assert.equal(staticDevImportScan.some((v) => v.category === 'editor-runtime-leak'), true);

    // 2. 负向防绕过：同一文件前有合法 *.ft-editor.dev.js，后夹带普通 vendor/FTEngine/editor/viewport/* 引用仍必须被阻断
    fs.mkdirSync(path.join(bypassBundle, 'src'), { recursive: true });
    fs.writeFileSync(path.join(bypassBundle, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(
      path.join(bypassBundle, 'src', 'main.js'),
      [
        "const okLoader = './editor/FeiTuEditorHost.ft-editor.dev.js';",
        "import { pick } from '../vendor/FTEngine/editor/viewport/ViewportMathAndPicking.js';",
        "console.log(okLoader, pick);",
      ].join('\n'),
      'utf8'
    );
    const bypassAudit = auditReleaseBundle({ bundleDirectory: bypassBundle, targetPlatform: 'web' });
    assert.equal(bypassAudit.passed, false);
    assert.equal(bypassAudit.issues.some((item) => item.severity === 'ERROR' && item.category === 'ft-editor-dev-reference-leftover'), true);
  } finally {
    fs.rmSync(cleanDevLoaderBundle, { recursive: true, force: true });
    fs.rmSync(bypassBundle, { recursive: true, force: true });
  }
});

test('ReleaseBundleAuditor audits two-line variable Worker URLs (WorkerJobPoolWorker.js / *Worker.js), blocks bare specifiers & 404s, and allows clean relative Workers', () => {
  const cleanBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-worker-var-clean-'));
  const badBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-worker-var-bad-'));
  try {
    // 1. 正向：两行变量写法 new URL('./WorkerJobPoolWorker.js', import.meta.url) + 纯相对依赖 + 非 JS 数据 URL -> 全绿放行
    fs.mkdirSync(path.join(cleanBundle, 'vendor', 'FTEngine', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cleanBundle, 'index.html'), '<!doctype html><script type="module" src="./vendor/FTEngine/core/WorkerJobSystem.js"></script>', 'utf8');
    fs.writeFileSync(
      path.join(cleanBundle, 'vendor', 'FTEngine', 'core', 'WorkerJobSystem.js'),
      [
        "// 注释示例不应触发 404：new URL('./NonExistentCommentWorker.js', import.meta.url)",
        "const scriptUrl = new URL('./WorkerJobPoolWorker.js', import.meta.url);",
        "const metaUrl = new URL('./manifest.json', import.meta.url);",
        "export const spawn = () => new Worker(scriptUrl, { type: 'module' });",
        'export { metaUrl };',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(cleanBundle, 'vendor', 'FTEngine', 'core', 'WorkerKernelMath.js'),
      'export const square = (x) => x * x;\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(cleanBundle, 'vendor', 'FTEngine', 'core', 'WorkerJobPoolWorker.js'),
      "import { square } from './WorkerKernelMath.js';\nself.onmessage = (e) => self.postMessage(square(e.data));\n",
      'utf8'
    );

    const refOk = auditJsOfflineWorkerReferences(
      cleanBundle,
      'vendor/FTEngine/core/WorkerJobSystem.js',
      fs.readFileSync(path.join(cleanBundle, 'vendor', 'FTEngine', 'core', 'WorkerJobSystem.js'), 'utf8')
    );
    assert.equal(refOk.checkedWorkerReferences, 1);
    assert.deepEqual(refOk.resolvedWorkerRelativePaths, ['vendor/FTEngine/core/WorkerJobPoolWorker.js']);
    assert.equal(refOk.missingWorkerReferences.length, 0);

    const cleanAudit = auditReleaseBundle({ bundleDirectory: cleanBundle, targetPlatform: 'tauri' });
    assert.equal(cleanAudit.passed, true, `合法两行变量 Worker 不应误报：${JSON.stringify(cleanAudit.issues)}`);
    assert.equal(cleanAudit.issues.length, 0);

    // 2. 负向：两行变量指向含 bare specifier 的 FooWorker.js + 缺失的 MissingPoolWorker.mjs + 独立 BarWorker.js 含 bare specifier -> 全部阻断
    fs.mkdirSync(path.join(badBundle, 'src', 'jobs'), { recursive: true });
    fs.writeFileSync(path.join(badBundle, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(
      path.join(badBundle, 'src', 'main.js'),
      [
        "const fooUrl = new URL('./jobs/FooWorker.js', import.meta.url);",
        "const missingUrl = new URL('./jobs/MissingPoolWorker.mjs', import.meta.url);",
        "export const workers = [new Worker(fooUrl, { type: 'module' }), missingUrl];",
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(badBundle, 'src', 'jobs', 'FooWorker.js'),
      "import * as THREE from 'three';\nself.onmessage = () => THREE.REVISION;\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(badBundle, 'src', 'jobs', 'BarWorker.js'),
      "import { encode } from 'some-bare-pkg';\nself.onmessage = (e) => encode(e.data);\n",
      'utf8'
    );

    const badAudit = auditReleaseBundle({ bundleDirectory: badBundle, targetPlatform: 'tauri' });
    assert.equal(badAudit.passed, false);
    const missingIssues = badAudit.issues.filter(
      (item) => item.severity === 'ERROR' && item.category === 'broken-offline-worker-reference'
    );
    assert.equal(missingIssues.length, 1);
    assert.match(missingIssues[0].detail, /MissingPoolWorker\.mjs/);

    const bareIssues = badAudit.issues.filter(
      (item) => item.severity === 'ERROR' && item.category === 'worker-bare-specifier-forbidden'
    );
    assert.equal(bareIssues.length, 2);
    assert.ok(bareIssues.some((item) => item.file === 'src/jobs/FooWorker.js' && /three/.test(item.detail)));
    assert.ok(bareIssues.some((item) => item.file === 'src/jobs/BarWorker.js' && /some-bare-pkg/.test(item.detail)));
  } finally {
    fs.rmSync(cleanBundle, { recursive: true, force: true });
    fs.rmSync(badBundle, { recursive: true, force: true });
  }
});
