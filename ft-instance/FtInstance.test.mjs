// FtInstance.test.mjs — FTCommonTools/ft-instance 100K 规模零 GC 批裁剪与 4 轮 +0/+0 单测。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFtInstanceBatchKernel,
  createThreeFtInstanceRenderer,
  generateWastelandHeightfield,
  sampleHeightfieldBilinear,
  encodeHeightfieldToRg8AndNormalRgba,
  buildCdlodPatchGeometryData,
  createCdlodTerrainSelector,
  buildBaseDisplacementSphere,
  bakeProceduralVdmArray,
  createVdmInstanceCuller,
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

function makeLookAtPerspVp(camX, camY, camZ, targetX, targetY, targetZ) {
  // 列主序透视投影 * lookAt（用于纯零依赖四叉树/视锥单测）
  const fx = targetX - camX, fy = targetY - camY, fz = targetZ - camZ;
  const fl = Math.hypot(fx, fy, fz) || 1;
  const zx = -fx / fl, zy = -fy / fl, zz = -fz / fl;
  let xx = zz, xy = 0, xz = -zx; // up=(0,1,0) x z
  const xl = Math.hypot(xx, xy, xz) || 1; xx /= xl; xy /= xl; xz /= xl;
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
  const V = new Float32Array([
    xx, yx, zx, 0,
    xy, yy, zy, 0,
    xz, yz, zz, 0,
    -(xx * camX + xy * camY + xz * camZ),
    -(yx * camX + yy * camY + yz * camZ),
    -(zx * camX + zy * camY + zz * camZ),
    1,
  ]);
  const f = 1 / Math.tan((60 * Math.PI / 180) * 0.5), aspect = 16 / 9, near = 1, far = 4000;
  const nf = 1 / (near - far);
  const P = new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c += 1) {
    for (let r = 0; r < 4; r += 1) {
      out[c * 4 + r] = P[r] * V[c * 4] + P[4 + r] * V[c * 4 + 1] + P[8 + r] * V[c * 4 + 2] + P[12 + r] * V[c * 4 + 3];
    }
  }
  return out;
}

test('CdlodTerrainQuadtree: RG8 16-bit 精度 <0.003m、Patch 拓扑、视锥剔除与原点漂移', () => {
  const hField = generateWastelandHeightfield(128, 2026);
  const baked = encodeHeightfieldToRg8AndNormalRgba(hField, 128, 120, 2048);
  let maxErr = 0;
  for (let i = 0; i < hField.length; i += 17) {
    const o = i * 4;
    const dec = (baked.heightRgba8[o] * 256 + baked.heightRgba8[o + 1]) / 65535;
    maxErr = Math.max(maxErr, Math.abs(dec - hField[i]) * 120);
    const nx = (baked.normalAoRgba8[o] / 255) * 2 - 1;
    const ny = (baked.normalAoRgba8[o + 1] / 255) * 2 - 1;
    const nz = (baked.normalAoRgba8[o + 2] / 255) * 2 - 1;
    assert.ok(Math.abs(Math.hypot(nx, ny, nz) - 1) < 0.04, '法线必须归一化');
    assert.ok(ny > 0, '地形法线 Y 分量必须朝上');
  }
  assert.ok(maxErr < 0.003, `RG8 16-bit 高度误差过大: ${maxErr}`);

  const hCenter = sampleHeightfieldBilinear(hField, 128, 2048, 0, 0, 120);
  assert.ok(hCenter >= 0 && hCenter <= 120);

  const p8 = buildCdlodPatchGeometryData(8);
  const p16 = buildCdlodPatchGeometryData(16);
  assert.equal(p8.vertexCount, 81);
  assert.equal(p8.triCount, 128);
  assert.equal(p16.vertexCount, 289);
  assert.equal(p16.triCount, 512);

  const selector = createCdlodTerrainSelector({
    worldSize: 2048, minPatchSize: 16, maxLodLevels: 6,
    heightF32: hField, heightSize: 128, heightScale: 120,
  });
  const vp = makeLookAtPerspVp(0, 90, 260, 0, 40, -100);
  const res = selector.selectPatches(vp, 0, 90, 260);
  assert.ok(res.patchCount > 20 && res.patchCount < 1200, `期望合理 Patch 数，实际=${res.patchCount}`);
  assert.ok(res.culledNodes > 0, '相机背后与视锥外块必须被剔除');
  const activeLods = Array.from(res.lodCounts).filter((c) => c > 0).length;
  assert.ok(activeLods >= 3, `应同时命中 >=3 档 CDLOD，实际=${activeLods}`);
  for (let i = 0; i < res.patchCount; i += 1) {
    const m = res.patchData[i * 4 + 3];
    assert.ok(m >= 0 && m <= 1, 'Morph 因子必须在 [0,1]');
  }
  const xBefore = res.patchData[0];
  selector.applyOriginShift(500, -300);
  const vpShifted = makeLookAtPerspVp(500, 90, -40, 500, 40, -400);
  const res2 = selector.selectPatches(vpShifted, 500, 90, -40);
  assert.equal(res2.patchCount, res.patchCount, '相机与地形同步原点漂移后可见块数应严格不变');
  assert.ok(Math.abs(res2.patchData[0] - (xBefore + 500)) < 1e-3, '原点漂移后块坐标应精确平移 +500');
});

test('VdmDisplacementCatalog: 8 类 3D 矢量置换烘焙、配对法线与膨胀包围球裁剪', () => {
  const sphere = buildBaseDisplacementSphere(12, 8);
  assert.equal(sphere.vertexCount, 117);
  assert.equal(sphere.triCount, 192);

  const baked = bakeProceduralVdmArray({ layers: 8, size: 32 });
  assert.equal(baked.layers, 8);
  assert.equal(baked.vdmRgba8.length, 8 * 32 * 32 * 4);
  assert.equal(baked.normalRoughRgba8.length, 8 * 32 * 32 * 4);
  for (let l = 0; l < 8; l += 1) {
    assert.ok(baked.layerMaxDisp[l] > 0.15, `第 ${l} 类 VDM 必须具有明显 3D 置换幅度`);
  }
  const culler = createVdmInstanceCuller({ maxInstances: 64, maxDrawDistance: 500 });
  culler.setInstances([
    { x: 0, y: 10, z: -80, sx: 4, sy: 6, sz: 4, dispAmp: 1.0, layerIdx: 2 },   // 正前方可见
    { x: 0, y: 10, z: 120, sx: 4, sy: 6, sz: 4, dispAmp: 1.0, layerIdx: 1 },   // 相机背后应剔除
    { x: 0, y: 10, z: -800, sx: 4, sy: 6, sz: 4, dispAmp: 1.0, layerIdx: 0 },  // 超出绘制距离应剔除
  ]);
  const vp = makeLookAtPerspVp(0, 15, 20, 0, 10, -100);
  const c1 = culler.cull(vp, 0, 15, 20);
  assert.equal(c1.visibleCount, 1);
  assert.equal(c1.outMetaTint[0], 2);

  culler.applyOriginShift(100, 0, -50);
  const vp2 = makeLookAtPerspVp(100, 15, -30, 100, 10, -150);
  const c2 = culler.cull(vp2, 100, 15, -30);
  assert.equal(c2.visibleCount, 1);
  assert.ok(Math.abs(c2.outPosRot[0] - 100) < 1e-4);
});
