// WorkspaceTestRunner.js — 一键全仓语法检查（node --check）与单元测试（node --test）串行执行器。
// 零第三方依赖，支持单仓与多仓批量回归，统一汇总通过/失败数量与耗时。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const IGNORED_DIRECTORY_NAMES = new Set([
  '.git',
  '.trash',
  'node_modules',
  'tmp',
  'dist',
  'dist-web',
  'build',
  'vendor',
  'Game',
  '.dsh-vision-toolkit',
]);

/**
 * 递归枚举仓库内所有项目自有 .js/.mjs 文件与测试文件。
 * @param {string} repositoryRoot - 仓库根目录。
 * @returns {{ sourceFiles: string[], testFiles: string[] }} 文件分类列表。
 */
export function discoverProjectScriptsAndTests(repositoryRoot) {
  const resolvedRoot = path.resolve(repositoryRoot);
  const sourceFiles = [];
  const testFiles = [];

  function walkDirectory(currentDirectory) {
    let entries = [];
    try {
      entries = fs.readdirSync(currentDirectory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
      if (entry.name.startsWith('.') && entry.name !== '.github') continue;
      const fullPath = path.join(currentDirectory, entry.name);
      if (entry.isDirectory()) {
        walkDirectory(fullPath);
      } else if (entry.isFile()) {
        const lowerName = entry.name.toLowerCase();
        if (lowerName.endsWith('.js') || lowerName.endsWith('.mjs')) {
          sourceFiles.push(fullPath);
          if (lowerName.endsWith('.test.mjs') || lowerName.endsWith('.test.js') || lowerName.endsWith('.test.cjs')) {
            testFiles.push(fullPath);
          }
        } else if (lowerName.endsWith('.test.cjs')) {
          testFiles.push(fullPath);
        }
      }
    }
  }

  walkDirectory(resolvedRoot);
  sourceFiles.sort();
  testFiles.sort();
  return { sourceFiles, testFiles };
}

/**
 * 解析 `node --test` 标准输出中的统计行。
 * @param {string} stdoutText - 测试输出文本。
 * @returns {{ total: number, passed: number, failed: number }} 解析结果。
 */
export function parseNodeTestSummary(stdoutText) {
  const text = String(stdoutText || '').replace(/\x1b\[[0-9;]*m/g, '');
  const totalMatch = /(?:ℹ|#)\s*tests\s+(\d+)/i.exec(text);
  const passMatch = /(?:ℹ|#)\s*pass\s+(\d+)/i.exec(text);
  const failMatch = /(?:ℹ|#)\s*fail\s+(\d+)/i.exec(text);
  return {
    total: totalMatch ? Number(totalMatch[1]) : 0,
    passed: passMatch ? Number(passMatch[1]) : 0,
    failed: failMatch ? Number(failMatch[1]) : 0,
  };
}

/**
 * 对单个项目仓库执行串行语法检查（node --check）与全量单元测试（node --test）。
 * @param {object} options - 执行配置。
 * @param {string} options.repositoryRoot - 目标仓库路径。
 * @param {number} [options.timeoutMs] - 单元测试超时毫秒数（默认 60000）。
 * @returns {{
 *   repositoryName: string,
 *   repositoryRoot: string,
 *   passed: boolean,
 *   checkedScriptCount: number,
 *   syntaxErrors: Array<{ file: string, message: string }>,
 *   testFileCount: number,
 *   testSummary: { total: number, passed: number, failed: number },
 *   testExitCode: number,
 *   durationMs: number,
 *   failureOutput: string
 * }} 执行结果。
 */
export function runRepositorySyntaxAndTests(options) {
  const startedAt = Date.now();
  const repositoryRoot = path.resolve(options.repositoryRoot);
  const repositoryName = path.basename(repositoryRoot);
  const timeoutMs = Number(options.timeoutMs) || 60000;
  const { sourceFiles, testFiles } = discoverProjectScriptsAndTests(repositoryRoot);

  const syntaxErrors = [];
  for (const scriptPath of sourceFiles) {
    const checkResult = spawnSync(process.execPath, ['--check', scriptPath], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    if (checkResult.status !== 0) {
      syntaxErrors.push({
        file: path.relative(repositoryRoot, scriptPath).replace(/\\/g, '/'),
        message: String(checkResult.stderr || checkResult.stdout || 'Syntax check failed').trim().slice(0, 400),
      });
    }
  }

  let testExitCode = 0;
  let testSummary = { total: 0, passed: 0, failed: 0 };
  let failureOutput = '';

  if (testFiles.length > 0) {
    const cleanTestEnv = Object.assign({}, process.env);
    delete cleanTestEnv.NODE_TEST_CONTEXT;
    const testResult = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...testFiles], {
      cwd: repositoryRoot,
      env: cleanTestEnv,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    testExitCode = typeof testResult.status === 'number' ? testResult.status : 1;
    const combinedOutput = `${testResult.stdout || ''}\n${testResult.stderr || ''}`;
    testSummary = parseNodeTestSummary(combinedOutput);
    if (testExitCode !== 0) {
      failureOutput = combinedOutput.trim().slice(-1500);
    }
  }

  const passed = syntaxErrors.length === 0 && testExitCode === 0;
  return {
    repositoryName,
    repositoryRoot,
    passed,
    checkedScriptCount: sourceFiles.length,
    syntaxErrors,
    testFileCount: testFiles.length,
    testSummary,
    testExitCode,
    durationMs: Date.now() - startedAt,
    failureOutput,
  };
}
