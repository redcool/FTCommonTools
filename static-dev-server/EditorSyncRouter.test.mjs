// EditorSyncRouter.test.mjs — 决策 #86 Wave 1B 双屏双窗 SSE 同步、PM-ARCH31 #2 四道安全铁闸 JSON 写回与 startEditor.bat 0 B 剥离专项单测。

import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  EDITOR_SAVE_JSON_ENDPOINT_PATH,
  EDITOR_SYNC_ENDPOINT_PATH,
  createEditorSyncRouter,
  startStaticDevServer,
  validateEditorSaveJsonPath,
} from './StaticDevServer.js';
import { packageReleaseWebBundle, shouldIncludeInReleaseWebBundle } from '../cross-platform-shell/WebBundlePackager.js';
import { auditReleaseBundle } from '../qa-automation-toolkit/ReleaseBundleAuditor.js';

function createTempProject() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ft-editor-sync-'));
  writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>sync-test</title>', 'utf8');
  return root;
}

function openSseStream(serverUrl, query = '', headers = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(`${EDITOR_SYNC_ENDPOINT_PATH}${query}`, serverUrl);
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: { Accept: 'text/event-stream', ...headers },
      },
      (res) => {
        const events = [];
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          let boundary = buffer.indexOf('\n\n');
          while (boundary >= 0) {
            const rawFrame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const eventMatch = rawFrame.match(/^event:\s*(.+)$/m);
            const dataMatch = rawFrame.match(/^data:\s*(.+)$/m);
            if (dataMatch) {
              events.push({ event: eventMatch ? eventMatch[1].trim() : 'message', data: JSON.parse(dataMatch[1]) });
            }
            boundary = buffer.indexOf('\n\n');
          }
        });
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          events,
          close: () => {
            req.destroy();
            res.destroy();
          },
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function waitUntil(predicate, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
}

test('1. GET/POST /api/editor/sync：双窗 SSE 实时广播、跨端口本机 Origin 放行、发送者免回环与断连 0 泄露清理', async () => {
  const rootDirectory = createTempProject();
  const server = await startStaticDevServer({ rootDirectory, port: 4410, enableEditorSave: true, onReady: () => {} });

  try {
    const gameClient = await openSseStream(server.url, '?clientId=game_win&role=game', { Origin: 'http://127.0.0.1:4199' });
    const editorClient = await openSseStream(server.url, '?clientId=editor_win&role=editor', { Origin: 'http://localhost:4198' });

    assert.equal(gameClient.statusCode, 200);
    assert.match(gameClient.headers['content-type'] || '', /text\/event-stream/);
    assert.equal(gameClient.headers['access-control-allow-origin'], 'http://127.0.0.1:4199');
    assert.equal(await waitUntil(() => gameClient.events.length >= 1 && editorClient.events.length >= 1), true);
    assert.equal(gameClient.events[0].event, 'connected');
    assert.equal(server.getEditorSyncClientCount(), 2);

    // Editor 窗投递选中物体事件 -> 仅广播给 Game 窗（跳过 senderId=editor_win 自身）
    const postRes = await fetch(new URL(EDITOR_SYNC_ENDPOINT_PATH, server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:4198' },
      body: JSON.stringify({ type: 'select-entity', senderId: 'editor_win', entityId: 'npc_zhou_village_chief' }),
    });
    assert.equal(postRes.status, 200);
    const postJson = await postRes.json();
    assert.equal(postJson.ok, true);
    assert.equal(postJson.delivered, 1);

    assert.equal(await waitUntil(() => gameClient.events.length >= 2), true);
    assert.equal(gameClient.events[1].event, 'select-entity');
    assert.equal(gameClient.events[1].data.entityId, 'npc_zhou_village_chief');
    assert.equal(editorClient.events.length, 1, 'senderId 匹配且未开启 echo 时不应回环发回发送者');

    // 断开双窗 SSE 后客户端集合自动归零（0 内存泄露）
    gameClient.close();
    editorClient.close();
    assert.equal(await waitUntil(() => server.getEditorSyncClientCount() === 0), true, '断连后 SSE 客户端计数必须归零');
  } finally {
    await server.close();
    rmSync(rootDirectory, { recursive: true, force: true });
  }
});

