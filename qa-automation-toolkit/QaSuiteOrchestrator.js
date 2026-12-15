// QaSuiteOrchestrator.js — QA 自动化工具集集中编排器（统一调度合规门禁、全仓单测、无头冒烟与跨端包体检并产出 JSON/Markdown 汇总报告）。

import fs from 'node:fs';
import path from 'node:path';
import { runComplianceGateScan, scanLegacyShimImports } from './ComplianceGateScanner.js';
import { runHeadlessBrowserSmoke } from './HeadlessSmokeRunner.js';
import { auditReleaseBundle } from './ReleaseBundleAuditor.js';
import { runRepositorySyntaxAndTests } from './WorkspaceTestRunner.js';

/**
 * 格式化 QA 综合巡检结果为易读 Markdown 报告。
 * @param {Record<string, unknown>} summaryReport - 编排器产出的汇总 JSON 对象。
 * @returns {string} Markdown 文本。
 */
export function formatQaReportMarkdown(summaryReport) {
  const lines = [
    '# FT 工作室 QA 自动化巡检汇总报告',
    '',
    `- **生成时间**：${summaryReport.generatedAt}`,
    `- **执行模式**：\`${summaryReport.command}\``,
    `- **总体结论**：${summaryReport.passed ? '✅ PASS' : '❌ FAIL'}`,
    '',
  ];

  const projects = Array.isArray(summaryReport.projects) ? summaryReport.projects : [];
  if (projects.length > 0) {
    lines.push('## 一、分项目巡检总览', '');
    lines.push('| 项目 | 合规门禁 | 语法与单测 | 无头冒烟 (1280×800 / 390×844) | 显存采样 | 结论 |');
    lines.push('| --- | --- | --- | --- | --- | --- |');

    for (const item of projects) {
      const gateCell = item.gate
        ? item.gate.passed
          ? `✅ 0 违规（${item.gate.trackedFileCount} 文件）`
          : `❌ ${item.gate.errorCount} 阻断`
        : '—';
      const testCell = item.tests
        ? item.tests.passed
          ? `✅ ${item.tests.testSummary.passed}/${item.tests.testSummary.total}（check ${item.tests.checkedScriptCount}）`
          : `❌ syntax:${item.tests.syntaxErrors.length} fail:${item.tests.testSummary.failed}`
        : '—';
      const smokeCell = item.smoke
        ? item.smoke.passed
          ? `✅ ${item.smoke.viewports.map((v) => `${v.width}×${v.height}:geo=${v.metrics.renderer.info.memory.geometries},tex=${v.metrics.renderer.info.memory.textures}`).join(' / ')}`
          : `❌ ${item.smoke.viewports.filter((v) => !v.passed).map((v) => `${v.width}×${v.height}(err=${v.consoleErrors.length + v.pageErrors.length},http=${v.httpFailures.length})`).join(' / ')}`
        : '—';
      const memCell =
        item.smoke && item.smoke.memorySoak
          ? item.smoke.memorySoak.analysis.leaked
            ? `❌ ${item.smoke.memorySoak.analysis.verdict}`
            : `✅ ${item.smoke.memorySoak.analysis.verdict}`
          : '—';
      lines.push(`| \`${item.repositoryName}\` | ${gateCell} | ${testCell} | ${smokeCell} | ${memCell} | ${item.passed ? '✅ PASS' : '❌ FAIL'} |`);
    }
    lines.push('');

    for (const item of projects) {
      if (item.gate && item.gate.violations.length > 0) {
        lines.push(`### 合规门禁明细 — \`${item.repositoryName}\``, '');
        for (const violation of item.gate.violations.slice(0, 40)) {
          lines.push(`- **[${violation.severity}]** \`${violation.category}\` · \`${violation.file}\`：${violation.detail}`);
        }
        if (item.gate.violations.length > 40) {
          lines.push(`- ... 其余 ${item.gate.violations.length - 40} 条见 JSON 报告`);
        }
        lines.push('');
      }
      if (item.legacyShims) {
        const ls = item.legacyShims;
        lines.push(
          `### 历史薄壳 0 引用扫描 — \`${item.repositoryName}\`（${ls.passed ? '✅ 0 引用 PASS' : `❌ 检出 ${ls.totalReferences} 处旧路径`}，扫描 ${ls.scannedFileCount} 文件）`,
          ''
        );
        for (const ref of ls.references.slice(0, 40)) {
          lines.push(`- \`${ref.file}:${ref.line}\` → 旧薄壳 \`${ref.shim}\`（\`${ref.rawSpecifier}\`，来源：${ref.source}）`);
        }
        if (ls.references.length > 40) {
          lines.push(`- ... 其余 ${ls.references.length - 40} 条见 JSON 报告`);
        }
        lines.push('');
      }
      if (item.smoke && Array.isArray(item.smoke.viewports)) {
        lines.push(`### 无头冒烟与探针采样明细 — \`${item.repositoryName}\`${item.smoke.simulateNoCommercial ? '（无商业素材回退模拟）' : ''}`, '');
        for (const vp of item.smoke.viewports) {
          const mem = vp.metrics.renderer.info.memory;
          lines.push(
            `- **${vp.label}**：${vp.passed ? '✅ PASS' : '❌ FAIL'} | Canvas \`${vp.canvasSize}\` | WebGL2保底=\`${vp.webGpuDisabled}\` | FPS=\`${vp.metrics.fps}\` | DrawCalls=\`${vp.metrics.drawCalls}\` | Tris=\`${vp.metrics.triangles}\` | Memory=\`{geometries:${mem.geometries}, textures:${mem.textures}}\` | Blur防卡键监听=\`${vp.blurGuardInstalled}\` | ConsoleErr=\`${vp.consoleErrors.length}\` | PageErr=\`${vp.pageErrors.length}\` | HTTP>=400=\`${vp.httpFailures.length}\` | 横向溢出=\`${vp.horizontalOverflowPx}px\``
          );
        }
        if (item.smoke.editorCheck) {
          const ec = item.smoke.editorCheck;
          lines.push(
            `- **--editor-check 断言**：${ec.passed ? '✅ PASS' : '❌ FAIL'} | 普通页编辑器请求=\`${ec.normalMode?.editorRequestCount ?? 0}\` | Human(\`?ftEditor=1\`)=\`${ec.humanMode?.passed ? 'PASS' : 'FAIL'}\`(ratioErr=\`${ec.humanMode?.evaluation?.aspectRatioError ?? '-'}\`, bridge=\`${ec.humanMode?.evaluation?.hasCommandBridge ?? false}\`) | Agent(\`?ftEditor=1&layout=agent\`)=\`${ec.agentMode?.passed ? 'PASS' : 'FAIL'}\`(area=\`${((ec.agentMode?.evaluation?.areaRatio || 0) * 100).toFixed(1)}%\`, ratioErr=\`${ec.agentMode?.evaluation?.aspectRatioError ?? '-'}\`)`
          );
        }
        lines.push('');
      }
    }
  }

  if (summaryReport.bundle) {
    const b = summaryReport.bundle;
    lines.push('## 二、跨端发行包体检结果', '');
    if (b.autoDrilledDown) {
      lines.push(`- **自动下钻**：检测到 \`shell-build-report.json\`，已由 \`${b.requestedDirectory}\` 自动下钻校验 \`${b.bundleDirectory}\``);
    }
    lines.push(`- **实际校验目录**：\`${b.bundleDirectory}\`（平台：\`${b.targetPlatform}\`）`);
    lines.push(`- **结论**：${b.passed ? '✅ PASS' : '❌ FAIL'}（文件数 ${b.fileCount}，校验引用 ${b.checkedReferenceCount} 处）`);
    for (const issue of b.issues || []) {
      lines.push(`- **[${issue.severity}]** \`${issue.category}\` · \`${issue.file}\`：${issue.detail}`);
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

/**
 * 集中编排器主入口：按指令串行执行目标项目组的各项 QA 检查并可选落盘 JSON/Markdown 报告。
 * @param {object} options - 编排参数。
 * @param {'gate' | 'test' | 'smoke' | 'bundle' | 'all'} options.command - 执行命令。
 * @param {string[]} [options.targets] - 目标仓库目录列表。
 * @param {string} [options.gitRef] - 合规门禁可选指定历史 commit ref。
 * @param {number} [options.dwellMs] - 冒烟驻留毫秒数。
 * @param {number} [options.memoryRounds] - 显存长跑采样轮数。
 * @param {boolean} [options.simulateNoCommercial] - 是否启用无商业素材回退模拟。
 * @param {string} [options.chromeBin] - 可选浏览器路径。
 * @param {string} [options.bundleDirectory] - 跨端包体检目录。
 * @param {string} [options.targetPlatform] - 跨端包平台标签。
 * @param {string} [options.reportJsonPath] - 可选 JSON 报告落盘路径。
 * @param {string} [options.reportMdPath] - 可选 Markdown 报告落盘路径。
 * @returns {Promise<Record<string, unknown>>} 汇总报告。
 */
export async function runQaSuiteOrchestrator(options) {
  const command = options.command || 'all';
  const targets = Array.isArray(options.targets) ? options.targets.map((t) => path.resolve(t)) : [];
  const projectReports = [];
  let bundleReport = null;

  if (command === 'bundle') {
    bundleReport = auditReleaseBundle({
      bundleDirectory: options.bundleDirectory || targets[0] || process.cwd(),
      targetPlatform: options.targetPlatform || 'web',
    });
  } else {
    for (const repositoryRoot of targets) {
      const repositoryName = path.basename(repositoryRoot);
      const entry = {
        repositoryName,
        repositoryRoot,
        gate: null,
        legacyShims: null,
        tests: null,
        smoke: null,
        passed: true,
      };

      if (command === 'gate' || command === 'all') {
        entry.gate = runComplianceGateScan({
          repositoryRoot,
          gitRef: options.gitRef || '',
          forbidVendorCopy: Boolean(options.forbidVendorCopy),
        });
        if (!entry.gate.passed) entry.passed = false;
      }

      if (options.checkLegacyShims || command === 'legacy-shims') {
        entry.legacyShims = scanLegacyShimImports(repositoryRoot);
        if (!entry.legacyShims.passed) entry.passed = false;
      }

      if (command === 'test' || command === 'all') {
        entry.tests = runRepositorySyntaxAndTests({ repositoryRoot });
        if (!entry.tests.passed) entry.passed = false;
      }

      if (command === 'smoke' || command === 'all') {
        entry.smoke = await runHeadlessBrowserSmoke({
          repositoryRoot,
          dwellMs: options.dwellMs,
          memoryRounds: options.memoryRounds,
          simulateNoCommercial: options.simulateNoCommercial,
          editorCheck: options.editorCheck,
          chromeBin: options.chromeBin,
        });
        if (!entry.smoke.passed) entry.passed = false;
      }

      projectReports.push(entry);
    }
  }

  const overallPassed =
    projectReports.every((item) => item.passed) &&
    (!bundleReport || bundleReport.passed);

  const summaryReport = {
    generatedAt: new Date().toISOString(),
    command,
    passed: overallPassed,
    projects: projectReports,
    bundle: bundleReport,
  };

  if (options.reportJsonPath) {
    const resolvedJson = path.resolve(options.reportJsonPath);
    fs.mkdirSync(path.dirname(resolvedJson), { recursive: true });
    fs.writeFileSync(resolvedJson, JSON.stringify(summaryReport, null, 2), 'utf8');
  }
  if (options.reportMdPath) {
    const resolvedMd = path.resolve(options.reportMdPath);
    fs.mkdirSync(path.dirname(resolvedMd), { recursive: true });
    fs.writeFileSync(resolvedMd, formatQaReportMarkdown(summaryReport), 'utf8');
  }

  return summaryReport;
}
