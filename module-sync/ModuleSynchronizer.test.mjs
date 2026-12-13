// module-sync 单元测试：验证运行期模块过滤规则（含 DEV_ONLY_TOOL_MODULE_NAMES 兼容策略）、
// 根 package.json 合法性、--dry-run 零写入与 --check SHA-256 锁校验及过期文件零删除闭环。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_COMMON_TOOLS_LOCK_FILE_NAME,
  DEV_ONLY_TOOL_MODULE_NAMES,
  resolveRuntimeModuleNames,
  shouldCopyRuntimeFile,
  syncCommonToolsToProject,
  syncModulesToProject,
} from './ModuleSynchronizer.js';

const toolsRootDirectory = fileURLToPath(new URL('../', import.meta.url));
const synchronizerCliPath = fileURLToPath(new URL('./ModuleSynchronizer.js', import.meta.url));

test('过滤规则自动剔除离线构建工具、默认剔除 DEV_ONLY static-dev-server，显式指定或 includeDevTools 时放行', () => {
  assert.ok(DEV_ONLY_TOOL_MODULE_NAMES.includes('static-dev-server'));

  const discovered = [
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
    'static-dev-server',
    'core-math',
    'anim-texture',
    'csv-binary-table',
  ];

  // 默认纯运行期同步：不包含 static-dev-server
  const defaultModules = resolveRuntimeModuleNames(discovered);
  assert.deepEqual(defaultModules, ['anim-texture', 'core-math', 'csv-binary-table']);

  // 传入 includeDevTools: true 时包含 static-dev-server
  const withDevTools = resolveRuntimeModuleNames(discovered, null, { includeDevTools: true });
  assert.deepEqual(withDevTools, ['anim-texture', 'core-math', 'csv-binary-table', 'static-dev-server']);

  // 显式指定 modules 包含 static-dev-server 时兼容放行
  const explicitDevTool = resolveRuntimeModuleNames(discovered, ['core-math', 'static-dev-server']);
  assert.deepEqual(explicitDevTool, ['core-math', 'static-dev-server']);

  assert.equal(shouldCopyRuntimeFile('anim-texture/BoneTextureCodec.js'), true);
  assert.equal(shouldCopyRuntimeFile('anim-texture/AnimTexture.test.mjs'), false);
  assert.equal(shouldCopyRuntimeFile('anim-texture/Readme.md'), false);
});

test('syncCommonToolsToProject 将指定运行期模块完整同步到目标工程 vendor/FTCommonTools 并写入确定性锁文件', async () => {
  assert.strictEqual(syncModulesToProject, syncCommonToolsToProject);
  const temporaryProjectRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-module-sync-'));
  try {
    const result = await syncCommonToolsToProject({
      sourceRootDirectory: toolsRootDirectory,
      targetProjectRoot: temporaryProjectRoot,
      modules: ['anim-texture', 'csv-binary-table'],
    });
    assert.equal(result.ok, true);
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
    assert.equal(existsSync(path.join(result.targetVendorDirectory, DEFAULT_COMMON_TOOLS_LOCK_FILE_NAME)), true);

    const lockText = readFileSync(path.join(result.targetVendorDirectory, DEFAULT_COMMON_TOOLS_LOCK_FILE_NAME), 'utf8');
    assert.equal(/[A-Za-z]:\\/.test(lockText), false, '同步锁文件不得包含绝对盘符路径');
  } finally {
    rmSync(temporaryProjectRoot, { recursive: true, force: true });
  }
});

test('FTCommonTools 根 package.json 合法性及 module-sync --dry-run / --check SHA-256 锁漂移拦截与零删除闭环', async () => {
  // 1. 根 package.json 校验
  const rootPkgPath = path.join(toolsRootDirectory, 'package.json');
  assert.equal(existsSync(rootPkgPath), true, 'FTCommonTools 根目录必须存在 package.json');
  const rootPkg = JSON.parse(readFileSync(rootPkgPath, 'utf8'));
  assert.equal(rootPkg.name, 'ft-common-tools');
  assert.equal(rootPkg.type, 'module');
  assert.equal(rootPkg.private, true);
  assert.match(rootPkg.version, /^\d+\.\d+\.\d+\.\d+$/);

  const temporaryProjectRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-module-sync-lock-'));
  try {
    // 2. --dry-run 零写入预览
    const dryStdout = execFileSync(
      process.execPath,
      [synchronizerCliPath, '--target', temporaryProjectRoot, '--modules', 'core-math,structured-logger', '--dry-run', '--json'],
      { encoding: 'utf8' }
    );
    const dryReport = JSON.parse(dryStdout);
    assert.equal(dryReport.ok, true);
    assert.equal(dryReport.dryRun, true);
    assert.equal(existsSync(path.join(temporaryProjectRoot, 'vendor', 'FTCommonTools')), false, '--dry-run 严禁创建目录或写入文件');

    // 3. 正式同步后 --check 零漂移通过（退出码 0）
    execFileSync(
      process.execPath,
      [synchronizerCliPath, '--target', temporaryProjectRoot, '--modules', 'core-math,structured-logger'],
      { encoding: 'utf8' }
    );
    const checkPassStdout = execFileSync(
      process.execPath,
      [synchronizerCliPath, '--target', temporaryProjectRoot, '--modules', 'core-math,structured-logger', '--check', '--json'],
      { encoding: 'utf8' }
    );
    const checkPass = JSON.parse(checkPassStdout);
    assert.equal(checkPass.ok, true);
    assert.equal(checkPass.commonToolsVersion, rootPkg.version);
    assert.deepEqual(checkPass.missingFiles, []);
    assert.deepEqual(checkPass.driftedFiles, []);
    assert.deepEqual(checkPass.obsoleteFiles, []);

    // 4. 篡改同步文件 + 添加历史冗余文件 -> --check 返回退出码 1、检出 driftedFiles 与 obsoleteFiles 且零物理删除
    const vendorDir = path.join(temporaryProjectRoot, 'vendor', 'FTCommonTools');
    appendFileSync(path.join(vendorDir, 'structured-logger', 'StructuredLogger.js'), '\n// tampered\n', 'utf8');
    const legacyExtraPath = path.join(vendorDir, 'legacy-extra.js');
    writeFileSync(legacyExtraPath, 'export const old = 1;\n', 'utf8');

    let checkExitCode = 0;
    let driftStdout = '';
    try {
      execFileSync(
        process.execPath,
        [synchronizerCliPath, '--target', temporaryProjectRoot, '--modules', 'core-math,structured-logger', '--check', '--json'],
        { encoding: 'utf8' }
      );
    } catch (error) {
      checkExitCode = error.status;
      driftStdout = String(error.stdout || '');
    }
    assert.equal(checkExitCode, 1, '--check 发现文件漂移时必须以退出码 1 拦截');
    const driftReport = JSON.parse(driftStdout);
    assert.equal(driftReport.ok, false);
    assert.deepEqual(driftReport.driftedFiles, ['structured-logger/StructuredLogger.js']);
    assert.deepEqual(driftReport.obsoleteFiles, ['legacy-extra.js']);
    assert.equal(existsSync(legacyExtraPath), true, '--check 严禁物理删除历史冗余文件');
  } finally {
    rmSync(temporaryProjectRoot, { recursive: true, force: true });
  }
});
