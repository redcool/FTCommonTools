#!/usr/bin/env node
// run-qa-toolkit.mjs — FT 工作室 QA 自动化工具集独立命令行入口（零第三方依赖，Node 18+）。
// 用法：
//   node qa-automation-toolkit/run-qa-toolkit.mjs gate --target ../FeiTuTeamPrj [--git-ref 6e231d9]
//   node qa-automation-toolkit/run-qa-toolkit.mjs test --workspace ..
//   node qa-automation-toolkit/run-qa-toolkit.mjs smoke --target ../FeiTuGameWorld --dwell 5000 [--no-commercial] [--editor-check] [--memory-rounds 10]
//   node qa-automation-toolkit/run-qa-toolkit.mjs bundle --dir ../FeiTuFortress/dist-web --platform web
//   node qa-automation-toolkit/run-qa-toolkit.mjs all --target ../FeiTuGameWorld --target ../FeiTuGamePrj_rpg --report-json tmp/qa.json --report-md tmp/qa.md

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { formatQaReportMarkdown, runQaSuiteOrchestrator } from './QaSuiteOrchestrator.js';

const DEFAULT_STUDIO_GAME_NAMES = Object.freeze([
  'FeiTuGameWorld',
  'FeiTuGamePrj_rpg',
  'FeiTuTeamPrj',
  'FeiTuFortress',
  'FeiTuCart',
]);

function parseCliArguments(argv) {
  const command = String(argv[0] || '').trim().toLowerCase();
  const parsed = {
    command,
    targets: [],
    workspaceRoot: '',
    gitRef: '',
    dwellMs: 5000,
    memoryRounds: 0,
    simulateNoCommercial: false,
    editorCheck: false,
    checkLegacyShims: false,
    forbidVendorCopy: false,
    chromeBin: '',
    bundleDirectory: '',
    targetPlatform: 'web',
    reportJsonPath: '',
    reportMdPath: '',
    jsonStdout: false,
  };

  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--target' && argv[index + 1]) {
      parsed.targets.push(path.resolve(argv[index + 1]));
      index += 1;
    } else if (token === '--workspace' && argv[index + 1]) {
      parsed.workspaceRoot = path.resolve(argv[index + 1]);
      index += 1;
    } else if (token === '--git-ref' && argv[index + 1]) {
      parsed.gitRef = argv[index + 1].trim();
      index += 1;
    } else if (token === '--dwell' && argv[index + 1]) {
      parsed.dwellMs = Number(argv[index + 1]) || 5000;
      index += 1;
    } else if (token === '--memory-rounds' && argv[index + 1]) {
      parsed.memoryRounds = Number(argv[index + 1]) || 0;
      index += 1;
    } else if (token === '--no-commercial') {
      parsed.simulateNoCommercial = true;
    } else if (token === '--editor-check') {
      parsed.editorCheck = true;
    } else if (token === '--check-legacy-shims') {
      parsed.checkLegacyShims = true;
    } else if (token === '--forbid-vendor-copy') {
      parsed.forbidVendorCopy = true;
    } else if (token === '--chrome-bin' && argv[index + 1]) {
      parsed.chromeBin = argv[index + 1].trim();
      index += 1;
    } else if (token === '--dir' && argv[index + 1]) {
      parsed.bundleDirectory = path.resolve(argv[index + 1]);
      index += 1;
    } else if (token === '--platform' && argv[index + 1]) {
      parsed.targetPlatform = argv[index + 1].trim();
      index += 1;
    } else if (token === '--report-json' && argv[index + 1]) {
      parsed.reportJsonPath = path.resolve(argv[index + 1]);
      index += 1;
    } else if (token === '--report-md' && argv[index + 1]) {
      parsed.reportMdPath = path.resolve(argv[index + 1]);
      index += 1;
    } else if (token === '--json') {
      parsed.jsonStdout = true;
    }
  }

  if (parsed.workspaceRoot && parsed.targets.length === 0) {
    for (const gameName of DEFAULT_STUDIO_GAME_NAMES) {
      const candidate = path.join(parsed.workspaceRoot, gameName);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        parsed.targets.push(candidate);
      }
    }
  }

  return parsed;
}

function printUsage() {
  process.stderr.write(
    [
      '用法：node run-qa-toolkit.mjs <gate|legacy-shims|test|smoke|bundle|all> [选项]',
      '选项：',
      '  --target <目录>         指定目标仓库（可重复多次）',
      '  --workspace <目录>      自动扫描工作室全部 5 款游戏目录',
      '  --git-ref <commit>      gate 模式：扫描指定历史提交树（默认扫描当前工作区 + 暂存区）',
      '  --check-legacy-shims    附加扫描 FTEngine 历史薄壳目录旧路径引用（0 引用即 PASS）',
      '  --forbid-vendor-copy    gate 模式：Phase M5 全面红灯阻断游戏仓 vendor/FTEngine & vendor/FTCommonTools 源码拷贝',
      '  --dwell <毫秒>          smoke 模式：每个视口驻留采样时长（默认 5000）',
      '  --memory-rounds <次数>  smoke 模式：连续刷新显存采样轮数（如 10）',
      '  --no-commercial         smoke 模式：开启无商业素材回退模拟（dev-server + CDP 拦截）',
      '  --editor-check          smoke 模式：启用 FTEditor 真实 DOM 断言（普通页 0 条编辑器请求，?ftEditor=1 与 layout=agent 占比>=0.80/1:1像素比/commandBridge 校验）',
      '  --chrome-bin <路径>     显式指定 Chrome / Edge 路径',
      '  --dir <产物目录>        bundle 模式：指定 dist-web / 跨端壳父目录（含 shell-build-report.json 自动下钻，也可用 --target）',
      '  --platform <web|tauri|capacitor>  bundle 模式：平台标签',
      '  --report-json <文件>    导出 JSON 报告',
      '  --report-md <文件>      导出 Markdown 报告',
      '  --json                  标准输出纯 JSON（默认输出 Markdown 摘要）',
    ].join('\n') + '\n'
  );
}

async function main() {
  const options = parseCliArguments(process.argv.slice(2));
  if (!['gate', 'legacy-shims', 'test', 'smoke', 'bundle', 'all'].includes(options.command)) {
    printUsage();
    process.exitCode = 2;
    return;
  }
  if (options.command !== 'bundle' && options.targets.length === 0) {
    printUsage();
    process.stderr.write('错误：请至少提供一个 --target <目录> 或 --workspace <工作区根目录>\n');
    process.exitCode = 2;
    return;
  }
  if (options.command === 'bundle' && !options.bundleDirectory && options.targets.length === 0) {
    printUsage();
    process.stderr.write('错误：bundle 模式请通过 --dir <产物目录> 指定待体检路径\n');
    process.exitCode = 2;
    return;
  }

  const report = await runQaSuiteOrchestrator(options);
  if (options.jsonStdout) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatQaReportMarkdown(report));
  }
  if (!report.passed) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  process.stderr.write(`[qa-toolkit] 执行失败：${error.message}\n`);
  process.exitCode = 1;
});
