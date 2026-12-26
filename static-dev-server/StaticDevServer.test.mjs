// StaticDevServer 闭环测试：真的起服务、真发请求，验证首页、静态资源、404、越界 403，
// 以及 dev-only 本机安全保存端点 GET /__ft-editor/health 与 POST /__ft-editor/save 的四重安全护栏与原子写入。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_EDITOR_SAVE_PREFIXES,
  isAllowedLoopbackOrigin,
  isLoopbackRemoteAddress,
  parseStaticDevServerCliArguments,
  startStaticDevServer,
  validateEditorSaveRelativePath,
} from './StaticDevServer.js';
import { renameWithWindowsRetry } from './EditorSaveEndpoint.js';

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
    await rm(rootDirectory, { recursive: true, force: true });
  }
});

test('默认与 readOnly 模式关闭 POST /__ft-editor/save，健康探测如实汇报状态', async () => {
  const rootDirectory = await createFixtureSite();
  const defaultServer = await startStaticDevServer({ rootDirectory, port: 4330, onReady: () => {} });
  const readOnlyServer = await startStaticDevServer({
    rootDirectory,
    port: 4335,
    enableEditorSave: true,
    readOnly: true,
    onReady: () => {},
  });

  try {
    assert.equal(defaultServer.editorSaveEnabled, false);
    const healthDefault = await fetch(new URL('/__ft-editor/health', defaultServer.url));
    assert.equal(healthDefault.status, 200);
    const healthBody = await healthDefault.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.saveEnabled, false);
    assert.deepEqual(healthBody.allowedPrefixes, [...DEFAULT_EDITOR_SAVE_PREFIXES]);

    const disabledSave = await fetch(new URL('/__ft-editor/save', defaultServer.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'content/data/prefabs/gun.prefab.json', content: { id: 'gun' } }),
    });
    assert.equal(disabledSave.status, 403);
    const disabledBody = await disabledSave.json();
    assert.equal(disabledBody.error, 'editor_save_disabled');

    // readOnly 优先级高于 enableEditorSave
    assert.equal(readOnlyServer.editorSaveEnabled, false);
    const readOnlySave = await fetch(new URL('/__ft-editor/save', readOnlyServer.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'content/data/scenes/village.scene.json', content: { id: 'village' } }),
    });
    assert.equal(readOnlySave.status, 403);

    // CLI 参数解析验证
    const parsedEnable = parseStaticDevServerCliArguments(['--root', rootDirectory, '--port', '5171', '--enable-editor-save']);
    assert.equal(parsedEnable.enableEditorSave, true);
    assert.equal(parsedEnable.port, 5171);
    const parsedReadOnly = parseStaticDevServerCliArguments(['--enable-editor-save', '--read-only']);
    assert.equal(parsedReadOnly.enableEditorSave, false);
    assert.equal(parsedReadOnly.readOnly, true);
  } finally {
    await defaultServer.close();
    await readOnlyServer.close();
    await rm(rootDirectory, { recursive: true, force: true });
  }
});

