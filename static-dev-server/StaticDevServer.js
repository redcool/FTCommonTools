// 零依赖静态试玩服务器。给任意静态游戏工程用：指定根目录与端口即可在本地浏览器里验收。
// 不依赖第三方包，只用 Node 标准库；端口被占用时自动向后找一个空闲端口。
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';

/** 常见静态资源的 Content-Type。游戏工程至少需要 js/mjs/glb/bin 这几类。 */
export const MIME_TYPE_BY_EXTENSION = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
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
 * @param {(message: string) => void} [options.onReady] 启动成功回调
 * @returns {Promise<{port:number, url:string, close:() => Promise<void>}>}
 */
export async function startStaticDevServer(options) {
  const rootDirectory = path.resolve(options.rootDirectory);
  const host = options.host ?? '127.0.0.1';
  const preferredPort = Number.isFinite(Number(options.port)) ? Number(options.port) : 4180;

  const server = http.createServer(async (request, response) => {
    try {
      const requestUrl = new URL(request.url || '/', `http://${host}`);
      const requestedPath = requestUrl.pathname === '/'
        ? DEFAULT_ENTRY_FILE
        : decodeURIComponent(requestUrl.pathname).replace(/^\/+/, '');
      const resolvedPath = path.resolve(rootDirectory, requestedPath);

      // 防止路径穿越读到站点根目录之外的文件。
      if (resolvedPath !== rootDirectory && !resolvedPath.startsWith(rootDirectory + path.sep)) {
        response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Forbidden');
        return;
      }

      const fileBytes = await readFile(resolvedPath);
      const extension = path.extname(resolvedPath).toLowerCase();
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

  const message = `本地试玩服务已启动：${url}（根目录 ${rootDirectory}）`;
  if (typeof options.onReady === 'function') options.onReady(message);
  else process.stdout.write(message + '\n');

  if (options.openBrowser) openInDefaultBrowser(url);

  return {
    port,
    url,
    close() {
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
