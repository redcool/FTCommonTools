import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SPATIAL_CULLER_TYPES,
  createSpatialCuller,
  registerSpatialCuller,
  listSpatialCullers,
  assertValidSpatialCuller,
  createBoundingSphereCullingGroup,
} from './index.js';

// 正交测试视锥：x in [-50, 50], y in [-50, 50], z in [-100, 0]（6 平面法线朝内）
const BOX_FRUSTUM_PLANES = new Float32Array([
  1, 0, 0, 50,   // x >= -50
  -1, 0, 0, 50,  // x <= 50
  0, 1, 0, 50,   // y >= -50
  0, -1, 0, 50,  // y <= 50
  0, 0, 1, 100,  // z >= -100
  0, 0, -1, 0,   // z <= 0
]);

const SAMPLE_ITEMS = [
  { id: 'near_center', x: 0, y: 0, z: -15, radius: 2, isStatic: true },
  { id: 'mid_left',    x: -35, y: 5, z: -55, radius: 3, isStatic: false },
  { id: 'far_inside',  x: 20, y: -10, z: -90, radius: 4, isStatic: true },
  { id: 'behind_cam',  x: 0, y: 0, z: 25, radius: 2, isStatic: false },
  { id: 'far_outside', x: 180, y: 0, z: -40, radius: 2, isStatic: true },
];

test('TC-SC-01: 4 大内置空间剔除器（FlatBVH / Hash3D / CullingGroup / Hybrid）喂入相同数据产出完全一致的视锥与球体结果', () => {
  const expectedFrustum = ['far_inside', 'mid_left', 'near_center'];
  const expectedSphere = ['near_center'];

  for (const type of Object.values(SPATIAL_CULLER_TYPES)) {
    const culler = createSpatialCuller(type, { distanceBands: [30, 80, 150] });
    assert.equal(culler.setItems(SAMPLE_ITEMS), SAMPLE_ITEMS.length);

    const fRes = culler.queryFrustum(BOX_FRUSTUM_PLANES, [0, 0, 0]);
    assert.deepEqual(fRes.ids.slice().sort(), expectedFrustum, `${type} frustum mismatch`);
    assert.equal(fRes.count, expectedFrustum.length);

    const sRes = culler.querySphere([0, 0, -15], 5);
    assert.deepEqual(sRes.ids.slice().sort(), expectedSphere, `${type} sphere mismatch`);

    // 原点漂移后平移查询坐标，结果保持精确一致
    culler.applyOriginShift(1000, 0, -500);
    const sResShifted = culler.querySphere([1000, 0, -515], 5);
    assert.deepEqual(sResShifted.ids.slice().sort(), expectedSphere, `${type} originShift mismatch`);
    culler.dispose();
  }
});

test('TC-SC-02: Unity 风格 BoundingSphereCullingGroup 支持紧凑 Float32Array、距离分层 Bands 与状态跳变事件', () => {
  const events = [];
  const cg = createBoundingSphereCullingGroup({
    distanceBands: [25, 70, 120],
    onStateChanged: (ev) => events.push(ev),
  });
  // 直接喂入紧凑 Float32Array [x,y,z,r, ...]
  cg.setItems(new Float32Array([
    0, 0, -10, 1.5,   // slot 0: dist=10 -> band 0, visible
    0, 0, -60, 2.0,   // slot 1: dist=60 -> band 1, visible
    0, 0, 30,  1.0,   // slot 2: behind cam -> invisible
  ]));

  const r1 = cg.queryFrustum(BOX_FRUSTUM_PLANES, [0, 0, 0]);
  assert.deepEqual(Array.from(r1.ids), [0, 1]);
  assert.equal(r1.bands[0], 0);
  assert.equal(r1.bands[1], 1);
  assert.equal(events.length, 3); // 首帧 3 个实体全部发生 band/vis 初始化跃迁

  // 第二帧静止：0 状态变更事件（严格无抖动）
  events.length = 0;
  cg.queryFrustum(BOX_FRUSTUM_PLANES, [0, 0, 0]);
  assert.equal(events.length, 0);

  // 将 slot 0 移至 z=-50（从 band 0 -> band 1），仅触发 1 条精确跳变事件
  cg.updateItem(0, 0, 0, -50, 1.5);
  cg.queryFrustum(BOX_FRUSTUM_PLANES, [0, 0, 0]);
  assert.equal(events.length, 1);
  assert.equal(events[0].id, 0);
  assert.equal(events[0].previousBand, 0);
  assert.equal(events[0].currentBand, 1);
  assert.equal(events[0].isVisible, true);
  cg.dispose();
});

test('TC-SC-03: registerSpatialCuller 支持一行扩展自定义剔除策略，且严格拦截非法契约对象', () => {
  registerSpatialCuller('custom_linear_mock', () => {
    let data = [];
    return {
      name: 'custom_linear_mock',
      getCapabilities: () => ({ dynamicUpdate: true, distanceBands: false, stateEvents: false, exactAabb: false, originShift: true }),
      setItems: (items) => { data = items.slice(); return data.length; },
      updateItem: () => {},
      removeItem: () => false,
      applyOriginShift: () => {},
      queryFrustum: () => ({ ids: data.map((d) => d.id), count: data.length, stats: { backend: 'custom_linear_mock', tested: data.length, visible: data.length } }),
      querySphere: () => ({ ids: [], count: 0, stats: { backend: 'custom_linear_mock', tested: 0, visible: 0 } }),
      dispose: () => { data = []; },
    };
  });
  assert.ok(listSpatialCullers().includes('custom_linear_mock'));
  const custom = createSpatialCuller('custom_linear_mock');
  custom.setItems([{ id: 'a' }, { id: 'b' }]);
  assert.deepEqual(custom.queryFrustum(BOX_FRUSTUM_PLANES, [0, 0, 0]).ids, ['a', 'b']);
  assert.throws(() => assertValidSpatialCuller({ queryFrustum() {} }), TypeError);
  custom.dispose();
});
