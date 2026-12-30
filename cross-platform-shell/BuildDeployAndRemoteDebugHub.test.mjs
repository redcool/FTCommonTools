// BuildDeployAndRemoteDebugHub.test.mjs — 决策 #146 Wave 1 跨端打包发布服务与零依赖远程 Debugger 中继 Hub 全链路单测（<=360L）。
// 覆盖：1) ESM `with/assert { type: 'json' }` 闭包拷贝 + Release 0 B 剥离 vs Dev Build 仅注轻量探针；
// 2) FtQrSvgGenerator (Version 1~10, ECC-L/M) + FtBuildSizeReporter 七类汇总与预算预警；
// 3) FtBuildDeployService 路径穿越 403 拦截、局域网 IPv4 枚举、ADB 探测与 5 大平台构建；
// 4) 真实 TCP + RFC 6455 WebSocket 双客户端（真机 + 调试台）收发/分片大图/Token/心跳离线及 FTEngine dev-server 挂载闭环。

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  analyzeBuildOutputSize, createFtBuildDeployService, encodeQrMatrix,
  enumerateLanIpv4Addresses, FT_BUILD_PROFILES, packageReleaseWebBundle, renderQrSvg,
} from './index.js';
import { auditReleaseBundle } from '../qa-automation-toolkit/ReleaseBundleAuditor.js';
import {
  computeWebSocketAcceptKey, createWebSocketFrameReceiver, encodeWebSocketCloseFrame,
  encodeWebSocketFrame, startStaticDevServer, WS_OPCODES,
} from '../static-dev-server/StaticDevServer.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_DEV_SERVER_PATH = path.resolve(THIS_DIR, '../../FTEngine/examples/dev-server.mjs');

