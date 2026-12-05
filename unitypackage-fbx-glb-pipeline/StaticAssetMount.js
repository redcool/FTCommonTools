// StaticAssetMount.js — 各游戏项目开发服务器零拷贝挂载 `/shared-assets/*` 的统一只读辅助函数（零跨模块依赖）。
// 若本机缺失 SharedAssets 目录或目标文件不存在，返回 404，保障游戏自动进入无商业资产程序化回退。

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const SHARED_ASSET_MIME_TYPES = Object.freeze({
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.md': 'text/markdown; charset=utf-8',
});

/**
 * 纯函数：解析 HTTP 请求路径是否命中 `/shared-assets/*` 挂载前缀，并完成越界路径防护校验。
 * @param {string} requestPathname - URL 的 pathname 部分。
 * @param {object} options - 挂载配置。
 * @param {string} options.sharedRootDirectory - 本地 SharedAssets 根目录。
 * @param {string} [options.urlPrefix='/shared-assets'] - 挂载 URL 前缀。
 * @returns {{ matched: boolean, forbidden: boolean, filePath: string | null, contentType: string | null }} 解析结果。
 */
export function resolveSharedAssetHttpRequest(requestPathname, options) {
  const rawPrefix = options?.urlPrefix || '/shared-assets';
  const normalizedPrefix = rawPrefix.endsWith('/') ? rawPrefix.slice(0, -1) : rawPrefix;
  const requiredPrefix = `${normalizedPrefix}/`;

  if (typeof requestPathname !== 'string' || !requestPathname.startsWith(requiredPrefix)) {
    return { matched: false, forbidden: false, filePath: null, contentType: null };
  }

  let decodedRelative = '';
  try {
    decodedRelative = decodeURIComponent(requestPathname.slice(requiredPrefix.length));
  } catch {
    return { matched: true, forbidden: true, filePath: null, contentType: null };
  }

  // 禁止路径穿越、空路径或含反斜杠的逃逸尝试
  if (!decodedRelative || decodedRelative.includes('\0') || decodedRelative.includes('\\')) {
    return { matched: true, forbidden: true, filePath: null, contentType: null };
  }

  const resolvedSharedRoot = path.resolve(options.sharedRootDirectory);
  const candidateFilePath = path.resolve(resolvedSharedRoot, decodedRelative);
  if (candidateFilePath !== resolvedSharedRoot && !candidateFilePath.startsWith(`${resolvedSharedRoot}${path.sep}`)) {
    return { matched: true, forbidden: true, filePath: null, contentType: null };
  }

  const extension = path.extname(candidateFilePath).toLowerCase();
  const contentType = SHARED_ASSET_MIME_TYPES[extension] || 'application/octet-stream';
  return {
    matched: true,
    forbidden: false,
    filePath: candidateFilePath,
    contentType,
  };
}

/**
 * 创建开发服务器 `/shared-assets/*` 只读静态挂载处理器（兼容 Node 原生 http.createServer）。
 * 用法：在 dev-server 回调顶部执行 `if (await handleSharedAssets(request, response)) return;`。
 * @param {object} options - 挂载选项。
 * @param {string} options.sharedRootDirectory - 本地 SharedAssets 根目录（如 `path.resolve(projectRoot, '../SharedAssets')`）。
 * @param {string} [options.urlPrefix='/shared-assets'] - 挂载路径前缀。
 * @returns {(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => Promise<boolean>} 若已处理请求返回 true。
 */
export function createSharedAssetsMountHandler(options) {
  const sharedRootDirectory = path.resolve(options.sharedRootDirectory);
  const urlPrefix = options.urlPrefix || '/shared-assets';

  return async function handleSharedAssetsRequest(request, response) {
    const requestUrl = new URL(request.url || '/', 'http://127.0.0.1');
    const resolved = resolveSharedAssetHttpRequest(requestUrl.pathname, {
      sharedRootDirectory,
      urlPrefix,
    });

    if (!resolved.matched) {
      return false;
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Method Not Allowed');
      return true;
    }

    if (resolved.forbidden) {
      response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Forbidden');
      return true;
    }

    if (!existsSync(sharedRootDirectory)) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('SharedAssets Not Available');
      return true;
    }

    try {
      const fileBytes = await readFile(resolved.filePath);
      response.writeHead(200, {
        'Content-Type': resolved.contentType,
        'Content-Length': String(fileBytes.byteLength),
        'Cache-Control': 'no-store',
      });
      response.end(request.method === 'HEAD' ? undefined : fileBytes);
      return true;
    } catch (error) {
      const statusCode = error?.code === 'ENOENT' || error?.code === 'EISDIR' ? 404 : 500;
      response.writeHead(statusCode, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end(statusCode === 404 ? 'Not Found' : `SharedAssets Error: ${error.message}`);
      return true;
    }
  };
}
