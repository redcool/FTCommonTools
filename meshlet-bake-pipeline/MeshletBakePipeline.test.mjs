// MeshletBakePipeline.test.mjs — 离线 .mlet.bin Sidecar 预切管线单元测试。
// 覆盖：
//   1. 零依赖 GLB 2.0 解析器（节点 TRS 变换、索引/非索引网格、材质 doubleSided / alphaMode 检测）。
//   2. 64-Tri 莫顿聚类切分 + .mlet.bin 编码，与 FTEngine/gpu-driven-render (v0.0.1.8) 的 decodeMeshletAssetBinary 100% 无损往返解析及逐字节一致校验。
//   3. 批处理 --skip-existing 查库跳过幂等更新 + SharedAssets/catalog.json & CATALOG.md 的 meshletBin 字段回写。

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseGlbGeometry } from './GlbGeometryParser.js';
import {
  MATERIAL_BUCKETS,
  MESHLET_BINARY_MAGIC,
  MESHLET_BINARY_VERSION,
  MESHLET_FIXED_INDEX_COUNT,
  MESHLET_FLAGS,
  buildMeshletsFromGeometry,
  decodeMeshletAssetBinary,
  encodeMeshletAssetBinary,
  validateMeshletAsset,
} from './MeshletBinaryBaker.js';
import {
  mergeMeshletBakeResultsIntoCatalog,
  renderCatalogMarkdownWithMeshlets,
} from './SharedCatalogMeshletUpdater.js';
import { bakeMeshletsBatch } from './bake-meshlets.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(THIS_DIR, '..', '..');
const FTENGINE_MESHLET_BUILDER = path.join(WORKSPACE_ROOT, 'FTEngine', 'gpu-driven-render', 'MeshletBuilder.js');
const FTENGINE_GPU_CONTRACTS = path.join(WORKSPACE_ROOT, 'FTEngine', 'gpu-driven-render', 'GpuDrivenContracts.js');

async function loadFtEngineMeshletApi() {
  const [builderMod, contractsMod] = await Promise.all([
    import(pathToFileURL(FTENGINE_MESHLET_BUILDER).href),
    import(pathToFileURL(FTENGINE_GPU_CONTRACTS).href),
  ]);
  return { ...contractsMod, ...builderMod };
}

/**
 * 构造确定性 UV 球体并打包成标准合法 GLB 2.0 二进制缓冲，支持节点平移/缩放与材质选项。
 */
function buildSyntheticGlb({
  widthSegments = 16,
  heightSegments = 12,
  translation = [1.5, 2.0, -0.5],
  scale = [1.0, 1.0, 1.0],
  doubleSided = false,
  alphaMode = 'OPAQUE',
  alphaCutoff = 0.5,
} = {}) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];

  for (let y = 0; y <= heightSegments; y += 1) {
    const v = y / heightSegments;
    const phi = v * Math.PI;
    for (let x = 0; x <= widthSegments; x += 1) {
      const u = x / widthSegments;
      const theta = u * Math.PI * 2;
      const nx = -Math.cos(theta) * Math.sin(phi);
      const ny = Math.cos(phi);
      const nz = Math.sin(theta) * Math.sin(phi);
      positions.push(nx, ny, nz);
      normals.push(nx, ny, nz);
      uvs.push(u, v);
    }
  }

  const row = widthSegments + 1;
  for (let y = 0; y < heightSegments; y += 1) {
    for (let x = 0; x < widthSegments; x += 1) {
      const a = y * row + x;
      const b = a + row;
      const c = b + 1;
      const d = a + 1;
      if (y !== 0) indices.push(a, b, d);
      if (y !== heightSegments - 1) indices.push(b, c, d);
    }
  }

  const posArr = new Float32Array(positions);
  const normArr = new Float32Array(normals);
  const uvArr = new Float32Array(uvs);
  const idxArr = new Uint16Array(indices);

  const align4 = (n) => (n + 3) & ~3;
  const posOff = 0;
  const normOff = align4(posOff + posArr.byteLength);
  const uvOff = align4(normOff + normArr.byteLength);
  const idxOff = align4(uvOff + uvArr.byteLength);
  const binLen = align4(idxOff + idxArr.byteLength);

  const binBuf = new Uint8Array(binLen);
  binBuf.set(new Uint8Array(posArr.buffer), posOff);
  binBuf.set(new Uint8Array(normArr.buffer), normOff);
  binBuf.set(new Uint8Array(uvArr.buffer), uvOff);
  binBuf.set(new Uint8Array(idxArr.buffer), idxOff);

  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, translation, scale }],
    materials: [{ doubleSided, alphaMode, ...(alphaMode === 'MASK' ? { alphaCutoff } : {}) }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
            indices: 3,
            material: 0,
          },
        ],
      },
    ],
    buffers: [{ byteLength: binLen }],
    bufferViews: [
      { buffer: 0, byteOffset: posOff, byteLength: posArr.byteLength },
      { buffer: 0, byteOffset: normOff, byteLength: normArr.byteLength },
      { buffer: 0, byteOffset: uvOff, byteLength: uvArr.byteLength },
      { buffer: 0, byteOffset: idxOff, byteLength: idxArr.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: posArr.length / 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: normArr.length / 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: uvArr.length / 2, type: 'VEC2' },
      { bufferView: 3, componentType: 5123, count: idxArr.length, type: 'SCALAR' },
    ],
  };

  const jsonRaw = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPaddedLen = align4(jsonRaw.byteLength);
  const jsonBuf = new Uint8Array(jsonPaddedLen);
  jsonBuf.fill(0x20); // 空格填充
  jsonBuf.set(jsonRaw);

  const totalLen = 12 + 8 + jsonPaddedLen + 8 + binLen;
  const glb = new ArrayBuffer(totalLen);
  const dv = new DataView(glb);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonPaddedLen, true);
  dv.setUint32(16, 0x4e4f534a, true);
  new Uint8Array(glb, 20, jsonPaddedLen).set(jsonBuf);
  const binChunkStart = 20 + jsonPaddedLen;
  dv.setUint32(binChunkStart, binLen, true);
  dv.setUint32(binChunkStart + 4, 0x004e4942, true);
  new Uint8Array(glb, binChunkStart + 8, binLen).set(binBuf);

  return {
    glbBytes: new Uint8Array(glb),
    expectedTriangles: indices.length / 3,
    expectedVertices: positions.length / 3,
  };
}

