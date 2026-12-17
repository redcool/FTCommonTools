// 零依赖静态试玩服务器。给任意静态游戏工程用：指定根目录与端口即可在本地浏览器里验收。
// 不依赖第三方包，只用 Node 标准库；端口被占用时自动向后找一个空闲端口。
// 可选挂载开发态本机安全 JSON 保存端点（GET /__ft-editor/health 与 POST /__ft-editor/save）。
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  atomicWriteJsonFile,
  createEditorSaveHandler,
  DEFAULT_EDITOR_SAVE_MAX_BYTES,
  DEFAULT_EDITOR_SAVE_PREFIXES,
  EDITOR_HEALTH_ENDPOINT_PATH,
  EDITOR_SAVE_ENDPOINT_PATH,
  isAllowedLoopbackOrigin,
  isCrossSiteFetchRequest,
  isLoopbackRemoteAddress,
  validateEditorSaveRelativePath,
} from './EditorSaveEndpoint.js';
import {
  createEditorSyncRouter,
  EDITOR_SAVE_JSON_ENDPOINT_PATH,
  EDITOR_SYNC_ENDPOINT_PATH,
  isAllowedLoopbackReferer,
  isLoopbackBindHost,
  validateEditorSaveJsonPath,
} from './EditorSyncRouter.js';
import {
  buildInjectedImportMapEntries,
  DEFAULT_VIRTUAL_MOUNT_IMPORT_MAP,
  injectOrMergeImportMapIntoHtml,
  normalizeVirtualMounts,
  resolveVirtualMountFilePath,
} from './VirtualMountAndImportMap.js';

export {
  atomicWriteJsonFile,
  buildInjectedImportMapEntries,
  createEditorSaveHandler,
  createEditorSyncRouter,
  DEFAULT_EDITOR_SAVE_MAX_BYTES,
  DEFAULT_EDITOR_SAVE_PREFIXES,
  DEFAULT_VIRTUAL_MOUNT_IMPORT_MAP,
  EDITOR_HEALTH_ENDPOINT_PATH,
  EDITOR_SAVE_ENDPOINT_PATH,
  EDITOR_SAVE_JSON_ENDPOINT_PATH,
  EDITOR_SYNC_ENDPOINT_PATH,
  injectOrMergeImportMapIntoHtml,
  isAllowedLoopbackOrigin,
  isAllowedLoopbackReferer,
  isCrossSiteFetchRequest,
  isLoopbackBindHost,
  isLoopbackRemoteAddress,
  normalizeVirtualMounts,
  resolveVirtualMountFilePath,
  validateEditorSaveJsonPath,
  validateEditorSaveRelativePath,
};

/** 常见静态资源的 Content-Type。游戏工程至少需要 js/mjs/glb/bin 这几类。 */
export const MIME_TYPE_BY_EXTENSION = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wgsl': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ktx2': 'image/ktx2',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
});

const DEFAULT_ENTRY_FILE = 'index.html';
const PORT_ATTEMPT_LIMIT = 20;

/**
 * 启动静态服务器。
 * @param {object} options
 * @param {string} options.rootDirectory 站点根目录（不允许访问其外部）
 * @param {number} [options.port] 首选端口，默认 4180
 * @param {boolean} [options.openBrowser] 启动后是否打开默认浏览器
 * @param {string} [options.host] 监听地址，默认 127.0.0.1
 * @param {boolean} [options.enableEditorSave] 是否开启开发态本机 JSON 保存端点 POST /__ft-editor/save（默认关闭；只读或生产环境强制关闭）
 * @param {boolean} [options.readOnly] 只读模式开关，为 true 时强制关闭编辑保存端点
 * @param {readonly string[]} [options.editorSaveAllowedPrefixes] 可选自定义保存路径白名单前缀
 * @param {number} [options.editorSaveMaxBytes] 可选保存请求体大小上限（默认 2 MB）
 * @param {(request: import('node:http').IncomingMessage) => string} [options.resolveRemoteAddress] 可选远端地址解析器（供单测使用）
 * @param {(message: string) => void} [options.onReady] 启动成功回调
 * @returns {Promise<{port:number, url:string, editorSaveEnabled:boolean, close:() => Promise<void>}>}
 */
export async function startStaticDevServer(options) {
  const rootDirectory = path.resolve(options.rootDirectory);
  const host = options.host ?? '127.0.0.1';
  const preferredPort = Number.isFinite(Number(options.port)) ? Number(options.port) : 4180;
  const isProductionOrReadOnly =
    options.readOnly === true || String(process.env.NODE_ENV || '').toLowerCase() === 'production';
  const editorSaveEnabled = !isProductionOrReadOnly && Boolean(options.enableEditorSave);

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

  const port = await listenWithFallback(server, host, preferredPort);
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
    getEditorSyncClientCount: () => editorSyncRouter.getClientCount(),
    close() {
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
