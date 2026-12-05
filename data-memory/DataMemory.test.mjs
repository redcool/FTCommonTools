// DataMemory.test.mjs — data-memory 通用模块全量 Node 单元测试。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GPU_ALIGNMENT_RULES,
  alignUpBytes,
  createAlignedStructBuffer,
  createAlignedStructLayout,
  createResourceRegistry,
  generateShaderStructSnippets,
  verifyStructLayoutAlignment,
} from './index.js';

test('结构体布局精确满足 WebGL2 std140 与 WebGPU WGSL 16 字节对齐并可输出着色器代码', () => {
  assert.equal(alignUpBytes(0, 16), 0);
  assert.equal(alignUpBytes(4, 16), 16);
  assert.equal(alignUpBytes(16, 16), 16);

  const layout = createAlignedStructLayout(
    [
      { name: 'worldMatrix', type: 'mat4' },
      { name: 'tintColor', type: 'vec3' },
      { name: 'roughness', type: 'f32' },
      { name: 'entityId', type: 'u32' },
      { name: 'velocity', type: 'vec2' },
    ],
    { alignmentRule: GPU_ALIGNMENT_RULES.STD140 }
  );

  // mat4(0..64) -> vec3(64..76, align 16) -> f32(76..80) -> u32(80..84) -> vec2(88..96, align 8) -> stride=96B
  assert.equal(layout.fieldByName.get('worldMatrix').byteOffset, 0);
  assert.equal(layout.fieldByName.get('tintColor').byteOffset, 64);
  assert.equal(layout.fieldByName.get('roughness').byteOffset, 76);
  assert.equal(layout.fieldByName.get('entityId').byteOffset, 80);
  assert.equal(layout.fieldByName.get('velocity').byteOffset, 88);
  assert.equal(layout.fieldByName.get('velocity').paddingBeforeBytes, 4);
  assert.equal(layout.strideBytes, 96);
  assert.equal(layout.strideElements, 24);
  assert.equal(layout.tailPaddingBytes, 0);

  const report = verifyStructLayoutAlignment(layout);
  assert.equal(report.valid, true);
  assert.equal(report.isWebGl2UboCompatible, true);
  assert.equal(report.isWebGpuStorageCompatible, true);
  assert.deepEqual(report.issues, []);

  const snippets = generateShaderStructSnippets('WastelandInstance', layout);
  assert.match(snippets.glslStruct, /struct WastelandInstance/);
  assert.match(snippets.glslStruct, /mat4 worldMatrix;/);
  assert.match(snippets.wgslStruct, /worldMatrix: mat4x4<f32>,/);
  assert.match(snippets.wgslStruct, /entityId: u32,/);

  assert.throws(
    () =>
      createAlignedStructLayout([
        { name: 'duplicated', type: 'f32' },
        { name: 'duplicated', type: 'vec4' },
      ]),
    /重复字段名/
  );
  assert.throws(
    () => createAlignedStructLayout([{ name: 'bad', type: 'mat3x2' }]),
    /不支持的 GPU 字段类型/
  );
});

test('AlignedStructBuffer 支持 CPU SoA 批量更新、16 字节 GPU 零拷贝脏区段切片与扩容销毁防护', () => {
  const buffer = createAlignedStructBuffer({
    capacity: 4,
    fields: [
      { name: 'position', type: 'vec3' },
      { name: 'scale', type: 'f32' },
      { name: 'flags', type: 'u32' },
      { name: 'healthDelta', type: 'i32' },
      { name: 'color', type: 'vec4' },
    ],
  });

  // position(0..12), scale(12..16), flags(16..20), healthDelta(20..24), color(32..48) -> stride=48B (12 floats)
  assert.equal(buffer.layout.strideBytes, 48);
  assert.equal(buffer.getTotalByteLength(), 192);
  assert.equal(buffer.getUploadDescriptor().hasDirtyRange, false);

  buffer.writeRecord(1, {
    position: [12.5, 3.25, -8.75],
    scale: 2.0,
    flags: 0x00ff00a5,
    healthDelta: -42,
    color: [0.2, 0.8, 0.6, 1.0],
  });

  const record1 = buffer.readRecord(1);
  assert.deepEqual(Array.from(record1.position), [12.5, 3.25, -8.75]);
  assert.equal(record1.scale, 2.0);
  assert.equal(record1.flags, 0x00ff00a5);
  assert.equal(record1.healthDelta, -42);
  assert.ok(Math.abs(record1.color[1] - 0.8) < 1e-6);

  // 验证脏区段精确覆盖实例 [1, 1]（byteOffset=48, byteLength=48），且共享底层 ArrayBuffer
  const upload1 = buffer.getUploadDescriptor();
  assert.equal(upload1.hasDirtyRange, true);
  assert.equal(upload1.byteOffset, 48);
  assert.equal(upload1.byteLength, 48);
  assert.equal(upload1.dirtyFloat32Slice.buffer, upload1.fullArrayBuffer);
  assert.equal(upload1.dirtyFloat32Slice[0], 12.5);
  assert.equal(upload1.dirtyFloat32Slice[3], 2.0);

  buffer.clearDirtyRange();
  assert.equal(buffer.getUploadDescriptor().hasDirtyRange, false);

  // 通过 CPU SoA 通道批量写入实例 2 与 3，再同步打包到 16 字节对齐 GPU 缓冲
  const positionSoa = buffer.getSoaChannel('position');
  const scaleSoa = buffer.getSoaChannel('scale');
  positionSoa.set([100, 2, -50], 2 * 3);
  scaleSoa[2] = 1.5;
  positionSoa.set([200, 4, -80], 3 * 3);
  scaleSoa[3] = 3.0;

  buffer.syncSoaToGpuBuffer(2, 4);
  const uploadSoa = buffer.getUploadDescriptor();
  assert.equal(uploadSoa.hasDirtyRange, true);
  assert.equal(uploadSoa.byteOffset, 96);
  assert.equal(uploadSoa.byteLength, 96);
  assert.equal(buffer.getFieldValues(2, 'scale'), 1.5);
  assert.deepEqual(Array.from(buffer.getFieldValues(3, 'position')), [200, 4, -80]);

  // 扩容后已有数据与 SoA 通道保持完整无损
  buffer.resize(8);
  assert.equal(buffer.getCapacity(), 8);
  assert.equal(buffer.getActiveCount(), 4);
  assert.equal(buffer.getFieldValues(1, 'flags'), 0x00ff00a5);
  assert.equal(buffer.getFieldValues(3, 'scale'), 3.0);

  buffer.dispose();
  assert.equal(buffer.isDisposed(), true);
  assert.throws(() => buffer.getFieldValues(0, 'scale'), /已销毁/);
});

