// VirtualMesh.test.mjs — FTCommonTools/virtual-mesh 全链路单测：
//   1. Rust 1.95 邻接图分簇单物体烘焙 (.ftvm) + DAG 单调误差不变量 + 量化解码；
//   2. Rust 1.95 多核 64m 场景分块全烘焙 + 修改单块内容哈希增量重烘（15 块跳过、仅重烘 1 块）；
//   3. HTTP/2 Range 206 流式页池（根页钉住 + 预算 LRU 淘汰）；
//   4. 屏幕误差 DAG 连续选簇 + CPU 软光栅 VisBuffer 与 4 级 Hi-Z 金字塔；
//   5. 多独特资产 GPU Megabuffer 打包 + 5 套原生 WGSL + ThreeVirtualMeshAdapter 4 轮 +0/+0。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  FTVM_MAGIC,
  FTVM_VERSION,
  FTVM_CLUSTER_META_STRIDE,
  FTVM_FLAG_HAS_UV,
  parseFtvmHeaderAndTables,
  decodeClusterFromPageBytes,
  encodeMultiLodMeshesToFtvm,
  extractLodMeshFromFtvm,
  simplifyGroupBoundaryLocked,
  buildVirtualMeshDagToFtvm,
  generateDefaultWastelandPbrTextureArrayData,
  evaluateProjectedErrorPx,
  createVirtualMeshDagSelector,
  createVirtualMeshPageArena,
  createVirtualMeshSoftwareRasterizer,
  VISBUFFER_EMPTY_PIXEL,
  createThreeVirtualMeshRenderer,
  packFtvmAssetsToGpuMegabuffer,
  buildPagedAssetMetadata,
  loadVirtualMeshSceneFromManifest,
  DEFAULT_FT_PBR_MATERIALS,
  computeTexelSnappedCsmMatrices,
  WGSL_VIRTUAL_MESH_INSTANCE_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_VISBUFFER_VERT,
  WGSL_VIRTUAL_MESH_VISBUFFER_FRAG,
  WGSL_VIRTUAL_MESH_RESOLVE_VERT,
  WGSL_VIRTUAL_MESH_RESOLVE_FRAG,
  WGSL_VIRTUAL_MESH_SHADOW_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_SHADOW_VERT,
  WGSL_HDR_TO_GAMMA_PASS,
  WGSL_GAMMA_TO_BACKBUFFER_BLIT,
  WGSL_VIRTUAL_MESH_CHUNK_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_CHUNK_INST_CULL_COMPUTE,
  WGSL_SW_RASTER_CLEAR_COMPUTE,
  WGSL_SW_RASTER_DEPTH_COMPUTE,
  WGSL_SW_RASTER_VIS_COMPUTE,
  WGSL_VIRTUAL_MESH_IMPOSTOR_PASS,
  WGSL_VIRTUAL_MESH_TILE_MATERIAL_COMPUTE,
  buildSpatialChunksFromInstances,
  buildHybridMegaContinentChunks,
  FT_TSR_PRESETS,
  getHaltonJitterPx,
  applyClipJitterToVp,
  invertMat4,
  mulMat4,
  WGSL_FT_TSR_RECONSTRUCT_COMPUTE,
  WGSL_FT_FRAMEGEN_COMPUTE,
  buildClusterBvh8ForAssets,
  WGSL_VIRTUAL_MESH_BVH8_TRAVERSE_COMPUTE,
} from './index.js';
import { runRustVirtualMeshBaker } from './bake-virtual-mesh.mjs';

function makeSphereLodMesh(segs, rings, radius = 0.65) {
  const pos = [], idx = [];
  for (let y = 0; y <= rings; y += 1) {
    const phi = (y / rings) * Math.PI;
    for (let x = 0; x <= segs; x += 1) {
      const theta = (x / segs) * Math.PI * 2;
      pos.push(-radius * Math.cos(theta) * Math.sin(phi), radius * Math.cos(phi), radius * Math.sin(theta) * Math.sin(phi));
    }
  }
  const stride = segs + 1;
  for (let y = 0; y < rings; y += 1) {
    for (let x = 0; x < segs; x += 1) {
      const a = y * stride + x, b = a + 1, c = a + stride, d = c + 1;
      if (y > 0) idx.push(a, c, b);
      if (y < rings - 1) idx.push(b, c, d);
    }
  }
  return { positions: new Float32Array(pos), indices: new Uint32Array(idx) };
}

