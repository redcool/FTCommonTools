// 零依赖静态试玩服务器。给任意静态游戏工程用：指定根目录与端口即可在本地浏览器里验收。
// 不依赖第三方包，只用 Node 标准库；端口被占用时自动向后找一个空闲端口。
// 可选挂载开发态本机安全 JSON 保存端点（GET /__ft-editor/health 与 POST /__ft-editor/save）。
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { createEditorSaveHandler } from './EditorSaveEndpoint.js';
import { createEditorSyncRouter } from './EditorSyncRouter.js';
import {
  buildInjectedImportMapEntries,
  injectOrMergeImportMapIntoHtml,
  normalizeVirtualMounts,
  resolveVirtualMountFilePath,
} from './VirtualMountAndImportMap.js';
import { createFtRemoteDebugHub } from './FtRemoteDebugHub.js';

export * from './EditorSaveEndpoint.js';
export * from './EditorSyncRouter.js';
export * from './VirtualMountAndImportMap.js';
export * from './FtWebSocketCodec.js';
export * from './FtRemoteDebugHub.js';

/** 常见静态资源的 Content-Type。游戏工程至少需要 js/mjs/glb/bin 这几类。 */
export const MIME_TYPE_BY_EXTENSION = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wgsl': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.ktx2': 'image/ktx2', '.svg': 'image/svg+xml', '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream', '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
});

const DEFAULT_ENTRY_FILE = 'index.html';
const PORT_ATTEMPT_LIMIT = 20;

