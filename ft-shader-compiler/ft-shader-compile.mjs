// ft-shader-compile.mjs — FT Shader Compiler Node/Rust Naga 离线桥接与 CLI 工具（自动调用 ft-naga-cli 输出 GLSL 300 es / HLSL / MSL，<=105L）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const NAGA_RS_DIR = path.join(SCRIPT_DIR, 'naga-rs');
const DEFAULT_NAGA_BIN = path.join(
  NAGA_RS_DIR,
  'target',
  'release',
  process.platform === 'win32' ? 'ft-naga-cli.exe' : 'ft-naga-cli',
);

/** 解析本机可用的 Rust Naga 可执行文件路径（优先本地 ft-naga-cli，其次系统 PATH 中的 naga）。 */
export function resolveNagaBinaryPath(explicitPath = null) {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath;
  if (fs.existsSync(DEFAULT_NAGA_BIN)) return DEFAULT_NAGA_BIN;
  return null;
}

/** 创建供 FtShaderCompiler 注入的 Rust Naga 调用器（stdin 喂规范 WGSL，stdout 取权威目标着色器）。 */
export function createRustNagaInvoker({ nagaBinPath = null, timeoutMs = 15000 } = {}) {
  const bin = resolveNagaBinaryPath(nagaBinPath);
  if (!bin) return null;
  return function invokeNaga({ wgsl, target = 'glsl300', stage = 'fragment', entryPoint = 'fsMain' }) {
    const res = spawnSync(bin, ['--target', target, '--stage', stage, '--entry', entryPoint], {
      input: wgsl,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.status !== 0) {
      return { ok: false, error: (res.stderr || res.error?.message || `exit ${res.status}`).trim() };
    }
    return { ok: true, code: res.stdout };
  };
}

/** 按需离线编译本地 Rust ft-naga-cli（仅需运行一次，产物位于 gitignored target/release/）。 */
export function buildRustNagaCli() {
  const r = spawnSync('cargo', ['build', '--release'], { cwd: NAGA_RS_DIR, encoding: 'utf8', stdio: 'pipe' });
  return { ok: r.status === 0, binPath: DEFAULT_NAGA_BIN, stderr: r.stderr || '' };
}
