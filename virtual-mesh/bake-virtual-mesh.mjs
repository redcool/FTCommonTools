#!/usr/bin/env node
// bake-virtual-mesh.mjs — VirtualMesh Rust 1.95 离线烘焙器 Node 调度包装（支持单物体/多核64m分块场景/内容哈希增量重烘，FTCommonTools v0.1.9.0 · <=115L）。
// 始终将 Cargo 编译产物定向至 FTCommonTools/tmp/ft-vm-baker-target，严守 CT_BIN = 0 零二进制入仓红线！

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BAKER_CRATE_DIR = path.join(__dirname, 'baker-rs');
const DEFAULT_TARGET_DIR = path.resolve(__dirname, '..', 'tmp', 'ft-vm-baker-target');

/**
 * 调用原生 Rust ft-virtual-mesh-baker（mode: 'asset' | 'scene' | 'incremental'）。
 */
export function runRustVirtualMeshBaker({
  mode = 'asset',
  inputObjPath = null,
  outputPath = null,
  outDir = null,
  subdiv = 4,
  radius = 0.65,
  displace = 0.14,
  chunkSize = 64,
  pageBytes = 65536,
  dirtyCx = null,
  dirtyCz = null,
  targetDir = DEFAULT_TARGET_DIR,
} = {}) {
  const exeName = process.platform === 'win32' ? 'ft-virtual-mesh-baker.exe' : 'ft-virtual-mesh-baker';
  const exePath = path.join(targetDir, 'release', exeName);

  const srcDir = path.join(BAKER_CRATE_DIR, 'src');
  let needsBuild = !fs.existsSync(exePath);
  if (!needsBuild && fs.existsSync(srcDir)) {
    const exeMtime = fs.statSync(exePath).mtimeMs;
    for (const f of fs.readdirSync(srcDir)) {
      if (f.endsWith('.rs') && fs.statSync(path.join(srcDir, f)).mtimeMs > exeMtime) { needsBuild = true; break; }
    }
  }
  if (needsBuild) {
    const build = spawnSync('cargo', ['build', '--release', '--target-dir', targetDir], {
      cwd: BAKER_CRATE_DIR, encoding: 'utf8', shell: false,
    });
    if (build.status !== 0) {
      throw new Error(`cargo build failed (${build.status}): ${build.stderr || build.stdout}`);
    }
  }

  const cliArgs = ['--mode', String(mode), '--page-bytes', String(pageBytes)];
  if (inputObjPath) cliArgs.push('--input', inputObjPath);
  else cliArgs.push('--subdiv', String(subdiv), '--radius', String(radius), '--displace', String(displace));
  if (outputPath) cliArgs.push('--output', outputPath);
  if (outDir) cliArgs.push('--out-dir', outDir, '--chunk-size', String(chunkSize));
  if (dirtyCx !== null && dirtyCx !== undefined) cliArgs.push('--dirty-cx', String(dirtyCx));
  if (dirtyCz !== null && dirtyCz !== undefined) cliArgs.push('--dirty-cz', String(dirtyCz));

  const run = spawnSync(exePath, cliArgs, { encoding: 'utf8', shell: false });
  if (run.status !== 0) {
    throw new Error(`ft-virtual-mesh-baker failed (${run.status}): ${run.stderr || run.stdout}`);
  }
  return JSON.parse(String(run.stdout || '{}').trim());
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const pick = (flag, def = null) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def;
  };
  const stats = runRustVirtualMeshBaker({
    mode: pick('--mode', 'asset'),
    inputObjPath: pick('--input'),
    outputPath: pick('--output'),
    outDir: pick('--out-dir'),
    subdiv: Number(pick('--subdiv', '4')),
    chunkSize: Number(pick('--chunk-size', '64')),
    pageBytes: Number(pick('--page-bytes', '65536')),
    dirtyCx: pick('--dirty-cx') !== null ? Number(pick('--dirty-cx')) : null,
    dirtyCz: pick('--dirty-cz') !== null ? Number(pick('--dirty-cz')) : null,
  });
  process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
}
