import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VM_FB_OFFSET,
  createFrameBudgetGovernor,
  createRenderTargetGenerationPool,
  WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_CHUNK_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_CHUNK_INST_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_TILE_MATERIAL_COMPUTE,
  WGSL_VIRTUAL_MESH_IMPOSTOR_PASS,
} from './index.js';

test('TC-VM-15: VmWgslCommon 单一真源落地（消除 6 处重复 Hi-Z/配色拷贝 + Named 字节偏移表完备）', () => {
  assert.equal(VM_FB_OFFSET.PHASE1_DRAW, 0);
  assert.equal(VM_FB_OFFSET.PHASE2_DISPATCH, 16);
  assert.equal(VM_FB_OFFSET.SW_DISPATCH, 32);
  assert.equal(VM_FB_OFFSET.IMPOSTOR_DRAW, 48);
  assert.equal(VM_FB_OFFSET.TASK_TILE_COUNT, 108);
  assert.equal(VM_FB_OFFSET.HEADER_BYTES, 128);

  // 所有剔除 WGSL 共用唯一 vmTestSphereHiZOccluded，不再出现 ckTestHiZ / ciTestHiZ 拷贝
  assert.ok(WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE.includes('fn vmTestSphereHiZOccluded'));
  assert.ok(WGSL_VIRTUAL_MESH_CHUNK_CULL_COMPUTE.includes('fn vmTestSphereHiZOccluded'));
  assert.ok(WGSL_VIRTUAL_MESH_CHUNK_INST_CULL_COMPUTE.includes('fn vmTestSphereHiZOccluded'));
  assert.ok(!WGSL_VIRTUAL_MESH_CHUNK_CULL_COMPUTE.includes('fn ckTestHiZ'));
  assert.ok(!WGSL_VIRTUAL_MESH_CHUNK_INST_CULL_COMPUTE.includes('fn ciTestHiZ'));

  // TileResolve 与 Impostor 共用唯一线性 vmMatIdRgb，不再出现 impMatIdRgb 拷贝
  assert.ok(WGSL_VIRTUAL_MESH_TILE_MATERIAL_COMPUTE.includes('fn vmMatIdRgb'));
  assert.ok(WGSL_VIRTUAL_MESH_IMPOSTOR_PASS.includes('fn vmMatIdRgb'));
  assert.ok(!WGSL_VIRTUAL_MESH_IMPOSTOR_PASS.includes('fn impMatIdRgb'));
});

test('TC-VM-16: FrameBudgetGovernor 免疫旧回读连乘振荡（严格 seq 门控 + 死区稳定 + 单调收敛）', () => {
  const gov = createFrameBudgetGovernor({ triggerPressure: 0.96, relaxPressure: 0.65, rampUpFactor: 1.08, relaxDownFactor: 0.96 });
  assert.equal(gov.getMultiplier(), 1.0);

  // 同一 readbackSeq=1 连续重复调用 20 帧（模拟 20 帧旧回读），倍率只能上涨 1 次，绝不连乘到 4.0！
  for (let f = 0; f < 20; f += 1) {
    gov.onReadback({ overflowFlags: 1, taskTiles: 1000, maxTaskTiles: 1000 }, 1);
  }
  assert.ok(Math.abs(gov.getMultiplier() - 1.08) < 1e-6, `Expected single step 1.08, got ${gov.getMultiplier()}`);
  assert.equal(gov.getState().updates, 1);

  // 压力落在死区 [0.65, 0.96] 内（例如 0.82），连续 50 轮新回读倍率纹丝不动（0 振荡！）
  for (let seq = 2; seq <= 51; seq += 1) {
    gov.onReadback({ overflowFlags: 0, taskTiles: 820, maxTaskTiles: 1000 }, seq);
  }
  assert.ok(Math.abs(gov.getMultiplier() - 1.08) < 1e-6);

  // 压力降至 0.40（< 0.65），平滑衰减回到 1.0 并锁底
  for (let seq = 52; seq <= 60; seq += 1) {
    gov.onReadback({ overflowFlags: 0, taskTiles: 400, maxTaskTiles: 1000 }, seq);
  }
  assert.equal(gov.getMultiplier(), 1.0);
});

test('TC-VM-17: RenderTargetGenerationPool 版本号严格单调递增且 4 轮重建/销毁零泄漏', () => {
  let created = 0, destroyed = 0;
  const mockDevice = {
    createTexture() {
      created += 1;
      return { createView: () => ({ id: created }), destroy: () => { destroyed += 1; } };
    },
  };
  const pool = createRenderTargetGenerationPool({ device: mockDevice });
  const r1 = pool.ensureSize(1920, 1080, 1920, 1080);
  assert.equal(r1.rtChanged, true);
  assert.equal(r1.rtGeneration, 1);
  assert.equal(r1.outGeneration, 1);

  // 同尺寸重复调用：0 重建、版本号不变
  const r2 = pool.ensureSize(1920, 1080, 1920, 1080);
  assert.equal(r2.rtChanged, false);
  assert.equal(r2.rtGeneration, 1);

  // 切 4K (3840x2160) 或 TSR (1920x1080 -> 3840x2160)：精确递增 generation 且释放旧纹理
  const r3 = pool.ensureSize(3840, 2160, 3840, 2160);
  assert.equal(r3.rtChanged, true);
  assert.equal(r3.rtGeneration, 2);
  assert.equal(r3.outGeneration, 2);
  assert.equal(created, 4);
  assert.equal(destroyed, 2);

  pool.dispose();
  assert.equal(destroyed, created, 'All GPU textures must be released cleanly on dispose');
});