test('ResourceRegistry 支持并发异步加载去重、加载失败不残留脏状态与取消防泄漏', async () => {
  let fakeNow = 1000;
  let loadCalls = 0;
  const disposedList = [];

  const registry = createResourceRegistry({
    clockProvider: () => {
      fakeNow += 10;
      return fakeNow;
    },
  });

  let resolveAtlasLoad;
  const deferredAtlasPromise = new Promise((resolve) => {
    resolveAtlasLoad = resolve;
  });

  const sharedLoader = () => {
    loadCalls += 1;
    return deferredAtlasPromise;
  };

  // 3 个并发调用同时请求同一张图集 -> 仅触发 1 次 loader，完成后引用计数精确为 3
  const promiseA = registry.acquireAsync('atlas:apocalypse', sharedLoader, {
    byteSize: 4096,
    tags: ['chunk:0,0'],
  });
  const promiseB = registry.acquireAsync('atlas:apocalypse', sharedLoader, {
    byteSize: 4096,
    tags: ['chunk:1,0'],
  });
  const promiseC = registry.acquireAsync('atlas:apocalypse', sharedLoader, {
    byteSize: 4096,
    tags: ['chunk:0,1'],
  });

  assert.equal(loadCalls, 1);
  assert.equal(registry.getStatistics().inFlightCount, 1);

  const mockAtlasTexture = {
    id: 'atlas-01',
    dispose() {
      disposedList.push(this.id);
    },
  };
  resolveAtlasLoad(mockAtlasTexture);

  const [resultA, resultB, resultC] = await Promise.all([promiseA, promiseB, promiseC]);
  assert.equal(resultA, mockAtlasTexture);
  assert.equal(resultB, mockAtlasTexture);
  assert.equal(resultC, mockAtlasTexture);
  assert.equal(registry.getEntryInfo('atlas:apocalypse').referenceCount, 3);
  assert.equal(registry.getStatistics().totalDeduplicatedHitCount, 2);

  // 加载失败不应残留脏条目，后续重试可正常成功
  await assert.rejects(
    () =>
      registry.acquireAsync('mesh:broken', async () => {
        throw new Error('模拟网络中断');
      }),
    /模拟网络中断/
  );
  assert.equal(registry.hasResource('mesh:broken'), false);
  assert.equal(registry.getStatistics().inFlightCount, 0);

  // 在途加载过程中调用 disposeAll：资源返回后应立刻自动触发 dispose() 防止幽灵显存泄漏
  let resolveGhost;
  const ghostPromise = registry.acquireAsync(
    'mesh:ghost',
    () =>
      new Promise((resolve) => {
        resolveGhost = resolve;
      }),
    { byteSize: 512 }
  );
  registry.disposeAll();
  assert.deepEqual(disposedList, ['atlas-01']);

  resolveGhost({
    id: 'ghost-mesh',
    dispose() {
      disposedList.push(this.id);
    },
  });
  await assert.rejects(() => ghostPromise, /已被清空取消/);
  assert.deepEqual(disposedList, ['atlas-01', 'ghost-mesh']);
});

