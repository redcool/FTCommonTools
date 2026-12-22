#!/usr/bin/env node
// bake-ftvg.mjs — FT-Nanite Rust 1.95 离线烘焙器 Node 调度包装脚本（FTCommonTools v0.1.8.0 · <=110L）。
// 始终将 Cargo 编译产物定向至 FTCommonTools/tmp/ft-nanite-baker-target，严守 CT_BIN = 0 零二进制入仓红线！

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BAKER_CRATE_DIR = path.join(__dirname, 'baker-rs');
const DEFAULT_TARGET_DIR = path.resolve(__dirname, '..', 'tmp', 'ft-nanite-baker-target');

/**
 * 编译（如尚未编译）并调用原生 Rust ft-nanite-baker，返回解析后的 JSON 烘焙统计。
 */
export function runRustFtNaniteBaker({
  inputObjPath = null,
  outputFtvgPath,
  subdiv = 4,
  radius = 0.65,
  displace = 0.14,
  pageBytes = 65536,
  targetDir = DEFAULT_TARGET_DIR,
} = {}) {
  const exeName = process.platform === 'win32' ? 'ft-nanite-baker.exe' : 'ft-nanite-baker';
  const exePath = path.join(targetDir, 'release', exeName);

  if (!fs.existsSync(exePath)) {
    const build = spawnSync(
      'cargo',
      ['build', '--release', '--target-dir', targetDir],
      { cwd: BAKER_CRATE_DIR, encoding: 'utf8', shell: false }
    );
    if (build.status !== 0) {
      throw new Error(`cargo build failed (${build.status}): ${build.stderr || build.stdout}`);
    }
  }

  const cliArgs = [];
  if (inputObjPath) cliArgs.push('--input', inputObjPath);
  else cliArgs.push('--subdiv', String(subdiv), '--radius', String(radius), '--displace', String(displace));
  if (outputFtvgPath) cliArgs.push('--output', outputFtvgPath);
  cliArgs.push('--page-bytes', String(pageBytes));

  const run = spawnSync(exePath, cliArgs, { encoding: 'utf8', shell: false });
  if (run.status !== 0) {
    throw new Error(`ft-nanite-baker failed (${run.status}): ${run.stderr || run.stdout}`);
  }
  return JSON.parse(String(run.stdout || '{}').trim());
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const pick = (flag, def = null) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def;
  };
  const stats = runRustFtNaniteBaker({
    inputObjPath: pick('--input'),
    outputFtvgPath: pick('--output'),
    subdiv: Number(pick('--subdiv', '4')),
    radius: Number(pick('--radius', '0.65')),
    displace: Number(pick('--displace', '0.14')),
    pageBytes: Number(pick('--page-bytes', '65536')),
  });
  process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
}
