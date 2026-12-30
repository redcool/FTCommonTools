// FtBuildDeployHelpers.js — 跨端打包与设备发布辅助子单元（<=250L，零跨模块 import，零第三方依赖）。
// 职责：5 平台 Profile 定义、工作区路径穿越守卫、局域网 IPv4 自动枚举、可选 adb devices 真机探测及小游戏适配壳生成。

import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const FT_BUILD_PROFILES = Object.freeze({
  web_static: Object.freeze({
    id: 'web_static',
    label: 'Web / HTML5 (离线包 + 局域网扫码)',
    platformFamily: 'web',
    supportsQr: true,
    supportsAdb: false,
  }),
  android_capacitor: Object.freeze({
    id: 'android_capacitor',
    label: 'Android (Capacitor + ADB 真机)',
    platformFamily: 'mobile',
    platformTarget: 'android',
    supportsQr: true,
    supportsAdb: true,
  }),
  ios_capacitor: Object.freeze({
    id: 'ios_capacitor',
    label: 'iOS (Capacitor + Xcode)',
    platformFamily: 'mobile',
    platformTarget: 'ios',
    supportsQr: true,
    supportsAdb: false,
  }),
  desktop_tauri: Object.freeze({
    id: 'desktop_tauri',
    label: 'PC / Steam / SteamDeck (Tauri 2 · 1280×800)',
    platformFamily: 'desktop',
    defaultWindow: Object.freeze({ width: 1280, height: 800 }),
    supportsQr: false,
    supportsAdb: false,
  }),
  minigame_adapter: Object.freeze({
    id: 'minigame_adapter',
    label: '微信 / 抖音小游戏适配壳 (4MB 主包预算)',
    platformFamily: 'minigame',
    supportsQr: true,
    supportsAdb: false,
  }),
});

const VIRTUAL_IFACE_PATTERN = /vethernet|wsl|docker|vmware|vbox|virtualbox|hyper-v|loopback|tailscale|tun|tap/i;
const SAFE_ADB_SERIAL_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

/** 创建带 HTTP 状态码的路径穿越拦截错误。 */
function createPathTraversalError(message) {
  const err = new Error(message);
  err.code = 'FORBIDDEN_PATH_TRAVERSAL';
  err.statusCode = 403;
  return err;
}

/** 校验目标目录严格位于工作区根目录白名单之内，拦截任何 `..`、空字节或跨目录越界。 */
export function resolveSafeWorkspacePath(rawTargetPath, allowedWorkspaceRoot, label = 'projectRoot') {
  const wsRoot = path.resolve(allowedWorkspaceRoot);
  const raw = String(rawTargetPath ?? '').trim();
  if (!raw) throw createPathTraversalError(`${label} 不能为空`);
  if (/[\0\r\n]/.test(raw)) throw createPathTraversalError(`${label} 包含非法控制字符`);
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(wsRoot, raw);
  if (resolved !== wsRoot && !resolved.startsWith(`${wsRoot}${path.sep}`)) {
    throw createPathTraversalError(`安全拦截：${label} 越出工作区白名单根目录（禁止路径穿越）`);
  }
  return resolved;
}

/** 校验相对文件路径严格位于项目根目录之内（供 entryHtml / scenesInBuild 使用）。 */
export function validateSafeProjectRelativeFile(rawRelPath, projectRootDirectory, label = 'scenePath') {
  const projRoot = path.resolve(projectRootDirectory);
  const raw = String(rawRelPath ?? '').trim();
  if (!raw || /[\0\r\n]/.test(raw)) throw createPathTraversalError(`${label} 非法或为空`);
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    throw createPathTraversalError(`安全拦截：${label} 禁止绝对路径或盘符`);
  }
  const normalized = raw.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw createPathTraversalError(`安全拦截：${label} 禁止路径穿越段（.. / .）`);
  }
  const resolved = path.resolve(projRoot, normalized);
  if (resolved === projRoot || !resolved.startsWith(`${projRoot}${path.sep}`)) {
    throw createPathTraversalError(`安全拦截：${label} 超出项目根目录`);
  }
  return { normalizedPosix: normalized, resolvedPath: resolved };
}

