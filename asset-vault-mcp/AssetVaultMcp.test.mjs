// AssetVaultMcp.test.mjs — AssetVault MCP Server 端到端单测套件：
// 覆盖 GlbQuickAuditor 二进制解析 + 路径穿越安全拦截 + 全库倒排索引 + 真实 stdio 子进程全 8 工具 MCP JSON-RPC 实测（NDJSON & Content-Length 双帧兼容）+ 0 盘符断言。

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ASSET_VAULT_TOOLS,
  auditGlbFile,
  createAssetVaultIndex,
  createAssetVaultMcpServer,
  parseGlbHeaderAndMetrics,
  queryAssetBounds,
  queryPreviews,
  querySearchAssets,
  queryUiSprites,
  queryVaultPacks,
  queryVaultStats,
  resolveSafeVaultPath,
  resolveSharedAssetsRoot,
} from './index.js';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(CURRENT_DIR, 'cli.mjs');
const DEFAULT_VAULT_ROOT = resolveSharedAssetsRoot();
const HAS_REAL_VAULT = existsSync(path.join(DEFAULT_VAULT_ROOT, 'catalog.json'));
const WINDOWS_DRIVE_RE = /(?<![A-Za-z0-9_])[A-Z]:[\\/]/;

/** 构造合法最小二进制 glTF 2.0 单三角形 GLB（用于离网夹具与纯逻辑校验）。 */
function buildMinimalValidGlbBuffer() {
  const posBytes = Buffer.alloc(36); // 3 vertices * 3 float32
  const positions = [0, 0, 0, 1.5, 0, 0, 0, 2.0, 0.8];
  positions.forEach((v, i) => posBytes.writeFloatLE(v, i * 4));
  const idxBytes = Buffer.alloc(8); // 3 uint16 + 2 pad
  idxBytes.writeUInt16LE(0, 0);
  idxBytes.writeUInt16LE(1, 2);
  idxBytes.writeUInt16LE(2, 4);
  const binBuf = Buffer.concat([posBytes, idxBytes]);

  const gltf = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: binBuf.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1.5, 2.0, 0.8] },
      { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    materials: [{ name: 'Mat_Test' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
  };
  let jsonBuf = Buffer.from(JSON.stringify(gltf), 'utf8');
  while (jsonBuf.length % 4 !== 0) jsonBuf = Buffer.concat([jsonBuf, Buffer.from(' ')]);

  const totalLen = 12 + 8 + jsonBuf.length + 8 + binBuf.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);
  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(jsonBuf.length, 0);
  jsonHdr.writeUInt32LE(0x4e4f534a, 4);
  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(binBuf.length, 0);
  binHdr.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonHdr, jsonBuf, binHdr, binBuf]);
}

