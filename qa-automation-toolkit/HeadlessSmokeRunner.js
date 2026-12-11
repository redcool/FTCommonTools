// HeadlessSmokeRunner.js — 本地静态服自动拉起、Chrome CDP 无头冒烟巡检（1280x800 WebGL2 保底 + 390x844 手机竖屏）、
// 无商业素材回退模拟（--no-commercial + CDP 断连拦截）、显存长跑采样与 blur 失焦防卡键探测。
// 零第三方依赖，仅使用 Node 18+ 内置模块与本机 Chrome/Edge。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeMemoryGrowthSeries,
  buildBrowserProbeInjectionScript,
  normalizeProbeMetrics,
} from './QaProbeProtocol.js';

export const DEFAULT_SMOKE_VIEWPORTS = Object.freeze([
  { id: 'steamdeck-webgl2', label: 'SteamDeck WebGL2 保底 (1280×800)', width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
  { id: 'mobile-portrait', label: '手机竖屏 (390×844)', width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
]);

export const DEFAULT_EDITOR_CHECK_THRESHOLDS = Object.freeze({
  minAgentCanvasAreaRatio: 0.80,
  maxAspectRatioError: 0.02,
});

const EDITOR_REQUEST_PATH_PATTERN = /(?:^|\/)(?:ft-editor|editor)(?:\/|$)/i;
const EDITOR_DEV_SCRIPT_URL_PATTERN = /\.(?:ft-)?editor\.dev\.(?:js|mjs)(?:[?#]|$)/i;

/**
 * 判断网络请求 URL 是否命中开发期编辑器资源（editor/、ft-editor/ 或 *.ft-editor.dev.js / *.editor.dev.js）。
 * @param {string} requestUrl - 完整或相对请求 URL。
 * @returns {boolean} 命中编辑器资源返回 true。
 */
export function isEditorAssetRequestUrl(requestUrl) {
  const raw = String(requestUrl || '').trim();
  if (!raw) return false;
  let pathname = raw;
  try {
    pathname = new URL(raw).pathname;
  } catch {
    pathname = raw.split(/[?#]/)[0];
  }
  return EDITOR_REQUEST_PATH_PATTERN.test(pathname) || EDITOR_DEV_SCRIPT_URL_PATTERN.test(raw);
}

/**
 * 纯计算评估 `--editor-check` 采集的页面 DOM 与网络快照（无 DOM 依赖，可供单测与无头 CDP 共用）。
 * 覆盖：
 * - `normal`：普通 URL 严格 0 条 `editor/` / `ft-editor/` 请求；
 * - `editor-human`（`?ftEditor=1`）：`#ftEdCanvas` 存在且 1:1 零拉伸（比例误差 <= 0.02）、`window.__ftEditor` 与 `commandBridge` 方法存活；
 * - `editor-agent`（`?ftEditor=1&layout=agent`）：除上述全部校验外，额外断言 `#ftEdCanvas` 真实 `getBoundingClientRect()` 面积占比 >= 0.80。
 * @param {object} snapshot - 页面采集快照。
 * @param {'normal' | 'editor-human' | 'editor-agent'} snapshot.mode - 校验模式。
 * @param {number} [snapshot.viewportWidth] - 视口逻辑宽度。
 * @param {number} [snapshot.viewportHeight] - 视口逻辑高度。
 * @param {{ found?: boolean, rectWidth?: number, rectHeight?: number, bufferWidth?: number, bufferHeight?: number }} [snapshot.canvas] - `#ftEdCanvas` 实测几何尺寸。
 * @param {{ hasFtEditor?: boolean, hasCommandBridge?: boolean, commandBridgeMethods?: string[] }} [snapshot.editorBridge] - `window.__ftEditor` 桥接探测结果。
 * @param {string[]} [snapshot.editorRequestUrls] - 该模式下观测到的编辑器资源请求列表。
 * @param {{ minAgentCanvasAreaRatio?: number, maxAspectRatioError?: number }} [thresholds] - 可选阈值覆盖。
 * @returns {{
 *   passed: boolean,
 *   mode: string,
 *   areaRatio: number,
 *   cssAspect: number,
 *   bufferAspect: number,
 *   aspectRatioError: number,
 *   hasFtEditor: boolean,
 *   hasCommandBridge: boolean,
 *   commandBridgeMethodCount: number,
 *   editorRequestCount: number,
 *   editorRequestUrls: string[],
 *   failures: string[]
 * }} 结构化断言结果。
 */
export function evaluateEditorDomInspection(snapshot, thresholds = {}) {
  const mode = String(snapshot?.mode || 'normal');
  const minAgentCanvasAreaRatio = Number.isFinite(thresholds.minAgentCanvasAreaRatio)
    ? thresholds.minAgentCanvasAreaRatio
    : DEFAULT_EDITOR_CHECK_THRESHOLDS.minAgentCanvasAreaRatio;
  const maxAspectRatioError = Number.isFinite(thresholds.maxAspectRatioError)
    ? thresholds.maxAspectRatioError
    : DEFAULT_EDITOR_CHECK_THRESHOLDS.maxAspectRatioError;

  const rawRequestUrls = Array.isArray(snapshot?.editorRequestUrls) ? snapshot.editorRequestUrls : [];
  const editorRequestUrls = rawRequestUrls.filter((url) => isEditorAssetRequestUrl(url));
  const failures = [];

  if (mode === 'normal') {
    if (editorRequestUrls.length > 0) {
      failures.push(
        `普通运行 URL 严禁请求开发期编辑器资源，实际命中 ${editorRequestUrls.length} 条：${editorRequestUrls.slice(0, 3).join(', ')}`
      );
    }
    return {
      passed: failures.length === 0,
      mode,
      areaRatio: 0,
      cssAspect: 0,
      bufferAspect: 0,
      aspectRatioError: 0,
      hasFtEditor: false,
      hasCommandBridge: false,
      commandBridgeMethodCount: 0,
      editorRequestCount: editorRequestUrls.length,
      editorRequestUrls,
      failures,
    };
  }

  const viewportWidth = Number(snapshot?.viewportWidth) || 0;
  const viewportHeight = Number(snapshot?.viewportHeight) || 0;
  const canvas = snapshot?.canvas && typeof snapshot.canvas === 'object' ? snapshot.canvas : {};
  const rectWidth = Number(canvas.rectWidth) || 0;
  const rectHeight = Number(canvas.rectHeight) || 0;
  const bufferWidth = Number(canvas.bufferWidth) || 0;
  const bufferHeight = Number(canvas.bufferHeight) || 0;
  const canvasFound = Boolean(canvas.found) && rectWidth > 0 && rectHeight > 0;

  const viewportArea = viewportWidth * viewportHeight;
  const areaRatio = viewportArea > 0 && canvasFound
    ? Number(((rectWidth * rectHeight) / viewportArea).toFixed(4))
    : 0;
  const cssAspect = rectWidth > 0 && rectHeight > 0 ? Number((rectWidth / rectHeight).toFixed(4)) : 0;
  const bufferAspect = bufferWidth > 0 && bufferHeight > 0 ? Number((bufferWidth / bufferHeight).toFixed(4)) : 0;
  const aspectRatioError = cssAspect > 0 && bufferAspect > 0
    ? Number(Math.abs(bufferAspect / cssAspect - 1).toFixed(4))
    : 1;

  const bridge = snapshot?.editorBridge && typeof snapshot.editorBridge === 'object' ? snapshot.editorBridge : {};
  const hasFtEditor = Boolean(bridge.hasFtEditor);
  const commandBridgeMethods = Array.isArray(bridge.commandBridgeMethods)
    ? bridge.commandBridgeMethods.map((m) => String(m || '').trim()).filter(Boolean)
    : [];
  const hasCommandBridge = Boolean(bridge.hasCommandBridge) && commandBridgeMethods.length > 0;

  if (!canvasFound) {
    failures.push('#ftEdCanvas 缺失或真实 DOM 尺寸为 0');
  }
  if (bufferWidth <= 0 || bufferHeight <= 0) {
    failures.push(`#ftEdCanvas backing-store 尺寸无效（${bufferWidth}x${bufferHeight}）`);
  } else if (canvasFound && aspectRatioError > maxAspectRatioError) {
    failures.push(
      `#ftEdCanvas 像素比拉伸超限：backing=${bufferWidth}x${bufferHeight} (aspect=${bufferAspect}) vs css=${Math.round(rectWidth)}x${Math.round(rectHeight)} (aspect=${cssAspect})，误差 ${aspectRatioError} > ${maxAspectRatioError}`
    );
  }
  if (mode === 'editor-agent' && areaRatio < minAgentCanvasAreaRatio) {
    failures.push(
      `Agent 布局下 #ftEdCanvas 真实 DOM 面积占比不足：${(areaRatio * 100).toFixed(1)}% < ${(minAgentCanvasAreaRatio * 100).toFixed(0)}%`
    );
  }
  if (!hasFtEditor) {
    failures.push('window.__ftEditor 未挂载');
  }
  if (!hasCommandBridge) {
    failures.push('window.__ftEditor.commandBridge 缺失或无可调用方法');
  }

  return {
    passed: failures.length === 0,
    mode,
    areaRatio,
    cssAspect,
    bufferAspect,
    aspectRatioError,
    hasFtEditor,
    hasCommandBridge,
    commandBridgeMethodCount: commandBridgeMethods.length,
    editorRequestCount: editorRequestUrls.length,
    editorRequestUrls,
    failures,
  };
}

const COMMERCIAL_BLOCK_PATTERNS = Object.freeze([
  '*://127.0.0.1:*/shared-assets/*',
  '*://localhost:*/shared-assets/*',
  '*://127.0.0.1:*/assets/models/synty/*',
  '*://127.0.0.1:*/assets/textures/synty/*',
  '*://127.0.0.1:*/assets/audio/commercial/*',
]);

export const FALLBACK_MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wgsl': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.glb': 'model/gltf-binary',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ktx2': 'image/ktx2',
  '.svg': 'image/svg+xml',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wasm': 'application/wasm',
});

function sleepMilliseconds(durationMs) {
  return new Promise((resolve) => setTimeout(resolve, durationMs));
}

/**
 * 探测本机可用的 Chrome 或 Edge 浏览器可执行文件路径。
 * @param {string} [explicitPath] - 可选显式指定路径。
 * @returns {string} 浏览器可执行文件路径。
 */
export function resolveHeadlessBrowserBinary(explicitPath = '') {
  const candidates = [
    explicitPath,
    process.env.FT_QA_CHROME_BIN || '',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error('未在本机找到 Chrome/Edge，请通过 --chrome-bin 或环境变量 FT_QA_CHROME_BIN 指定路径');
}

/**
 * 为缺失 tools/dev-server.mjs 的项目或 dist 目录启动内置零依赖静态 HTTP 服务。
 * @param {string} serveRootDirectory - 静态根目录。
 * @param {boolean} simulateNoCommercial - 是否屏蔽商业资产路径。
 * @returns {Promise<{ url: string, close: () => Promise<void> }>} 服务句柄。
 */
export function startFallbackStaticServer(serveRootDirectory, simulateNoCommercial = false) {
  const resolvedRoot = path.resolve(serveRootDirectory);
  const blockedPrefixes = ['/shared-assets/', '/assets/models/synty/', '/assets/textures/synty/', '/assets/audio/commercial/'];

  const server = http.createServer((request, response) => {
    const pathname = decodeURIComponent((request.url || '/').split('?')[0]);
    if (pathname === '/__asset-availability.json') {
      const payload = JSON.stringify({
        commercialAssetsEnabled: !simulateNoCommercial,
        commercialDisabled: simulateNoCommercial,
        sharedAssetsDirectoryPresent: false,
        availableUrls: {},
      });
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(payload);
      return;
    }
    if (simulateNoCommercial && blockedPrefixes.some((prefix) => pathname.startsWith(prefix))) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Commercial Assets Blocked By QA Simulator');
      return;
    }
    const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const fullPath = path.resolve(resolvedRoot, relativePath);
    if (fullPath !== resolvedRoot && !fullPath.startsWith(`${resolvedRoot}${path.sep}`)) {
      response.writeHead(403);
      response.end('403 Forbidden');
      return;
    }
    let targetPath = fullPath;
    try {
      const fileStat = fs.statSync(targetPath);
      if (fileStat.isDirectory()) targetPath = path.join(targetPath, 'index.html');
      const bytes = fs.readFileSync(targetPath);
      const extension = path.extname(targetPath).toLowerCase();
      response.writeHead(200, {
        'Content-Type': FALLBACK_MIME_TYPES[extension] || 'application/octet-stream',
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'no-store',
      });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    } catch {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('404 Not Found');
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

/**
 * 启动目标项目的 tools/dev-server.mjs（优先）或退化为内置静态服务器，自动解析监听地址并确保可安全清理。
 * @param {object} options - 启动选项。
 * @param {string} options.repositoryRoot - 项目根目录。
 * @param {boolean} [options.simulateNoCommercial] - 是否启用无商业素材回退模拟。
 * @param {number} [options.preferredPort] - 可选隔离端口（避免与开发端口冲突）。
 * @returns {Promise<{ url: string, serverMode: string, close: () => Promise<void> }>} 服务句柄。
 */
export async function launchProjectTargetServer(options) {
  const repositoryRoot = path.resolve(options.repositoryRoot);
  const simulateNoCommercial = Boolean(options.simulateNoCommercial);
  const devServerScript = path.join(repositoryRoot, 'tools', 'dev-server.mjs');
  const randomPort = options.preferredPort || (14000 + Math.floor(Math.random() * 15000));

  if (!fs.existsSync(devServerScript)) {
    const serveRoot = fs.existsSync(path.join(repositoryRoot, 'engine', 'index.html'))
      ? path.join(repositoryRoot, 'engine')
      : repositoryRoot;
    const fallback = await startFallbackStaticServer(serveRoot, simulateNoCommercial);
    return { url: fallback.url, serverMode: 'builtin-static-fallback', close: fallback.close };
  }

  const devServerArgs = [devServerScript, '--port', String(randomPort)];
  if (simulateNoCommercial) {
    devServerArgs.push('--no-commercial');
  }

  const childProcess = spawn(process.execPath, devServerArgs, {
    cwd: repositoryRoot,
    env: Object.assign({}, process.env, { PORT: String(randomPort) }),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stdoutBuffer = '';
  let stderrBuffer = '';
  let discoveredUrl = '';

  const urlRegex = /http:\/\/127\.0\.0\.1:(\d+)(\/[^\s\]]*)?/;
  childProcess.stdout.setEncoding('utf8');
  childProcess.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk;
    const match = urlRegex.exec(stdoutBuffer);
    if (match && !discoveredUrl) {
      discoveredUrl = `http://127.0.0.1:${match[1]}/`;
    }
  });
  childProcess.stderr.setEncoding('utf8');
  childProcess.stderr.on('data', (chunk) => {
    stderrBuffer += chunk;
  });

  let exitedEarly = false;
  childProcess.once('exit', () => {
    exitedEarly = true;
  });

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !discoveredUrl && !exitedEarly) {
    await sleepMilliseconds(150);
  }

  if (!discoveredUrl) {
    // 若 dev-server 没有打印 URL，直接探测 randomPort 是否已可访问
    try {
      const response = await fetch(`http://127.0.0.1:${randomPort}/`);
      if (response.status < 500) {
        discoveredUrl = `http://127.0.0.1:${randomPort}/`;
      }
    } catch {
      // ignore
    }
  }

  const closeProcess = async () => {
    try {
      if (!childProcess.killed) {
        childProcess.kill();
      }
    } catch {
      // ignore
    }
    await sleepMilliseconds(150);
  };

  if (!discoveredUrl) {
    await closeProcess();
    throw new Error(`启动项目开发服务器失败（${devServerScript}）：${stderrBuffer.trim() || stdoutBuffer.trim() || '未监听端口'}`);
  }

  return {
    url: discoveredUrl,
    serverMode: 'project-dev-server',
    close: closeProcess,
  };
}

/**
 * 封装轻量 Chrome DevTools Protocol (CDP) 客户端，零第三方依赖（基于 Node 22+ 内置 WebSocket）。
 * @param {string} wsUrl - 页面调试 WebSocket URL。
 * @returns {Promise<{
 *   send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>,
 *   evaluate: (expression: string) => Promise<unknown>,
 *   onEvent: (method: string, handler: (params: Record<string, unknown>) => void) => void,
 *   close: () => void
 * }>} CDP 会话对象。
 */
async function connectCdpSession(wsUrl) {
  const socket = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });

  let nextMessageId = 1;
  const pendingRequests = new Map();
  const eventListeners = new Map();

  socket.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (message.id && pendingRequests.has(message.id)) {
      const { resolve, reject } = pendingRequests.get(message.id);
      pendingRequests.delete(message.id);
      if (message.error) reject(new Error(message.error.message || 'CDP error'));
      else resolve(message.result || {});
      return;
    }
    if (message.method && eventListeners.has(message.method)) {
      for (const listener of eventListeners.get(message.method)) {
        try {
          listener(message.params || {});
        } catch {
          // 忽略监听器内部非致命错误
        }
      }
    }
  };

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextMessageId;
      nextMessageId += 1;
      pendingRequests.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result && result.exceptionDetails) {
      throw new Error(`页面脚本执行异常：${JSON.stringify(result.exceptionDetails.text || result.exceptionDetails)}`);
    }
    return result && result.result ? result.result.value : undefined;
  };

  const onEvent = (method, handler) => {
    if (!eventListeners.has(method)) eventListeners.set(method, []);
    eventListeners.get(method).push(handler);
  };

  const close = () => {
    try {
      socket.close();
    } catch {
      // ignore
    }
  };

  return { send, evaluate, onEvent, close };
}

/**
 * 对单个项目执行无头 Chrome WebGL2 冒烟巡检（1280×800 + 390×844）、显存多轮采样、blur 防卡键探测与可选无商业素材回退模拟。
 * @param {object} options - 冒烟配置。
 * @param {string} options.repositoryRoot - 目标项目根目录。
 * @param {number} [options.dwellMs] - 每个视口驻留采样毫秒数（默认 5000）。
 * @param {number} [options.memoryRounds] - 连续重开/刷新显存采样轮次（默认 0，设置 10 开启长跑采样）。
 * @param {boolean} [options.simulateNoCommercial] - 是否启用无商业素材回退模拟。
 * @param {boolean} [options.editorCheck] - 是否启用 `--editor-check` 真实 DOM 与网络隔离断言（校验普通页 0 条编辑器请求，及 `?ftEditor=1` / `?ftEditor=1&layout=agent` 画布占比/像素比/桥接）。
 * @param {string} [options.chromeBin] - 可选浏览器路径。
 * @param {Array<{ id: string, label: string, width: number, height: number, deviceScaleFactor: number, mobile: boolean }>} [options.viewports] - 自定义视口列表。
 * @returns {Promise<Record<string, unknown>>} 完整冒烟与采样报告。
 */
export async function runHeadlessBrowserSmoke(options) {
  const repositoryRoot = path.resolve(options.repositoryRoot);
  const repositoryName = path.basename(repositoryRoot);
  const dwellMs = Math.max(1500, Number(options.dwellMs) || 5000);
  const memoryRounds = Math.max(0, Number(options.memoryRounds) || 0);
  const simulateNoCommercial = Boolean(options.simulateNoCommercial);
  const editorCheckEnabled = Boolean(options.editorCheck);
  const viewports = Array.isArray(options.viewports) && options.viewports.length > 0
    ? options.viewports
    : DEFAULT_SMOKE_VIEWPORTS;

  const chromeBinary = resolveHeadlessBrowserBinary(options.chromeBin || '');
  const temporaryProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-qa-chrome-'));
  const debuggingPort = 19220 + Math.floor(Math.random() * 1000);
  const targetServer = await launchProjectTargetServer({
    repositoryRoot,
    simulateNoCommercial,
  });

  // 关键参数：--disable-webgpu + --disable-features=WebGPU 强制验证 SteamDeck / 旧端 WebGL2 保底链路
  const chromeArgs = [
    '--headless=new',
    '--no-sandbox',
    '--disable-webgpu',
    '--disable-features=WebGPU',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    `--user-data-dir=${temporaryProfileDir}`,
    `--remote-debugging-port=${debuggingPort}`,
    '--window-size=1280,800',
    'about:blank',
  ];

  const chromeProcess = spawn(chromeBinary, chromeArgs, {
    stdio: 'ignore',
    windowsHide: true,
  });

  let cdp = null;
  try {
    let targetPage = null;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        const listResponse = await fetch(`http://127.0.0.1:${debuggingPort}/json/list`);
        const pages = await listResponse.json();
        targetPage = pages.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
        if (targetPage) break;
      } catch {
        // wait for DevTools
      }
      await sleepMilliseconds(150);
    }
    if (!targetPage) {
      throw new Error('无头 Chrome DevTools 调试通道启动超时');
    }

    cdp = await connectCdpSession(targetPage.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source:
        'try { Object.defineProperty(Navigator.prototype, "gpu", { configurable: true, get: function () { return undefined; } }); } catch (e) {}\n' +
        buildBrowserProbeInjectionScript(),
    });

    const interceptedCommercialUrls = [];
    if (simulateNoCommercial) {
      await cdp.send('Fetch.enable', {
        patterns: COMMERCIAL_BLOCK_PATTERNS.map((urlPattern) => ({ urlPattern, requestStage: 'Request' })),
      });
      cdp.onEvent('Fetch.requestPaused', (params) => {
        interceptedCommercialUrls.push(params.request ? params.request.url : '');
        cdp.send('Fetch.failRequest', {
          requestId: params.requestId,
          errorReason: 'BlockedByClient',
        }).catch(() => {});
      });
    }

    let currentErrors = [];
    let currentPageErrors = [];
    let currentHttpFailures = [];
    let currentEditorRequests = [];

    cdp.onEvent('Network.requestWillBeSent', (params) => {
      const requestUrl = String(params?.request?.url || '');
      if (isEditorAssetRequestUrl(requestUrl)) {
        currentEditorRequests.push(requestUrl);
      }
    });

    cdp.onEvent('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      const message =
        (details.exception && details.exception.description) ||
        details.text ||
        'Uncaught page exception';
      currentPageErrors.push(String(message).slice(0, 300));
    });

    cdp.onEvent('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const text = (params.args || [])
          .map((arg) => arg.value ?? arg.description ?? '')
          .join(' ')
          .trim();
        currentErrors.push(text.slice(0, 300) || 'console.error');
      }
    });

    cdp.onEvent('Network.responseReceived', (params) => {
      const responseInfo = params.response || {};
      if (Number(responseInfo.status) >= 400) {
        const responseUrl = String(responseInfo.url || '');
        // 在无商业素材回退模拟模式下，主动拦截的商业路径 404 不计为致命 HTTP 故障（但记录在拦截清单）
        if (
          simulateNoCommercial &&
          (/\/shared-assets\//i.test(responseUrl) || /\/assets\/(?:models|textures|audio)\//i.test(responseUrl))
        ) {
          return;
        }
        if (/\/favicon\.ico$/i.test(responseUrl)) {
          return;
        }
        currentHttpFailures.push({
          status: responseInfo.status,
          url: responseUrl,
        });
      }
    });

    const viewportReports = [];
    const normalModeEditorRequests = [];

    for (const viewport of viewports) {
      currentErrors = [];
      currentPageErrors = [];
      currentHttpFailures = [];
      currentEditorRequests = [];

      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: viewport.deviceScaleFactor,
        mobile: viewport.mobile,
      });

      await cdp.send('Page.navigate', { url: targetServer.url });
      await sleepMilliseconds(dwellMs);

      const inspection = await cdp.evaluate(`(() => {
        const probe = window.__FT_QA_PROBE__ && typeof window.__FT_QA_PROBE__.getMetrics === 'function'
          ? window.__FT_QA_PROBE__.getMetrics()
          : null;
        const canvas = document.querySelector('canvas');
        const canvasRect = canvas ? canvas.getBoundingClientRect() : null;
        const overflowX = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);

        // 模拟按下 KeyW 后窗口失焦（blur），探测是否抛异常并记录 blur 防卡键监听状态
        let blurDispatchError = '';
        try {
          window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW', key: 'w', bubbles: true }));
          window.dispatchEvent(new Event('blur'));
          document.dispatchEvent(new Event('visibilitychange'));
        } catch (err) {
          blurDispatchError = String(err && err.message || err);
        }

        // 检查 WebGPU 是否确实处于禁用状态（确认走 WebGL2 保底）
        const hasCanvas = Boolean(canvas && canvasRect && canvasRect.width > 0 && canvasRect.height > 0);
        return {
          title: document.title || '',
          hasCanvas,
          canvasWidth: canvasRect ? Math.round(canvasRect.width) : 0,
          canvasHeight: canvasRect ? Math.round(canvasRect.height) : 0,
          overflowX,
          webGpuDisabled: !navigator.gpu,
          probe,
          blurDispatchError,
        };
      })()`);

      const normalizedMetrics = normalizeProbeMetrics(inspection && inspection.probe ? inspection.probe : {});
      const viewportPassed =
        currentErrors.length === 0 &&
        currentPageErrors.length === 0 &&
        currentHttpFailures.length === 0 &&
        Boolean(inspection && inspection.hasCanvas);
      for (const editorReqUrl of currentEditorRequests) {
        normalModeEditorRequests.push(editorReqUrl);
      }

      viewportReports.push({
        viewportId: viewport.id,
        label: viewport.label,
        width: viewport.width,
        height: viewport.height,
        passed: viewportPassed,
        title: inspection ? inspection.title : '',
        hasCanvas: Boolean(inspection && inspection.hasCanvas),
        canvasSize: inspection ? `${inspection.canvasWidth}x${inspection.canvasHeight}` : '0x0',
        horizontalOverflowPx: inspection ? inspection.overflowX : 0,
        webGpuDisabled: Boolean(inspection && inspection.webGpuDisabled),
        blurGuardInstalled: Boolean(inspection && inspection.probe && inspection.probe.blurGuardInstalled),
        blurDispatchError: inspection ? inspection.blurDispatchError : '',
        metrics: normalizedMetrics,
        consoleErrors: currentErrors.slice(),
        pageErrors: currentPageErrors.slice(),
        httpFailures: currentHttpFailures.slice(),
      });
    }

    // 可选：连续 N 轮刷新/重开显存长跑采样（默认 1280x800 视口）
    const memorySamples = [];
    let memoryAnalysis = null;
    if (memoryRounds >= 2) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      for (let round = 1; round <= memoryRounds; round += 1) {
        await cdp.send('Page.reload', { ignoreCache: true });
        await sleepMilliseconds(1200);
        const rawSample = await cdp.evaluate(`(() => {
          const p = window.__ftProfiler && typeof window.__ftProfiler.getSnapshot === 'function'
            ? window.__ftProfiler.getSnapshot()
            : null;
          if (p && typeof p === 'object') {
            const mem = p.gpuMemory || p.memory || (p.renderer && p.renderer.info && p.renderer.info.memory) || {};
            return {
              geometries: Number(mem.geometries) || 0,
              textures: Number(mem.textures) || 0,
              drawCalls: Number(p.drawCalls) || 0,
              fps: Number(p.fps) || 0
            };
          }
          const m = window.__FT_QA_PROBE__ && window.__FT_QA_PROBE__.getMetrics ? window.__FT_QA_PROBE__.getMetrics() : null;
          return m ? {
            geometries: m.renderer && m.renderer.info && m.renderer.info.memory ? m.renderer.info.memory.geometries : 0,
            textures: m.renderer && m.renderer.info && m.renderer.info.memory ? m.renderer.info.memory.textures : 0,
            drawCalls: m.drawCalls || 0,
            fps: m.fps || 0
          } : { geometries: 0, textures: 0, drawCalls: 0, fps: 0 };
        })()`);
        memorySamples.push(Object.assign({ round }, rawSample || { geometries: 0, textures: 0, drawCalls: 0, fps: 0 }));
      }
      memoryAnalysis = analyzeMemoryGrowthSeries(memorySamples);
    }

    // 可选：--editor-check 真实 DOM 与网络隔离断言（普通页 0 条编辑器请求 + ?ftEditor=1 / ?ftEditor=1&layout=agent）
    let editorCheckReport = null;
    if (editorCheckEnabled) {
      const normalEvaluation = evaluateEditorDomInspection({
        mode: 'normal',
        editorRequestUrls: normalModeEditorRequests,
      });

      const inspectEditorUrl = async (mode, searchParams) => {
        currentErrors = [];
        currentPageErrors = [];
        currentHttpFailures = [];
        currentEditorRequests = [];
        const editorWidth = 1280;
        const editorHeight = 800;
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: editorWidth,
          height: editorHeight,
          deviceScaleFactor: 1,
          mobile: false,
        });
        const editorUrl = new URL(targetServer.url);
        for (const [key, value] of Object.entries(searchParams)) {
          editorUrl.searchParams.set(key, value);
        }
        await cdp.send('Page.navigate', { url: editorUrl.toString() });
        await sleepMilliseconds(dwellMs);

        const domSnapshot = await cdp.evaluate(`(() => {
          const canvas = document.getElementById('ftEdCanvas');
          const rect = canvas ? canvas.getBoundingClientRect() : null;
          const ftEditor = window.__ftEditor && typeof window.__ftEditor === 'object' ? window.__ftEditor : null;
          const bridge = ftEditor && ftEditor.commandBridge && typeof ftEditor.commandBridge === 'object'
            ? ftEditor.commandBridge
            : null;
          const bridgeMethods = [];
          if (bridge) {
            const seenKeys = new Set();
            let proto = bridge;
            while (proto && proto !== Object.prototype) {
              for (const key of Object.getOwnPropertyNames(proto)) {
                if (key === 'constructor' || seenKeys.has(key)) continue;
                seenKeys.add(key);
                try {
                  if (typeof bridge[key] === 'function') bridgeMethods.push(key);
                } catch (e) {}
              }
              proto = Object.getPrototypeOf(proto);
            }
          }
          return {
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            canvas: {
              found: Boolean(canvas),
              rectWidth: rect ? rect.width : 0,
              rectHeight: rect ? rect.height : 0,
              bufferWidth: canvas && typeof canvas.width === 'number' ? canvas.width : 0,
              bufferHeight: canvas && typeof canvas.height === 'number' ? canvas.height : 0,
            },
            editorBridge: {
              hasFtEditor: Boolean(ftEditor),
              hasCommandBridge: Boolean(bridge),
              commandBridgeMethods: bridgeMethods.sort(),
            },
          };
        })()`);

        const evaluation = evaluateEditorDomInspection({
          mode,
          viewportWidth: domSnapshot?.viewportWidth || editorWidth,
          viewportHeight: domSnapshot?.viewportHeight || editorHeight,
          canvas: domSnapshot?.canvas || {},
          editorBridge: domSnapshot?.editorBridge || {},
          editorRequestUrls: currentEditorRequests.slice(),
        });
        const extraFailures = [];
        if (currentErrors.length > 0) extraFailures.push(`consoleErrors=${currentErrors.length}`);
        if (currentPageErrors.length > 0) extraFailures.push(`pageErrors=${currentPageErrors.length}`);
        if (currentHttpFailures.length > 0) extraFailures.push(`httpFailures=${currentHttpFailures.length}`);

        return {
          url: editorUrl.toString(),
          passed: evaluation.passed && extraFailures.length === 0,
          evaluation,
          consoleErrors: currentErrors.slice(),
          pageErrors: currentPageErrors.slice(),
          httpFailures: currentHttpFailures.slice(),
          failures: [...evaluation.failures, ...extraFailures],
        };
      };

      const humanMode = await inspectEditorUrl('editor-human', { ftEditor: '1' });
      const agentMode = await inspectEditorUrl('editor-agent', { ftEditor: '1', layout: 'agent' });
      editorCheckReport = {
        passed: normalEvaluation.passed && humanMode.passed && agentMode.passed,
        normalMode: normalEvaluation,
        humanMode,
        agentMode,
      };
    }

    const overallPassed =
      viewportReports.every((report) => report.passed) &&
      (!memoryAnalysis || !memoryAnalysis.leaked) &&
      (!editorCheckReport || editorCheckReport.passed);

    return {
      repositoryName,
      repositoryRoot,
      targetUrl: targetServer.url,
      serverMode: targetServer.serverMode,
      simulateNoCommercial,
      interceptedCommercialCount: interceptedCommercialUrls.length,
      passed: overallPassed,
      viewports: viewportReports,
      editorCheck: editorCheckReport,
      memorySoak: memoryAnalysis
        ? {
            rounds: memoryRounds,
            samples: memorySamples,
            analysis: memoryAnalysis,
          }
        : null,
    };
  } finally {
    if (cdp) cdp.close();
    try {
      chromeProcess.kill();
    } catch {
      // ignore
    }
    await targetServer.close();
    await sleepMilliseconds(250);
    try {
      fs.rmSync(temporaryProfileDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
