// ZeroCopyInfra.test.mjs — FTCommonTools v0.1.0.0 三层零拷贝基建（Phase M1-A）全链路正反向回归单测：
//   1. Node 24 FtWorkspaceLoader.mjs 零拷贝解析 @ft/common/* & @ft/engine/*（含真子进程 --import 与缺失兄弟仓中文报错）
//   2. StaticDevServer virtualMounts + 403 越界防护 + 无损 injectImportMap 合并
//   3. WebBundlePackager 单点闭包零拷贝发包（editor/ 0 KB 剥离）+ ReleaseBundleAuditor 裸说明符审查
//   4. SourceCopyGuard 双层哈希（raw + normalized）防拷贝红灯门禁与 3 护栏正反向校验

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveWorkspaceBareSpecifier } from './FtWorkspaceLoader.mjs';
import {
  injectOrMergeImportMapIntoHtml,
  parseStaticDevServerCliArguments,
  startStaticDevServer,
} from './StaticDevServer.js';
import { packageReleaseWebBundle } from '../cross-platform-shell/WebBundlePackager.js';
import { auditReleaseBundle } from '../qa-automation-toolkit/ReleaseBundleAuditor.js';
import {
  computeDualSourceFingerprint,
  runComplianceGateScan,
  scanCrossRepoSourceCopies,
} from '../qa-automation-toolkit/ComplianceGateScanner.js';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const COMMON_TOOLS_ROOT = path.resolve(CURRENT_DIR, '..');
const WORKSPACE_ROOT = path.resolve(COMMON_TOOLS_ROOT, '..');
const LOADER_PATH = path.join(CURRENT_DIR, 'FtWorkspaceLoader.mjs');

function makeRichModuleSource(tag) {
  const lines = [
    `// module header ${tag}`,
    `export const MODULE_TAG = '${tag}';`,
    'export function computePhysicsEnvelope(values, dampingFactor = 0.92) {',
    '  const output = new Float64Array(values.length);',
    '  let accumulator = 0;',
    '  for (let index = 0; index < values.length; index += 1) {',
    '    const rawValue = Number(values[index]) || 0;',
    '    accumulator = accumulator * dampingFactor + rawValue * (1 - dampingFactor);',
    '    const clamped = Math.max(-1000, Math.min(1000, accumulator));',
    '    output[index] = Math.round(clamped * 1000) / 1000;',
    '  }',
    '  return output;',
    '}',
    'export function summarizeEnvelopeStats(values) {',
    '  const envelope = computePhysicsEnvelope(values);',
    '  let minVal = Infinity;',
    '  let maxVal = -Infinity;',
    '  let sum = 0;',
    '  for (let i = 0; i < envelope.length; i += 1) {',
    '    const v = envelope[i];',
    '    if (v < minVal) minVal = v;',
    '    if (v > maxVal) maxVal = v;',
    '    sum += v;',
    '  }',
    '  return { count: envelope.length, minVal, maxVal, avg: envelope.length ? sum / envelope.length : 0 };',
    '}',
  ];
  return `${lines.join('\n')}\n`;
}