/** 启动零依赖静态开发服务器（内置 FTEditor 保存端点、远程设备 Debugger 中继 Hub 与按需跨端打包路由）。 */
export async function startStaticDevServer(options) {
  const rootDirectory = path.resolve(options.rootDirectory);
  const host = options.host ?? '127.0.0.1';
  const preferredPort = Number.isFinite(Number(options.port)) ? Number(options.port) : 4180;
  const isProductionOrReadOnly =
    options.readOnly === true || String(process.env.NODE_ENV || '').toLowerCase() === 'production';
  const editorSaveEnabled = !isProductionOrReadOnly && Boolean(options.enableEditorSave);
  const remoteDebugHub =
    options.enableRemoteDebug === false ? null : createFtRemoteDebugHub(options.remoteDebugOptions || {});
  let boundPort = preferredPort;
  let buildServicePromise = options.buildDeployService ? Promise.resolve(options.buildDeployService) : null;

  async function resolveBuildDeployService() {
    if (!buildServicePromise) {
      const modUrl = new URL('../cross-platform-shell/FtBuildDeployService.js', import.meta.url);
      buildServicePromise = import(modUrl.href)
        .then((mod) =>
          mod.createFtBuildDeployService({
            allowedWorkspaceRoot: options.allowedWorkspaceRoot || path.resolve(rootDirectory, '..'),
            defaultProjectRoot: rootDirectory,
            port: boundPort,
            debugSessionToken: remoteDebugHub?.sessionToken || '',
          })
        )
        .catch(() => null);
    }
    const svc = await buildServicePromise;
    if (svc) svc.setServerEndpointInfo({ port: boundPort, debugSessionToken: remoteDebugHub?.sessionToken || '' });
    return svc;
  }

  const normalizedVirtualMounts = normalizeVirtualMounts(options.virtualMounts, rootDirectory);
  const injectedImportMapEntries = buildInjectedImportMapEntries(
    options.injectImportMap,
    normalizedVirtualMounts
  );

  const handleEditorSaveRequest = createEditorSaveHandler({
    rootDirectory,
    enableEditorSave: editorSaveEnabled,
    allowedPrefixes: options.editorSaveAllowedPrefixes,
    maxBodyBytes: options.editorSaveMaxBytes,
    resolveRemoteAddress: options.resolveRemoteAddress,
  });

  const editorSyncRouter = createEditorSyncRouter({
    rootDirectory,
    editorDataRoot: options.editorDataRoot,
    host,
    enableEditorSave: editorSaveEnabled,
    editorSaveJsonAllowedPrefixes: options.editorSaveJsonAllowedPrefixes,
    maxBodyBytes: options.editorSaveMaxBytes,
    resolveRemoteAddress: options.resolveRemoteAddress,
  });

  const server = http.createServer(async (request, response) => {
    try {
      const requestUrl = new URL(request.url || '/', `http://${host}`);

      // 优先处理远程设备 Debugger HTTP / SSE 端点（/__ft_debug/*）与跨端打包发布路由（/__ft_build/*）
      if (remoteDebugHub && (await remoteDebugHub.handleHttpRequest(request, response, requestUrl))) {
        return;
      }
      if (
        !isProductionOrReadOnly &&
        options.enableBuildDeploy !== false &&
        (requestUrl.pathname.startsWith('/__ft_build/') || requestUrl.pathname.startsWith('/__ft_build_preview/'))
      ) {
        const buildSvc = await resolveBuildDeployService();
        if (buildSvc && (await buildSvc.handleHttpRequest(request, response, requestUrl))) return;
      }

      // 优先处理双屏双窗 SSE 同步与 /api/editor/save-json 安全写回
      if (await editorSyncRouter.handleRequest(request, response, requestUrl)) {
        return;
      }

      // 优先处理开发态 FTEditor 健康探测与安全保存端点（回环来源 + 路径白名单 + 原子写入）
      if (await handleEditorSaveRequest(request, response, requestUrl.pathname)) {
        return;
      }

      let decodedPathname = requestUrl.pathname;
      if (decodedPathname !== '/') {
        try {
          decodedPathname = decodeURIComponent(decodedPathname);
        } catch (decodeError) {
          if (decodeError instanceof URIError) {
            response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
            response.end('Bad Request: Malformed URI');
            return;
          }
          throw decodeError;
        }
      }

      // 优先匹配零拷贝虚拟挂载点（如 /@ft-engine、/@ft-common），强制越界穿越 403 防护
      let resolvedPath = '';
      const virtualMatch = resolveVirtualMountFilePath(decodedPathname, normalizedVirtualMounts);
      if (virtualMatch.matched) {
        if (virtualMatch.forbidden) {
          response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          response.end('Forbidden');
          return;
        }
        resolvedPath = virtualMatch.resolvedPath;
      } else {
        const requestedPath = decodedPathname === '/'
          ? DEFAULT_ENTRY_FILE
          : decodedPathname.replace(/^\/+/, '');
        resolvedPath = path.resolve(rootDirectory, requestedPath);

        // 防止路径穿越读到站点根目录之外的文件。
        if (resolvedPath !== rootDirectory && !resolvedPath.startsWith(rootDirectory + path.sep)) {
          response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          response.end('Forbidden');
          return;
        }
      }

      let fileBytes = await readFile(resolvedPath);
      const extension = path.extname(resolvedPath).toLowerCase();
      if (injectedImportMapEntries && (extension === '.html' || extension === '.htm')) {
        const updatedHtml = injectOrMergeImportMapIntoHtml(
          fileBytes.toString('utf8'),
          injectedImportMapEntries
        );
        fileBytes = Buffer.from(updatedHtml, 'utf8');
      }
      response.writeHead(200, {
        'Content-Type': MIME_TYPE_BY_EXTENSION[extension] ?? 'application/octet-stream',
        // 开发期一律不缓存，避免改完看不到效果。
        'Cache-Control': 'no-store',
      });
      response.end(fileBytes);
    } catch (error) {
      const statusCode = error?.code === 'ENOENT' || error?.code === 'EISDIR' ? 404 : 500;
      response.writeHead(statusCode, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end(statusCode === 404 ? 'Not Found' : `Server Error: ${error.message}`);
    }
  });

  if (remoteDebugHub) remoteDebugHub.attachToServer(server);
  const port = await listenWithFallback(server, host, preferredPort);
  boundPort = port;
  const url = `http://${host}:${port}/`;

  const editorLabel = editorSaveEnabled ? ' [FTEditor 保存端点已启用]' : '';
  const message = `本地试玩服务已启动：${url}（根目录 ${rootDirectory}）${editorLabel}`;
  if (typeof options.onReady === 'function') options.onReady(message);
  else process.stdout.write(message + '\n');

  if (options.openBrowser) openInDefaultBrowser(url);

  return {
    port,
    url,
    editorSaveEnabled,
    remoteDebugHub,
    getEditorSyncClientCount: () => editorSyncRouter.getClientCount(),
    close() {
      if (remoteDebugHub) remoteDebugHub.dispose();
      editorSyncRouter.closeAllClients();
      return new Promise(resolve => server.close(() => resolve()));
    },
  };
}

/** 端口被占用时依次向后尝试，避免重复启动冲突。 */
async function listenWithFallback(server, host, preferredPort) {
  for (let offset = 0; offset < PORT_ATTEMPT_LIMIT; offset += 1) {
    const candidatePort = preferredPort + offset;
    try {
      await new Promise((resolve, reject) => {
        const handleError = error => {
          server.removeListener('listening', handleListening);
          reject(error);
        };
        const handleListening = () => {
          server.removeListener('error', handleError);
          resolve();
        };
        server.once('error', handleError);
        server.once('listening', handleListening);
        server.listen(candidatePort, host);
      });
      return candidatePort;
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error(`端口 ${preferredPort} 起连续 ${PORT_ATTEMPT_LIMIT} 个都被占用，请手动指定端口`);
}

/** 用系统默认浏览器打开地址；失败只提示，不影响服务器运行。 */
export function openInDefaultBrowser(url) {
  const platform = process.platform;
  try {
    if (platform === 'win32') {
      execFile('cmd', ['/c', 'start', '', url], () => {});
    } else if (platform === 'darwin') {
      execFile('open', [url], () => {});
    } else {
      execFile('xdg-open', [url], () => {});
    }
  } catch {
    process.stdout.write(`请手动在浏览器打开：${url}\n`);
  }
}

/**
 * 解析命令行启动参数（支持 --root / --port / --host / --open / --enable-editor-save / --read-only）。
 * @param {string[]} argv - 命令行参数数组（不含 node 与脚本路径）。
 * @returns {{
 *   rootDirectory: string,
 *   port: number,
 *   host: string,
 *   openBrowser: boolean,
 *   enableEditorSave: boolean,
 *   readOnly: boolean
 * }} 解析结果。
 */
export function parseStaticDevServerCliArguments(argv) {
  const options = {
    rootDirectory: process.cwd(),
    port: Number(process.env.PORT || 4180),
    host: '127.0.0.1',
    openBrowser: false,
    enableEditorSave: false,
    readOnly: false,
    virtualMounts: {},
    injectImportMap: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--root' && argv[index + 1]) {
      options.rootDirectory = path.resolve(argv[index + 1]);
      index += 1;
    } else if (token.startsWith('--root=')) {
      options.rootDirectory = path.resolve(token.slice('--root='.length));
    } else if (token === '--port' && argv[index + 1]) {
      options.port = Number(argv[index + 1]);
      index += 1;
    } else if (token.startsWith('--port=')) {
      options.port = Number(token.slice('--port='.length));
    } else if (token === '--host' && argv[index + 1]) {
      options.host = argv[index + 1];
      index += 1;
    } else if (token.startsWith('--host=')) {
      options.host = token.slice('--host='.length);
    } else if (token === '--open') {
      options.openBrowser = true;
    } else if (token === '--enable-editor-save') {
      options.enableEditorSave = true;
    } else if (token === '--read-only') {
      options.readOnly = true;
    } else if (token === '--inject-importmap') {
      options.injectImportMap = true;
    } else if ((token === '--mount' && argv[index + 1]) || token.startsWith('--mount=')) {
      const rawSpec = token === '--mount' ? argv[index + 1] : token.slice('--mount='.length);
      if (token === '--mount') index += 1;
      const eqIdx = rawSpec.indexOf('=');
      if (eqIdx > 0) {
        options.virtualMounts[rawSpec.slice(0, eqIdx).trim()] = rawSpec.slice(eqIdx + 1).trim();
      }
    }
  }

  if (options.readOnly) {
    options.enableEditorSave = false;
  }
  return options;
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectExecution) {
  const cliOptions = parseStaticDevServerCliArguments(process.argv.slice(2));
  startStaticDevServer(cliOptions).catch((error) => {
    process.stderr.write(`启动本地试玩服务器失败：${error.message}\n`);
    process.exitCode = 1;
  });
}
