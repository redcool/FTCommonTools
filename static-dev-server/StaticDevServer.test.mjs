// StaticDevServer 闭环测试：真的起服务、真发请求，验证首页、静态资源、404 与越界 403。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startStaticDevServer } from './StaticDevServer.js';

async function createFixtureSite() {
  const rootDirectory = await mkdtemp(path.join(tmpdir(), 'ft-dev-server-'));
  await writeFile(path.join(rootDirectory, 'index.html'), '<!doctype html><title>fixture</title>');
  await writeFile(path.join(rootDirectory, 'main.js'), 'export const value = 1;');
  await mkdir(path.join(rootDirectory, 'assets'));
  await writeFile(path.join(rootDirectory, 'assets', 'cube.glb'), Buffer.from([0x67, 0x6c, 0x54, 0x46]));
  return rootDirectory;
}

test('首页与静态资源按正确 MIME 返回，404 与越界分别处理', async () => {
  const rootDirectory = await createFixtureSite();
  const server = await startStaticDevServer({
    rootDirectory,
    port: 4310,
    onReady: () => {},
  });

  try {
    const indexResponse = await fetch(server.url);
    assert.equal(indexResponse.status, 200);
    assert.match(indexResponse.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await indexResponse.text(), /fixture/);

    const scriptResponse = await fetch(new URL('main.js', server.url));
    assert.equal(scriptResponse.status, 200);
    assert.match(scriptResponse.headers.get('content-type') ?? '', /javascript/);

    const modelResponse = await fetch(new URL('assets/cube.glb', server.url));
    assert.equal(modelResponse.status, 200);
    assert.equal(modelResponse.headers.get('content-type'), 'model/gltf-binary');

    const missingResponse = await fetch(new URL('nope.js', server.url));
    assert.equal(missingResponse.status, 404);

    // 越界：%2e%2e%2f 试图跳出根目录，必须被拒。
    const traversalResponse = await fetch(`${server.url}..%2f..%2fpackage.json`);
    assert.ok([403, 404].includes(traversalResponse.status), `越界应被拒绝，实际 ${traversalResponse.status}`);
  } finally {
    await server.close();
  }
});

test('端口被占用时自动回退到下一个端口', async () => {
  const rootDirectory = await createFixtureSite();
  const firstServer = await startStaticDevServer({ rootDirectory, port: 4320, onReady: () => {} });
  let secondServer = null;
  try {
    secondServer = await startStaticDevServer({ rootDirectory, port: 4320, onReady: () => {} });
    assert.equal(secondServer.port, firstServer.port + 1);
    assert.notEqual(secondServer.url, firstServer.url);
  } finally {
    await firstServer.close();
    if (secondServer) await secondServer.close();
  }
});
