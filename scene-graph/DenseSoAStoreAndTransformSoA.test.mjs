// DenseSoAStoreAndTransformSoA.test.mjs — 决策 #86 Wave 1B 硬核单测：
//   1. DenseSoAStore：1,000 实体随机增删 swap-remove 句柄一致性、16B 对齐、2× 自动扩容与零泄露 clear()
//   2. TransformSoAStore：200 层深父子链深度拓扑线性批算世界矩阵、0 GC 稳态复用、swap-remove 父索引同步与循环父子拦截
//   3. Hybrid OOP-Facade（Transform / GameObject / SceneGraphWorld）与 TransformSoAStore 零破坏融合与销毁释放

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DenseSoAStore,
  SOA_ALIGNMENT_BYTES,
  TransformSoAStore,
  alignByteLength16,
  createDenseSoAStore,
  createGameObject,
  createSceneGraphWorld,
  createTransformSoAStore,
} from './index.js';

function approx(a, b, eps = 1e-4, msg = '') {
  assert.ok(Math.abs(a - b) <= eps, `${msg || 'approx failed'}: expected ${a} ≈ ${b} (eps=${eps})`);
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('1. DenseSoAStore：1,000 实体随机增删 swap-remove 句柄一致性、16B 对齐、2× 扩容与零泄露 clear()', () => {
  assert.equal(alignByteLength16(1), 16);
  assert.equal(alignByteLength16(16), 16);
  assert.equal(alignByteLength16(17), 32);

  let swapMoveCount = 0;
  const store = createDenseSoAStore(
    {
      position: { type: 'f32', components: 3, defaultValue: [0, 0, 0] },
      flags: { type: 'u8', components: 1, defaultValue: 1 },
      parentId: { type: 'i32', components: 1, defaultValue: -1 },
      tagMask: { type: 'u32', components: 2, defaultValue: [7, 9] },
    },
    {
      initialCapacity: 16,
      initialSparseCapacity: 32,
      onSwapMove: () => { swapMoveCount += 1; },
    }
  );

  // 初始 16 字节对齐校验
  for (const fieldName of ['position', 'flags', 'parentId', 'tagMask']) {
    const arr = store.getFieldArray(fieldName);
    const buf = store.getBackingBuffer(fieldName);
    assert.equal(arr.byteOffset % SOA_ALIGNMENT_BYTES, 0, `${fieldName} byteOffset 必须 16B 对齐`);
    assert.equal(buf.byteLength % SOA_ALIGNMENT_BYTES, 0, `${fieldName} ArrayBuffer 必须 16B 对齐`);
  }

  const rand = mulberry32(20261217);
  const expected = new Map(); // entityId -> { x, y, z, flag, parent }
  const activeIds = [];

  // 分配 1,000 实体触发多次 2× 扩容
  for (let id = 0; id < 1000; id += 1) {
    const d = store.allocate(id);
    const pos = store.getFieldArray('position');
    const flags = store.getFieldArray('flags');
    const parents = store.getFieldArray('parentId');
    const x = Math.fround((id + 1) * 0.5);
    const y = Math.fround((id % 17) - 8);
    const z = Math.fround(-id * 0.25);
    pos[d * 3] = x; pos[d * 3 + 1] = y; pos[d * 3 + 2] = z;
    flags[d] = (id % 250) + 1;
    parents[d] = id - 1;
    expected.set(id, { x, y, z, flag: (id % 250) + 1, parent: id - 1 });
    activeIds.push(id);
  }
  assert.equal(store.count, 1000);
  assert.ok(store.capacity >= 1000 && (store.capacity & (store.capacity - 1)) === 0, '扩容应按 2× 幂次增长');

  // 扩容后全部字段仍严格 16B 对齐
  for (const fieldName of ['position', 'flags', 'parentId', 'tagMask']) {
    const buf = store.getBackingBuffer(fieldName);
    assert.equal(buf.byteLength % SOA_ALIGNMENT_BYTES, 0, `扩容后 ${fieldName} ArrayBuffer 必须 16B 对齐`);
  }

  // 随机删除 600 个实体并穿插重分配 250 个实体，验证 O(1) swap-remove 零空洞零错位
  const freedPool = [];
  for (let step = 0; step < 600; step += 1) {
    const pickIdx = Math.floor(rand() * activeIds.length);
    const entityId = activeIds[pickIdx];
    activeIds.splice(pickIdx, 1);
    assert.equal(store.free(entityId), true);
    assert.equal(store.has(entityId), false);
    assert.equal(store.getDenseIndex(entityId), -1);
    expected.delete(entityId);
    freedPool.push(entityId);
  }
  assert.ok(swapMoveCount > 0, '随机删除必须触发 swap-remove 回调');

  for (let i = 0; i < 250; i += 1) {
    const reuseId = freedPool[i];
    const d = store.allocate(reuseId);
    const pos = store.getFieldArray('position');
    const flags = store.getFieldArray('flags');
    const parents = store.getFieldArray('parentId');
    const x = Math.fround(9000 + reuseId);
    const y = Math.fround(-42.5);
    const z = Math.fround(i * 1.5);
    pos[d * 3] = x; pos[d * 3 + 1] = y; pos[d * 3 + 2] = z;
    flags[d] = 99;
    parents[d] = 777;
    expected.set(reuseId, { x, y, z, flag: 99, parent: 777 });
    activeIds.push(reuseId);
  }

  assert.equal(store.count, expected.size);
  const visited = new Set();
  const posArr = store.getFieldArray('position');
  const flagArr = store.getFieldArray('flags');
  const parentArr = store.getFieldArray('parentId');
  store.forEachDense((denseIndex, entityId) => {
    assert.equal(store.getDenseIndex(entityId), denseIndex);
    assert.equal(store.getEntityId(denseIndex), entityId);
    assert.equal(visited.has(entityId), false, 'forEachDense 不得出现重复实体');
    visited.add(entityId);
    const exp = expected.get(entityId);
    assert.ok(exp, `未知活跃实体：${entityId}`);
    assert.equal(posArr[denseIndex * 3], exp.x);
    assert.equal(posArr[denseIndex * 3 + 1], exp.y);
    assert.equal(posArr[denseIndex * 3 + 2], exp.z);
    assert.equal(flagArr[denseIndex], exp.flag);
    assert.equal(parentArr[denseIndex], exp.parent);
  });
  assert.equal(visited.size, expected.size);

  // clear() 精确零泄露，旧实体全部失效并可干净复用
  store.clear();
  assert.equal(store.count, 0);
  for (const id of activeIds) {
    assert.equal(store.has(id), false);
    assert.equal(store.getDenseIndex(id), -1);
  }
  const reAllocDense = store.allocate(42);
  assert.equal(reAllocDense, 0);
  assert.equal(store.count, 1);
  assert.equal(store.getFieldArray('tagMask')[0], 7);
  assert.equal(store.getFieldArray('tagMask')[1], 9);
});

test('2. TransformSoAStore：200 层深层级线性批算、0 GC 稳态、swap-remove 父索引修正与循环父子拦截', () => {
  const store = createTransformSoAStore({ initialCapacity: 32 });
  assert.ok(store instanceof TransformSoAStore);

  // 构造 200 层深父子链（每层沿 X 平移 +1.0m，零递归爆栈）
  const chainIds = [];
  for (let lv = 0; lv < 200; lv += 1) {
    const id = store.allocateEntity();
    store.setLocalPosition(id, 1, 0, 0);
    if (lv > 0) store.setParent(id, chainIds[lv - 1]);
    chainIds.push(id);
  }
  assert.equal(store.getDepth(chainIds[0]), 0);
  assert.equal(store.getDepth(chainIds[199]), 199);

  // 禁止循环父子引用（直接自挂与 200 层跨代闭环）
  assert.throws(() => store.setParent(chainIds[0], chainIds[0]), /循环父子链/);
  assert.throws(() => store.setParent(chainIds[0], chainIds[199]), /循环父子链/);
  assert.throws(() => store.setParent(chainIds[50], chainIds[180]), /循环父子链/);

  // 单次深度拓扑线性批算全部 200 节点世界矩阵
  const firstUpdated = store.updateWorldMatrices();
  assert.equal(firstUpdated, 200);
  assert.equal(store.maxDepth, 199);
  const leafMat = store.getWorldMatrixView(chainIds[199]);
  approx(leafMat[12], 200, 1e-3, '200 层累加世界坐标 X 应精确等于 200');
  approx(leafMat[13], 0, 1e-5);
  approx(leafMat[14], 0, 1e-5);

  // 验证 worldMatrix 底层缓冲严格 16B 对齐（零拷贝对接 InstancedMesh / WebGPU StorageBuffer）
  assert.equal(store.getBackingBuffer('worldMatrix').byteLength % 16, 0);

  // 稳态 1,000 帧批量更新：严守 0 GC（内部拓扑排序缓冲与底层 worldMatrix 缓冲零重新分配）
  const orderRef = store._sortedDenseOrder;
  const wmBufRef = store.getBackingBuffer('worldMatrix');
  for (let frame = 0; frame < 1000; frame += 1) {
    store.setLocalPosition(chainIds[0], 1 + frame * 0.01, 0, 0);
    const updated = store.updateWorldMatrices();
    assert.equal(updated, 200);
  }
  assert.strictEqual(store._sortedDenseOrder, orderRef, '稳态 1,000 帧不得重新分配拓扑排序缓冲');
  assert.strictEqual(store.getBackingBuffer('worldMatrix'), wmBufRef, '稳态 1,000 帧不得重新分配 worldMatrix 缓冲');
  approx(store.getWorldMatrixView(chainIds[199])[12], 1 + 999 * 0.01 + 199, 1e-2);

  // 测试 swap-remove 触发末尾父节点搬移时，其子节点的 parentDenseIndex 同步修正无错位
  const pA = store.allocateEntity();
  const pB = store.allocateEntity();
  const childOfB = store.allocateEntity();
  store.setLocalPosition(pA, 5, 0, 0);
  store.setLocalPosition(pB, 10, 20, 30);
  store.setLocalPosition(childOfB, 1, 2, 3);
  store.setParent(childOfB, pB);
  store.updateWorldMatrices();

  // 释放位于中间位置的节点触发末尾节点搬移
  assert.equal(store.free(chainIds[10]), true);
  store.setLocalPosition(pB, 100, 200, 300);
  store.updateWorldMatrices();
  const childMat = store.getWorldMatrixView(childOfB);
  approx(childMat[12], 101, 1e-3, 'swap-remove 后 childOfB 应准确跟随搬移后的父节点 pB');
  approx(childMat[13], 202, 1e-3);
  approx(childMat[14], 303, 1e-3);
});

test('3. Hybrid OOP-Facade 与 TransformSoAStore 零破坏融合：独立对象自动迁入 World Store 且 destroy() 零泄露释放', () => {
  const world = createSceneGraphWorld({ worldName: 'HybridSoAWorld' });
  const root = world.createGameObject({ name: 'Root', position: [3, 4, 5] });
  const standalone = createGameObject({ name: 'StandaloneChild', position: [1, 2, 3] });

  assert.notStrictEqual(standalone.transform.soaStore, world.transformStore);
  world.addGameObject(standalone, root, false);
  assert.strictEqual(standalone.transform.soaStore, world.transformStore, '加入 World 后应自动迁入共享 TransformSoAStore');
  assert.equal(world.transformStore.count, 2);

  const flushed = world.flushTransforms();
  assert.equal(flushed, 2);
  const wp = standalone.transform.getWorldPosition();
  approx(wp.x, 4, 1e-6);
  approx(wp.y, 6, 1e-6);
  approx(wp.z, 8, 1e-6);

  root.destroy();
  assert.equal(world.transformStore.count, 0, 'destroy() 必须同步释放 TransformSoAStore 槽位，0 内存泄露');
  world.dispose();
});