test('ResourceRegistry 支持引用计数、区块标签批量释放与按 LRU 预算自动/手动回收显存', () => {
  let fakeNow = 100;
  const disposedKeys = [];

  const registry = createResourceRegistry({
    maxCachedBytes: 250,
    maxUnreferencedEntries: 2,
    clockProvider: () => {
      fakeNow += 10;
      return fakeNow;
    },
    defaultDisposer(resourceValue, resourceKey) {
      resourceValue.disposed = true;
      disposedKeys.push(resourceKey);
    },
  });

  const textureAlpha = { name: 'Alpha', disposed: false };
  const textureBeta = { name: 'Beta', disposed: false };
  const textureGamma = { name: 'Gamma', disposed: false };

  registry.registerResource('texture:Alpha', textureAlpha, { byteSize: 100, tags: ['chunk:0,0'] });
  registry.registerResource('texture:Beta', textureBeta, { byteSize: 100, tags: ['chunk:0,0'] });
  registry.registerResource('texture:Gamma', textureGamma, { byteSize: 100, tags: ['chunk:1,0'] });

  // texture:Alpha 被 chunk:1,0 额外共享引用一次，计数升为 2
  registry.acquireSync('texture:Alpha', 'chunk:1,0');
  assert.equal(registry.getEntryInfo('texture:Alpha').referenceCount, 2);

  // 卸载 chunk:0,0：texture:Alpha 计数 2->1（仍活跃不被淘汰），texture:Beta 计数 1->0 进入零引用池；此时总字节 300 > 250，texture:Beta 被 LRU 立即淘汰
  const unloadChunk0 = registry.releaseByTag('chunk:0,0');
  assert.deepEqual(unloadChunk0.releasedKeys.sort(), ['texture:Alpha', 'texture:Beta']);
  assert.deepEqual(unloadChunk0.evictedKeys, ['texture:Beta']);
  assert.equal(textureBeta.disposed, true);
  assert.equal(textureAlpha.disposed, false);
  assert.equal(registry.getStatistics().totalCachedBytes, 200);

  // 卸载 chunk:1,0：texture:Alpha 与 texture:Gamma 依次归零，总字节 200 <= 250 且零引用数 2 <= 2，均保留在 LRU 池等待复用
  registry.releaseByTag('chunk:1,0');
  assert.equal(registry.getStatistics().unusedCachedCount, 2);
  assert.deepEqual(registry.getStatistics().unusedLruKeys, ['texture:Alpha', 'texture:Gamma']);

  // 重新访问 texture:Alpha 并再次释放，使其 LRU 顺序排到 texture:Gamma 之后
  registry.acquireSync('texture:Alpha');
  registry.release('texture:Alpha');
  assert.deepEqual(registry.getStatistics().unusedLruKeys, ['texture:Gamma', 'texture:Alpha']);

  // 手动按 LRU 回收 100 字节 -> 优先淘汰最久未用的 texture:Gamma，保留刚用过的 texture:Alpha
  const manualEvict = registry.evictUnusedByLru(100);
  assert.deepEqual(manualEvict.evictedKeys, ['texture:Gamma']);
  assert.equal(manualEvict.freedBytes, 100);
  assert.equal(textureGamma.disposed, true);
  assert.equal(textureAlpha.disposed, false);

  // 下溢保护
  assert.throws(() => registry.release('texture:Alpha', 1), /引用计数下溢/);
  assert.throws(() => registry.release('texture:missing', 1), /未找到已注册资源/);
});

test('AlignedStructBuffer 支持反向同步 GPU 到 SoA 以及关闭 SoA 镜像的轻量模式', () => {
  const mirroredBuffer = createAlignedStructBuffer({
    capacity: 2,
    fields: [
      { name: 'offset', type: 'vec2' },
      { name: 'weight', type: 'f32' },
    ],
  });
  mirroredBuffer.getUploadDescriptor().fullFloat32View[0] = 3.5;
  mirroredBuffer.getUploadDescriptor().fullFloat32View[1] = -2.25;
  mirroredBuffer.getUploadDescriptor().fullFloat32View[2] = 0.75;
  mirroredBuffer.setActiveCount(1);
  mirroredBuffer.syncGpuBufferToSoa(0, 1);
  assert.deepEqual(Array.from(mirroredBuffer.getSoaChannel('offset').subarray(0, 2)), [3.5, -2.25]);
  assert.equal(mirroredBuffer.getSoaChannel('weight')[0], 0.75);

  const lightweightBuffer = createAlignedStructBuffer({
    capacity: 2,
    enableSoaMirror: false,
    fields: [{ name: 'color', type: 'vec4' }],
  });
  lightweightBuffer.setFieldValues(0, 'color', [1, 0.5, 0.25, 1]);
  assert.deepEqual(Array.from(lightweightBuffer.getFieldValues(0, 'color')), [1, 0.5, 0.25, 1]);
  assert.throws(() => lightweightBuffer.getSoaChannel('color'), /未启用 SoA/);
});