test('2. POST /api/editor/save-json：PM-ARCH31 #2 四道安全铁闸（合法原子写盘 + 越界/非json/敏感目录/跨域CSRF/非回环全 403 阻断）', async () => {
  const rootDirectory = createTempProject();
  const server = await startStaticDevServer({ rootDirectory, port: 4420, enableEditorSave: true, onReady: () => {} });
  const nonLoopbackServer = await startStaticDevServer({
    rootDirectory,
    port: 4425,
    enableEditorSave: true,
    resolveRemoteAddress: () => '192.168.1.99',
    onReady: () => {},
  });
  const readOnlyServer = await startStaticDevServer({
    rootDirectory,
    port: 4430,
    enableEditorSave: true,
    readOnly: true,
    onReady: () => {},
  });

  try {
    // (A) 合法原子写入 + 0 .tmp 残留
    const validRes = await fetch(new URL(EDITOR_SAVE_JSON_ENDPOINT_PATH, server.url), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: server.url.replace(/\/$/, ''),
        Referer: `${server.url}editor.html`,
      },
      body: JSON.stringify({
        path: 'content/data/scenes/steelbone_village.json',
        data: { sceneId: 'steelbone_village', entities: [{ id: 'hero', pos: [0, 0, 0] }] },
      }),
    });
    assert.equal(validRes.status, 200);
    const validBody = await validRes.json();
    assert.equal(validBody.ok, true);
    assert.equal(validBody.path, 'content/data/scenes/steelbone_village.json');
    const savedDiskPath = path.join(rootDirectory, 'content', 'data', 'scenes', 'steelbone_village.json');
    assert.equal(JSON.parse(readFileSync(savedDiskPath, 'utf8')).sceneId, 'steelbone_village');
    assert.equal(readdirSync(path.dirname(savedDiskPath)).some((f) => f.endsWith('.tmp')), false, '原子替换后不得残留 .tmp');

    // (B) 非法 JSON 字符串 -> 400
    const badJsonRes = await fetch(new URL(EDITOR_SAVE_JSON_ENDPOINT_PATH, server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'content/data/scenes/broken.json', data: '{not-valid-json' }),
    });
    assert.equal(badJsonRes.status, 400);

    // (C) 闸门 1：非回环地址 -> 403；只读模式 -> 403；非 127.0.0.1 绑定 host -> 403
    const remoteBlocked = await fetch(new URL(EDITOR_SAVE_JSON_ENDPOINT_PATH, nonLoopbackServer.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'data/a.json', data: { ok: 1 } }),
    });
    assert.equal(remoteBlocked.status, 403);
    assert.equal((await remoteBlocked.json()).error, 'forbidden_non_loopback');

    const readOnlyBlocked = await fetch(new URL(EDITOR_SAVE_JSON_ENDPOINT_PATH, readOnlyServer.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'data/a.json', data: { ok: 1 } }),
    });
    assert.equal(readOnlyBlocked.status, 403);
    assert.equal((await readOnlyBlocked.json()).error, 'editor_save_disabled');

    // 校验 0.0.0.0 绑定主机直接被路由器拒绝 403
    const nonLoopbackHostRouter = createEditorSyncRouter({ rootDirectory, host: '0.0.0.0', enableEditorSave: true });
    let capturedStatus = 0;
    const mockRes = {
      writeHead(code) { capturedStatus = code; },
      end() {},
    };
    const handled = await nonLoopbackHostRouter.handleRequest(
      { url: EDITOR_SAVE_JSON_ENDPOINT_PATH, method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      mockRes
    );
    assert.equal(handled, true);
    assert.equal(capturedStatus, 403);

    // (D) 闸门 2：非法跨站 Origin / Referer / Sec-Fetch-Site -> 全 403
    for (const badHeaders of [
      { Origin: 'https://evil.example' },
      { Origin: 'null' },
      { Referer: 'https://evil.example/steal.html' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ]) {
      const csrfRes = await fetch(new URL(EDITOR_SAVE_JSON_ENDPOINT_PATH, server.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...badHeaders },
        body: JSON.stringify({ path: 'data/csrf.json', data: { a: 1 } }),
      });
      assert.equal(csrfRes.status, 403, `跨域头 ${JSON.stringify(badHeaders)} 必须返回 403`);
    }

    // (E) 闸门 3：.. 路径穿越 / 非 .json / 禁止目录（vendor/node_modules/FTEngine/FTCommonTools）-> 全 403
    const forbiddenPaths = [
      '../outside.json',
      'content/data/../../outside.json',
      'content/data/scenes/evil.js',
      'startEditor.bat',
      'content/data/.json',
      'vendor/FTEngine/hack.json',
      'node_modules/pkg/hack.json',
      'FTEngine/core/hack.json',
      'FTCommonTools/package.json',
      '.git/config.json',
      '/etc/passwd.json',
    ];
    for (const badPath of forbiddenPaths) {
      assert.equal(validateEditorSaveJsonPath(badPath, rootDirectory).valid, false, `静态校验应拒绝 ${badPath}`);
      const res = await fetch(new URL(EDITOR_SAVE_JSON_ENDPOINT_PATH, server.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: badPath, data: { bad: true } }),
      });
      assert.equal(res.status, 403, `非法路径 ${badPath} 必须返回 403，实际 ${res.status}`);
    }
  } finally {
    await server.close();
    await nonLoopbackServer.close();
    await readOnlyServer.close();
    rmSync(rootDirectory, { recursive: true, force: true });
  }
});

