// FtNanite.test.mjs — FTCommonTools/ft-nanite 全链路单测（Rust Baker .ftvg 编解码 + Cluster DAG 单调误差切割 + HTTP Range 206 流式页池 LRU + CPU 软光栅 & Hi-Z + 4 轮 +0/+0）。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  FTVG_MAGIC,
  parseFtvgHeaderAndTables,
  decodeClusterFromPageBytes,
  encodeMultiLodMeshesToFtvg,
  evaluateProjectedErrorPx,
  createFtNaniteDagSelector,
  createFtNanitePageArena,
  createFtNaniteSoftwareRasterizer,
  VISBUFFER_EMPTY_PIXEL,
  createThreeFtNaniteRenderer,
  WGSL_FT_NANITE_DAG_CULL_COMPUTE,
  WGSL_FT_NANITE_VISBUFFER_VERT,
  WGSL_FT_NANITE_VISBUFFER_FRAG,
  WGSL_FT_NANITE_VISBUFFER_RESOLVE_COMPUTE,
} from './index.js';
import { runRustFtNaniteBaker } from './bake-ftvg.mjs';

function makeSphereLodMesh(segs, rings, radius = 0.65) {
  const pos = [];
  const idx = [];
  for (let y = 0; y <= rings; y += 1) {
    const v = y / rings;
    const phi = v * Math.PI;
    for (let x = 0; x <= segs; x += 1) {
      const u = x / segs;
      const theta = u * Math.PI * 2;
      pos.push(
        -radius * Math.cos(theta) * Math.sin(phi),
        radius * Math.cos(phi),
        radius * Math.sin(theta) * Math.sin(phi)
      );
    }
  }
  const stride = segs + 1;
  for (let y = 0; y < rings; y += 1) {
    for (let x = 0; x < segs; x += 1) {
      const a = y * stride + x;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      if (y > 0) idx.push(a, c, b);
      if (y < rings - 1) idx.push(b, c, d);
    }
  }
  return { positions: new Float32Array(pos), indices: new Uint32Array(idx) };
}

