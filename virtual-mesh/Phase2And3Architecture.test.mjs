import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMaterialArrayRegistry,
  appendProceduralContinentChunks,
  buildSpatialChunksFromInstances,
  WGSL_PROCEDURAL_CONTINENT_EXPAND_FN,
  WGSL_VIRTUAL_MESH_CHUNK_INST_CULL_COMPUTE,
  VM_GRAPH_STAGES,
  assertValidVirtualMeshPass,
  createVirtualMeshRenderGraph,
} from './index.js';

test('TC-VM-18: MaterialArrayRegistry 强制 1:1 校验材质表与三套 Texture2DArray 层数并产出唯一真源图例', () => {
  const customMats = [
    { name: '卡拉拉白石', albedo: [0.9, 0.9, 0.88], roughness: 0.4, metallic: 0.0 },
    { name: '犹他红岩',   albedo: [0.8, 0.45, 0.3], roughness: 0.9, metallic: 0.0 },
    { name: '岁蚀古铜',   albedo: [0.7, 0.55, 0.3], roughness: 0.3, metallic: 0.85 },
  ];
  const reg = createMaterialArrayRegistry({ materials: customMats, strict: true });
  assert.equal(reg.layerCount, 3);
  assert.equal(reg.packFloat32().length, 3 * 16);
  assert.equal(reg.validateTextureArrays({ layerCount: 3 }).ok, true);
  assert.throws(() => reg.validateTextureArrays({ layerCount: 8 }), RangeError);

  const legend = reg.getLegendEntries();
  assert.equal(legend.length, 3);
  assert.equal(legend[0].name, '卡拉拉白石');
  assert.equal(legend[2].layerIndex, 2);
  assert.ok(legend[1].color.startsWith('#'));
});

test('TC-VM-19: ProceduralContinentSource 独立于通用 ChunkCull，支持 position/xyz 兼容且外圈零重叠', () => {
  const meshRanges = [{ assetIndex: 0, clusterCount: 64, lod0Tris: 100000, rootSphere: [0, 2, 0, 5] }];
  const explicit = [
    { assetIndex: 0, position: [120, 0, -180], scale: 1 },
    { assetIndex: 0, x: -90, y: 0, z: 140, scale: 1 },
  ];
  const base = buildSpatialChunksFromInstances(explicit, meshRanges, { chunkSize: 160 });
  const mega = appendProceduralContinentChunks({
    baseChunkData: base,
    explicitInstances: explicit,
    meshRanges,
    targetSourceTris: 38_000_000_000,
    chunkSize: 160,
  });

  assert.equal(mega.mode, 'hybrid_continent');
  assert.ok(mega.sourceSceneLod0Tris >= 38_000_000_000);
  assert.equal(mega.explicitInstanceCount, 2);
  assert.ok(mega.chunkCount > base.chunkCount);
  assert.ok(WGSL_VIRTUAL_MESH_CHUNK_INST_CULL_COMPUTE.includes('expandProceduralContinentInstance'));
  assert.ok(WGSL_PROCEDURAL_CONTINENT_EXPAND_FN.includes('fn expandProceduralContinentInstance'));

  // 验证所有程序化外圈 Chunk 中心均严格落在内圈安全边界之外（零重叠！）
  const f32 = new Float32Array(mega.chunkBytes.buffer, mega.chunkBytes.byteOffset, mega.chunkCount * 8);
  const u32 = new Uint32Array(mega.chunkBytes.buffer, mega.chunkBytes.byteOffset, mega.chunkCount * 8);
  for (let i = base.chunkCount; i < mega.chunkCount; i += 1) {
    const o = i * 8;
    assert.equal(u32[o + 7], 1);
    assert.ok(Math.abs(f32[o]) >= 320 || Math.abs(f32[o + 2]) >= 320, `Procedural chunk (${f32[o]},${f32[o + 2]}) overlapped explicit core!`);
  }
});

test('TC-VM-20: VirtualMeshRenderGraph 严格按 L3→L4→L5→L6 单向流执行、支持 Pass 独立开关与逆序 0 泄漏释放', () => {
  const graph = createVirtualMeshRenderGraph();
  const order = [];
  const disposed = [];

  // 故意乱序注册，验证架构编排器严格按 Stage 层次排序串联
  graph.addPass({ name: 'post', stage: VM_GRAPH_STAGES.L6_POST, encode: () => order.push('post'), dispose: () => disposed.push('post') });
  graph.addPass({ name: 'cull', stage: VM_GRAPH_STAGES.L3_CULL, encode: () => order.push('cull'), dispose: () => disposed.push('cull') });
  graph.addPass({ name: 'resolve', stage: VM_GRAPH_STAGES.L5_RESOLVE, encode: () => order.push('resolve'), dispose: () => disposed.push('resolve') });
  graph.addPass({ name: 'raster', stage: VM_GRAPH_STAGES.L4_RASTER, encode: () => order.push('raster'), dispose: () => disposed.push('raster') });

  assert.equal(graph.execute({}, {}), 4);
  assert.deepEqual(order, ['cull', 'raster', 'resolve', 'post']);

  // A/B 单 Pass 开关（如关闭 resolve 做性能归因）
  order.length = 0;
  graph.setPassEnabled('resolve', false);
  assert.equal(graph.execute({}, {}), 3);
  assert.deepEqual(order, ['cull', 'raster', 'post']);

  assert.throws(() => assertValidVirtualMeshPass({ name: 'bad' }), TypeError);

  // 逆序释放
  graph.dispose();
  assert.deepEqual(disposed, ['post', 'resolve', 'raster', 'cull']);
  assert.equal(graph.passCount, 0);
});