/** 启动真实 cli.mjs stdio 子进程并提供双帧请求辅助。 */
function startMcpStdioClient(vaultRoot, framing = 'ndjson') {
  const child = spawn(process.execPath, [CLI_PATH, '--root', vaultRoot], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = Buffer.alloc(0);
  const pending = new Map();
  let nextId = 1;

  function onResponse(msg) {
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      waiter.resolve(msg);
    }
  }

  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length > 0) {
      if (framing === 'content-length') {
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) break;
        const header = buf.subarray(0, sep).toString('ascii');
        const m = header.match(/Content-Length\s*:\s*(\d+)/i);
        if (!m) break;
        const len = Number(m[1]);
        const end = sep + 4 + len;
        if (buf.length < end) break;
        const body = buf.subarray(sep + 4, end).toString('utf8');
        buf = buf.subarray(end);
        onResponse(JSON.parse(body));
      } else {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) break;
        const line = buf.subarray(0, nl).toString('utf8').trim();
        buf = buf.subarray(nl + 1);
        if (line) onResponse(JSON.parse(line));
      }
    }
  });

  function writeMessage(obj) {
    const payload = JSON.stringify(obj);
    if (framing === 'content-length') {
      const bodyBuf = Buffer.from(payload, 'utf8');
      child.stdin.write(`Content-Length: ${bodyBuf.length}\r\n\r\n`);
      child.stdin.write(bodyBuf);
    } else {
      child.stdin.write(`${payload}\n`);
    }
  }

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP 请求超时: ${method}`));
      }, 10000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      writeMessage({ jsonrpc: '2.0', id, method, params });
    });
  }

  function notify(method, params) {
    writeMessage({ jsonrpc: '2.0', method, params });
  }

  async function close() {
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
  }

  return { request, notify, close };
}

test('1. GlbQuickAuditor 最小 GLB 解析精确 + 严格阻断路径穿越/盘符/绝对路径', async () => {
  const minimal = buildMinimalValidGlbBuffer();
  const parsed = parseGlbHeaderAndMetrics(minimal);
  assert.equal(parsed.pass, true);
  assert.equal(parsed.tris, 1);
  assert.equal(parsed.verts, 3);
  assert.equal(parsed.drawCalls, 1);
  assert.equal(parsed.materials, 1);
  assert.equal(parsed.minY, 0);
  assert.deepEqual(parsed.aabb.size, [1.5, 2, 0.8]);
  assert.equal(parsed.extURI, 0);

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ft-assetvault-audit-'));
  try {
    await mkdir(path.join(tmpRoot, 'glb'), { recursive: true });
    await writeFile(path.join(tmpRoot, 'glb', 'sample.glb'), minimal);

    const okReport = await auditGlbFile(tmpRoot, 'glb/sample.glb');
    assert.equal(okReport.pass, true);
    assert.equal(okReport.relativePath, 'glb/sample.glb');
    assert.equal(WINDOWS_DRIVE_RE.test(JSON.stringify(okReport)), false);

    // 路径穿越、盘符、空字符与非 .glb 扩展名全阻断（动态拼接盘符字面量保持全仓 0 盘符）
    const fakeDriveUnix = `${String.fromCharCode(67)}:/Windows/test.glb`;
    const fakeDriveWin = `${String.fromCharCode(90)}:\\vault\\sample.glb`;
    const badInputs = [
      '../package.json',
      '..\\..\\Windows\\System32\\cmd.exe',
      'glb/../../secret.glb',
      fakeDriveUnix,
      fakeDriveWin,
      '/etc/passwd',
      'glb/sample.glb\0.png',
    ];
    for (const bad of badInputs) {
      assert.throws(() => resolveSafeVaultPath(tmpRoot, bad), /路径穿越|越界|盘符|绝对路径|空字符/);
    }
    await assert.rejects(() => auditGlbFile(tmpRoot, 'glb/not_a_model.txt'), /仅支持审计 \.glb/);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('2. AssetVaultIndexer 全量索引真实 SharedAssets（432+ 资产 / 120 UI / 70 边界 / 展板 / 预留槽位 / 0 盘符）', async () => {
  if (!HAS_REAL_VAULT) return;
  const index = await createAssetVaultIndex(DEFAULT_VAULT_ROOT);
  const stats = queryVaultStats(index);
  assert.equal(stats.vaultExists, true);
  assert.ok(stats.totalAssets >= 432, `预期 >= 432 条资产，实际 ${stats.totalAssets}`);
  assert.ok(stats.uiSpriteCount >= 120, `预期 >= 120 张 UI 贴图，实际 ${stats.uiSpriteCount}`);
  assert.ok(stats.syntyBoundaryCount >= 70, `预期 >= 70 份 Synty 边界，实际 ${stats.syntyBoundaryCount}`);
  assert.ok(stats.previewCount >= 15, `预期 >= 15 张展板/预览图，实际 ${stats.previewCount}`);
  assert.equal(typeof stats.slots.audio.exists, 'boolean');
  assert.equal(typeof stats.slots['anim-library'].exists, 'boolean');

  const packs = queryVaultPacks(index);
  assert.ok(packs.packCount >= 8);

  // 中英文多维检索
  const tireHits = querySearchAssets(index, { query: '大轮胎', maxTris: 950 });
  assert.ok(tireHits.items.some((i) => i.name === 'heavy_truck_tire'), '中文“大轮胎”应命中 heavy_truck_tire');

  const bunkerHits = querySearchAssets(index, { query: 'bunker', minWidth: 2.0, maxWidth: 4.0 });
  assert.ok(bunkerHits.returned > 0, '英文“bunker”按宽过滤应命中模块');

  const lodHits = querySearchAssets(index, { pack: 'houdini-procedural', hasLod1: true });
  assert.ok(lodHits.returned >= 10, 'houdini-procedural 应至少返回 10 件含 LOD1 地标');

  // 边界精准查询
  const craterBounds = queryAssetBounds(index, 'arena_crater_mech_hulk_01');
  assert.equal(craterBounds.found, true);
  assert.equal(craterBounds.minY, 0);
  assert.ok(craterBounds.width > 10);

  // UI 精灵检索
  const hudFrames = queryUiSprites(index, { group: 'frames', limit: 50 });
  assert.equal(hudFrames.totalMatched, 18);

  // 展板检索
  const d104Previews = queryPreviews(index, { pack: 'team-heavy-weapons' });
  assert.ok(d104Previews.items.some((p) => p.relPath.includes('决策104')));

  // 严守零盘符外泄
  const dump = JSON.stringify({ stats, packs, tireHits, craterBounds, hudFrames, d104Previews });
  assert.equal(WINDOWS_DRIVE_RE.test(dump), false, '索引与查询结果严禁包含任何宿主绝对盘符');
});

test('3. 真实 stdio 子进程 MCP JSON-RPC 2.0 端到端全 8 工具实测（NDJSON 帧 + 路径穿越拦截）', async () => {
  const targetRoot = HAS_REAL_VAULT ? DEFAULT_VAULT_ROOT : await mkdtemp(path.join(os.tmpdir(), 'ft-mcp-e2e-'));
  const isTemp = !HAS_REAL_VAULT;
  if (isTemp) {
    await mkdir(path.join(targetRoot, 'glb', 'demo'), { recursive: true });
    await writeFile(path.join(targetRoot, 'glb', 'demo', 'box.glb'), buildMinimalValidGlbBuffer());
    await writeFile(
      path.join(targetRoot, 'catalog.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: [{ id: 'demo/box', pack: 'demo', name: 'box', kind: 'static-glb', outputPath: 'glb/demo/box.glb', triangleCount: 1, dimensions: [1.5, 2, 0.8] }],
      })
    );
  }

  const client = startMcpStdioClient(targetRoot, 'ndjson');
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'ft-unit-test', version: '1.0.0' },
    });
    assert.equal(init.result.serverInfo.name, 'ft-asset-vault-mcp');
    client.notify('notifications/initialized', {});

    const pong = await client.request('ping', {});
    assert.deepEqual(pong.result, {});

    const listRes = await client.request('tools/list', {});
    assert.equal(listRes.result.tools.length, 8);
    assert.deepEqual(
      listRes.result.tools.map((t) => t.name),
      ASSET_VAULT_TOOLS.map((t) => t.name)
    );

    const parseToolPayload = (rpcResp) => JSON.parse(rpcResp.result.content[0].text);

    // 1. stats
    const statsRes = await client.request('tools/call', { name: 'assetvault.stats', arguments: {} });
    assert.equal(statsRes.result.isError, false);
    const statsData = parseToolPayload(statsRes);
    assert.ok(statsData.totalAssets >= 1);

    // 2. list_packs
    const packsRes = await client.request('tools/call', { name: 'assetvault.list_packs', arguments: {} });
    assert.equal(packsRes.result.isError, false);
    assert.ok(parseToolPayload(packsRes).packCount >= 1);

    // 3. search
    const searchRes = await client.request('tools/call', {
      name: 'assetvault.search',
      arguments: HAS_REAL_VAULT ? { query: '机械腿', limit: 5 } : { query: 'box' },
    });
    assert.equal(searchRes.result.isError, false);
    assert.ok(parseToolPayload(searchRes).returned >= 1);

    // 4. get_bounds
    const boundsRes = await client.request('tools/call', {
      name: 'assetvault.get_bounds',
      arguments: { id: HAS_REAL_VAULT ? 'heavy_truck_tire' : 'demo/box' },
    });
    assert.equal(boundsRes.result.isError, false);
    assert.equal(parseToolPayload(boundsRes).found, true);

    // 5. list_ui_sprites
    const uiRes = await client.request('tools/call', {
      name: 'assetvault.list_ui_sprites',
      arguments: { group: 'icons', limit: 10 },
    });
    assert.equal(uiRes.result.isError, false);
    if (HAS_REAL_VAULT) assert.equal(parseToolPayload(uiRes).returned, 10);

    // 6. get_preview
    const prevRes = await client.request('tools/call', {
      name: 'assetvault.get_preview',
      arguments: HAS_REAL_VAULT ? { query: '决策104' } : {},
    });
    assert.equal(prevRes.result.isError, false);
    if (HAS_REAL_VAULT) assert.ok(parseToolPayload(prevRes).returned >= 1);

    // 7a. audit_glb (合法)
    const auditOk = await client.request('tools/call', {
      name: 'assetvault.audit_glb',
      arguments: {
        relativePath: HAS_REAL_VAULT ? 'glb/team-heavy-weapons/heavy_truck_tire.glb' : 'glb/demo/box.glb',
      },
    });
    assert.equal(auditOk.result.isError, false);
    const auditData = parseToolPayload(auditOk);
    assert.equal(auditData.pass, true);
    assert.equal(auditData.extURI, 0);

    // 7b. audit_glb (恶意路径穿越必须拦截 isError=true)
    const auditBad = await client.request('tools/call', {
      name: 'assetvault.audit_glb',
      arguments: { relativePath: '../../FTCommonTools/package.json' },
    });
    assert.equal(auditBad.result.isError, true);
    assert.equal(parseToolPayload(auditBad).code, 'ERR_PATH_TRAVERSAL');

    // 8. reload_index
    const reloadRes = await client.request('tools/call', { name: 'assetvault.reload_index', arguments: {} });
    assert.equal(reloadRes.result.isError, false);
    assert.equal(parseToolPayload(reloadRes).reloaded, true);

    // 全响应载荷 0 盘符断言
    const allResponsesJson = JSON.stringify([statsRes, packsRes, searchRes, boundsRes, uiRes, prevRes, auditOk, reloadRes]);
    assert.equal(WINDOWS_DRIVE_RE.test(allResponsesJson), false, 'MCP 协议返回载荷严禁泄露宿主盘符');
  } finally {
    await client.close();
    if (isTemp) await rm(targetRoot, { recursive: true, force: true });
  }
});

test('4. 真实 stdio 子进程 Content-Length LSP 风格帧双向兼容实测 + 无前缀工具名兼容', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ft-mcp-cl-'));
  try {
    await mkdir(path.join(tmpRoot, 'glb', 'p1'), { recursive: true });
    await writeFile(path.join(tmpRoot, 'glb', 'p1', 't.glb'), buildMinimalValidGlbBuffer());
    await writeFile(
      path.join(tmpRoot, 'catalog.json'),
      JSON.stringify({ schemaVersion: 1, entries: [{ id: 'p1/t', pack: 'p1', name: 't', kind: 'static-glb', outputPath: 'glb/p1/t.glb', triangleCount: 1 }] })
    );

    const client = startMcpStdioClient(tmpRoot, 'content-length');
    try {
      const init = await client.request('initialize', {});
      assert.equal(init.result.protocolVersion, '2024-11-05');
      // 测试裸工具名别名（适配上游网关自动剥离 toolsPrefix 场景）
      const bareStats = await client.request('tools/call', { name: 'stats', arguments: {} });
      assert.equal(bareStats.result.isError, false);
      assert.equal(JSON.parse(bareStats.result.content[0].text).totalAssets, 1);

      const unknown = await client.request('unknown/method', {});
      assert.equal(unknown.error.code, -32601);
    } finally {
      await client.close();
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('5. 内存直调模式（createAssetVaultMcpServer）非法 JSON-RPC 与缺参健壮性校验', async () => {
  const srv = createAssetVaultMcpServer({ vaultRoot: DEFAULT_VAULT_ROOT });
  const invalid = await srv.handleJsonRpcMessage({ bad: true });
  assert.equal(invalid.error.code, -32600);
  const missingTool = await srv.handleJsonRpcMessage({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: {} });
  assert.equal(missingTool.error.code, -32602);
  const notif = await srv.handleJsonRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notif, null);
});