test('POST /__ft-editor/save 正常原子写入 prefabs/scenes JSON，支持字符串与对象内容且无残留 .tmp', async () => {
  const rootDirectory = await createFixtureSite();
  const server = await startStaticDevServer({
    rootDirectory,
    port: 4340,
    enableEditorSave: true,
    onReady: () => {},
  });

  try {
    assert.equal(server.editorSaveEnabled, true);
    const healthResponse = await fetch(new URL('/__ft-editor/health', server.url));
    assert.equal(healthResponse.status, 200);
    const healthJson = await healthResponse.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.saveEnabled, true);
    assert.deepEqual(healthJson.allowedPrefixes, [
      'content/data/worlds/',
      'content/data/scenes/',
      'content/data/prefabs/',
      'content/data/stories/',
      'content/data/animations/',
      'content/data/vfx/',
      'content/data/weather/',
      'content/data/daytime/',
      'content/data/audio/',
      'content/data/engine-config/',
      'content/data/editor-layouts/',
    ]);

    // 1. 兼容 FTEditor EditorSaveBridge：content 为 JSON 字符串写入 prefabs
    const prefabPayload = { id: 'machete_01', transform: { position: [0, 0.12, -0.05] } };
    const savePrefabRes = await fetch(new URL('/__ft-editor/save', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        path: 'content/data/prefabs/weapons/machete.prefab.json',
        kind: 'prefab',
        content: JSON.stringify(prefabPayload),
      }),
    });
    assert.equal(savePrefabRes.status, 200);
    const savePrefabJson = await savePrefabRes.json();
    assert.equal(savePrefabJson.ok, true);
    assert.equal(savePrefabJson.path, 'content/data/prefabs/weapons/machete.prefab.json');

    const prefabDiskPath = path.join(rootDirectory, 'content', 'data', 'prefabs', 'weapons', 'machete.prefab.json');
    const prefabRawText = await readFile(prefabDiskPath, 'utf8');
    assert.equal(prefabRawText, `${JSON.stringify(prefabPayload, null, 2)}\n`, '应输出 2 空格 UTF-8 格式化 JSON');
    const prefabDirFiles = await readdir(path.dirname(prefabDiskPath));
    assert.equal(prefabDirFiles.some((name) => name.endsWith('.tmp')), false, '原子重命名后不得残留 .tmp');

    // 2. content 为 JSON 对象写入 scenes，并发写同一文件不损坏 JSON
    const sceneWrites = Array.from({ length: 6 }, (_, index) =>
      fetch(new URL('/__ft-editor/save', server.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: 'content/data/scenes/ganggu_village.scene.json',
          content: { sceneId: 'ganggu_village', revision: index + 1 },
        }),
      })
    );
    const sceneResponses = await Promise.all(sceneWrites);
    for (const res of sceneResponses) {
      assert.equal(res.status, 200);
    }
    const sceneDiskPath = path.join(rootDirectory, 'content', 'data', 'scenes', 'ganggu_village.scene.json');
    const finalScene = JSON.parse(await readFile(sceneDiskPath, 'utf8'));
    assert.equal(finalScene.sceneId, 'ganggu_village');
    assert.ok(finalScene.revision >= 1 && finalScene.revision <= 6);
    const sceneDirFiles = await readdir(path.dirname(sceneDiskPath));
    assert.equal(sceneDirFiles.some((name) => name.endsWith('.tmp')), false);
  } finally {
    await server.close();
    await rm(rootDirectory, { recursive: true, force: true });
  }
});

