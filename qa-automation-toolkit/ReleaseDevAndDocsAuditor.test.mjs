// ReleaseDevAndDocsAuditor.test.mjs — 决策 #73 条款 #7/#8 专项回归单测：
// 覆盖 docs/ & *.md 0 B 物理剥离、非 *.editor.dev.js 调试面板拦截、未守卫动态 import() 拦截、
// window.__FT_RELEASE_BUNDLE__ = true 幂等注入、zeroCopyClosure *Count 对称化、SourceCopyGuard docs/ 0 误报与 2 份文档归仓。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  packageReleaseWebBundle,
  shouldIncludeInReleaseWebBundle,
  injectReleaseBundleFlag,
} from '../cross-platform-shell/WebBundlePackager.js';
import { auditReleaseBundle } from './ReleaseBundleAuditor.js';
import { scanCrossRepoSourceCopies } from './SourceCopyGuard.js';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const COMMON_TOOLS_ROOT = path.resolve(CURRENT_DIR, '..');

test('WebBundlePackager 物理剥离 docs/、*.md 与 UnityStatsProfilerPanel，注入 window.__FT_RELEASE_BUNDLE__=true 且 *Count 完全对称', async () => {
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-m5-docs-proj-'));
  const outDir = path.join(projDir, 'tmp', 'dist-web');
  try {
    fs.mkdirSync(path.join(projDir, 'src', 'docs'), { recursive: true });
    fs.mkdirSync(path.join(projDir, 'src', 'debug'), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 'index.html'),
      '<!doctype html><html><head><title>Demo</title></head><body><script type="module" src="./src/main.js"></script></body></html>',
      'utf8'
    );
    fs.writeFileSync(
      path.join(projDir, 'src', 'main.js'),
      [
        "export async function boot() {",
        "  if (!window.__FT_RELEASE_BUNDLE__) {",
        "    await import('./editor/mountFtDevToolsDefault.js').catch(() => null);",
        "  }",
        "  return 'ok';",
        "}",
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(path.join(projDir, 'src', 'docs', 'design.md'), '# internal doc\n', 'utf8');
    fs.writeFileSync(path.join(projDir, 'src', 'NOTES.md'), '# stray markdown\n', 'utf8');
    fs.writeFileSync(path.join(projDir, 'src', 'debug', 'UnityStatsProfilerPanel.js'), 'export const panel = 1;\n', 'utf8');

    assert.equal(shouldIncludeInReleaseWebBundle('docs/architecture/foo.md'), false);
    assert.equal(shouldIncludeInReleaseWebBundle('src/NOTES.md'), false);
    assert.equal(shouldIncludeInReleaseWebBundle('src/debug/UnityStatsProfilerPanel.js'), false);

    const shellConfig = {
      projectId: 'demo',
      productName: 'Demo',
      appIdentifier: 'com.ft.demo',
      version: '0.1.0.0',
      semverVersion: '0.1.0',
      webRoot: '.',
      entryHtml: 'index.html',
      runtimeEntries: ['index.html', 'src'],
      commercialMode: 'procedural-only',
      enabledPlugins: [],
    };
    const res = await packageReleaseWebBundle({
      projectRootDirectory: projDir,
      shellConfig,
      outputDirectory: outDir,
    });

    // 1. docs/、*.md、UnityStatsProfilerPanel 严格 0 B 物理剥离
    assert.equal(fs.existsSync(path.join(outDir, 'src', 'docs')), false);
    assert.equal(fs.existsSync(path.join(outDir, 'src', 'NOTES.md')), false);
    assert.equal(fs.existsSync(path.join(outDir, 'src', 'debug', 'UnityStatsProfilerPanel.js')), false);

    // 2. HTML 幂等注入 window.__FT_RELEASE_BUNDLE__ = true
    const bundledHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.match(bundledHtml, /window\.__FT_RELEASE_BUNDLE__\s*=\s*true;/);
    assert.equal(injectReleaseBundleFlag(bundledHtml), bundledHtml, '二次注入必须严格幂等');

    // 3. zeroCopyClosure 与 build-manifest.json *Count 完全对称
    const manifest = JSON.parse(fs.readFileSync(res.manifestPath, 'utf8'));
    assert.equal(res.zeroCopyClosure.engineFileCount, manifest.zeroCopyClosure.engineFileCount);
    assert.equal(res.zeroCopyClosure.commonFileCount, manifest.zeroCopyClosure.commonFileCount);
    assert.equal(res.zeroCopyClosure.rewrittenHtmlFileCount, manifest.zeroCopyClosure.rewrittenHtmlFileCount);
    assert.equal(res.zeroCopyClosure.rewrittenHtmlFileCount, 1);

    // 4. 干净发行包通过 ReleaseBundleAuditor 全绿验收
    const audit = auditReleaseBundle({ bundleDirectory: outDir, targetPlatform: 'web' });
    assert.equal(audit.passed, true, `干净发行包不应报错：${JSON.stringify(audit.issues)}`);
  } finally {
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test('ReleaseDevAndDocsAuditor 精准阻断 docs/ 空目录、*.md、UnityStatsProfilerPanel 与未守卫动态 import()', () => {
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-m5-auditor-bad-'));
  try {
    fs.mkdirSync(path.join(badDir, 'docs', 'empty-sub'), { recursive: true });
    fs.mkdirSync(path.join(badDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(badDir, 'index.html'), '<!doctype html><script type="module" src="./src/app.js"></script>', 'utf8');
    fs.writeFileSync(path.join(badDir, 'CHANGELOG.md'), '# leaked md\n', 'utf8');
    fs.writeFileSync(path.join(badDir, 'src', 'UnityStatsProfilerPanel.js'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(badDir, 'src', 'app.js'),
      [
        "export async function start() {",
        "  const mod = await import('./editor/mountFtDevToolsDefault.js');",
        "  return mod;",
        "}",
      ].join('\n'),
      'utf8'
    );

    const audit = auditReleaseBundle({ bundleDirectory: badDir, targetPlatform: 'web' });
    assert.equal(audit.passed, false);
    const categories = new Set(audit.issues.map((i) => i.category));
    assert.equal(categories.has('docs-leftover'), true);
    assert.equal(categories.has('markdown-doc-leftover'), true);
    assert.equal(categories.has('debug-panel-file-leftover'), true);
    assert.equal(categories.has('unguarded-dev-dynamic-import'), true);
  } finally {
    fs.rmSync(badDir, { recursive: true, force: true });
  }
});

test('SourceCopyGuard 忽略 docs/ 目录零误报 + FTCommonTools/docs/ 2 份已实现设计案就位且零盘符', () => {
  const docFiles = [
    'docs/README.md',
    'docs/architecture/FTEngine与FTCommonTools统一工具类与跨设备抽象层设计案.md',
    'docs/worker-job-system/WorkerJobSystem计算密集型管线并行化接入设计案.md',
  ];
  for (const rel of docFiles) {
    const abs = path.join(COMMON_TOOLS_ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `缺失归仓文档：${rel}`);
    const content = fs.readFileSync(abs, 'utf8');
    assert.ok(content.length > 200);
    assert.equal(/(?<![A-Za-z])[A-Za-z]:[\\/]/.test(content), false, `归仓文档不得含硬编码盘符：${rel}`);
  }

  // 在临时仓库的 docs/ 放一份与 FTCommonTools 完全一致的 .js 片段，SourceCopyGuard 也必须 0 误报
  const fakeRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-m5-docs-copyguard-'));
  try {
    fs.mkdirSync(path.join(fakeRepo, 'docs'), { recursive: true });
    fs.copyFileSync(
      path.join(COMMON_TOOLS_ROOT, 'input-actions', 'InputModifierPipeline.js'),
      path.join(fakeRepo, 'docs', 'InputModifierPipeline.js')
    );
    const scan = scanCrossRepoSourceCopies(fakeRepo, {
      sourceRepos: [{ name: 'FTCommonTools', root: COMMON_TOOLS_ROOT }],
    });
    assert.equal(scan.passed, true);
    assert.equal(scan.violations.length, 0);
  } finally {
    fs.rmSync(fakeRepo, { recursive: true, force: true });
  }
});
