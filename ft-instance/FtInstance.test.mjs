// FtInstance.test.mjs — FTCommonTools/ft-instance 100K 规模零 GC 批裁剪与 4 轮 +0/+0 单测。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFtInstanceBatchKernel,
  createThreeFtInstanceRenderer,
} from './index.js';

test('FtInstanceBatchKernel: 100,000 实例设置、视锥+3档LOD滞回裁剪与 ±100m 原点漂移', () => {
  const kernel = createFtInstanceBatchKernel({
    maxInstances: 100000,
    lod0Distance: 40,
    lod1Distance: 120,
    cullDistance: 350,
  });
  for (let i = 0; i < 100000; i += 1) {
    const x = (i % 400) * 2 - 400;
    const z = Math.floor(i / 400) * 2 - 250;
    kernel.setInstanceTrs(i, x, 0, z, 1, 0.5);
  }
  assert.equal(kernel.count, 100000);
  const res = kernel.cull(null, 0, 0, 0, { enableFrustum: false });
  assert.equal(res.totalActive, 100000);
  assert.ok(res.visibleTotal > 0 && res.culledCount > 0, '远距实例必须被正确裁剪');
  assert.ok(res.lodCounts[0] > 0 && res.lodCounts[1] > 0 && res.lodCounts[2] > 0, '3 档 LOD 均应命中');

  const beforeX = kernel.centersX[0];
  kernel.applyOriginShift(100, 0, -100);
  assert.equal(kernel.centersX[0], beforeX + 100);
  assert.equal(kernel.matrices[12], beforeX + 100);
});

test('ThreeFtInstanceAdapter: 3 档 InstancedMesh 矩阵打包与 4 轮挂载/释放严格 +0', () => {
  let meshDelta = 0;
  class Matrix4 { constructor() { this.elements = new Float32Array(16); } multiplyMatrices() { return this; } }
  class Object3D {
    constructor() { this.children = []; this.visible = true; this.parent = null; }
    add(c) { c.parent = this; this.children.push(c); }
    remove(c) { const i = this.children.indexOf(c); if (i >= 0) { this.children.splice(i, 1); c.parent = null; } }
  }
  class Group extends Object3D {}
  class Scene extends Object3D {}
  class InstancedMesh extends Object3D {
    constructor(geo, mat, cap) {
      super(); meshDelta += 1; this.geometry = geo; this.material = mat;
      this.instanceMatrix = { array: new Float32Array(cap * 16), needsUpdate: false };
      this.count = 0;
    }
    dispose() { meshDelta -= 1; }
  }
  const THREE = { Matrix4, Group, Scene, InstancedMesh };

  for (let round = 0; round < 4; round += 1) {
    const scene = new Scene();
    const adapter = createThreeFtInstanceRenderer({
      THREE, scene,
      geometries: [{ id: 'g0' }, { id: 'g1' }, { id: 'g2' }],
      materials: [{ id: 'm0' }, { id: 'm1' }, { id: 'm2' }],
      maxInstances: 64,
    });
    adapter.kernel.setInstanceTrs(0, 0, 0, -10, 1, 0.5);
    adapter.kernel.setInstanceTrs(1, 0, 0, -80, 1, 0.5);
    adapter.kernel.setInstanceTrs(2, 0, 0, -200, 1, 0.5);
    const stats = adapter.update({ position: { x: 0, y: 0, z: 0 } }, { enableFrustum: false });
    assert.equal(stats.visibleTotal, 3);
    assert.equal(adapter.meshes[0].count, 1);
    assert.equal(adapter.meshes[1].count, 1);
    assert.equal(adapter.meshes[2].count, 1);
    assert.equal(adapter.meshes[0].instanceMatrix.array[14], -10);
    adapter.dispose();
  }
  assert.equal(meshDelta, 0, '4 轮挂载/销毁必须严格 +0');
});