/** 自动枚举本机局域网 IPv4 地址（过滤回环与 169.254 链路本地，优先物理网卡 192.168.* / 10.*）。 */
export function enumerateLanIpv4Addresses(networkInterfacesFn = os.networkInterfaces) {
  const ifaces = (typeof networkInterfacesFn === 'function' ? networkInterfacesFn() : null) || {};
  const candidates = [];
  for (const [ifaceName, list] of Object.entries(ifaces)) {
    if (!Array.isArray(list)) continue;
    const isVirtual = VIRTUAL_IFACE_PATTERN.test(ifaceName);
    for (const item of list) {
      if (!item || item.internal) continue;
      const fam = String(item.family || '');
      if (fam !== 'IPv4' && fam !== '4') continue;
      const addr = String(item.address || '').trim();
      if (!addr || addr.startsWith('127.') || addr.startsWith('169.254.')) continue;
      let score = isVirtual ? 0 : 50;
      if (addr.startsWith('192.168.')) score += 30;
      else if (addr.startsWith('10.')) score += 20;
      else if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(addr)) score += 15;
      else score += 5;
      candidates.push({ address: addr, interfaceName: ifaceName, virtual: isVirtual, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
  const seen = new Set();
  const addresses = [];
  for (const c of candidates) {
    if (!seen.has(c.address)) {
      seen.add(c.address);
      addresses.push(c.address);
    }
  }
  return {
    addresses,
    primaryIp: addresses[0] || '127.0.0.1',
    interfaces: candidates,
  };
}

function parseAdbDevicesOutput(stdoutText, port, previewRelPath) {
  const lines = String(stdoutText || '').split(/\r?\n/);
  const devices = [];
  const safePort = Math.max(1, Math.min(65535, Math.floor(Number(port) || 4180)));
  const cleanRel = String(previewRelPath || '/').replace(/^\/+/, '');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue;
    const parts = line.split(/\s+/);
    const serial = parts[0] || '';
    const state = parts[1] || 'unknown';
    if (!SAFE_ADB_SERIAL_PATTERN.test(serial)) continue;
    const meta = {};
    for (let i = 2; i < parts.length; i += 1) {
      const idx = parts[i].indexOf(':');
      if (idx > 0) meta[parts[i].slice(0, idx)] = parts[i].slice(idx + 1);
    }
    const localForwardedUrl = `http://127.0.0.1:${safePort}/${cleanRel}`;
    devices.push({
      serial,
      state,
      online: state === 'device',
      model: meta.model || 'Android_Device',
      product: meta.product || '',
      transportId: meta.transport_id || '',
      reverseCommand: `adb -s ${serial} reverse tcp:${safePort} tcp:${safePort}`,
      openUrlCommand: `adb -s ${serial} shell am start -a android.intent.action.VIEW -d "${localForwardedUrl}"`,
      installApkCommand: `adb -s ${serial} install -r capacitor-shell/android/app/build/outputs/apk/debug/app-debug.apk`,
    });
  }
  return devices;
}

/** 可选探测本机 `adb devices -l` 真机列表（零 shell 拼接，未安装 adb 时优雅返回 adbAvailable:false）。 */
export function probeAdbDevices(options = {}) {
  const runner = typeof options.execFileFn === 'function' ? options.execFileFn : execFile;
  const timeoutMs = Math.max(300, Math.min(8000, Number(options.timeoutMs) || 2200));
  return new Promise((resolve) => {
    try {
      runner('adb', ['devices', '-l'], { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
        if (error) {
          resolve({
            adbAvailable: false,
            devices: [],
            reason: error.code === 'ENOENT' ? 'adb_not_installed' : String(error.message || 'adb_probe_failed'),
          });
          return;
        }
        const devices = parseAdbDevicesOutput(stdout, options.port, options.previewPath);
        resolve({ adbAvailable: true, devices, reason: 'ok' });
      });
    } catch (syncError) {
      resolve({ adbAvailable: false, devices: [], reason: String(syncError?.message || 'adb_exec_error') });
    }
  });
}

/** 生成微信/抖音小游戏适配壳配置骨架（minigame-shell/）。 */
export async function generateMinigameAdapterSkeleton(options) {
  const shellConfig = options.shellConfig;
  const minigameDirectory = path.join(path.resolve(options.shellRootDirectory), 'minigame-shell');
  await mkdir(minigameDirectory, { recursive: true });

  const orientation = shellConfig.mobile?.orientation === 'portrait' ? 'portrait' : 'landscape';
  const gameJson = {
    deviceOrientation: orientation,
    showStatusBar: !shellConfig.mobile?.statusBarHidden,
    networkTimeout: { request: 10000, connectSocket: 10000, uploadFile: 20000, downloadFile: 20000 },
    subpackages: [],
  };
  const wxProjectJson = {
    appid: 'touristappid',
    projectname: shellConfig.projectId,
    compileType: 'game',
    libVersion: '3.5.0',
    setting: { es6: true, minified: true, urlCheck: true, enhance: true },
  };
  const ttProjectJson = {
    appid: 'tt_sandbox_appid',
    projectname: shellConfig.projectId,
    compileType: 'game',
  };
  const adapterManifest = {
    schemaVersion: '1.0.0',
    platform: 'minigame_adapter',
    targets: ['wechat_minigame', 'douyin_minigame'],
    projectId: shellConfig.projectId,
    productName: shellConfig.productName,
    version: shellConfig.version,
    webBundleDir: '../dist-web',
    entryHtml: shellConfig.entryHtml,
    mainPackageLimitBytes: 4 * 1024 * 1024,
  };
  const bootstrapJs = [
    '// FT MiniGame Adapter Bootstrap — 挂载 WebGL2/Canvas 适配层后引导 dist-web 核心逻辑',
    `export const FT_MINIGAME_META = ${JSON.stringify({ projectId: shellConfig.projectId, version: shellConfig.version })};`,
    '',
  ].join('\n');

  const files = [
    ['game.json', `${JSON.stringify(gameJson, null, 2)}\n`],
    ['project.config.json', `${JSON.stringify(wxProjectJson, null, 2)}\n`],
    ['tt.project.json', `${JSON.stringify(ttProjectJson, null, 2)}\n`],
    ['minigame-adapter-manifest.json', `${JSON.stringify(adapterManifest, null, 2)}\n`],
    ['game.js', bootstrapJs],
  ];
  const generatedFiles = [];
  for (const [rel, content] of files) {
    await writeFile(path.join(minigameDirectory, rel), content, 'utf8');
    generatedFiles.push(rel);
  }
  return { minigameDirectory, generatedFiles };
}

export const PREVIEW_MIME_BY_EXT = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wgsl': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.ktx2': 'image/ktx2', '.glb': 'model/gltf-binary', '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream', '.ftvm': 'application/octet-stream', '.ftaud': 'application/octet-stream',
});

export function formatCompactBuildTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function isLoopbackRemoteAddr(addr) {
  const clean = String(addr || '').trim().toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1' || clean === 'localhost';
}

export function readBuildJsonBody(request, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0, over = false;
    request.on('data', (chunk) => {
      if (over) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) { over = true; resolve({ ok: false, statusCode: 413, error: '请求体过大' }); return; }
      chunks.push(buf);
    });
    request.on('end', () => {
      if (over) return;
      try { resolve({ ok: true, data: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }); }
      catch (err) { resolve({ ok: false, statusCode: 400, error: `JSON 解析失败：${err.message}` }); }
    });
    request.on('error', (err) => { if (!over) reject(err); });
  });
}

export function writeBuildJsonResponse(response, statusCode, payload) {
  const buf = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(buf.byteLength),
  });
  response.end(buf);
}