test('POST /__ft-editor/save 支持 content/data/stories/*.story.json 原子保存并严格拦截越界/非json/非回环/未开启状态', async () => {
  const rootDirectory = await createFixtureSite();
  const enabledServer = await startStaticDevServer({
    rootDirectory,
    port: 4345,
    enableEditorSave: true,
    onReady: () => {},
  });
  const disabledServer = await startStaticDevServer({
    rootDirectory,
    port: 4347,
    enableEditorSave: false,
    onReady: () => {},
  });
  const nonLoopbackServer = await startStaticDevServer({
    rootDirectory,
    port: 4349,
    enableEditorSave: true,
    resolveRemoteAddress: () => '10.10.0.8',
    onReady: () => {},
  });

  try {
    // 1. GET /__ft-editor/health 包含 content/data/stories/
    const healthRes = await fetch(new URL('/__ft-editor/health', enabledServer.url));
    assert.equal(healthRes.status, 200);
    const healthData = await healthRes.json();
    assert.equal(healthData.ok, true);
    assert.equal(healthData.saveEnabled, true);
    assert.equal(healthData.allowedPrefixes.includes('content/data/stories/'), true);

    // 2. 正常原子写入 content/data/stories/ch0_zhangyuan_arrival.story.json（2 空格 UTF-8 且无 .tmp 残留）
    const storyPayload = {
      id: 'ch0_zhangyuan_arrival',
      chapter: 0,
      nodes: [
        { id: 'n1', speaker: '张远', text: '钢骨村到了，先把引擎熄火。' },
      ],
    };
    const saveStoryRes = await fetch(new URL('/__ft-editor/save', enabledServer.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        path: 'content/data/stories/ch0_zhangyuan_arrival.story.json',
        kind: 'story',
        content: JSON.stringify(storyPayload),
      }),
    });
    assert.equal(saveStoryRes.status, 200);
    const saveStoryJson = await saveStoryRes.json();
    assert.equal(saveStoryJson.ok, true);
    assert.equal(saveStoryJson.path, 'content/data/stories/ch0_zhangyuan_arrival.story.json');

    const storyDiskPath = path.join(rootDirectory, 'content', 'data', 'stories', 'ch0_zhangyuan_arrival.story.json');
    const storyDiskText = await readFile(storyDiskPath, 'utf8');
    assert.equal(storyDiskText, `${JSON.stringify(storyPayload, null, 2)}\n`);
    const storyDirEntries = await readdir(path.dirname(storyDiskPath));
    assert.equal(storyDirEntries.some((name) => name.endsWith('.tmp')), false);

    // 3. 越界与非 .json 后缀一律 403
    for (const badStoryPath of ['content/data/stories/../secret.json', 'content/data/stories/hack.js']) {
      const badRes = await fetch(new URL('/__ft-editor/save', enabledServer.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: badStoryPath, content: { id: 'bad' } }),
      });
      assert.equal(badRes.status, 403, `stories 非法路径应返回 403：${badStoryPath}`);
      assert.equal((await badRes.json()).error, 'forbidden_path');
    }

    // 4. 关闭 --enable-editor-save 时严格 403
    const disabledRes = await fetch(new URL('/__ft-editor/save', disabledServer.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: 'content/data/stories/ch0_zhangyuan_arrival.story.json',
        content: storyPayload,
      }),
    });
    assert.equal(disabledRes.status, 403);
    assert.equal((await disabledRes.json()).error, 'editor_save_disabled');

    // 5. 非回环来源严格 403
    const remoteRes = await fetch(new URL('/__ft-editor/save', nonLoopbackServer.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: 'content/data/stories/ch0_zhangyuan_arrival.story.json',
        content: storyPayload,
      }),
    });
    assert.equal(remoteRes.status, 403);
    assert.equal((await remoteRes.json()).error, 'forbidden_non_loopback');
  } finally {
    await enabledServer.close();
    await disabledServer.close();
    await nonLoopbackServer.close();
    await rm(rootDirectory, { recursive: true, force: true });
  }
});

