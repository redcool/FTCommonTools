// CrossPlatformShell.test.mjs — cross-platform-shell 全量单元测试。
// 覆盖：shell.config 校验、Web + SharedAssets 按清单精准打包、双商业模式、同名不覆盖、
// Tauri 2 与 Capacitor 工程骨架生成、以及 RuntimeShellBridge 离线存档/坏档恢复/手柄死区。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildDefaultShellConfigTemplate,
  normalizeSemverVersion,
  validateAndNormalizeShellConfig,
} from './ShellConfigContract.js';
import {
  applyGamepadAxisDeadzone,
  createOfflineSaveAdapter,
  createRuntimeShellBridge,
  detectRuntimeHostPlatform,
  normalizeStandardGamepadState,
} from './RuntimeShellBridge.js';
import {
  resolveNonOverwritingOutputDirectory,
  resolveSharedAssetCopyPlan,
} from './WebBundlePackager.js';
import { runCrossPlatformShellOrchestrator } from './ShellOrchestrator.js';

test('ShellConfigContract validates configs, maps 4-part studio versions to SemVer, and rejects invalid inputs', () => {
  assert.equal(normalizeSemverVersion('0.0.3.8'), '0.0.3');
  assert.equal(normalizeSemverVersion('1.2.0'), '1.2.0');

  const tpl = buildDefaultShellConfigTemplate({
    projectId: 'FeiTuTeamPrj',
    productName: '废土小队',
    version: '0.0.3.8',
  });
  const ok = validateAndNormalizeShellConfig(tpl);
  assert.equal(ok.valid, true);
  assert.equal(ok.config.appIdentifier, 'com.feitu.feituteamprj');
  assert.equal(ok.config.semverVersion, '0.0.3');

  const bad = validateAndNormalizeShellConfig({
    projectId: '!',
    appIdentifier: 'INVALID',
    commercialMode: 'unknown',
    mobile: { orientation: 'diagonal' },
  });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.length >= 3);
});

test('RuntimeShellBridge handles platform detection, gamepad deadzone, and corrupt-safe offline save recovery', async () => {
  assert.equal(detectRuntimeHostPlatform({}), 'web');
  assert.equal(detectRuntimeHostPlatform({ __TAURI_INTERNALS__: {} }), 'tauri');
  assert.equal(detectRuntimeHostPlatform({ Capacitor: { isNativePlatform: () => true } }), 'capacitor');

  assert.equal(applyGamepadAxisDeadzone(0.1, 0.15), 0);
  assert.equal(applyGamepadAxisDeadzone(1.0, 0.15), 1);
  assert.ok(applyGamepadAxisDeadzone(-0.575, 0.15) < -0.49 && applyGamepadAxisDeadzone(-0.575, 0.15) > -0.51);

  const pad = normalizeStandardGamepadState({
    connected: true,
    id: 'Xbox Controller',
    axes: [0.05, -1.0, 0, 0],
    buttons: [{ pressed: true }, { pressed: false }, { pressed: false }, { pressed: false }, { pressed: false }, { pressed: true }, { value: 0.2 }, { value: 0.85 }, {}, { pressed: true }],
  });
  assert.equal(pad.connected, true);
  assert.equal(pad.leftStickX, 0);
  assert.equal(pad.leftStickY, -1);
  assert.equal(pad.confirm, true);
  assert.equal(pad.rightBumper, true);
  assert.equal(pad.rightTrigger, 0.85);
  assert.equal(pad.pause, true);

  // 离线存档 + 自动备份 + 主槽损坏恢复测试
  const backingMap = new Map();
  const fakeStorage = {
    getItem: (k) => (backingMap.has(k) ? backingMap.get(k) : null),
    setItem: (k, v) => backingMap.set(k, String(v)),
    removeItem: (k) => backingMap.delete(k),
  };
  const save = createOfflineSaveAdapter({ namespace: 'ft_test', schemaVersion: 2, storage: fakeStorage });
  const r1 = await save.saveSlot('campaign', { wave: 5, gold: 120 });
  assert.equal(r1.ok, true);
  await save.saveSlot('campaign', { wave: 6, gold: 180 });
  const loaded = await save.loadSlot('campaign', { wave: 1, gold: 0 });
  assert.equal(loaded.data.wave, 6);
  assert.equal(loaded.schemaVersion, 2);

  // 故意破坏主槽 JSON，应从自动备份恢复第 5 波存档而不崩溃
  backingMap.set(r1.key, '{CORRUPTED_JSON');
  const recovered = await save.loadSlot('campaign', { wave: 1, gold: 0 });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.recoveredFromCorrupt, true);
  assert.equal(recovered.data.wave, 5);

  // 测试 Bridge 挂载与无 DOM 安全降级
  const fakeGlobal = {};
  const bridge = createRuntimeShellBridge({ globalObject: fakeGlobal, storage: fakeStorage });
  assert.equal(fakeGlobal.__FT_SHELL_BRIDGE__, bridge);
  assert.equal(await bridge.setFullscreen(true), false);
  assert.equal(bridge.pollPrimaryGamepad().connected, false);
});