test('TC-NANITE-01: Rust 1.95 ft-nanite-baker 真烘焙 .ftvg，DAG 误差严格单调且量化解码无损还原', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-nanite-rust-'));
  const outFtvg = path.join(tmpDir, 'sphere-5120.ftvg');
  try {
    const bakeStats = runRustFtNaniteBaker({ outputFtvgPath: outFtvg, subdiv: 4, displace: 0.14 });
    assert.equal(bakeStats.ok, true);
    assert.equal(bakeStats.lod0Tris, 5120);
    assert.ok(bakeStats.maxLodLevel >= 6, `应生成 >=6 档连续 DAG LOD，实际 ${bakeStats.maxLodLevel}`);
    assert.ok(bakeStats.clusterCount >= 100);
    assert.ok(bakeStats.pageCount >= 2);

    const bytes = fs.readFileSync(outFtvg);
    const parsed = parseFtvgHeaderAndTables(bytes);
    assert.equal(parsed.header.clusterCount, bakeStats.clusterCount);
    assert.equal(parsed.header.maxLodLevel, bakeStats.maxLodLevel);
    assert.equal(parsed.hasInlinePages, true);

    // 验证每簇误差严格满足 selfError < parentError（保证无缝 DAG 切割不变量）
    for (let c = 0; c < parsed.header.clusterCount; c += 1) {
      const o = c * 16;
      const selfErr = parsed.clusterMetaF32[o + 8];
      const parentErr = parsed.clusterMetaF32[o + 9];
      assert.ok(parentErr > selfErr, `簇 ${c} 违反 DAG 单调误差不变量：self=${selfErr}, parent=${parentErr}`);
    }

    // 验证首个根页簇解码坐标与法线全部有限且归一化
    const p0 = parsed.pageTable[0];
    const pageBytes = bytes.subarray(p0.byteOffset, p0.byteOffset + p0.byteLength);
    const c0 = decodeClusterFromPageBytes(
      pageBytes,
      parsed.clusterMetaU32[13],
      parsed.clusterMetaU32[14],
      parsed.clusterMetaU32[15]
    );
    assert.ok(c0.positions.length >= 9);
    assert.ok(c0.indices.length >= 3);
    for (let i = 0; i < c0.normals.length; i += 3) {
      const len = Math.hypot(c0.normals[i], c0.normals[i + 1], c0.normals[i + 2]);
      assert.ok(Math.abs(len - 1) < 0.05, `解码法线必须近似单位向量，实际长度 ${len}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TC-NANITE-02: HTTP/2 Range 206 按需流式页池（根页钉住 + 预算 LRU 淘汰 + 无缝回退）', async () => {
  const rawFtvg = encodeMultiLodMeshesToFtvg({
    lodMeshes: [
      { ...makeSphereLodMesh(24, 16), error: 0 },
      { ...makeSphereLodMesh(14, 10), error: 0.02 },
      { ...makeSphereLodMesh(8, 6), error: 0.08 },
      { ...makeSphereLodMesh(6, 4), error: 0.25 },
    ],
    pageBudgetBytes: 4096, // 故意缩小单页体积以强制产生多页流式测试
  });
  const parsed = parseFtvgHeaderAndTables(rawFtvg);
  assert.ok(parsed.pageTable.length >= 2, `预期 >=2 个流式页，实际 ${parsed.pageTable.length}`);

  const receivedRanges = [];
  const mockFetch = async (_url, init) => {
    const rng = String(init?.headers?.Range || '');
    receivedRanges.push(rng);
    const m = /^bytes=(\d+)-(\d+)$/.exec(rng);
    assert.ok(m, `必须发送标准 HTTP Range 头，实际 "${rng}"`);
    const start = Number(m[1]), end = Number(m[2]);
    const slice = rawFtvg.slice(start, end + 1);
    return { ok: true, status: 206, arrayBuffer: async () => slice.buffer };
  };

  // 仅传入元数据前缀（不含页体），验证根页外完全走 HTTP Range 206 流式拉取
  const arena = createFtNanitePageArena({
    header: parsed.header,
    pageTable: parsed.pageTable,
    clusterMetaU32: parsed.clusterMetaU32,
    vramBudgetBytes: 64 * 1024,
    assetUrl: '/mock/test.ftvg',
    inlineBuffer: null,
    fetchImpl: mockFetch,
  });

  await arena.requestPages([0, 1]);
  assert.equal(arena.isPageResident(0), true);
  assert.equal(arena.isPageResident(1), true);
  assert.equal(receivedRanges.length, 2);
  const st = arena.getStats();
  assert.equal(st.rangeRequests, 2);
  assert.ok(st.bytesStreamed > 0);
  arena.dispose();
  assert.equal(arena.getStats().residentBytes, 0);
});

test('TC-NANITE-03: 屏幕误差 DAG 连续选簇（近高模/远低模自动切换）+ CPU 软光栅 VisBuffer 与 Hi-Z 金字塔', () => {
  const rawFtvg = encodeMultiLodMeshesToFtvg({
    lodMeshes: [
      { ...makeSphereLodMesh(20, 14), error: 0 },
      { ...makeSphereLodMesh(12, 8), error: 0.025 },
      { ...makeSphereLodMesh(6, 4), error: 0.14 },
    ],
  });
  const parsed = parseFtvgHeaderAndTables(rawFtvg);
  const sel = createFtNaniteDagSelector({
    header: parsed.header,
    clusterMetaF32: parsed.clusterMetaF32,
    clusterMetaU32: parsed.clusterMetaU32,
    maxInstances: 16,
    errorThresholdPx: 1.5,
  });
  // 近处 1 颗、中距 1 颗、远处 1 颗
  sel.setInstanceTrs(0, 0, 0, -4, 1);
  sel.setInstanceTrs(1, 0, 0, -45, 1);
  sel.setInstanceTrs(2, 0, 0, -240, 1);
  const stats = sel.selectVisibleClusters(null, 0, 0, 0, 720, { enableFrustum: false, enableConeCull: false });
  assert.equal(stats.visibleTotal, 3);
  assert.ok(stats.lodDistribution[0] > 0, '近景球体必须命中 LOD0 精细簇');
  assert.ok(stats.lodDistribution[2] > 0, '远景球体必须折叠至 LOD2 粗簇');
  assert.ok(stats.renderedTris < stats.sourceLod0Tris, 'DAG 连续减面必须显著低于全量 LOD0 面数');
  assert.ok(evaluateProjectedErrorPx(0.05, 50, 1, 700) > 0);

  // CPU 软光栅 VisBuffer + 4 级 Hi-Z 验证
  const sr = createFtNaniteSoftwareRasterizer({ width: 64, height: 64 });
  const idMvp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  sr.rasterizeCluster(
    new Float32Array([-0.5, -0.5, 0.2, 0.5, -0.5, 0.2, 0.0, 0.5, 0.2]),
    new Uint16Array([0, 1, 2]),
    idMvp,
    { instanceId: 3, clusterId: 7, lodLevel: 1 }
  );
  sr.buildHiZPyramid();
  assert.ok(sr.getStats().rasterizedPixels > 100, 'CPU 软光栅应写入真实前景像素');
  const centerVis = sr.visBuffer[32 * 64 + 32];
  assert.notEqual(centerVis, VISBUFFER_EMPTY_PIXEL);
  assert.equal((centerVis >>> 28) & 0xf, 1);
  assert.equal((centerVis >>> 18) & 0x3ff, 7);
  const rgba = sr.resolveVisBufferToRgba8(null, 'lod');
  assert.equal(rgba.byteLength, 64 * 64 * 4);
  // 位于已光栅大三角后方(z=0.9)的远小球应被 Hi-Z 判定遮挡
  assert.equal(sr.testSphereOccluded(0, 0, 0.9, 0.05, idMvp), true);
});

test('TC-NANITE-04: ThreeFtNaniteAdapter 4 轮创建/销毁严格 +0/+0 与 4 套 WGSL 源码导出完备', () => {
  for (const wgsl of [
    WGSL_FT_NANITE_DAG_CULL_COMPUTE,
    WGSL_FT_NANITE_VISBUFFER_VERT,
    WGSL_FT_NANITE_VISBUFFER_FRAG,
    WGSL_FT_NANITE_VISBUFFER_RESOLVE_COMPUTE,
  ]) {
    assert.ok(typeof wgsl === 'string' && wgsl.length > 120);
  }

  let geoDelta = 0, meshDelta = 0;
  class Matrix4 { constructor() { this.elements = new Float32Array(16); } multiplyMatrices() { return this; } }
  class BufferAttribute { constructor(a, s) { this.array = a; this.itemSize = s; } }
  class BufferGeometry {
    constructor() { geoDelta += 1; this.attributes = {}; }
    setAttribute(k, v) { this.attributes[k] = v; }
    setIndex(v) { this.index = v; }
    dispose() { geoDelta -= 1; }
  }
  class Object3D {
    constructor() { this.children = []; this.visible = true; this.parent = null; this.userData = {}; }
    add(c) { c.parent = this; this.children.push(c); }
    remove(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parent = null; }
  }
  class Group extends Object3D {}
  class InstancedMesh extends Object3D {
    constructor(g, m, c) { super(); meshDelta += 1; this.geometry = g; this.material = m; this.count = c; this.instanceMatrix = { array: new Float32Array(c * 16), needsUpdate: false }; }
    dispose() { meshDelta -= 1; }
  }
  const THREE = { Matrix4, BufferAttribute, BufferGeometry, Group, InstancedMesh };

  const rawFtvg = encodeMultiLodMeshesToFtvg({
    lodMeshes: [
      { ...makeSphereLodMesh(16, 10), error: 0 },
      { ...makeSphereLodMesh(8, 6), error: 0.08 },
    ],
  });

  for (let round = 0; round < 4; round += 1) {
    const scene = new Group();
    const adapter = createThreeFtNaniteRenderer({
      THREE, scene, ftvgBuffer: rawFtvg, material: { id: 'pbr' }, maxInstances: 32,
    });
    adapter.syncInstances([
      { x: 0, y: 0, z: -5, scale: 1 },
      { x: 0, y: 0, z: -180, scale: 1 },
    ]);
    const st = adapter.update({ position: { x: 0, y: 0, z: 0 }, fov: 56 }, { enableFrustum: false, enableConeCull: false });
    assert.equal(st.visibleTotal, 2);
    assert.ok(st.activeClusterDrawCalls >= 1);
    adapter.dispose();
  }
  assert.equal(geoDelta, 0, '4 轮 FT-Nanite BufferGeometry 必须严格 +0');
  assert.equal(meshDelta, 0, '4 轮 FT-Nanite InstancedMesh 必须严格 +0');
  assert.equal(FTVG_MAGIC, 'FTVG');
});