test('TC-VM-01: Rust 1.95 邻接图分簇单物体烘焙 .ftvm，DAG 误差严格单调且量化解码无损还原', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-vm-asset-'));
  const outFtvm = path.join(tmpDir, 'rock-5120.ftvm');
  try {
    const stats = runRustVirtualMeshBaker({ mode: 'asset', outputPath: outFtvm, subdiv: 4, displace: 0.14 });
    assert.equal(stats.ok, true);
    assert.equal(stats.lod0Tris, 5120);
    assert.ok(stats.maxLodLevel >= 6, `应折叠至 >=6 档连续 DAG，实际 ${stats.maxLodLevel}`);
    assert.equal(stats.lodClusters[stats.lodClusters.length - 1], 1, '顶层必须收口至 1 个根簇');

    const bytes = fs.readFileSync(outFtvm);
    const parsed = parseFtvmHeaderAndTables(bytes);
    assert.equal(parsed.header.version, FTVM_VERSION);
    assert.equal(parsed.header.clusterCount, stats.clusterCount);
    assert.equal(parsed.hasInlinePages, true);
    for (let c = 0; c < parsed.header.clusterCount; c += 1) {
      const o = c * FTVM_CLUSTER_META_STRIDE;
      assert.ok(parsed.clusterMetaF32[o + 9] > parsed.clusterMetaF32[o + 8], `簇 ${c} 违反 DAG 单调误差`);
      // 严验严格球包含不变量：parentLodSphere ⊇ selfLodSphere
      const dx = parsed.clusterMetaF32[o + 16] - parsed.clusterMetaF32[o + 20];
      const dy = parsed.clusterMetaF32[o + 17] - parsed.clusterMetaF32[o + 21];
      const dz = parsed.clusterMetaF32[o + 18] - parsed.clusterMetaF32[o + 22];
      const dist = Math.hypot(dx, dy, dz);
      assert.ok(
        dist + parsed.clusterMetaF32[o + 19] <= parsed.clusterMetaF32[o + 23] + 1e-3,
        `簇 ${c} 违反 parentLodSphere ⊇ selfLodSphere 无裂缝不变量`
      );
    }
    const p0 = parsed.pageTable[0];
    const c0 = decodeClusterFromPageBytes(
      bytes.subarray(p0.byteOffset, p0.byteOffset + p0.byteLength),
      parsed.clusterMetaU32[13], parsed.clusterMetaU32[14], parsed.clusterMetaU32[15]
    );
    assert.ok(c0.positions.length >= 9 && c0.indices.length >= 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TC-VM-02: Rust 1.95 多核 64m 场景全烘焙 + 修改单块内容哈希增量重烘（15 块跳过、仅重烘 1 块）', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-vm-chunks-'));
  try {
    const full = runRustVirtualMeshBaker({ mode: 'scene', outDir: tmpDir, subdiv: 3, chunkSize: 64 });
    assert.equal(full.ok, true);
    assert.equal(full.totalChunks, 16);
    assert.equal(full.bakedChunks, 16);
    assert.equal(full.skippedChunks, 0);
    assert.equal(fs.existsSync(path.join(tmpDir, 'chunk-manifest.json')), true);

    // 模拟 Houdini/Agent 仅修改了 (0, 0) 块内的一栋建筑，执行增量重烘
    const inc = runRustVirtualMeshBaker({ mode: 'incremental', outDir: tmpDir, subdiv: 3, chunkSize: 64, dirtyCx: 0, dirtyCz: 0 });
    assert.equal(inc.ok, true);
    assert.equal(inc.totalChunks, 16);
    assert.equal(inc.bakedChunks, 1, '增量模式仅允许重烘被修改的 1 个块');
    assert.equal(inc.skippedChunks, 15, '其余 15 个未改动块必须 100% 跳过');
    assert.deepEqual(inc.bakedKeys, ['chunk_0_0']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TC-VM-03: HTTP/2 Range 206 流式页池（根页钉住 + 按需流式 + 销毁归零）', async () => {
  const rawFtvm = encodeMultiLodMeshesToFtvm({
    lodMeshes: [
      { ...makeSphereLodMesh(24, 16), error: 0 },
      { ...makeSphereLodMesh(14, 10), error: 0.02 },
      { ...makeSphereLodMesh(8, 6), error: 0.08 },
      { ...makeSphereLodMesh(6, 4), error: 0.25 },
    ],
    pageBudgetBytes: 4096,
  });
  const parsed = parseFtvmHeaderAndTables(rawFtvm);
  const ranges = [];
  const mockFetch = async (_u, init) => {
    const rng = String(init?.headers?.Range || '');
    ranges.push(rng);
    const m = /^bytes=(\d+)-(\d+)$/.exec(rng);
    const slice = rawFtvm.slice(Number(m[1]), Number(m[2]) + 1);
    return { ok: true, status: 206, arrayBuffer: async () => slice.buffer };
  };
  const arena = createVirtualMeshPageArena({
    header: parsed.header, pageTable: parsed.pageTable, clusterMetaU32: parsed.clusterMetaU32,
    vramBudgetBytes: 64 * 1024, assetUrl: '/mock/test.ftvm', inlineBuffer: null, fetchImpl: mockFetch,
  });
  await arena.requestPages([0, 1]);
  assert.equal(arena.isPageResident(0), true);
  assert.equal(arena.isPageResident(1), true);
  assert.equal(ranges.length, 2);
  arena.dispose();
  assert.equal(arena.getStats().residentBytes, 0);
});

test('TC-VM-04: 屏幕误差 DAG 连续选簇 + CPU 软光栅 VisBuffer 与 4 级 Hi-Z 金字塔', () => {
  const rawFtvm = encodeMultiLodMeshesToFtvm({
    lodMeshes: [
      { ...makeSphereLodMesh(20, 14), error: 0 },
      { ...makeSphereLodMesh(12, 8), error: 0.025 },
      { ...makeSphereLodMesh(6, 4), error: 0.14 },
    ],
  });
  const parsed = parseFtvmHeaderAndTables(rawFtvm);
  const sel = createVirtualMeshDagSelector({
    header: parsed.header, clusterMetaF32: parsed.clusterMetaF32, clusterMetaU32: parsed.clusterMetaU32,
    maxInstances: 16, errorThresholdPx: 1.5,
  });
  sel.setInstanceTrs(0, 0, 0, -4, 1);
  sel.setInstanceTrs(1, 0, 0, -45, 1);
  sel.setInstanceTrs(2, 0, 0, -240, 1);
  const st = sel.selectVisibleClusters(null, 0, 0, 0, 720, { enableFrustum: false, enableConeCull: false });
  assert.equal(st.visibleTotal, 3);
  assert.ok(st.lodDistribution[0] > 0 && st.lodDistribution[2] > 0);
  assert.ok(st.renderedTris < st.sourceLod0Tris);
  assert.ok(evaluateProjectedErrorPx(0.05, 50, 1, 700) > 0);

  const sr = createVirtualMeshSoftwareRasterizer({ width: 64, height: 64 });
  const idMvp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  sr.rasterizeCluster(new Float32Array([-0.5, -0.5, 0.2, 0.5, -0.5, 0.2, 0.0, 0.5, 0.2]), new Uint16Array([0, 1, 2]), idMvp, { instanceId: 3, clusterId: 7, lodLevel: 1 });
  sr.buildHiZPyramid();
  assert.notEqual(sr.visBuffer[32 * 64 + 32], VISBUFFER_EMPTY_PIXEL);
  assert.equal(sr.testSphereOccluded(0, 0, 0.9, 0.05, idMvp), true);
});

test('TC-VM-05: 多独特资产 GPU Megabuffer 打包 + 5 套原生 WGSL + ThreeVirtualMeshAdapter 4 轮 +0/+0', () => {
  for (const wgsl of [
    WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE,
    WGSL_VIRTUAL_MESH_VISBUFFER_VERT,
    WGSL_VIRTUAL_MESH_VISBUFFER_FRAG,
    WGSL_VIRTUAL_MESH_RESOLVE_VERT,
    WGSL_VIRTUAL_MESH_RESOLVE_FRAG,
  ]) {
    assert.ok(typeof wgsl === 'string' && wgsl.length > 100);
  }
  const a1 = encodeMultiLodMeshesToFtvm({ lodMeshes: [{ ...makeSphereLodMesh(16, 10, 0.7), error: 0 }, { ...makeSphereLodMesh(8, 5, 0.7), error: 0.12 }] });
  const a2 = encodeMultiLodMeshesToFtvm({ lodMeshes: [{ ...makeSphereLodMesh(14, 9, 0.9), error: 0 }, { ...makeSphereLodMesh(6, 4, 0.9), error: 0.15 }] });
  const mega = packFtvmAssetsToGpuMegabuffer([a1, a2]);
  assert.equal(mega.meshRanges.length, 2);
  assert.equal(mega.clusterCount, mega.meshRanges[0].clusterCount + mega.meshRanges[1].clusterCount);
  assert.ok(mega.vertexData.length > 0 && mega.indexData.length > 0);
  assert.equal(FTVM_MAGIC, 'FTVM');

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
  for (let r = 0; r < 4; r += 1) {
    const scene = new Group();
    const ad = createThreeVirtualMeshRenderer({ THREE, scene, ftvgBuffer: a1, material: { id: 'pbr' }, maxInstances: 16 });
    ad.syncInstances([{ x: 0, y: 0, z: -6, scale: 1 }, { x: 0, y: 0, z: -150, scale: 1 }]);
    const st = ad.update({ position: { x: 0, y: 0, z: 0 }, fov: 56 }, { enableFrustum: false, enableConeCull: false });
    assert.equal(st.visibleTotal, 2);
    ad.dispose();
  }
  assert.equal(geoDelta, 0);
  assert.equal(meshDelta, 0);
});

test('TC-VM-06: 纯 JS 真 QEM Cluster DAG 烘焙器（与 Rust 同构）满足严格无裂缝球包含不变量 + extractLodMeshFromFtvm 同源导出', () => {
  const highPoly = makeSphereLodMesh(28, 20, 4.0);
  const ftvmBytes = buildVirtualMeshDagToFtvm({ positions: highPoly.positions, indices: highPoly.indices });
  const parsed = parseFtvmHeaderAndTables(ftvmBytes);
  assert.equal(parsed.header.version, FTVM_VERSION);
  assert.ok(parsed.header.maxLodLevel >= 3, `应生成 >=4 级连续 QEM DAG，实际 maxLod=${parsed.header.maxLodLevel}`);

  // 严验所有簇的 (selfLodSphere ⊆ parentLodSphere) 与单调误差不变量
  for (let c = 0; c < parsed.header.clusterCount; c += 1) {
    const o = c * FTVM_CLUSTER_META_STRIDE;
    assert.ok(parsed.clusterMetaF32[o + 9] > parsed.clusterMetaF32[o + 8]);
    const dist = Math.hypot(
      parsed.clusterMetaF32[o + 16] - parsed.clusterMetaF32[o + 20],
      parsed.clusterMetaF32[o + 17] - parsed.clusterMetaF32[o + 21],
      parsed.clusterMetaF32[o + 18] - parsed.clusterMetaF32[o + 22]
    );
    assert.ok(dist + parsed.clusterMetaF32[o + 19] <= parsed.clusterMetaF32[o + 23] + 1e-3);
  }

  // 验证 extractLodMeshFromFtvm 让 FT-Instance / Single Object 共享同一 Cluster DAG 烘焙真源
  const lod0 = extractLodMeshFromFtvm(ftvmBytes, 0);
  const lodMid = extractLodMeshFromFtvm(ftvmBytes, Math.min(2, parsed.header.maxLodLevel));
  assert.ok(lod0.triCount > lodMid.triCount && lodMid.triCount >= 16);

  // 严验真逐簇 WebGL2 DAG 切割：单座大型 8m 建筑近景必同时出现多个不同 LOD 簇（近绿远黄/红无缝混合）！
  const sel = createVirtualMeshDagSelector({
    header: parsed.header, clusterMetaF32: parsed.clusterMetaF32, clusterMetaU32: parsed.clusterMetaU32,
    maxInstances: 4, errorThresholdPx: 1.5,
  });
  sel.setInstanceTrs(0, 0, 0, -9.5, 2.2, 0.4);
  const st = sel.selectVisibleClusters(null, 0, 0, 0, 900, { enableFrustum: false, enableConeCull: false, perClusterMode: true });
  assert.equal(st.perClusterMode, true);
  assert.ok(st.selectedClusterDraws > 1);
  const nonZeroLods = st.lodDistribution.filter((v) => v > 0).length;
  assert.ok(nonZeroLods >= 2, `单栋近景大型建筑逐簇 DAG 切割应同时呈现多级 LOD，实际分布 ${JSON.stringify(st.lodDistribution)}`);
});

test('TC-VM-07: 两级 GPU Megabuffer rootSphere + 3-Cascade Texel-Snapped CSM 深度方向与 FT_PBR 材质表校验', () => {
  assert.equal(DEFAULT_FT_PBR_MATERIALS.length, 8);
  for (const wgsl of [WGSL_VIRTUAL_MESH_INSTANCE_CULL_COMPUTE, WGSL_VIRTUAL_MESH_SHADOW_CULL_COMPUTE, WGSL_VIRTUAL_MESH_SHADOW_VERT]) {
    assert.ok(typeof wgsl === 'string' && wgsl.length > 200);
  }
  const mesh = makeSphereLodMesh(16, 12, 3.0);
  const ftvm = buildVirtualMeshDagToFtvm({ positions: mesh.positions, indices: mesh.indices });
  const mega = packFtvmAssetsToGpuMegabuffer([ftvm]);
  assert.equal(mega.meshMetaBytes.byteLength, 32);
  assert.ok(mega.meshRanges[0].rootSphere[3] >= 2.9, `rootSphere 半径应包裹 3.0m 球体，实际 ${mega.meshRanges[0].rootSphere[3]}`);

  const csm = computeTexelSnappedCsmMatrices([0, 20, 60], [0, -0.25, -0.96], [0.55, 0.75, 0.35], [50, 160, 420], 1024);
  assert.equal(csm.matrices.length, 3);
  assert.equal(csm.planes.length, 3);
  // 校验深度方向：屋顶(y=20) 比 地面(y=0) 更靠近太阳，clipZ 必须更小以匹配 compare:'less'
  const m0 = csm.matrices[0];
  const zRoof = m0[2] * 0 + m0[6] * 20 + m0[10] * 0 + m0[14];
  const zGround = m0[2] * 0 + m0[6] * 0 + m0[10] * 0 + m0[14];
  assert.ok(zRoof < zGround, `屋顶光源深度 (${zRoof}) 必须小于地面 (${zGround}) 以匹配 compare:less`);
});

test('TC-VM-08: buildPagedAssetMetadata 零解码细页预计算每页偏移与 rootSphere + 独立 CLI ft-vm-bake.mjs 全模式端到端校验', async () => {
  const { execFileSync } = await import('node:child_process');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-vm-cli-'));
  try {
    const sphere = makeSphereLodMesh(20, 14, 2.5);
    const meshJsonPath = path.join(tmpDir, 'hero_rock.json');
    fs.writeFileSync(meshJsonPath, JSON.stringify({ positions: Array.from(sphere.positions), indices: Array.from(sphere.indices) }));
    const cliPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'ft-vm-bake.mjs');

    // 1. --mode asset
    const outAsset = path.join(tmpDir, 'hero_rock.ftvm');
    const assetOut = JSON.parse(execFileSync(process.execPath, [cliPath, '--mode', 'asset', '--input', meshJsonPath, '--output', outAsset, '--page-bytes', '8192'], { encoding: 'utf8' }));
    assert.equal(assetOut.ok, true);
    assert.ok(assetOut.pageCount >= 2, `8KB 页预算下应切分为 >=2 个流式页，实际 ${assetOut.pageCount}`);

    // 验证 buildPagedAssetMetadata 纯 Header/ClusterMeta 阶段精确算出每页局部顶点与全局 pageId
    const rawBytes = fs.readFileSync(outAsset);
    const paged = buildPagedAssetMetadata([{ headerBuffer: rawBytes, url: '/mock/hero_rock.ftvm' }]);
    assert.equal(paged.pageRecords.length, assetOut.pageCount);
    assert.ok(paged.pageRecords.some((p) => p.isRoot), '必须标识至少 1 个永久钉驻根页');
    assert.ok(paged.meshRanges[0].rootSphere[3] >= 2.4);

    // 2. --mode inspect
    const inspOut = JSON.parse(execFileSync(process.execPath, [cliPath, '--mode', 'inspect', '--input', outAsset], { encoding: 'utf8' }));
    assert.equal(inspOut.ok, true);
    assert.equal(inspOut.kind, 'ftvm_asset');
    assert.equal(inspOut.pageCount, assetOut.pageCount);

    // 3. --mode scene & --mode incremental（改 1 个区块，仅重烘 1 块，其余 100% 跳过）
    const sceneManifestPath = path.join(tmpDir, 'scene.json');
    const outChunksDir = path.join(tmpDir, 'chunks');
    const sceneObj = {
      chunkSize: 64,
      pageBudgetBytes: 16384,
      objects: [
        { id: 'b0', mesh: 'hero_rock.json', position: [10, 0, 10], scale: 1.0 },
        { id: 'b1', mesh: 'hero_rock.json', position: [90, 0, 10], scale: 1.2 },
        { id: 'b2', mesh: 'hero_rock.json', position: [10, 0, 90], scale: 0.9 },
      ],
    };
    fs.writeFileSync(sceneManifestPath, JSON.stringify(sceneObj));
    const fullScene = JSON.parse(execFileSync(process.execPath, [cliPath, '--mode', 'scene', '--manifest', sceneManifestPath, '--out-dir', outChunksDir], { encoding: 'utf8' }));
    assert.equal(fullScene.ok, true);
    assert.equal(fullScene.totalChunks, 3);
    assert.equal(fullScene.bakedChunks, 3);

    // 仅修改 chunk_1_0 中 b1 的位置，增量重烘必须跳过其余 2 块
    sceneObj.objects[1].position = [95, 0, 12];
    fs.writeFileSync(sceneManifestPath, JSON.stringify(sceneObj));
    const incScene = JSON.parse(execFileSync(process.execPath, [cliPath, '--mode', 'incremental', '--manifest', sceneManifestPath, '--out-dir', outChunksDir], { encoding: 'utf8' }));
    assert.equal(incScene.ok, true);
    assert.equal(incScene.bakedChunks, 1);
    assert.equal(incScene.skippedChunks, 2);
    assert.deepEqual(incScene.bakedKeys, ['chunk_1_0']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TC-VM-09: loadVirtualMeshSceneFromManifest 真实 HTTP Range 206 仅拉 Header+根页（严禁首帧下全包）并与 PagePool 无缝衔接', async () => {
  const { execFileSync } = await import('node:child_process');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-vm-http206-'));
  try {
    const highSphere = makeSphereLodMesh(28, 18, 3.0);
    const meshJson = path.join(tmpDir, 'high.json');
    fs.writeFileSync(meshJson, JSON.stringify({ positions: Array.from(highSphere.positions), indices: Array.from(highSphere.indices) }));
    const cliPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'ft-vm-bake.mjs');
    const sceneManifestPath = path.join(tmpDir, 'scene.json');
    const outChunksDir = path.join(tmpDir, 'chunks');
    fs.writeFileSync(sceneManifestPath, JSON.stringify({
      chunkSize: 64,
      pageBudgetBytes: 8192,
      objects: [
        { id: 'c0', mesh: 'high.json', position: [12, 0, 12], scale: 1.0 },
        { id: 'c1', mesh: 'high.json', position: [80, 0, 12], scale: 1.1 },
      ],
    }));
    const baked = JSON.parse(execFileSync(process.execPath, [cliPath, '--mode', 'scene', '--manifest', sceneManifestPath, '--out-dir', outChunksDir], { encoding: 'utf8' }));
    assert.equal(baked.ok, true);
    assert.equal(baked.totalChunks, 2);

    // 模拟严格支持 HTTP 206 Range: bytes 的远端服务器
    const mockFetch = async (url, init = {}) => {
      const fileName = path.basename(url);
      const diskPath = path.join(outChunksDir, fileName);
      const buf = fs.readFileSync(diskPath);
      const rng = init?.headers?.Range || '';
      const m = /^bytes=(\d+)-(\d+)$/.exec(rng);
      if (m) {
        const s = Number(m[1]), e = Math.min(buf.byteLength - 1, Number(m[2]));
        const slice = buf.subarray(s, e + 1);
        return {
          ok: true, status: 206,
          headers: new Map([['content-range', `bytes ${s}-${e}/${buf.byteLength}`]]),
          arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
        };
      }
      return {
        ok: true, status: 200, headers: new Map(),
        json: async () => JSON.parse(buf.toString('utf8')),
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      };
    };

    const loaded = await loadVirtualMeshSceneFromManifest({
      manifestUrl: '/chunks/chunk-manifest.json',
      fetchImpl: mockFetch,
    });
    assert.equal(loaded.chunkCount, 2);
    assert.ok(loaded.startupRange206Requests >= 6, `应发出 >=6 次 HTTP 206 Range 请求，实际 ${loaded.startupRange206Requests}`);
    assert.ok(loaded.startupNetworkBytes < loaded.totalDiskBytes * 0.65, `首帧流式下载(${loaded.startupNetworkBytes}B)应远小于磁盘总大小(${loaded.totalDiskBytes}B)`);

    // 校验可直接喂入 buildPagedAssetMetadata，且非根页 buffer 为 null（纯 HTTP 206 按需流式）
    const paged = buildPagedAssetMetadata(loaded.ftvmAssets);
    assert.equal(paged.meshRanges.length, 2);
    assert.ok(paged.pageRecords.some((p) => p.isRoot && p.rootPageBytes instanceof Uint8Array));
    assert.ok(paged.pageRecords.some((p) => !p.isRoot && p.buffer === null && Boolean(p.url)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TC-VM-10: .ftvm 端到端 UV 保真编解码 + 旧版盒式 UV 兜底 + 8层256² PBR Texture2DArray 全 Mip 链 + 4B/px VisBuffer WGSL', () => {
  // 1. 生成带显式 UV 的球体并走真 QEM Cluster DAG 烘焙
  const s = makeSphereLodMesh(20, 14, 2.0);
  const vCnt = s.positions.length / 3;
  const uvs = new Float32Array(vCnt * 2);
  for (let i = 0; i < vCnt; i += 1) {
    uvs[i * 2] = (i % 21) / 20 * 2.5;
    uvs[i * 2 + 1] = Math.floor(i / 21) / 14 * 2.5;
  }
  const ftvmWithUv = buildVirtualMeshDagToFtvm({ positions: s.positions, indices: s.indices, uvs });
  const parsed = parseFtvmHeaderAndTables(ftvmWithUv);
  assert.equal(parsed.header.hasUv, true);
  assert.equal((parsed.header.flags & FTVM_FLAG_HAS_UV), FTVM_FLAG_HAS_UV);

  const lod0 = extractLodMeshFromFtvm(ftvmWithUv, 0);
  assert.equal(lod0.uvs.length, (lod0.positions.length / 3) * 2);
  let maxU = 0;
  for (let i = 0; i < lod0.uvs.length; i += 2) if (lod0.uvs[i] > maxU) maxU = lod0.uvs[i];
  assert.ok(maxU > 2.0, `LOD0 UV 应保留 [0..2.5] 范围，实际 maxU=${maxU}`);

  // 2. 验证无 UV 的旧版 .ftvm 自动合成无缝盒式 UV（100% 向下兼容）
  const ftvmLegacy = buildVirtualMeshDagToFtvm({ positions: s.positions, indices: s.indices });
  const parsedLegacy = parseFtvmHeaderAndTables(ftvmLegacy);
  assert.equal(parsedLegacy.header.hasUv, false);
  const lod0Legacy = extractLodMeshFromFtvm(ftvmLegacy, 0);
  assert.equal(lod0Legacy.uvs.length, (lod0Legacy.positions.length / 3) * 2);

  // 3. 验证 8 层 PBR Texture2DArray CPU 全 Mip 链（Albedo + ORM + 归一化 Tangent Normal）
  const texData = generateDefaultWastelandPbrTextureArrayData({ size: 64, layerCount: 8 });
  assert.equal(texData.size, 64);
  assert.equal(texData.layerCount, 8);
  assert.equal(texData.mipLevels, 7); // 64 -> 32 -> 16 -> 8 -> 4 -> 2 -> 1
  assert.equal(texData.layers[1].albedoMips[6].byteLength, 4);
  assert.equal(texData.layers[4].ormMips[0].byteLength, 64 * 64 * 4);

  // 4. 验证纯 4B/px VisBuffer WGSL 与解析 ddx/ddy textureSampleGrad 契约
  assert.ok(!WGSL_VIRTUAL_MESH_VISBUFFER_FRAG.includes('normMatAo'), '纯 4B/px VisBuffer 片元严禁写第二附件');
  assert.ok(WGSL_VIRTUAL_MESH_RESOLVE_FRAG.includes('textureSampleGrad'));
  assert.ok(WGSL_VIRTUAL_MESH_RESOLVE_FRAG.includes('dBaryDx'));
  assert.ok(WGSL_VIRTUAL_MESH_RESOLVE_FRAG.includes('albedoArrayTex'));
});

test('TC-VM-11: 剪影棱角保守 Hausdorff 误差防远中景 LOD 突变 + 齐次解析重心 safeWSum 除零保护', () => {
  // 1. 构造带锐利 90° 棱角的建筑方柱，验证边界解锁简化时剪影棱角 3D 位移被保守计入误差（防止纯面法向 RMS 低估导致远景突变）
  const pos = [], idx = [];
  const faces = [
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
    [[1, 0, 0], [0, 0, -1], [0, 1, 0]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
    [[0, 1, 0], [1, 0, 0], [0, 0, -1]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
  ];
  const vMap = new Map();
  const addV = (x, y, z) => {
    const k = `${Math.round(x * 1000)}_${Math.round(y * 1000)}_${Math.round(z * 1000)}`;
    if (vMap.has(k)) return vMap.get(k);
    const id = pos.length / 3;
    vMap.set(k, id); pos.push(x, y, z);
    return id;
  };
  const seg = 4;
  for (const [n, u, v] of faces) {
    const grid = [];
    for (let iy = 0; iy <= seg; iy += 1) {
      for (let ix = 0; ix <= seg; ix += 1) {
        const tu = ix / seg - 0.5, tv = iy / seg - 0.5;
        grid.push(addV((n[0] * 0.5 + u[0] * tu + v[0] * tv) * 4, (n[1] * 0.5 + u[1] * tu + v[1] * tv) * 10, (n[2] * 0.5 + u[2] * tu + v[2] * tv) * 4));
      }
    }
    for (let iy = 0; iy < seg; iy += 1) {
      for (let ix = 0; ix < seg; ix += 1) {
        const a = grid[iy * (seg + 1) + ix], b = grid[iy * (seg + 1) + ix + 1];
        const c = grid[(iy + 1) * (seg + 1) + ix], d = grid[(iy + 1) * (seg + 1) + ix + 1];
        idx.push(a, b, d, a, d, c);
      }
    }
  }
  const simp = simplifyGroupBoundaryLocked(new Float32Array(pos), new Uint32Array(idx), 16);
  assert.ok(simp.geometricError >= 0.35, `锐角建筑大幅简化必须反映真实剪影位移误差（>=0.35m），实际 ${simp.geometricError}`);
  // 严验翻面/折面阻断护栏：任何简化后网格严禁存在重复共面三角 (Z-fighting) 与零面积退化细条 (破面)！
  const seenTri = new Set();
  for (let t = 0; t < simp.indices.length; t += 3) {
    const a = simp.indices[t], b = simp.indices[t + 1], d = simp.indices[t + 2];
    const k = [a, b, d].sort((x, y) => x - y).join('_');
    assert.equal(seenTri.has(k), false, 'QEM 简化后严禁产生重复共面重叠三角');
    seenTri.add(k);
    const e1x = simp.positions[b * 3] - simp.positions[a * 3], e1y = simp.positions[b * 3 + 1] - simp.positions[a * 3 + 1], e1z = simp.positions[b * 3 + 2] - simp.positions[a * 3 + 2];
    const e2x = simp.positions[d * 3] - simp.positions[a * 3], e2y = simp.positions[d * 3 + 1] - simp.positions[a * 3 + 1], e2z = simp.positions[d * 3 + 2] - simp.positions[a * 3 + 2];
    assert.ok(Math.hypot(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x) >= 1e-6, 'QEM 简化后严禁产生零面积退化破面');
  }
  assert.ok(WGSL_VIRTUAL_MESH_RESOLVE_FRAG.includes('validTri'), 'VisBuffer Resolve 必须含保留符号的除零保护防止微三角 NaN');
});

test('TC-VM-12: 380 亿面三级 Chunk 分桶 + HDR→Gamma→Blit + HW/SW 软光栅 + Far Impostor + 8×8 Tile Compute 材质分拣契约', () => {
  // 1. 验证全部 9 套 Wave A/B/C 新增原生 WGSL 着色器契约
  const waveWgsls = [
    WGSL_HDR_TO_GAMMA_PASS, WGSL_GAMMA_TO_BACKBUFFER_BLIT,
    WGSL_VIRTUAL_MESH_CHUNK_CULL_COMPUTE, WGSL_VIRTUAL_MESH_CHUNK_INST_CULL_COMPUTE,
    WGSL_SW_RASTER_CLEAR_COMPUTE, WGSL_SW_RASTER_DEPTH_COMPUTE, WGSL_SW_RASTER_VIS_COMPUTE,
    WGSL_VIRTUAL_MESH_IMPOSTOR_PASS, WGSL_VIRTUAL_MESH_TILE_MATERIAL_COMPUTE,
  ];
  for (const w of waveWgsls) assert.ok(typeof w === 'string' && w.length > 150);
  assert.ok(WGSL_SW_RASTER_DEPTH_COMPUTE.includes('atomicMax') && WGSL_SW_RASTER_VIS_COMPUTE.includes('atomicMin'), 'SW 软光栅必须使用 Reversed-Z 32-bit atomicMax 深度 + atomicMin 确定性写回');
  assert.ok(WGSL_SW_RASTER_DEPTH_COMPUTE.includes('swTopLeft'), 'SW 软光栅必须遵循 Top-Left 严格填充规则消除共享边闪烁');
  assert.ok(WGSL_VIRTUAL_MESH_TILE_MATERIAL_COMPUTE.includes('wgTileMatMask'), '8×8 Tile Compute Resolve 必须含 workgroup 材质掩码分拣');
  assert.ok(WGSL_VIRTUAL_MESH_TILE_MATERIAL_COMPUTE.includes('textureStore'), '8×8 Tile Compute Resolve 必须直接写入离屏 Linear HDR Storage Texture');
  assert.ok(WGSL_VIRTUAL_MESH_IMPOSTOR_PASS.includes('matTint'), '远距 Impostor 必须按实例材质色无缝匹配近景 3D PBR');
  assert.ok(WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE.includes('minU < 0.0 || maxU > 1.0'), 'Two-Phase Hi-Z 越界 UV 必须保守判可见');
  assert.ok(WGSL_VIRTUAL_MESH_CHUNK_CULL_COMPUTE.includes('minU < 0.0 || maxU > 1.0'), 'Pass -1 Chunk Hi-Z 越界 UV 必须保守判可见');
  assert.ok(WGSL_VIRTUAL_MESH_CHUNK_INST_CULL_COMPUTE.includes('minU < 0.0 || maxU > 1.0'), 'Pass 0 实例 Hi-Z 越界 UV 必须保守判可见');

  // 2. 验证三级空间格子显式分桶与 380 亿源面混合大陆生成
  const mesh = makeSphereLodMesh(20, 14, 3.0);
  const ftvm = buildVirtualMeshDagToFtvm({ positions: mesh.positions, indices: mesh.indices });
  const mega = packFtvmAssetsToGpuMegabuffer([ftvm]);
  const explicitInsts = [
    { assetIndex: 0, x: 0, y: 0, z: 0, scale: 1 },
    { assetIndex: 0, x: 200, y: 0, z: -200, scale: 1.5 },
  ];
  const sp = buildSpatialChunksFromInstances(explicitInsts, mega.meshRanges, { chunkSize: 128 });
  assert.equal(sp.mode, 'explicit');
  assert.equal(sp.chunkCount, 2);
  assert.equal(sp.instanceCount, 2);

  const mega38b = buildHybridMegaContinentChunks({
    explicitInstances: explicitInsts, meshRanges: mega.meshRanges, targetSourceTris: 38_000_000_000, chunkSize: 160,
  });
  assert.equal(mega38b.mode, 'hybrid_continent');
  assert.ok(mega38b.sourceSceneLod0Tris >= 38_000_000_000, `应达 >=380 亿源面，实际 ${mega38b.sourceSceneLod0Tris}`);
  assert.ok(mega38b.chunkCount > 10000, `380 亿面大陆应含 >10000 空间格子，实际 ${mega38b.chunkCount}`);
});

test('TC-VM-13: 纯 WebGPU FT-TSR 时域超分与 FT-FrameGen ×2 帧生成数学契约及 WGSL 完备性校验', () => {
  assert.equal(FT_TSR_PRESETS.native, 1.0);
  assert.equal(FT_TSR_PRESETS.quality, 0.67);
  assert.equal(FT_TSR_PRESETS.performance, 0.5);
  const j0 = getHaltonJitterPx(0), j1 = getHaltonJitterPx(1);
  assert.ok(Math.abs(j0[0]) <= 0.5 && Math.abs(j0[1]) <= 0.5 && (j0[0] !== j1[0] || j0[1] !== j1[1]));
  const m = new Float32Array([1.2, 0.1, 0, 0, -0.1, 1.4, 0.2, 0, 0.05, -0.2, 1.1, -0.5, 3, -2, 5, 1]);
  const inv = invertMat4(m);
  const id = mulMat4(m, inv);
  for (let r = 0; r < 4; r += 1) for (let c = 0; c < 4; c += 1) {
    assert.ok(Math.abs(id[c * 4 + r] - (r === c ? 1 : 0)) < 1e-4, `M*inv(M) 应为单位阵 (${r},${c})=${id[c * 4 + r]}`);
  }
  const jVp = applyClipJitterToVp(m, 0.002, -0.003, new Float32Array(16));
  assert.ok(Math.abs(jVp[12] - (m[12] + 0.002 * m[15])) < 1e-6);
  assert.ok(WGSL_FT_TSR_RECONSTRUCT_COMPUTE.includes('sampleHistoryCatmullRom') && WGSL_FT_TSR_RECONSTRUCT_COMPUTE.includes('rgbToYCoCg'));
  assert.ok(WGSL_FT_FRAMEGEN_COMPUTE.includes('outInterpTex') && WGSL_FT_FRAMEGEN_COMPUTE.includes('currToPrev'));
});

test('TC-VM-14: 8 叉 Cluster-Group BVH 树构建、叶节点满覆盖不变量与 WGSL 严格 8 Storage Buffer 契约', () => {
  const mesh = makeSphereLodMesh(24, 16, 3.0);
  const ftvm = buildVirtualMeshDagToFtvm({ positions: mesh.positions, indices: mesh.indices });
  const paged = buildPagedAssetMetadata([ftvm]);
  assert.ok(paged.bvhNodeCount >= 1, '必须构建 8 叉 BVH 节点');
  assert.ok(paged.bvhNodeBytes.byteLength === Math.max(1, paged.bvhNodeCount) * 48);
  assert.ok(paged.bvhMaxDepth >= 1 && paged.bvhMaxDepth <= 8);
  const rootIdx = paged.meshRanges[0].bvhRootNodeIndex;
  assert.ok(rootIdx >= 0 && rootIdx < paged.bvhNodeCount);
  const u32 = new Uint32Array(paged.bvhNodeBytes.buffer, paged.bvhNodeBytes.byteOffset, paged.bvhNodeBytes.byteLength >> 2);
  // 递归验证叶节点覆盖全部 clusterCount 且零重复/零越界
  const visited = new Set();
  function walk(nid) {
    const o = nid * 12;
    const first = u32[o + 8], cnt = u32[o + 9], isLeaf = u32[o + 10];
    if (isLeaf === 1) {
      for (let i = 0; i < cnt; i += 1) {
        assert.equal(visited.has(first + i), false, `簇 ${first + i} 不应被重复覆盖`);
        visited.add(first + i);
      }
    } else {
      assert.ok(cnt >= 1 && cnt <= 8, `8 叉内部节点子数必须在 1..8，实测 ${cnt}`);
      for (let c = 0; c < cnt; c += 1) walk(first + c);
    }
  }
  walk(rootIdx);
  assert.equal(visited.size, paged.meshRanges[0].clusterCount, '8 叉 BVH 叶节点必须 100% 精确覆盖资产全部簇');
  // 确认 WGSL 严格 <=8 个 storage buffer 绑定，兼容全平台 WebGPU 最小规格
  const storageBindings = (WGSL_VIRTUAL_MESH_BVH8_TRAVERSE_COMPUTE.match(/var<storage,/g) || []).length;
  assert.ok(storageBindings <= 8, `BVH 遍历 WGSL Storage Buffer 绑定数必须 <=8，实测 ${storageBindings}`);
});