test('POST /__ft-editor/save 严格执行路径白名单、越界 403、非法 JSON 400、超限 413 与非回环 403 护栏', async () => {
  const rootDirectory = await createFixtureSite();
  const server = await startStaticDevServer({
    rootDirectory,
    port: 4350,
    enableEditorSave: true,
    editorSaveMaxBytes: 512,
    onReady: () => {},
  });
  const nonLoopbackServer = await startStaticDevServer({
    rootDirectory,
    port: 4355,
    enableEditorSave: true,
    resolveRemoteAddress: () => '192.168.1.99',
    onReady: () => {},
  });

  try {
    // 1. 越界 ../、绝对路径、白名单外路径与非 .json 后缀一律 403
    const forbiddenPaths = [
      '../outside.json',
      'content/data/prefabs/../../evil.json',
      'content/data/scenes/../secret.json',
      'C:/Windows/evil.json',
      '/etc/passwd.json',
      'src/main.js',
      'content/data/other/foo.json',
      'content/data/prefabs/not_json.js',
      'content/data/prefabs/.json',
    ];
    for (const badPath of forbiddenPaths) {
      const response = await fetch(new URL('/__ft-editor/save', server.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: badPath, content: { ok: true } }),
      });
      assert.equal(response.status, 403, `非法路径应返回 403：${badPath}`);
      const payload = await response.json();
      assert.equal(payload.error, 'forbidden_path');
    }

    // 2. 非法外层 JSON / 非法内层 content JSON / 缺少 content 返回 400
    const badOuterJson = await fetch(new URL('/__ft-editor/save', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    assert.equal(badOuterJson.status, 400);

    const badInnerJson = await fetch(new URL('/__ft-editor/save', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'content/data/prefabs/bad.prefab.json', content: '{broken' }),
    });
    assert.equal(badInnerJson.status, 400);
    assert.equal((await badInnerJson.json()).error, 'invalid_json_content');

    const missingContent = await fetch(new URL('/__ft-editor/save', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'content/data/prefabs/missing.prefab.json' }),
    });
    assert.equal(missingContent.status, 400);

    // 3. 超出大小上限返回 413
    const oversized = await fetch(new URL('/__ft-editor/save', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: 'content/data/prefabs/big.prefab.json',
        content: { padding: 'x'.repeat(1024) },
      }),
    });
    assert.equal(oversized.status, 413);

    // 4. 非 POST 方法返回 405
    const wrongMethod = await fetch(new URL('/__ft-editor/save', server.url), { method: 'GET' });
    assert.equal(wrongMethod.status, 405);

    // 5. 非回环远端地址一律 403（覆盖 /save 与 /health）
    assert.equal(isLoopbackRemoteAddress('127.0.0.1'), true);
    assert.equal(isLoopbackRemoteAddress('::1'), true);
    assert.equal(isLoopbackRemoteAddress('::ffff:127.0.0.1'), true);
    assert.equal(isLoopbackRemoteAddress('192.168.1.99'), false);
    assert.equal(isLoopbackRemoteAddress('10.0.0.5'), false);

    const nonLoopbackHealth = await fetch(new URL('/__ft-editor/health', nonLoopbackServer.url));
    assert.equal(nonLoopbackHealth.status, 403);
    assert.equal((await nonLoopbackHealth.json()).error, 'forbidden_non_loopback');

    const nonLoopbackSave = await fetch(new URL('/__ft-editor/save', nonLoopbackServer.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'content/data/prefabs/remote.prefab.json', content: { a: 1 } }),
    });
    assert.equal(nonLoopbackSave.status, 403);
    assert.equal((await nonLoopbackSave.json()).error, 'forbidden_non_loopback');

    // 6. Windows EPERM/EBUSY 瞬态锁重试单测 + 纯函数路径校验
    let attempts = 0;
    await renameWithWindowsRetry('a.tmp', 'a.json', async () => {
      attempts += 1;
      if (attempts < 3) {
        const transientError = new Error('locked');
        transientError.code = attempts === 1 ? 'EPERM' : 'EBUSY';
        throw transientError;
      }
    });
    assert.equal(attempts, 3);
    assert.equal(validateEditorSaveRelativePath('content/data/scenes/ok.scene.json', rootDirectory).valid, true);
  } finally {
    await server.close();
    await nonLoopbackServer.close();
    await rm(rootDirectory, { recursive: true, force: true });
  }
});