test('ShellOrchestrator packages dist-web with pruned SharedAssets, respects non-overwrite, and generates Tauri 2 & Capacitor skeletons', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-shell-test-'));
  try {
    const projectDir = path.join(tempRoot, 'FeiTuPilot');
    const sharedDir = path.join(tempRoot, 'SharedAssets');
    fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'tools'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(sharedDir, 'glb', 'mech'), { recursive: true });
    fs.mkdirSync(path.join(sharedDir, 'textures', 'mech'), { recursive: true });

    fs.writeFileSync(path.join(projectDir, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(path.join(projectDir, 'style.css'), 'body{margin:0}', 'utf8');
    fs.writeFileSync(path.join(projectDir, 'src', 'main.js'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(projectDir, 'src', 'unit.test.mjs'), 'export {};\n', 'utf8');

    // 准备公共资源库与依赖清单（含 LOD 与压缩图集变体）
    fs.writeFileSync(path.join(sharedDir, 'glb', 'mech', 'mech01.lod1.glb'), Buffer.from('GLB_LOD1'));
    fs.writeFileSync(path.join(sharedDir, 'glb', 'mech', 'unused.glb'), Buffer.from('SHOULD_NOT_COPY'));
    fs.writeFileSync(path.join(sharedDir, 'textures', 'mech', 'atlas_1024.webp'), Buffer.from('WEBP_1024'));
    fs.writeFileSync(
      path.join(sharedDir, 'catalog.json'),
      JSON.stringify({
        entries: [
          {
            id: 'mech-01',
            glbPath: 'glb/mech/mech01.glb',
            lods: [{ level: 'LOD1', glbPath: 'glb/mech/mech01.lod1.glb' }],
          },
          {
            id: 'mech-atlas',
            outputPath: 'textures/mech/atlas.png',
            variants: [{ format: 'webp', path: 'textures/mech/atlas_1024.webp' }],
          },
        ],
      })
    );
    fs.writeFileSync(
      path.join(projectDir, 'tools', 'assets.deps.json'),
      JSON.stringify({
        assets: [
          { id: 'mech-01', lod: 'LOD1' },
          { id: 'mech-atlas', variant: 'webp' },
        ],
      })
    );
    fs.writeFileSync(
      path.join(projectDir, 'tools', 'shell.config.json'),
      JSON.stringify(
        Object.assign(
          buildDefaultShellConfigTemplate({ projectId: 'FeiTuPilot', productName: '废土试点', version: '0.1.0.2' }),
          { commercialMode: 'commercial-bundled' }
        )
      )
    );

    const plan = resolveSharedAssetCopyPlan(
      JSON.parse(fs.readFileSync(path.join(projectDir, 'tools', 'assets.deps.json'), 'utf8')),
      JSON.parse(fs.readFileSync(path.join(sharedDir, 'catalog.json'), 'utf8'))
    );
    assert.equal(plan.length, 2);

    const outBase = path.join(projectDir, 'tmp', 'dist-shell-v0.1.0.2');
    const report = await runCrossPlatformShellOrchestrator({
      action: 'build-all',
      projectRootDirectory: projectDir,
      outputRootDirectory: outBase,
      sharedAssetsDirectory: sharedDir,
    });

    assert.equal(report.ok, true);
    assert.equal(report.commercialMode, 'commercial-bundled');
    // 1. 测试文件必须被剔除，声明的 SharedAssets 精准打入 dist-web/shared-assets/，未声明的不得拷贝
    assert.equal(fs.existsSync(path.join(report.webBundle.outputDirectory, 'src', 'unit.test.mjs')), false);
    assert.equal(fs.existsSync(path.join(report.webBundle.outputDirectory, 'shared-assets', 'glb', 'mech', 'mech01.lod1.glb')), true);
    assert.equal(fs.existsSync(path.join(report.webBundle.outputDirectory, 'shared-assets', 'textures', 'mech', 'atlas_1024.webp')), true);
    assert.equal(fs.existsSync(path.join(report.webBundle.outputDirectory, 'shared-assets', 'glb', 'mech', 'unused.glb')), false);
    assert.equal(fs.existsSync(path.join(report.webBundle.outputDirectory, '__asset-availability.json')), true);
    assert.equal(fs.existsSync(path.join(report.webBundle.outputDirectory, 'vendor', 'FTCommonTools', 'cross-platform-shell', 'RuntimeShellBridge.js')), true);

    // 2. Tauri 2 与 Capacitor 骨架核心文件完整且 JSON 合法
    const tauriConf = JSON.parse(fs.readFileSync(path.join(report.tauri.tauriDirectory, 'src-tauri', 'tauri.conf.json'), 'utf8'));
    assert.equal(tauriConf.identifier, 'com.feitu.feitupilot');
    assert.equal(tauriConf.build.frontendDist, '../../dist-web');
    assert.equal(fs.existsSync(path.join(report.tauri.tauriDirectory, 'src-tauri', 'src', 'lib.rs')), true);

    const capConf = JSON.parse(fs.readFileSync(path.join(report.capacitor.capacitorDirectory, 'capacitor.config.json'), 'utf8'));
    assert.equal(capConf.appId, 'com.feitu.feitupilot');
    assert.equal(capConf.webDir, '../dist-web');

    // 3. 同名目录不覆盖（自动加时间戳后缀）
    const secondOut = resolveNonOverwritingOutputDirectory(outBase);
    assert.notEqual(secondOut, path.resolve(outBase));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('WebBundlePackager excludes SimpleFileBrain at project root and any nested depth from dist-web release bundles', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-shell-brain-exclude-'));
  try {
    const projectDirectory = path.join(tempRoot, 'FeiTuBrainSample');
    fs.mkdirSync(path.join(projectDirectory, 'src', 'SimpleFileBrain', 'Agent_Inbox'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'SimpleFileBrain', 'Agent_Inbox'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'SimpleFileBrain', 'Human_AI_Sync_Info'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'tools'), { recursive: true });

    fs.writeFileSync(path.join(projectDirectory, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'src', 'main.js'), 'export const launched = true;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'SimpleFileBrain', 'Agent_Inbox', 'board.md'), '# 内部看板\n绝不可泄露到玩家包\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'SimpleFileBrain', 'Human_AI_Sync_Info', 'Agent同步状态-研发.md'), '# 内部状态\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'src', 'SimpleFileBrain', 'Agent_Inbox', 'nested.md'), '# 嵌套内部文件\n', 'utf8');

    // 故意在 runtimeEntries 中显式填入 SimpleFileBrain，验证打包器仍强制拦截排除
    const shellConfig = Object.assign(
      buildDefaultShellConfigTemplate({ projectId: 'FeiTuBrainSample', productName: '大脑排除样本', version: '0.1.0.0' }),
      { runtimeEntries: ['index.html', 'src', 'SimpleFileBrain'] }
    );
    fs.writeFileSync(path.join(projectDirectory, 'tools', 'shell.config.json'), JSON.stringify(shellConfig), 'utf8');

    const outputBase = path.join(projectDirectory, 'tmp', 'dist-brain-exclude');
    const report = await runCrossPlatformShellOrchestrator({
      action: 'bundle',
      projectRootDirectory: projectDirectory,
      outputRootDirectory: outputBase,
    });

    assert.equal(report.ok, true);
    const distWebDirectory = report.webBundle.outputDirectory;
    assert.equal(fs.existsSync(path.join(distWebDirectory, 'index.html')), true);
    assert.equal(fs.existsSync(path.join(distWebDirectory, 'src', 'main.js')), true);
    assert.equal(fs.existsSync(path.join(distWebDirectory, 'SimpleFileBrain')), false);
    assert.equal(fs.existsSync(path.join(distWebDirectory, 'SimpleFileBrain', 'Agent_Inbox', 'board.md')), false);
    assert.equal(fs.existsSync(path.join(distWebDirectory, 'src', 'SimpleFileBrain')), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('WebBundlePackager preserves all 9 runtime declarative JSON directories while stripping ft-editor, editor-layouts, and *.ft-editor.dev.js (0 KB residue)', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-shell-editor-strip-'));
  try {
    const projectDirectory = path.join(tempRoot, 'FeiTuEditorStripSample');
    fs.mkdirSync(path.join(projectDirectory, 'ft-editor'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'vendor', 'FTEngine', 'ft-editor'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'src', 'ft-editor'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'content', 'data', 'editor-layouts'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'tools'), { recursive: true });

    const runtimeJsonFiles = [
      'content/data/worlds/world.manifest.json',
      'content/data/scenes/east_gate.scene.json',
      'content/data/prefabs/crate.prefab.json',
      'content/data/stories/ch0_zhangyuan_arrival.story.json',
      'content/data/animations/gate_open.anim.json',
      'content/data/vfx/sandstorm.vfx.json',
      'content/data/weather/ash_rain.weather.json',
      'content/data/daytime/cycle.daytime.json',
      'content/data/audio/camp.audio.json',
    ];
    for (const relPath of runtimeJsonFiles) {
      const fullPath = path.join(projectDirectory, ...relPath.split('/'));
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, JSON.stringify({ file: relPath }) + '\n', 'utf8');
    }

    fs.writeFileSync(path.join(projectDirectory, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'src', 'main.js'), 'export const launched = true;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'content', 'data', 'editor-layouts', 'unreal.layout.json'), '{"dock":"left"}\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'src', 'boot.ft-editor.dev.js'), 'export const devOnly = true;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'ft-editor', 'FtEditorWorkbench.js'), 'export const ui = 1;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'vendor', 'FTEngine', '.ft-engine-sync-lock.json'), '{"engineVersion":"0.0.1.28"}\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'vendor', 'FTEngine', 'ft-editor', 'mountFtEditorIfDev.js'), 'export const mount = 1;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'src', 'ft-editor', 'nested.js'), 'export const nested = 1;\n', 'utf8');

    // 故意在 runtimeEntries 中显式填入 ft-editor 与 vendor，验证打包器保留全部 9 类运行期 JSON 并 0 KB 剥离 ft-editor 与 editor-layouts
    const shellConfig = Object.assign(
      buildDefaultShellConfigTemplate({ projectId: 'FeiTuEditorStripSample', productName: '编辑器剥离样本', version: '0.1.0.0' }),
      { runtimeEntries: ['index.html', 'src', 'content', 'vendor', 'ft-editor'] }
    );
    fs.writeFileSync(path.join(projectDirectory, 'tools', 'shell.config.json'), JSON.stringify(shellConfig), 'utf8');

    const outputBase = path.join(projectDirectory, 'tmp', 'dist-editor-strip');
    const report = await runCrossPlatformShellOrchestrator({
      action: 'bundle',
      projectRootDirectory: projectDirectory,
      outputRootDirectory: outputBase,
    });

    assert.equal(report.ok, true);
    const distWebDirectory = report.webBundle.outputDirectory;
    assert.equal(fs.existsSync(path.join(distWebDirectory, 'index.html')), true);
    assert.equal(fs.existsSync(path.join(distWebDirectory, 'src', 'main.js')), true);
    for (const relPath of runtimeJsonFiles) {
      assert.equal(
        fs.existsSync(path.join(distWebDirectory, ...relPath.split('/'))),
        true,
        `9 类运行期声明式 JSON 必须完整保留：${relPath}`
      );
    }
    assert.equal(fs.existsSync(path.join(distWebDirectory, 'vendor', 'FTEngine', '.ft-engine-sync-lock.json')), true);
    assert.equal(fs.existsSync(path.join(distWebDirectory, 'content', 'data', 'editor-layouts')), false);
    assert.equal(fs.existsSync(path.join(distWebDirectory, 'ft-editor')), false);
    assert.equal(fs.existsSync(path.join(distWebDirectory, 'vendor', 'FTEngine', 'ft-editor')), false);
    assert.equal(fs.existsSync(path.join(distWebDirectory, 'src', 'ft-editor')), false);
    assert.equal(fs.existsSync(path.join(distWebDirectory, 'src', 'boot.ft-editor.dev.js')), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('WebBundlePackager strips dual-track editor/ + ft-editor/ + *.editor.dev.js + undeclared Plugins/ while honoring explicit enabledPlugins', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-shell-dual-editor-plugins-'));
  try {
    const projectDirectory = path.join(tempRoot, 'FeiTuDualStripSample');
    fs.mkdirSync(path.join(projectDirectory, 'editor'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'vendor', 'FTEngine', 'editor'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'vendor', 'FTEngine', 'ft-editor'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'vendor', 'FTEngine', 'Plugins', 'rapier3d'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'vendor', 'FTEngine', 'Plugins', 'unused-plugin'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'src', 'editor'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'tools'), { recursive: true });

    fs.writeFileSync(path.join(projectDirectory, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'src', 'main.js'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'src', 'host.editor.dev.mjs'), 'export const dev = 1;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'src', 'editor', 'DevTool.js'), 'export const devTool = 1;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'editor', 'Workbench.js'), 'export const wb = 1;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'vendor', 'FTEngine', 'editor', 'index.js'), 'export const ed = 1;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'vendor', 'FTEngine', 'ft-editor', 'index.js'), 'export * from "../editor/index.js";\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'vendor', 'FTEngine', 'Plugins', 'rapier3d', 'index.js'), 'export const rapier = 1;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'vendor', 'FTEngine', 'Plugins', 'unused-plugin', 'index.js'), 'export const unused = 1;\n', 'utf8');

    // 1. 默认未声明 enabledPlugins：editor/、ft-editor/、*.editor.dev.mjs 与全部 Plugins/* 必须 0 KB 剥离
    const defaultConfig = Object.assign(
      buildDefaultShellConfigTemplate({ projectId: 'FeiTuDualStripSample', productName: '双轨剥离样本', version: '0.1.0.0' }),
      { runtimeEntries: ['index.html', 'src', 'vendor', 'editor'] }
    );
    fs.writeFileSync(path.join(projectDirectory, 'tools', 'shell.config.json'), JSON.stringify(defaultConfig), 'utf8');
    const reportDefault = await runCrossPlatformShellOrchestrator({
      action: 'bundle',
      projectRootDirectory: projectDirectory,
      outputRootDirectory: path.join(projectDirectory, 'tmp', 'dist-default'),
    });
    assert.equal(reportDefault.ok, true);
    const distDefault = reportDefault.webBundle.outputDirectory;
    assert.equal(fs.existsSync(path.join(distDefault, 'src', 'main.js')), true);
    assert.equal(fs.existsSync(path.join(distDefault, 'editor')), false);
    assert.equal(fs.existsSync(path.join(distDefault, 'src', 'editor')), false);
    assert.equal(fs.existsSync(path.join(distDefault, 'src', 'host.editor.dev.mjs')), false);
    assert.equal(fs.existsSync(path.join(distDefault, 'vendor', 'FTEngine', 'editor')), false);
    assert.equal(fs.existsSync(path.join(distDefault, 'vendor', 'FTEngine', 'ft-editor')), false);
    assert.equal(fs.existsSync(path.join(distDefault, 'vendor', 'FTEngine', 'Plugins')), false);

    // 2. 显式声明 enabledPlugins: ['rapier3d']：仅放行 rapier3d，继续剥离 unused-plugin 与 editor/
    const pluginConfig = Object.assign({}, defaultConfig, { enabledPlugins: ['rapier3d'] });
    fs.writeFileSync(path.join(projectDirectory, 'tools', 'shell.config.json'), JSON.stringify(pluginConfig), 'utf8');
    const reportWithPlugin = await runCrossPlatformShellOrchestrator({
      action: 'bundle',
      projectRootDirectory: projectDirectory,
      outputRootDirectory: path.join(projectDirectory, 'tmp', 'dist-with-plugin'),
    });
    assert.equal(reportWithPlugin.ok, true);
    const distWithPlugin = reportWithPlugin.webBundle.outputDirectory;
    assert.equal(fs.existsSync(path.join(distWithPlugin, 'vendor', 'FTEngine', 'Plugins', 'rapier3d', 'index.js')), true);
    assert.equal(fs.existsSync(path.join(distWithPlugin, 'vendor', 'FTEngine', 'Plugins', 'unused-plugin')), false);
    assert.equal(fs.existsSync(path.join(distWithPlugin, 'vendor', 'FTEngine', 'editor')), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('TauriTemplateGenerator CSP allows worker-src self blob and CapacitorTemplateGenerator documents Transferable Module Worker rules', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-shell-worker-csp-'));
  try {
    const projectDirectory = path.join(tempRoot, 'FeiTuWorkerCspSample');
    fs.mkdirSync(path.join(projectDirectory, 'tools'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'src'), { recursive: true });
    fs.writeFileSync(path.join(projectDirectory, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'src', 'main.js'), 'export const ok = true;\n', 'utf8');
    const shellConfig = buildDefaultShellConfigTemplate({
      projectId: 'FeiTuWorkerCspSample',
      productName: 'Worker CSP 样本',
      version: '0.1.0.0',
    });
    fs.writeFileSync(path.join(projectDirectory, 'tools', 'shell.config.json'), JSON.stringify(shellConfig), 'utf8');

    const report = await runCrossPlatformShellOrchestrator({
      action: 'build-all',
      projectRootDirectory: projectDirectory,
      outputRootDirectory: path.join(projectDirectory, 'tmp', 'dist-worker-csp'),
    });
    assert.equal(report.ok, true);

    const tauriConf = JSON.parse(
      fs.readFileSync(path.join(report.tauri.tauriDirectory, 'src-tauri', 'tauri.conf.json'), 'utf8')
    );
    assert.match(tauriConf.app.security.csp, /worker-src\s+'self'\s+blob:/);

    const capConf = JSON.parse(
      fs.readFileSync(path.join(report.capacitor.capacitorDirectory, 'capacitor.config.json'), 'utf8')
    );
    assert.equal(capConf.server.androidScheme, 'https');
    assert.equal(capConf.server.iosScheme, 'capacitor');

    const mobileGuide = fs.readFileSync(
      path.join(report.capacitor.capacitorDirectory, 'MOBILE_BUILD.md'),
      'utf8'
    );
    assert.match(mobileGuide, /Transferable/);
    assert.match(mobileGuide, /SharedArrayBuffer/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('WebBundlePackager strips AiDebugGizmosOverlay and _debug_ai (0 KB) while preserving L1 core/AiDebugSnapshotContract.js', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-shell-ai-gizmo-strip-'));
  try {
    const projectDirectory = path.join(tempRoot, 'FeiTuAiGizmoSample');
    fs.mkdirSync(path.join(projectDirectory, 'src', '_debug_ai'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'vendor', 'FTEngine', 'core'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'vendor', 'FTEngine', 'editor'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'tools'), { recursive: true });

    fs.writeFileSync(path.join(projectDirectory, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'src', 'main.js'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'src', 'AiDebugGizmosOverlay.js'), 'export class AiDebugGizmosOverlay {}\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'src', '_debug_ai', 'debug.js'), 'export const dbg = 1;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'vendor', 'FTEngine', 'core', 'AiDebugSnapshotContract.js'), 'export const SNAPSHOT = 1;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'vendor', 'FTEngine', 'editor', 'AiDebugGizmosOverlay.js'), 'export class Overlay {}\n', 'utf8');

    const cfg = Object.assign(
      buildDefaultShellConfigTemplate({ projectId: 'FeiTuAiGizmoSample', productName: 'AI Gizmo 剥离测试', version: '0.1.0.0' }),
      { runtimeEntries: ['index.html', 'src', 'vendor'] }
    );
    fs.writeFileSync(path.join(projectDirectory, 'tools', 'shell.config.json'), JSON.stringify(cfg), 'utf8');

    const report = await runCrossPlatformShellOrchestrator({
      action: 'bundle',
      projectRootDirectory: projectDirectory,
      outputRootDirectory: path.join(projectDirectory, 'tmp', 'dist-ai-gizmo'),
    });
    assert.equal(report.ok, true);
    const distDir = report.webBundle.outputDirectory;
    assert.equal(fs.existsSync(path.join(distDir, 'vendor', 'FTEngine', 'core', 'AiDebugSnapshotContract.js')), true);
    assert.equal(fs.existsSync(path.join(distDir, 'src', 'AiDebugGizmosOverlay.js')), false);
    assert.equal(fs.existsSync(path.join(distDir, 'src', '_debug_ai')), false);
    assert.equal(fs.existsSync(path.join(distDir, 'vendor', 'FTEngine', 'editor')), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('WebBundlePackager strips vendor/FTCommonTools/static-dev-server (0 KB) from release dist-web', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-shell-devserver-strip-'));
  try {
    const projectDirectory = path.join(tempRoot, 'FeiTuDevServerStripSample');
    fs.mkdirSync(path.join(projectDirectory, 'src'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'vendor', 'FTCommonTools', 'static-dev-server'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'vendor', 'FTCommonTools', 'core-math'), { recursive: true });
    fs.mkdirSync(path.join(projectDirectory, 'tools'), { recursive: true });

    fs.writeFileSync(path.join(projectDirectory, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'src', 'main.js'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(projectDirectory, 'vendor', 'FTCommonTools', 'core-math', 'index.js'), 'export const PI2 = 6.28;\n', 'utf8');
    fs.writeFileSync(
      path.join(projectDirectory, 'vendor', 'FTCommonTools', 'static-dev-server', 'StaticDevServer.js'),
      'import http from "node:http";\nexport const server = http;\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(projectDirectory, 'vendor', 'FTCommonTools', 'static-dev-server', 'EditorSaveEndpoint.js'),
      'export const save = true;\n',
      'utf8'
    );

    const cfg = Object.assign(
      buildDefaultShellConfigTemplate({ projectId: 'FeiTuDevServerStripSample', productName: '开发服剥离测试', version: '0.1.0.0' }),
      { runtimeEntries: ['index.html', 'src', 'vendor'] }
    );
    fs.writeFileSync(path.join(projectDirectory, 'tools', 'shell.config.json'), JSON.stringify(cfg), 'utf8');

    const report = await runCrossPlatformShellOrchestrator({
      action: 'bundle',
      projectRootDirectory: projectDirectory,
      outputRootDirectory: path.join(projectDirectory, 'tmp', 'dist-no-devserver'),
    });
    assert.equal(report.ok, true);
    const distDir = report.webBundle.outputDirectory;
    assert.equal(fs.existsSync(path.join(distDir, 'vendor', 'FTCommonTools', 'core-math', 'index.js')), true);
    assert.equal(fs.existsSync(path.join(distDir, 'vendor', 'FTCommonTools', 'static-dev-server')), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