test('GLB 解析器正确应用节点 TRS 变换、识别材质分桶并生成合法 .mlet.bin', () => {
  const { glbBytes, expectedTriangles, expectedVertices } = buildSyntheticGlb({
    translation: [3.0, -1.0, 2.0],
    scale: [2.0, 2.0, 2.0],
    doubleSided: true,
    alphaMode: 'MASK',
    alphaCutoff: 0.45,
  });

  const parsed = parseGlbGeometry(glbBytes);
  assert.equal(parsed.metadata.triangleCount, expectedTriangles);
  assert.equal(parsed.metadata.vertexCount, expectedVertices);
  assert.equal(parsed.metadata.doubleSided, true);
  assert.equal(parsed.metadata.materialBucket, 'alpha_test');
  assert.ok(Math.abs(parsed.metadata.alphaCutoff - 0.45) < 1e-6);

  const asset = buildMeshletsFromGeometry(parsed, {
    materialBucket: parsed.metadata.materialBucket,
    alphaCutoff: parsed.metadata.alphaCutoff,
    doubleSided: parsed.metadata.doubleSided,
  });
  const binary = encodeMeshletAssetBinary(asset);
  const header = new Uint32Array(binary, 0, 8);
  assert.equal(header[0], MESHLET_BINARY_MAGIC);
  assert.equal(header[1], MESHLET_BINARY_VERSION);

  const decoded = decodeMeshletAssetBinary(binary);
  assert.equal(decoded.triangleCount, expectedTriangles);
  assert.equal(decoded.vertexCount, expectedVertices);
  assert.equal(decoded.materialBucket, MATERIAL_BUCKETS.ALPHA_TEST);
  assert.equal((decoded.flags & MESHLET_FLAGS.DOUBLE_SIDED) !== 0, true);
  assert.equal(decoded.indexData.length, decoded.meshletCount * MESHLET_FIXED_INDEX_COUNT);

  const check = validateMeshletAsset(decoded);
  assert.equal(check.ok, true, `校验失败：${check.errors.join('; ')}`);
  // 双面材质必须关闭背面法线锥剔除（cutoff === 1.0）
  assert.equal(check.cullableConeCount, 0);
});