test('3. WebBundlePackager 与 ReleaseBundleAuditor 强制 0 B 剥离并阻断 startEditor.bat 与 editor/', async () => {
  const projDir = createTempProject();
  const outDir = path.join(projDir, 'tmp', 'dist-web');
  try {
    mkdirSync(path.join(projDir, 'src'), { recursive: true });
    mkdirSync(path.join(projDir, 'editor'), { recursive: true });
    writeFileSync(path.join(projDir, 'index.html'), '<!doctype html><script type="module" src="./src/main.js"></script>', 'utf8');
    writeFileSync(path.join(projDir, 'src', 'main.js'), 'export const ready = true;\n', 'utf8');
    writeFileSync(path.join(projDir, 'startEditor.bat'), '@echo off\necho dev editor\n', 'utf8');
    writeFileSync(path.join(projDir, 'editor', 'EditorApp.js'), 'export const ed = 1;\n', 'utf8');

    assert.equal(shouldIncludeInReleaseWebBundle('startEditor.bat'), false);
    assert.equal(shouldIncludeInReleaseWebBundle('editor/EditorApp.js'), false);

    const res = await packageReleaseWebBundle({
      projectRootDirectory: projDir,
      outputDirectory: outDir,
      shellConfig: {
        projectId: 'sync-demo',
        productName: 'SyncDemo',
        appIdentifier: 'com.ft.syncdemo',
        version: '0.1.6.0',
        semverVersion: '0.1.6',
        webRoot: '.',
        entryHtml: 'index.html',
        runtimeEntries: ['index.html', 'src', 'startEditor.bat', 'editor'],
        commercialMode: 'procedural-only',
        enabledPlugins: [],
      },
    });
    assert.equal(existsSync(path.join(res.outputDirectory, 'startEditor.bat')), false, 'startEditor.bat 必须严格 0 B 剥离');
    assert.equal(existsSync(path.join(res.outputDirectory, 'editor')), false, 'editor/ 必须严格 0 B 剥离');

    const cleanAudit = auditReleaseBundle({ bundleDirectory: res.outputDirectory, targetPlatform: 'web' });
    assert.equal(cleanAudit.passed, true, `干净发行包不应报错：${JSON.stringify(cleanAudit.issues)}`);

    // 人为注入 startEditor.bat 必须被 ReleaseBundleAuditor 精准拦截
    writeFileSync(path.join(res.outputDirectory, 'startEditor.bat'), '@echo off\n', 'utf8');
    const badAudit = auditReleaseBundle({ bundleDirectory: res.outputDirectory, targetPlatform: 'web' });
    assert.equal(badAudit.passed, false);
    assert.equal(
      badAudit.issues.some((i) => i.category === 'start-editor-launcher-leftover'),
      true,
      'ReleaseBundleAuditor 必须拦截遗漏的 startEditor.bat'
    );
  } finally {
    rmSync(projDir, { recursive: true, force: true });
  }
});