test('POST /__ft-editor/save 全 10 目录白名单（9 类运行期 JSON + editor-layouts）正常原子保存与越权/穿越/反斜杠全面拦截', async () => {
  const rootDirectory = await createFixtureSite();
  const server = await startStaticDevServer({
    rootDirectory,
    port: 4360,
    enableEditorSave: true,
    onReady: () => {},
  });

  const allowedSamples = [
    { path: 'content/data/worlds/wasteland.manifest.json', kind: 'world', payload: { worldId: 'wasteland', chunks: 16 } },
    { path: 'content/data/scenes/east_gate.scene.json', kind: 'scene', payload: { sceneId: 'east_gate', folders: ['Props'] } },
    { path: 'content/data/prefabs/vehicles/rust_buggy.prefab.json', kind: 'prefab', payload: { prefabId: 'rust_buggy', sockets: 4 } },
    { path: 'content/data/stories/ch1_convoy.story.json', kind: 'story', payload: { storyId: 'ch1_convoy', nodes: [] } },
    { path: 'content/data/animations/gate_open.anim.json', kind: 'animation', payload: { clipId: 'gate_open', duration: 1.5 } },
    { path: 'content/data/vfx/sandstorm_burst.vfx.json', kind: 'vfx', payload: { vfxId: 'sandstorm_burst', stages: 5 } },
    { path: 'content/data/weather/ash_rain.weather.json', kind: 'weather', payload: { weatherId: 'ash_rain', wind: 0.7 } },
    { path: 'content/data/daytime/wasteland_cycle.daytime.json', kind: 'daytime', payload: { presetId: 'wasteland_cycle', hours: 24 } },
    { path: 'content/data/audio/camp_ambience.audio.json', kind: 'audio', payload: { bankId: 'camp_ambience', bus: 'ambient' } },
    { path: 'content/data/engine-config/quality.json', kind: 'engineConfig', payload: { domain: 'quality', defaultLevel: { value: 'high' } } },
    { path: 'content/data/worlds/engine-config/quality.json', kind: 'engineConfig', payload: { domain: 'quality', defaultLevel: { value: 'ultra' } } },
    { path: 'content/data/editor-layouts/unreal_dual.layout.json', kind: 'editor-layout', payload: { layoutId: 'unreal_dual', docks: 4 } },
  ];

  try {
    // 1. 全部 10 个白名单前缀首次写入 + 二次原子替换均 200 且 0 .tmp 残留
    for (const sample of allowedSamples) {
      const firstRes = await fetch(new URL('/__ft-editor/save', server.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          path: sample.path,
          kind: sample.kind,
          content: sample.payload,
        }),
      });
      assert.equal(firstRes.status, 200, `白名单路径首次保存应成功：${sample.path}`);

      const updatedPayload = Object.assign({}, sample.payload, { revision: 2 });
      const replaceRes = await fetch(new URL('/__ft-editor/save', server.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          path: sample.path,
          kind: sample.kind,
          content: JSON.stringify(updatedPayload),
        }),
      });
      assert.equal(replaceRes.status, 200, `白名单路径原子替换应成功：${sample.path}`);
      const diskPath = path.join(rootDirectory, ...sample.path.split('/'));
      const diskText = await readFile(diskPath, 'utf8');
      assert.equal(diskText, `${JSON.stringify(updatedPayload, null, 2)}\n`);
      const dirFiles = await readdir(path.dirname(diskPath));
      assert.equal(dirFiles.some((name) => name.endsWith('.tmp')), false, `不得残留 .tmp：${sample.path}`);
    }

    // 2. 越权目录、反斜杠穿越、盘符路径与非 .json 扩展名一律 403
    const rejectedPaths = [
      'src/config.json',
      'FTEngine/config.json',
      'package.json',
      'content/data/unknown/foo.json',
      'content/data/worlds/../secret.json',
      'content\\data\\worlds\\..\\secret.json',
      '\\content\\data\\worlds\\evil.json',
      'X:/temp/evil.json',
      'content/data/animations/gate_open.js',
      'content/data/editor-layouts/layout.txt',
    ];
    for (const badPath of rejectedPaths) {
      const badRes = await fetch(new URL('/__ft-editor/save', server.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ path: badPath, content: { blocked: true } }),
      });
      assert.equal(badRes.status, 403, `非法或越权路径必须返回 403：${badPath}`);
      assert.equal((await badRes.json()).error, 'forbidden_path');
    }
  } finally {
    await server.close();
    await rm(rootDirectory, { recursive: true, force: true });
  }
});

test('StaticDevServer 为 .wgsl 与 .ktx2 返回正确 MIME（Stage R2 WebGPU/KTX2 静态服务校验）', async () => {
  const rootDirectory = await createFixtureSite();
  await mkdir(path.join(rootDirectory, 'shaders'), { recursive: true });
  await writeFile(path.join(rootDirectory, 'shaders', 'pbr.wgsl'), '@compute fn main() {}\n', 'utf8');
  await writeFile(path.join(rootDirectory, 'assets', 'albedo.ktx2'), Buffer.from([0xab, 0x4b, 0x54, 0x58]));

  const server = await startStaticDevServer({
    rootDirectory,
    port: 4390,
    onReady: () => {},
  });
  try {
    const wgslRes = await fetch(new URL('shaders/pbr.wgsl', server.url));
    assert.equal(wgslRes.status, 200);
    assert.equal(wgslRes.headers.get('content-type'), 'text/plain; charset=utf-8');

    const ktx2Res = await fetch(new URL('assets/albedo.ktx2', server.url));
    assert.equal(ktx2Res.status, 200);
    assert.equal(ktx2Res.headers.get('content-type'), 'image/ktx2');
  } finally {
    await server.close();
    await rm(rootDirectory, { recursive: true, force: true });
  }
});