test('离线 .mlet.bin 与 FTEngine/gpu-driven-render decodeMeshletAssetBinary 100% 无损往返且逐字节一致', async () => {
  assert.equal(existsSync(FTENGINE_MESHLET_BUILDER), true, `未找到 FTEngine 模块：${FTENGINE_MESHLET_BUILDER}`);
  const ftEngine = await loadFtEngineMeshletApi();

  const { glbBytes, expectedTriangles, expectedVertices } = buildSyntheticGlb({
    widthSegments: 20,
    heightSegments: 14,
    translation: [0, 1.25, 0],
    scale: [1.5, 1.5, 1.5],
    doubleSided: false,
    alphaMode: 'OPAQUE',
  });

  const parsed = parseGlbGeometry(glbBytes);
  const offlineAsset = buildMeshletsFromGeometry(parsed, {
    materialBucket: parsed.metadata.materialBucket,
    doubleSided: false,
  });
  const offlineBin = encodeMeshletAssetBinary(offlineAsset);

  // 1. 使用 FTEngine 官方解码器解码离线生成的 .mlet.bin
  const engineDecoded = ftEngine.decodeMeshletAssetBinary(offlineBin);
  assert.equal(engineDecoded.vertexCount, expectedVertices);
  assert.equal(engineDecoded.triangleCount, expectedTriangles);
  assert.equal(engineDecoded.meshletCount, Math.ceil(expectedTriangles / 64));
  assert.equal(engineDecoded.materialBucket, ftEngine.MATERIAL_BUCKETS.OPAQUE_PBR);

  const check = validateMeshletAsset(engineDecoded);
  assert.equal(check.ok, true, `FTEngine 往返解析自检失败：${check.errors.join('; ')}`);
  assert.ok(check.cullableConeCount > 0, '不透明球体必须产出可剔除背面法线锥 (cutoff < 1.0)');

  // 2. 与 FTEngine 官方 buildMeshletsFromGeometry + encodeMeshletAssetBinary 逐字节比对
  const engineBuilt = ftEngine.buildMeshletsFromGeometry(parsed, {
    materialBucket: parsed.metadata.materialBucket,
    doubleSided: false,
  });
  const engineBin = ftEngine.encodeMeshletAssetBinary(engineBuilt);
  assert.equal(offlineBin.byteLength, engineBin.byteLength);
  assert.deepEqual(new Uint8Array(offlineBin), new Uint8Array(engineBin));
});

