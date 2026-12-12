#!/usr/bin/env node
// sync-ft-engine.mjs — FT 工作室官方 FTEngine 递归同步与漂移门禁 CLI（零外部依赖）。
// 用法：
//   node .\sync-ft-engine\sync-ft-engine.mjs --project ..\FeiTuGameWorld [--dry-run] [--check] [--json] [--manifest <file>] [--engine <dir>]

import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  formatSyncReportText,
  scanProjectLegacyShimImports,
  syncFtEngineToProject,
} from './SyncFtEngineCore.js';

/**
 * 解析命令行参数。
 * @param {string[]} argv - 命令行参数数组（不含 node 与脚本路径）。
 * @returns {{
 *   projectRootDirectory: string,
 *   manifestPath: string,
 *   engineDirectoryOverride: string,
 *   dryRun: boolean,
 *   check: boolean,
 *   json: boolean,
 *   help: boolean
 * }} 解析结果。
 */
export function parseSyncCliArguments(argv) {
  const parsed = {
    projectRootDirectory: '',
    manifestPath: '',
    engineDirectoryOverride: '',
    dryRun: false,
    check: false,
    checkLegacyShims: false,
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg === '--dry-run') parsed.dryRun = true;
    else if (arg === '--check') parsed.check = true;
    else if (arg === '--check-legacy-shims') parsed.checkLegacyShims = true;
    else if (arg === '--json') parsed.json = true;
    else if ((arg === '--project' || arg === '--target') && argv[index + 1]) {
      parsed.projectRootDirectory = argv[++index];
    } else if (arg === '--manifest' && argv[index + 1]) {
      parsed.manifestPath = argv[++index];
    } else if (arg === '--engine' && argv[index + 1]) {
      parsed.engineDirectoryOverride = argv[++index];
    }
  }
  return parsed;
}

/**
 * 打印帮助说明。
 */
function printUsage() {
  process.stdout.write(
    [
      '用法: node sync-ft-engine.mjs --project <目标游戏目录> [选项]',
      '选项:',
      '  --project <dir>    目标游戏项目根目录（必填，包含 ft-engine.sync.json）',
      '  --manifest <file>  可选自定义同步清单路径（默认 <project>/ft-engine.sync.json）',
      '  --engine <dir>     可选覆盖 FTEngine 源仓库目录（默认按清单 enginePath 解析）',
      '  --dry-run          演练模式：计算依赖闭合与变更清单，不写磁盘',
      '  --check            漂移检测模式：校验已同步文件与 .ft-engine-sync-lock.json，有漂移退出码为 1',
      '  --check-legacy-shims 扫描 src/ 与 ft-engine.sync.json 是否残留 FTEngine 历史过渡薄壳旧路径（0 引用退出码 0）',
      '  --json             以 JSON 格式输出完整报告',
      '  --help             显示帮助',
    ].join('\n') + '\n'
  );
}

/**
 * CLI 主入口。
 * @returns {Promise<void>}
 */
async function runCli() {
  const parsed = parseSyncCliArguments(process.argv.slice(2));
  if (parsed.help) {
    printUsage();
    return;
  }
  if (!parsed.projectRootDirectory) {
    throw new Error('缺少必填参数 --project <目标游戏目录>');
  }

  if (parsed.checkLegacyShims) {
    const legacyReport = await scanProjectLegacyShimImports(parsed.projectRootDirectory);
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(legacyReport, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[sync-ft-engine] mode=check-legacy-shims ok=${legacyReport.ok} scannedFiles=${legacyReport.scannedFileCount} totalReferences=${legacyReport.totalReferences}\n`
      );
      for (const ref of legacyReport.references) {
        process.stdout.write(`  - ${ref.file}:${ref.line} -> ${ref.shim} (${ref.rawSpecifier})\n`);
      }
    }
    process.exitCode = legacyReport.exitCode;
    return;
  }

  const report = await syncFtEngineToProject({
    projectRootDirectory: parsed.projectRootDirectory,
    manifestPath: parsed.manifestPath || undefined,
    engineDirectoryOverride: parsed.engineDirectoryOverride || undefined,
    dryRun: parsed.dryRun,
    check: parsed.check,
  });

  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatSyncReportText(report)}\n`);
  }
  process.exitCode = report.exitCode || 0;
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
  runCli().catch((error) => {
    process.stderr.write(`[sync-ft-engine] 错误：${error.message}\n`);
    process.exitCode = 1;
  });
}