/** 建立真实 TCP + RFC 6455 WebSocket 客户端连接（零第三方库，发送标准客户端掩码帧）。 */
function connectRawWebSocketClient({ port, wsPath }) {
  return new Promise((resolve, reject) => {
    const secKey = randomBytes(16).toString('base64');
    const expectedAccept = computeWebSocketAcceptKey(secKey);
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const messages = [], waiters = [];
    let upgraded = false, closeInfo = null, rawHeadBuf = Buffer.alloc(0);

    const receiver = createWebSocketFrameReceiver({
      maxPayloadBytes: 4 * 1024 * 1024,
      onPing: (p) => { if (!socket.destroyed) socket.write(encodeWebSocketFrame(p, { opcode: WS_OPCODES.PONG, mask: true })); },
      onClose: (code, reason) => {
        closeInfo = { code, reason };
        while (waiters.length > 0) waiters.shift().reject(new Error(`WS closed: ${code} ${reason}`));
      },
      onMessage: ({ data }) => {
        const msg = JSON.parse(data.toString('utf8'));
        const idx = waiters.findIndex((w) => w.predicate(msg));
        if (idx >= 0) waiters.splice(idx, 1)[0].resolve(msg);
        else messages.push(msg);
      },
    });

    socket.on('connect', () => {
      socket.write([
        `GET ${wsPath} HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Upgrade: websocket',
        'Connection: Upgrade', `Sec-WebSocket-Key: ${secKey}`, 'Sec-WebSocket-Version: 13', '', '',
      ].join('\r\n'));
    });

    socket.on('data', (chunk) => {
      if (upgraded) { receiver.pushChunk(chunk); return; }
      rawHeadBuf = Buffer.concat([rawHeadBuf, chunk]);
      const endIdx = rawHeadBuf.indexOf('\r\n\r\n');
      if (endIdx < 0) return;
      const headText = rawHeadBuf.subarray(0, endIdx).toString('utf8');
      const rest = rawHeadBuf.subarray(endIdx + 4);
      const statusCode = Number((/^HTTP\/1\.1\s+(\d+)/.exec(headText) || [])[1] || 0);
      if (statusCode !== 101) {
        socket.destroy();
        reject(Object.assign(new Error(`Upgrade rejected: ${statusCode}`), { statusCode }));
        return;
      }
      assert.match(headText, new RegExp(`Sec-WebSocket-Accept:\\s*${expectedAccept.replace(/[+/=]/g, '\\$&')}`, 'i'));
      upgraded = true;
      if (rest.byteLength > 0) receiver.pushChunk(rest);
      resolve({
        socket, messages,
        getCloseInfo: () => closeInfo,
        sendJson(obj) { socket.write(encodeWebSocketFrame(JSON.stringify(obj), { opcode: WS_OPCODES.TEXT, mask: true })); },
        sendFragmentedJson(obj, chunkSize = 16384) {
          const full = Buffer.from(JSON.stringify(obj), 'utf8');
          for (let off = 0; off < full.byteLength; off += chunkSize) {
            const slice = full.subarray(off, Math.min(full.byteLength, off + chunkSize));
            socket.write(encodeWebSocketFrame(slice, {
              opcode: off === 0 ? WS_OPCODES.TEXT : WS_OPCODES.CONTINUATION,
              fin: off + chunkSize >= full.byteLength, mask: true,
            }));
          }
        },
        waitFor(predicate, timeoutMs = 3000) {
          const hitIdx = messages.findIndex(predicate);
          if (hitIdx >= 0) return Promise.resolve(messages.splice(hitIdx, 1)[0]);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('WS waitFor timeout')), timeoutMs);
            waiters.push({ predicate, resolve: (v) => { clearTimeout(timer); res(v); }, reject: (e) => { clearTimeout(timer); rej(e); } });
          });
        },
        close() { if (!socket.destroyed) { socket.write(encodeWebSocketCloseFrame(1000, 'bye', true)); socket.end(); } },
      });
    });
    socket.on('close', () => { if (!upgraded) reject(new Error('Closed before 101')); else if (!closeInfo) closeInfo = { code: 1006 }; });
    socket.on('error', (err) => { if (!upgraded) reject(err); });
  });
}

test('D146-W1-01: WorkspaceClosurePacker 原生追踪 ESM with/assert JSON 闭包，且严格区分 Release 0B 剥离与 DevBuild 轻量探针注入', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-d146-closure-'));
  try {
    const engDir = path.join(wsDir, 'FTEngine'), comDir = path.join(wsDir, 'FTCommonTools'), gameDir = path.join(wsDir, 'SampleGame');
    for (const d of [
      path.join(engDir, 'foundation', 'config-system', 'defaults'),
      path.join(engDir, 'editor'), path.join(engDir, 'build-deploy'), path.join(engDir, 'remote-debugger'),
      path.join(comDir, 'core-math'), path.join(gameDir, 'src'), path.join(gameDir, 'configs'),
    ]) fs.mkdirSync(d, { recursive: true });

    fs.writeFileSync(path.join(engDir, 'foundation', 'config-system', 'FtConfigRegistry.js'), [
      '// 直读 FTEngine/foundation/config-system/defaults/*.json 唯一真源：',
      "import qualityJson from './defaults/quality.json' with { type: 'json' };",
      "import lightingJson from './defaults/lighting-gi.json' assert { type: 'json' };",
      '/** 导出合并默认配置 */',
      'export const DEFAULTS = { qualityJson, lightingJson };',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(engDir, 'foundation', 'config-system', 'defaults', 'quality.json'), '{"tier":"high"}\n', 'utf8');
    fs.writeFileSync(path.join(engDir, 'foundation', 'config-system', 'defaults', 'lighting-gi.json'), '{"gi":"sh16"}\n', 'utf8');
    fs.writeFileSync(path.join(engDir, 'editor', 'FtEditorHost.js'), 'export const ED = 1;\n', 'utf8');
    fs.writeFileSync(path.join(engDir, 'build-deploy', 'FtBuildSettingsPanel.js'), 'export const BP = 1;\n', 'utf8');
    fs.writeFileSync(path.join(engDir, 'remote-debugger', 'FtRemoteDebuggerPanel.js'), 'export const DP = 1;\n', 'utf8');
    fs.writeFileSync(path.join(engDir, 'remote-debugger', 'FtRemoteDebugClient.js'), 'export function attachFtRemoteDebugClient(c){return c;}\n', 'utf8');
    fs.writeFileSync(path.join(comDir, 'core-math', 'index.js'), "import meta from './meta.json' with { type: 'json' };\nexport const M = meta;\n", 'utf8');
    fs.writeFileSync(path.join(comDir, 'core-math', 'meta.json'), '{"simd":true}\n', 'utf8');
    fs.writeFileSync(path.join(gameDir, 'index.html'), '<!doctype html><html><head><script type="importmap">{"imports":{"@ft/engine/":"/@ft-engine/","@ft/common/":"/@ft-common/"}}</script><script type="module" src="./src/main.js"></script></head><body></body></html>', 'utf8');
    fs.writeFileSync(path.join(gameDir, 'src', 'main.js'), "import { DEFAULTS } from '@ft/engine/foundation/config-system/FtConfigRegistry.js';\nimport { M } from '@ft/common/core-math';\nimport appCfg from '../configs/app.json' with { type: 'json' };\nexport const BOOT = { DEFAULTS, M, appCfg };\n", 'utf8');
    fs.writeFileSync(path.join(gameDir, 'configs', 'app.json'), '{"fps":60}\n', 'utf8');

    const baseShellCfg = {
      projectId: 'sample-game', productName: 'Sample', appIdentifier: 'com.feitu.sample',
      version: '0.1.0', semverVersion: '0.1.0', entryHtml: 'index.html', webRoot: '.',
      runtimeEntries: ['index.html', 'src'], commercialMode: 'procedural-only', enabledPlugins: [],
    };

    const relDir = path.join(wsDir, 'out-release');
    const relReport = await packageReleaseWebBundle({
      projectRootDirectory: gameDir, outputDirectory: relDir, engineRootDirectory: engDir,
      commonToolsRootDirectory: comDir, shellConfig: baseShellCfg, developmentBuild: false,
    });
    assert.equal(fs.existsSync(path.join(relDir, '_ft_engine', 'foundation', 'config-system', 'defaults', 'quality.json')), true);
    assert.equal(fs.existsSync(path.join(relDir, '_ft_engine', 'foundation', 'config-system', 'defaults', 'lighting-gi.json')), true);
    assert.equal(fs.existsSync(path.join(relDir, '_ft_common', 'core-math', 'meta.json')), true);
    assert.equal(fs.existsSync(path.join(relDir, 'configs', 'app.json')), true);
    assert.equal(relReport.zeroCopyClosure.jsonFileCount, 4);
    for (const stripped of ['editor', 'build-deploy', 'remote-debugger']) {
      assert.equal(fs.existsSync(path.join(relDir, '_ft_engine', stripped)), false);
    }
    const relHtml = fs.readFileSync(path.join(relDir, 'index.html'), 'utf8');
    assert.match(relHtml, /__FT_RELEASE_BUNDLE__\s*=\s*true/);
    assert.doesNotMatch(relHtml, /__FT_DEV_BUILD_CONFIG__/);
    const audit = auditReleaseBundle({ bundleDirectory: relDir, expectedCommercialAssets: false });
    assert.equal(audit.passed, true, JSON.stringify(audit.issues));

    const devDir = path.join(wsDir, 'out-dev');
    await packageReleaseWebBundle({
      projectRootDirectory: gameDir, outputDirectory: devDir, engineRootDirectory: engDir,
      commonToolsRootDirectory: comDir, shellConfig: baseShellCfg, developmentBuild: true,
      remoteDebugConfig: { enabled: true, hostUrl: 'ws://192.168.1.50:4181/__ft_debug_ws', token: 't1', autoconnect: true },
    });
    assert.equal(fs.existsSync(path.join(devDir, '_ft_engine', 'remote-debugger', 'FtRemoteDebugClient.js')), true);
    assert.equal(fs.existsSync(path.join(devDir, '_ft_engine', 'remote-debugger', 'FtRemoteDebuggerPanel.js')), false);
    assert.equal(fs.existsSync(path.join(devDir, '_ft_engine', 'build-deploy')), false);
    assert.equal(fs.existsSync(path.join(devDir, '_ft_engine', 'editor')), false);
    assert.match(fs.readFileSync(path.join(devDir, 'index.html'), 'utf8'), /__FT_DEV_BUILD_CONFIG__/);
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('D146-W1-02: FtQrSvgGenerator (Version 1~10, ECC L/M) 与 FtBuildSizeReporter 七类包体构成分析及预算红线预警', async () => {
  const shortQr = renderQrSvg('http://192.168.1.20:4181/', { ecc: 'M', margin: 4, pixelSize: 240 });
  assert.equal(shortQr.size, 17 + 4 * shortQr.version);
  assert.match(shortQr.svg, /^<svg\b[\s\S]*<path d="M[\s\S]*<\/svg>$/);
  assert.ok(shortQr.dataUri.startsWith('data:image/svg+xml;utf8,'));
  for (const [fr, fc] of [[3, 3], [3, shortQr.size - 4], [shortQr.size - 4, 3], [4 * shortQr.version + 9, 8]]) {
    assert.equal(shortQr.modules[fr * shortQr.size + fc], 1);
  }
  const longUrl = 'http://192.168.31.188:4181/__ft_build_preview/android_capacitor_20261230_093000/examples/v1140-build-and-remote-debugger-demo.html?ftDebugHost=ws%3A%2F%2F192.168.31.188%3A4181%2F__ft_debug_ws&ftDebugToken=ftdbg_9f8e7d6c5b4a';
  const v10Qr = encodeQrMatrix(longUrl, { ecc: 'M' });
  assert.ok(v10Qr.version >= 8 && v10Qr.version <= 10);

  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-d146-size-'));
  try {
    for (const [rel, bytes] of [
      ['_ft_engine/core/Engine.js', 12000], ['src/game.js', 8000], ['shared-assets/glb/boss.glb', 32000],
      ['shared-assets/textures/sky.ktx2', 20000], ['shared-assets/audio/bgm.ogg', 10000],
      ['content/data/world.json', 4000], ['index.html', 2000],
    ]) {
      const full = path.join(tmpOut, ...rel.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, Buffer.alloc(bytes, 0x41));
    }
    const webRep = await analyzeBuildOutputSize(tmpOut, { profile: 'web_static' });
    assert.equal(webRep.totalBytes, 88000);
    assert.equal(webRep.categories.engineJs.bytes, 12000);
    assert.equal(webRep.categories.gameJs.bytes, 8000);
    assert.equal(webRep.categories.models.bytes, 32000);
    assert.equal(webRep.categories.textures.bytes, 20000);
    assert.equal(webRep.categories.audio.bytes, 10000);
    assert.equal(webRep.categories.dataJson.bytes, 4000);
    assert.equal(webRep.categories.other.bytes, 2000);
    assert.equal(webRep.topFiles[0].path, 'shared-assets/glb/boss.glb');
    const overRep = await analyzeBuildOutputSize(tmpOut, { profile: 'minigame_adapter', budgetOverrideBytes: 50000 });
    assert.equal(overRep.budget.status, 'exceeded');
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('D146-W1-03: FtBuildDeployService 路径穿越拦截、局域网 IPv4 优选、ADB 探测与 5 大跨端 Profile 完整构建', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-d146-deploy-'));
  try {
    const projDir = path.join(wsDir, 'PilotGame');
    fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(projDir, 'index.html'), '<!doctype html><html><head><script type="module" src="./src/app.js"></script></head><body>ok</body></html>', 'utf8');
    fs.writeFileSync(path.join(projDir, 'arena.html'), '<!doctype html><html><head><script type="module" src="./src/app.js"></script></head><body>arena</body></html>', 'utf8');
    fs.writeFileSync(path.join(projDir, 'src', 'app.js'), 'export const READY = 1;\n', 'utf8');

    const mockIfaces = () => ({
      Loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      'vEthernet (WSL)': [{ address: '172.24.80.1', family: 'IPv4', internal: false }],
      WLAN: [{ address: '192.168.3.66', family: 'IPv4', internal: false }],
    });
    assert.equal(enumerateLanIpv4Addresses(mockIfaces).primaryIp, '192.168.3.66');

    const svc = createFtBuildDeployService({
      allowedWorkspaceRoot: wsDir, defaultProjectRoot: projDir, port: 4181, debugSessionToken: 'tok_build_99',
      networkInterfacesFn: mockIfaces,
      execFileFn: (_c, _a, _o, cb) => cb(null, 'List of devices attached\nR5CT912ABCD\tdevice model:SM_S9180 transport_id:4\n'),
    });
    await assert.rejects(() => svc.buildProfile({ profile: 'web_static', projectRootDirectory: path.resolve(wsDir, '..', 'Outside') }), (e) => e.statusCode === 403);
    await assert.rejects(() => svc.buildProfile({ profile: 'web_static', scenesInBuild: ['../escape.html'] }), (e) => e.statusCode === 403);

    for (const profileId of Object.keys(FT_BUILD_PROFILES)) {
      const rep = await svc.buildProfile({
        profile: profileId, developmentBuild: profileId === 'android_capacitor',
        scenesInBuild: [{ path: 'index.html', enabled: true }, { path: 'arena.html', enabled: true }],
      });
      assert.equal(rep.ok, true);
      assert.ok(rep.preview.lanUrl.startsWith('http://192.168.3.66:4181/__ft_build_preview/'));
      assert.match(rep.preview.qrSvg, /^<svg\b/);
      assert.equal(fs.existsSync(path.join(rep.distWebDirectory, 'arena.html')), true);
      if (profileId === 'android_capacitor') {
        assert.equal(rep.adb.devices[0].serial, 'R5CT912ABCD');
        assert.match(rep.adb.devices[0].reverseCommand, /adb -s R5CT912ABCD reverse tcp:4181 tcp:4181/);
      } else if (profileId === 'desktop_tauri') {
        const tc = JSON.parse(fs.readFileSync(path.join(rep.buildRootDirectory, 'tauri-shell', 'src-tauri', 'tauri.conf.json'), 'utf8'));
        assert.equal(tc.app.windows[0].width, 1280);
      } else if (profileId === 'minigame_adapter') {
        assert.equal(fs.existsSync(path.join(rep.buildRootDirectory, 'minigame-shell', 'game.json')), true);
      }
    }
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('D146-W1-04: 真 TCP + RFC 6455 WebSocket 双端闭环、分片截屏、Token 鉴权、心跳超时离线与 FTEngine dev-server 挂载', async () => {
  const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-d146-wshub-'));
  const siteDir = path.join(wsRoot, 'DemoGame');
  fs.mkdirSync(path.join(siteDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(siteDir, 'index.html'), '<!doctype html><title>LiveBuild</title><script type="module" src="./src/m.js"></script>', 'utf8');
  fs.writeFileSync(path.join(siteDir, 'src', 'm.js'), 'export const OK = true;\n', 'utf8');

  let fakeNow = 1000000;
  const server = await startStaticDevServer({
    rootDirectory: siteDir, allowedWorkspaceRoot: wsRoot, port: 4965, onReady: () => {},
    remoteDebugOptions: { sessionToken: 'sec_d146_ws', heartbeatTimeoutMs: 500, sweepIntervalMs: 4000, maxPayloadBytes: 256 * 1024, nowFn: () => fakeNow },
  });

  let hostWs = null, devWs = null;
  try {
    await assert.rejects(() => connectRawWebSocketClient({ port: server.port, wsPath: '/__ft_debug_ws?token=wrong' }), (e) => e.statusCode === 401);
    assert.equal((await fetch(`${server.url}__ft_debug/devices`)).status, 401);

    hostWs = await connectRawWebSocketClient({ port: server.port, wsPath: '/__ft_debug_ws?token=sec_d146_ws' });
    hostWs.sendJson({ type: 'host_subscribe', sessionToken: 'sec_d146_ws', ts: fakeNow, payload: {} });
    assert.equal((await hostWs.waitFor((m) => m.type === 'device_list')).payload.devices.length, 0);

    devWs = await connectRawWebSocketClient({ port: server.port, wsPath: '/__ft_debug_ws?token=sec_d146_ws' });
    devWs.sendJson({ type: 'hello', deviceId: 'xiaomi_15', sessionToken: 'sec_d146_ws', ts: fakeNow, payload: { name: 'Xiaomi 15', gpu: 'Adreno 830' } });
    assert.equal((await devWs.waitFor((m) => m.type === 'hello_ack')).payload.status, 'online');
    assert.equal((await hostWs.waitFor((m) => m.type === 'device_online')).deviceId, 'xiaomi_15');

    devWs.sendJson({ type: 'metrics', deviceId: 'xiaomi_15', ts: fakeNow + 16, payload: { fps: 60, frameMs: 16.6, drawCalls: 48 } });
    assert.equal((await hostWs.waitFor((m) => m.type === 'metrics')).payload.fps, 60);

    devWs.sendJson({ type: 'console', deviceId: 'xiaomi_15', ts: fakeNow + 20, payload: { level: 'warn', message: 'Thermal 60Hz' } });
    assert.equal((await hostWs.waitFor((m) => m.type === 'console')).payload.level, 'warn');

    hostWs.sendJson({ type: 'send_command', targetDeviceId: 'xiaomi_15', ts: fakeNow + 30, payload: { commandId: 'cap_01', action: 'request_capture' } });
    assert.equal((await devWs.waitFor((m) => m.type === 'command')).payload.commandId, 'cap_01');

    const bigJpeg = `data:image/jpeg;base64,${'A'.repeat(72000)}`;
    devWs.sendFragmentedJson({ type: 'capture_frame', deviceId: 'xiaomi_15', ts: fakeNow + 45, payload: { commandId: 'cap_01', imageDataUrl: bigJpeg } }, 12000);
    assert.equal((await hostWs.waitFor((m) => m.type === 'capture_frame')).payload.imageDataUrl.length, bigJpeg.length);

    fakeNow += 1200;
    server.remoteDebugHub.sweepHeartbeats();
    assert.equal((await hostWs.waitFor((m) => m.type === 'device_offline')).payload.reason, 'heartbeat_timeout');

    const oversizeWs = await connectRawWebSocketClient({ port: server.port, wsPath: '/__ft_debug_ws?token=sec_d146_ws' });
    oversizeWs.socket.write(encodeWebSocketFrame('X'.repeat(300 * 1024), { opcode: WS_OPCODES.TEXT, mask: true }));
    await new Promise((r) => oversizeWs.socket.once('close', r));
    assert.equal(oversizeWs.getCloseInfo()?.code, 1009);

    const buildData = await (await fetch(`${server.url}__ft_build/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile: 'web_static' }) })).json();
    assert.equal(buildData.ok, true);
    assert.match(await (await fetch(`${server.url}__ft_build_preview/${buildData.buildId}/index.html`)).text(), /LiveBuild/);
  } finally {
    if (devWs) devWs.close();
    if (hostWs) hostWs.close();
    await server.close();
    fs.rmSync(wsRoot, { recursive: true, force: true });
  }

  // 验证 FTEngine/examples/dev-server.mjs 同样无缝挂载 /__ft_debug_ws 与 /__ft_build/profiles 且零破坏原有路由
  if (fs.existsSync(ENGINE_DEV_SERVER_PATH)) {
    const proc = spawn(process.execPath, [ENGINE_DEV_SERVER_PATH, '--port', '0', '--no-commercial'], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      const engPort = await new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('dev-server boot timeout')), 5000);
        let out = '';
        proc.stdout.on('data', (d) => {
          out += d.toString('utf8');
          const m = /127\.0\.0\.1:(\d+)/.exec(out);
          if (m) { clearTimeout(t); res(Number(m[1])); }
        });
      });
      const caps = await (await fetch(`http://127.0.0.1:${engPort}/__demo-capabilities.json`)).json();
      assert.equal(caps.noCommercialMode, true);
      const profs = await (await fetch(`http://127.0.0.1:${engPort}/__ft_build/profiles`)).json();
      assert.equal(profs.profiles.length, 5);
      const engWs = await connectRawWebSocketClient({ port: engPort, wsPath: '/__ft_debug_ws' });
      engWs.sendJson({ type: 'list_devices', ts: Date.now(), payload: {} });
      assert.ok(Array.isArray((await engWs.waitFor((m) => m.type === 'device_list')).payload.devices));
      engWs.close();
    } finally {
      proc.kill();
    }
  }
});