test('批处理 --skip-existing 查库跳过幂等更新并正确回写 catalog.json 与 CATALOG.md', async () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-mlet-bake-'));
  try {
    const glbDir = path.join(tmpRoot, 'glb', 'forma');
    await mkdir(glbDir, { recursive: true });
    const { glbBytes, expectedTriangles, expectedVertices } = buildSyntheticGlb();
    const glbPath = path.join(glbDir, 'test_prop.glb');
    await writeFile(glbPath, glbBytes);

    const initialCatalog = {
      schemaVersion: 1,
      updatedAt: '2026-12-08T00:00:00.000Z',
      entries: [
        {
          id: 'forma/test_prop',
          kind: 'static',
          pack: 'forma',
          name: 'test_prop',
          glbPath: 'glb/forma/test_prop.glb',
          url: '/shared-assets/glb/forma/test_prop.glb',
          triangleCount: expectedTriangles,
          vertexCount: expectedVertices,
          byteSize: glbBytes.byteLength,
          dimensions: [2.0, 2.0, 2.0],
        },
      ],
    };
    await writeFile(path.join(tmpRoot, 'catalog.json'), JSON.stringify(initialCatalog, null, 2), 'utf8');

    // 第一轮：首次预切并回写目录
    const run1 = await bakeMeshletsBatch({
      sharedRoot: tmpRoot,
      ids: ['forma/test_prop'],
      skipExisting: true,
      updateCatalog: true,
    });
    assert.equal(run1.bakedCount, 1);
    assert.equal(run1.skippedCount, 0);
    assert.equal(existsSync(path.join(tmpRoot, 'meshlets', 'forma', 'test_prop.mlet.bin')), true);

    const updatedCatalog = JSON.parse(await readFile(path.join(tmpRoot, 'catalog.json'), 'utf8'));
    const entry = updatedCatalog.entries[0];
    assert.equal(entry.meshletBin.url, '/shared-assets/meshlets/forma/test_prop.mlet.bin');
    assert.equal(entry.meshletBin.triangleCount, expectedTriangles);
    assert.equal(entry.meshletBin.meshletCount, Math.ceil(expectedTriangles / 64));

    const md = await readFile(path.join(tmpRoot, 'CATALOG.md'), 'utf8');
    assert.ok(md.includes('Meshlet Sidecar'));
    assert.ok(md.includes('/shared-assets/meshlets/forma/test_prop.mlet.bin'));

    // 第二轮：--skip-existing 幂等跳过
    const run2 = await bakeMeshletsBatch({
      sharedRoot: tmpRoot,
      ids: ['forma/test_prop'],
      skipExisting: true,
      updateCatalog: true,
    });
    assert.equal(run2.bakedCount, 0);
    assert.equal(run2.skippedCount, 1);

    // 验证纯函数目录合并与渲染
    const merged = mergeMeshletBakeResultsIntoCatalog(initialCatalog, run1.results, tmpRoot);
    assert.deepEqual(merged.updatedAssetIds, ['forma/test_prop']);
    const rendered = renderCatalogMarkdownWithMeshlets(merged.catalog);
    assert.ok(rendered.includes('已预切 Meshlet Sidecar：**1**'));
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('SharedAssets/meshlets 真实预切 .mlet.bin 全部通过 FTEngine decodeMeshletAssetBinary 无损往返校验', async () => {
  const sharedCatalogPath = path.join(WORKSPACE_ROOT, 'SharedAssets', 'catalog.json');
  if (!existsSync(sharedCatalogPath) || !existsSync(FTENGINE_MESHLET_BUILDER)) {
    return;
  }
  const ftEngine = await loadFtEngineMeshletApi();
  const catalog = JSON.parse(await readFile(sharedCatalogPath, 'utf8'));
  const meshletEntries = (catalog.entries || []).filter((e) => Boolean(e.meshletBin?.path));
  assert.ok(meshletEntries.length >= 20, `期望至少 20 件 .mlet.bin，实测 ${meshletEntries.length}`);

  for (const entry of meshletEntries) {
    const absBin = path.join(WORKSPACE_ROOT, 'SharedAssets', entry.meshletBin.path);
    assert.equal(existsSync(absBin), true, `缺失 .mlet.bin: ${absBin}`);
    const bytes = await readFile(absBin);
    const decoded = ftEngine.decodeMeshletAssetBinary(bytes);
    assert.equal(decoded.meshletCount, entry.meshletBin.meshletCount);
    assert.equal(decoded.triangleCount, entry.meshletBin.triangleCount);
    assert.equal(decoded.vertexCount, entry.meshletBin.vertexCount);
    const check = validateMeshletAsset(decoded);
    assert.equal(check.ok, true, `${entry.id} .mlet.bin 校验失败：${check.errors.join('; ')}`);
  }
});

test('--single-sided 开关可对封闭 doubleSided GLB 强制启用背面法线锥剔除并保持 FTEngine 往返一致', async () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'ft-mlet-single-'));
  try {
    const glbDir = path.join(tmpRoot, 'glb', 'synty-apocalypse');
    await mkdir(glbDir, { recursive: true });
    const { glbBytes, expectedTriangles, expectedVertices } = buildSyntheticGlb({
      widthSegments: 20,
      heightSegments: 14,
      doubleSided: true,
      alphaMode: 'OPAQUE',
    });
    await writeFile(path.join(glbDir, 'closed_building.glb'), glbBytes);
    await writeFile(
      path.join(tmpRoot, 'catalog.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          {
            id: 'synty-apocalypse/closed_building',
            kind: 'static',
            pack: 'synty-apocalypse',
            name: 'closed_building',
            glbPath: 'glb/synty-apocalypse/closed_building.glb',
            url: '/shared-assets/glb/synty-apocalypse/closed_building.glb',
            triangleCount: expectedTriangles,
            vertexCount: expectedVertices,
          },
        ],
      }),
      'utf8'
    );

    // 默认模式保留 doubleSided（关闭背面锥剔除）
    const resDefault = await bakeMeshletsBatch({
      sharedRoot: tmpRoot,
      ids: ['synty-apocalypse/closed_building'],
      skipExisting: true,
      singleSided: false,
    });
    assert.equal(resDefault.results[0].cullableConeCount, 0);
    assert.equal((resDefault.results[0].flags & MESHLET_FLAGS.DOUBLE_SIDED) !== 0, true);

    // 传入 --single-sided 自动失效旧 DOUBLE_SIDED 缓存并重切，产出有效背面法线锥
    const resSingle = await bakeMeshletsBatch({
      sharedRoot: tmpRoot,
      ids: ['synty-apocalypse/closed_building'],
      skipExisting: true,
      singleSided: true,
    });
    assert.equal(resSingle.bakedCount, 1);
    assert.equal((resSingle.results[0].flags & MESHLET_FLAGS.DOUBLE_SIDED) === 0, true);
    assert.ok(resSingle.results[0].cullableConeCount > 0, '单面模式必须产出可剔除背面法线锥');

    if (existsSync(FTENGINE_MESHLET_BUILDER)) {
      const ftEngine = await loadFtEngineMeshletApi();
      const binBytes = await readFile(resSingle.results[0].meshletPath);
      const decoded = ftEngine.decodeMeshletAssetBinary(binBytes);
      assert.equal(decoded.triangleCount, expectedTriangles);
      assert.equal((decoded.flags & ftEngine.MESHLET_FLAGS.DOUBLE_SIDED) === 0, true);
      assert.equal(validateMeshletAsset(decoded).ok, true);
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