test('1. FtWorkspaceLoader.mjs：跨仓零拷贝解析 @ft/common/* & @ft/engine/*、真子进程 --import 与缺失兄弟仓中文指引', () => {
  const commonResolved = resolveWorkspaceBareSpecifier('@ft/common/core-math', { workspaceRoot: WORKSPACE_ROOT });
  assert.ok(commonResolved && commonResolved.filePath.endsWith(path.join('core-math', 'index.js')));

  const enginePresent = existsSync(path.join(WORKSPACE_ROOT, 'FTEngine', 'index.js'));
  if (enginePresent) {
    const engineResolved = resolveWorkspaceBareSpecifier('@ft/engine/core', { workspaceRoot: WORKSPACE_ROOT });
    assert.ok(engineResolved && engineResolved.repoName === 'FTEngine');
  }

  // 非工作区包名返回 null，交回 Node 默认解析
  assert.equal(resolveWorkspaceBareSpecifier('node:fs'), null);
  assert.equal(resolveWorkspaceBareSpecifier('./local.js'), null);

  // 缺失兄弟仓：抛出清晰中文指引而非晦涩 ERR_MODULE_NOT_FOUND
  const isolatedRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-ws-isolated-'));
  try {
    assert.throws(
      () => resolveWorkspaceBareSpecifier('@ft/engine/core', { workspaceRoot: isolatedRoot }),
      /未在工作区根目录.*找到兄弟仓 "FTEngine"/
    );
    assert.throws(
      () => resolveWorkspaceBareSpecifier('@ft/common/../secret', { workspaceRoot: WORKSPACE_ROOT }),
      /禁止路径穿越/
    );
  } finally {
    rmSync(isolatedRoot, { recursive: true, force: true });
  }

  // 真子进程实测 node --import FtWorkspaceLoader.mjs（相对路径 + file:// URL 双模式）零拷贝导入
  const script = enginePresent
    ? "import * as coreMath from '@ft/common/core-math'; import * as engCore from '@ft/engine/core'; console.log(JSON.stringify({ commonKeys: Object.keys(coreMath).length, engKeys: Object.keys(engCore).length }));"
    : "import * as coreMath from '@ft/common/core-math'; console.log(JSON.stringify({ commonKeys: Object.keys(coreMath).length, engKeys: 1 }));";
  for (const importArg of ['./static-dev-server/FtWorkspaceLoader.mjs', pathToFileURL(LOADER_PATH).href]) {
    const stdout = execFileSync(process.execPath, ['--import', importArg, '--input-type=module', '-e', script], {
      cwd: COMMON_TOOLS_ROOT,
      encoding: 'utf8',
      env: { ...process.env, FT_WORKSPACE_ROOT: WORKSPACE_ROOT },
    });
    const parsed = JSON.parse(stdout.trim());
    assert.ok(parsed.commonKeys > 0);
    assert.ok(parsed.engKeys > 0);
  }
});