test('StaticDevServer 畸形 percent-encoding URL 返回 400 Bad Request（防 URIError 500）', async () => {
  const rootDirectory = await createFixtureSite();
  const server = await startStaticDevServer({
    rootDirectory,
    port: 4395,
    onReady: () => {},
  });
  try {
    for (const malformedPath of ['/%E0%A4%A', '/%ZZ', '/assets/%c0%af']) {
      const res = await fetch(`http://127.0.0.1:${server.port}${malformedPath}`);
      assert.equal(res.status, 400, `畸形 URL ${malformedPath} 应返回 400，实际 ${res.status}`);
      assert.match(await res.text(), /Bad Request/i);
    }
  } finally {
    await server.close();
    await rm(rootDirectory, { recursive: true, force: true });
  }
});

test('EditorSaveEndpoint 严格校验 Origin 与 Sec-Fetch-Site CSRF 防护（外域/cross-site 拒返 403，回环与无 Origin CLI 放行）', async () => {
  assert.equal(isAllowedLoopbackOrigin(undefined), true);
  assert.equal(isAllowedLoopbackOrigin(''), true);
  assert.equal(isAllowedLoopbackOrigin('http://127.0.0.1:4180'), true);
  assert.equal(isAllowedLoopbackOrigin('http://localhost:5173'), true);
  assert.equal(isAllowedLoopbackOrigin('http://[::1]:4180'), true);
  assert.equal(isAllowedLoopbackOrigin('https://evil.example'), false);
  assert.equal(isAllowedLoopbackOrigin('http://evil.example:4180'), false);
  assert.equal(isAllowedLoopbackOrigin('https://127.0.0.1:4180'), false);
  assert.equal(isAllowedLoopbackOrigin('null'), false);

  const rootDirectory = await createFixtureSite();
  const server = await startStaticDevServer({
    rootDirectory,
    port: 4400,
    enableEditorSave: true,
    onReady: () => {},
  });
  try {
    // 1. 外部 Origin 拒绝 403
    for (const badOrigin of ['https://evil.example', 'http://attacker.local:8080', 'null']) {
      const res = await fetch(new URL('/__ft-editor/save', server.url), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: badOrigin,
        },
        body: JSON.stringify({ path: 'content/data/prefabs/csrf.prefab.json', content: { ok: false } }),
      });
      assert.equal(res.status, 403, `外部 Origin=${badOrigin} 必须返回 403`);
      assert.equal((await res.json()).error, 'forbidden_origin');
    }

    // 2. Sec-Fetch-Site: cross-site 拒绝 403（覆盖 /save 与 /health）
    const crossSiteSave = await fetch(new URL('/__ft-editor/save', server.url), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ path: 'content/data/prefabs/csrf2.prefab.json', content: { ok: false } }),
    });
    assert.equal(crossSiteSave.status, 403);
    assert.equal((await crossSiteSave.json()).error, 'forbidden_cross_site_request');

    const crossSiteHealth = await fetch(new URL('/__ft-editor/health', server.url), {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSiteHealth.status, 403);
    assert.equal((await crossSiteHealth.json()).error, 'forbidden_cross_site_request');

    // 3. 合法回环 Origin + same-origin 放行 200
    for (const goodOrigin of [`http://127.0.0.1:${server.port}`, `http://localhost:${server.port}`, `http://[::1]:${server.port}`]) {
      const okRes = await fetch(new URL('/__ft-editor/save', server.url), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: goodOrigin,
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ path: 'content/data/prefabs/loopback_ok.prefab.json', content: { origin: goodOrigin } }),
      });
      assert.equal(okRes.status, 200, `合法回环 Origin=${goodOrigin} 应放行 200`);
    }
  } finally {
    await server.close();
    await rm(rootDirectory, { recursive: true, force: true });
  }
});