test('2. StaticDevServer：virtualMounts 零拷贝挂载、403 越界防护与 injectImportMap 无损合并', async () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-dev-vm-'));
  const siteDir = path.join(tempRoot, 'site');
  const commonMockDir = path.join(tempRoot, 'mock-common');
  const engineMockDir = path.join(tempRoot, 'mock-engine');
  mkdirSync(siteDir, { recursive: true });
  mkdirSync(commonMockDir, { recursive: true });
  mkdirSync(engineMockDir, { recursive: true });

  writeFileSync(path.join(tempRoot, 'secret.txt'), 'TOP_SECRET', 'utf8');
  writeFileSync(path.join(commonMockDir, 'math.js'), 'export const PI_TAG = 314;\n', 'utf8');
  writeFileSync(path.join(engineMockDir, 'core.js'), 'export const ENG_TAG = 1;\n', 'utf8');
  writeFileSync(
    path.join(siteDir, 'plain.html'),
    '<!doctype html><html><head><title>Plain Demo</title></head><body>ok</body></html>',
    'utf8'
  );
  writeFileSync(
    path.join(siteDir, 'with-three.html'),
    `<!doctype html><html><head>
      <script type="importmap">{ "imports": { "three": "./vendor/three.js", "three/addons/": "./vendor/addons/" } }</script>
    </head><body>ok</body></html>`,
    'utf8'
  );

  // CLI 解析测试
  const cli = parseStaticDevServerCliArguments([
    '--root', siteDir,
    '--mount', `/@ft-common=${commonMockDir}`,
    '--mount=/@ft-engine=' + engineMockDir,
    '--inject-importmap',
  ]);
  assert.equal(cli.injectImportMap, true);
  assert.equal(cli.virtualMounts['/@ft-common'], commonMockDir);
  assert.equal(cli.virtualMounts['/@ft-engine'], engineMockDir);

  const server = await startStaticDevServer({
    rootDirectory: siteDir,
    port: 4920,
    virtualMounts: {
      '/@ft-common': commonMockDir,
      '/@ft-engine': engineMockDir,
    },
    injectImportMap: true,
    onReady: () => {},
  });

  try {
    // 1. 虚拟挂载 200 正常读取
    const resCommon = await fetch(`${server.url}@ft-common/math.js`);
    assert.equal(resCommon.status, 200);
    assert.match(await resCommon.text(), /PI_TAG = 314/);

    // 2. 虚拟挂载越界穿越 -> 403 Forbidden
    const resEscape = await fetch(`${server.url}@ft-common/..%2Fsecret.txt`);
    assert.equal(resEscape.status, 403);

    // 3. 无 importmap 页面 -> 自动注入 @ft/engine/ 与 @ft/common/
    const plainHtml = await (await fetch(`${server.url}plain.html`)).text();
    assert.match(plainHtml, /type="importmap"/);
    assert.match(plainHtml, /"@ft\/common\/": "\/@ft-common\/"/);
    assert.match(plainHtml, /"@ft\/engine\/": "\/@ft-engine\/"/);

    // 4. 已有 three importmap 页面 -> 无损合并保留 three 与 three/addons/
    const mergedHtml = await (await fetch(`${server.url}with-three.html`)).text();
    const match = /<script\s+type="importmap">([\s\S]*?)<\/script>/i.exec(mergedHtml);
    assert.ok(match);
    const mapJson = JSON.parse(match[1]);
    assert.equal(mapJson.imports.three, './vendor/three.js');
    assert.equal(mapJson.imports['three/addons/'], './vendor/addons/');
    assert.equal(mapJson.imports['@ft/common/'], '/@ft-common/');
    assert.equal(mapJson.imports['@ft/engine/'], '/@ft-engine/');

    // 纯函数不覆盖用户自定义映射
    const customKeep = injectOrMergeImportMapIntoHtml(
      '<script type="importmap">{"imports":{"@ft/common/":"/custom/"}}</script>',
      { '@ft/common/': '/@ft-common/', '@ft/engine/': '/@ft-engine/' }
    );
    assert.match(customKeep, /"\/custom\/"/);
    assert.match(customKeep, /"\/@ft-engine\/"/);
  } finally {
    await server.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('3. WebBundlePackager + ReleaseBundleAuditor：单点闭包零拷贝打包、editor/ 0 KB 剥离与裸说明符审查', async () => {
  const tempWs = mkdtempSync(path.join(os.tmpdir(), 'ft-bundle-zc-'));
  const mockEngine = path.join(tempWs, 'FTEngine');
  const mockCommon = path.join(tempWs, 'FTCommonTools');
  const mockGame = path.join(tempWs, 'MockGame');
  const outDir = path.join(tempWs, 'dist-web');

  mkdirSync(path.join(mockEngine, 'core'), { recursive: true });
  mkdirSync(path.join(mockEngine, 'editor'), { recursive: true });
  mkdirSync(path.join(mockCommon, 'core-math'), { recursive: true });
  mkdirSync(path.join(mockGame, 'src'), { recursive: true });

  // 真源 FTEngine（含跨包引用 @ft/common/* + Worker + WGSL + editor 诱饵）
  writeFileSync(
    path.join(mockEngine, 'core', 'Loop.js'),
    [
      "import { addOne } from '@ft/common/core-math/Calc.js';",
      "export const workerUrl = new URL('./SimWorker.js', import.meta.url);",
      "export const shaderUrl = new URL('./Pass.wgsl', import.meta.url);",
      'export function tick(x) { return addOne(x); }',
    ].join('\n'),
    'utf8'
  );
  writeFileSync(path.join(mockEngine, 'core', 'SimWorker.js'), 'self.onmessage = () => {};\n', 'utf8');
  writeFileSync(path.join(mockEngine, 'core', 'Pass.wgsl'), '@compute @workgroup_size(1) fn main() {}\n', 'utf8');
  writeFileSync(path.join(mockEngine, 'editor', 'FtEditorHost.js'), 'export const SECRET_EDITOR = true;\n', 'utf8');
  writeFileSync(path.join(mockCommon, 'core-math', 'Calc.js'), 'export const addOne = (n) => n + 1;\n', 'utf8');

  // 游戏入口：使用开发态 /@ft-engine/ & /@ft-common/ 映射
  writeFileSync(
    path.join(mockGame, 'index.html'),
    `<!doctype html><html><head>
      <script type="importmap">{"imports":{"@ft/engine/":"/@ft-engine/","@ft/common/":"/@ft-common/"}}</script>
      <script type="module" src="./src/main.js"></script>
    </head><body></body></html>`,
    'utf8'
  );
  writeFileSync(
    path.join(mockGame, 'src', 'main.js'),
    "import { tick } from '@ft/engine/core/Loop.js';\nconsole.log(tick(41));\n",
    'utf8'
  );

  try {
    const packResult = await packageReleaseWebBundle({
      projectRootDirectory: mockGame,
      outputDirectory: outDir,
      engineRootDirectory: mockEngine,
      commonToolsRootDirectory: mockCommon,
      shellConfig: {
        projectId: 'mock-game',
        productName: 'MockGame',
        appIdentifier: 'com.ft.mock',
        version: '0.1.0',
        semverVersion: '0.1.0',
        commercialMode: 'clean',
        webRoot: '.',
        entryHtml: 'index.html',
        runtimeEntries: ['index.html', 'src'],
      },
    });

    assert.equal(packResult.zeroCopyClosure.engineFiles.includes('core/Loop.js'), true);
    assert.equal(packResult.zeroCopyClosure.engineFiles.includes('core/SimWorker.js'), true);
    assert.equal(packResult.zeroCopyClosure.engineFiles.includes('core/Pass.wgsl'), true);
    assert.equal(packResult.zeroCopyClosure.commonFiles.includes('core-math/Calc.js'), true);
    assert.equal(existsSync(path.join(outDir, '_ft_engine', 'editor', 'FtEditorHost.js')), false);

    // 打包后的 dist-web 通过 ReleaseBundleAuditor 全量体检
    const okAudit = auditReleaseBundle({ bundleDirectory: outDir });
    assert.equal(okAudit.passed, true, `预期打包产物通过体检，实际错误：${JSON.stringify(okAudit.issues)}`);

    // 反向 1：运行期非法静态引用 @ft/engine/editor/* 必须被打包器直接拦截
    writeFileSync(
      path.join(mockGame, 'src', 'main.js'),
      "import { SECRET_EDITOR } from '@ft/engine/editor/FtEditorHost.js';\nconsole.log(SECRET_EDITOR);\n",
      'utf8'
    );
    await assert.rejects(
      () =>
        packageReleaseWebBundle({
          projectRootDirectory: mockGame,
          outputDirectory: path.join(tempWs, 'dist-bad-editor'),
          engineRootDirectory: mockEngine,
          commonToolsRootDirectory: mockCommon,
          shellConfig: {
            projectId: 'mock-game',
            productName: 'MockGame',
            appIdentifier: 'com.ft.mock',
            version: '0.1.0',
            semverVersion: '0.1.0',
            commercialMode: 'clean',
            webRoot: '.',
            entryHtml: 'index.html',
            runtimeEntries: ['index.html', 'src'],
          },
        }),
      /违反 0 KB 剥离红线/
    );

    // 反向 2：产物中残留未映射裸说明符与开发态 /@ft-engine/ 挂载必须被 ReleaseBundleAuditor 红灯拦截
    writeFileSync(
      path.join(outDir, 'src', 'broken.js'),
      "import { nope } from '@ft/unknown/pkg.js';\nimport { devRef } from '/@ft-engine/core/Loop.js';\nconsole.log(nope, devRef);\n",
      'utf8'
    );
    const badAudit = auditReleaseBundle({ bundleDirectory: outDir });
    assert.equal(badAudit.passed, false);
    const categories = new Set(badAudit.issues.map((i) => i.category));
    assert.equal(categories.has('unresolved-bare-specifier'), true);
    assert.equal(categories.has('workspace-dev-mount-leftover'), true);
  } finally {
    rmSync(tempWs, { recursive: true, force: true });
  }
});

test('4. SourceCopyGuard：原始/去注释变体拷贝红灯拦截 + 3 道精准防误报护栏（薄桶/第三方/M1~M4 vs M5）', () => {
  const tempWs = mkdtempSync(path.join(os.tmpdir(), 'ft-copy-guard-'));
  const engineDir = path.join(tempWs, 'FTEngine');
  const commonDir = path.join(tempWs, 'FTCommonTools');
  const gameDir = path.join(tempWs, 'MockGame');

  mkdirSync(path.join(engineDir, 'core'), { recursive: true });
  mkdirSync(path.join(commonDir, 'physics-core'), { recursive: true });
  mkdirSync(path.join(gameDir, 'src'), { recursive: true });
  mkdirSync(path.join(gameDir, 'vendor', 'three'), { recursive: true });
  mkdirSync(path.join(gameDir, 'vendor', 'FTEngine', 'core'), { recursive: true });

  const canonicalEngineSrc = makeRichModuleSource('canonical-engine-loop');
  const canonicalCommonSrc = makeRichModuleSource('canonical-common-physics');
  writeFileSync(path.join(engineDir, 'core', 'Loop.js'), canonicalEngineSrc, 'utf8');
  writeFileSync(path.join(commonDir, 'physics-core', 'Solver.js'), canonicalCommonSrc, 'utf8');
  // 薄桶文件（<512B 且 <15 行）
  const thinBarrel = "export * from './Loop.js';\n";
  writeFileSync(path.join(engineDir, 'core', 'index.js'), thinBarrel, 'utf8');
  assert.equal(computeDualSourceFingerprint(Buffer.from(thinBarrel)).eligible, false);

  // 1) 游戏仓合法薄桶 + 第三方 vendor/three + M1~M4 过渡 vendor/FTEngine
  writeFileSync(path.join(gameDir, 'src', 'index.js'), thinBarrel, 'utf8');
  writeFileSync(path.join(gameDir, 'vendor', 'three', 'three.module.js'), canonicalEngineSrc, 'utf8');
  writeFileSync(path.join(gameDir, 'vendor', 'FTEngine', 'core', 'Loop.js'), canonicalEngineSrc, 'utf8');

  try {
    // M1~M4 默认：薄桶放行、vendor/three 放行、vendor/FTEngine 仅 WARN（passed === true）
    const m1Report = scanCrossRepoSourceCopies(gameDir);
    assert.equal(m1Report.passed, true);
    assert.equal(m1Report.errorCount, 0);
    assert.equal(m1Report.warningCount, 1);
    assert.equal(m1Report.violations[0].category, 'legacy-vendor-middleware-copy');

    // M5 模式（--forbid-vendor-copy）：vendor/FTEngine 升级为 ERROR 红灯阻断
    const m5Report = scanCrossRepoSourceCopies(gameDir, { forbidVendorCopy: true });
    assert.equal(m5Report.passed, false);
    assert.equal(m5Report.errorCount, 1);
    assert.equal(m5Report.violations[0].category, 'forbidden-source-copy');

    // 2) 游戏仓 src/ 原始拷贝 + 加注释/改名变体拷贝 -> M1 立即双红灯阻断
    writeFileSync(path.join(gameDir, 'src', 'copied_raw.js'), canonicalCommonSrc, 'utf8');
    writeFileSync(
      path.join(gameDir, 'src', 'copied_commented_variant.js'),
      `/* disguised header comment */\n\n${canonicalEngineSrc.replace('// module header', '// renamed comment')}`,
      'utf8'
    );
    const srcCopyReport = scanCrossRepoSourceCopies(gameDir);
    assert.equal(srcCopyReport.passed, false);
    assert.equal(srcCopyReport.errorCount, 2);
    assert.ok(srcCopyReport.violations.some((v) => v.file === 'src/copied_raw.js' && /raw-sha256/.test(v.detail)));
    assert.ok(
      srcCopyReport.violations.some(
        (v) => v.file === 'src/copied_commented_variant.js' && /normalized-sha256/.test(v.detail)
      )
    );

    // 3) 中台互拷（FTEngine 私拷 FTCommonTools 文件）-> M1 立即红灯阻断
    writeFileSync(path.join(engineDir, 'core', 'DuplicatedSolver.js'), canonicalCommonSrc, 'utf8');
    const midReport = scanCrossRepoSourceCopies(engineDir);
    assert.equal(midReport.passed, false);
    assert.equal(midReport.errorCount, 1);
    assert.equal(midReport.violations[0].category, 'cross-middleware-source-copy');

    // 4) 验证 ComplianceGateScanner.runComplianceGateScan 自动集成 SourceCopyGuard
    const fullGate = runComplianceGateScan({ repositoryRoot: gameDir });
    assert.equal(fullGate.passed, false);
    assert.ok(fullGate.violations.some((v) => v.category === 'forbidden-source-copy'));
  } finally {
    rmSync(tempWs, { recursive: true, force: true });
  }
});
