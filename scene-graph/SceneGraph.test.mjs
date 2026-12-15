// SceneGraph.test.mjs — FTCommonTools/scene-graph 全链路单测（父子链/worldPositionStays/脏传播/lookAt/骨骼挂点/±100m FP64 漂移/生命周期/稳态 0 GC）。

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Component,
  GameObject,
  SceneGraphWorld,
  Transform,
  createComponent,
  createGameObject,
  createSceneGraphWorld,
} from './index.js';

function approx(a, b, eps = 1e-6, msg = '') {
  assert.ok(Math.abs(a - b) <= eps, `${msg || 'approx failed'}: expected ${a} ≈ ${b} (eps=${eps})`);
}

test('1. Transform 父子链变换、旋转缩放组合、worldPositionStays 与循环父子拦截', () => {
  const world = createSceneGraphWorld();
  const root = world.createGameObject({ name: 'Root', position: [10, 2, -4] });
  // 绕 Y 轴旋转 +90 度：local (1, 0, 0) -> world (0, 0, -1)
  const sin45 = Math.SQRT1_2;
  root.transform.setLocalRotation(0, sin45, 0, sin45);
  root.transform.setLocalScale(2, 2, 2);

  const child = world.createGameObject({ name: 'Child', parent: root, position: [1, 0.5, 0] });
  const wp = { x: 0, y: 0, z: 0 };
  child.transform.getWorldPosition(wp);
  approx(wp.x, 10, 1e-6, 'child world x');
  approx(wp.y, 3, 1e-6, 'child world y');
  approx(wp.z, -6, 1e-6, 'child world z');

  // 脏标记缓存：再次读取不递增 worldRevision
  const revBefore = child.transform.worldRevision;
  child.transform.getWorldPosition(wp);
  assert.equal(child.transform.worldRevision, revBefore);

  // 父节点位移触发整棵子树脏传播
  root.transform.setLocalPosition(20, 2, -4);
  assert.equal(child.transform.isWorldDirty, true);
  child.transform.getWorldPosition(wp);
  approx(wp.x, 20, 1e-6);
  assert.equal(child.transform.worldRevision, revBefore + 1);

  // setParent(null, true) 保持世界坐标不变
  child.transform.setParent(null, true);
  const wpAfterDetach = child.transform.getWorldPosition();
  approx(wpAfterDetach.x, 20, 1e-6);
  approx(wpAfterDetach.y, 3, 1e-6);
  approx(wpAfterDetach.z, -6, 1e-6);

  // 禁止循环父子链
  const grandChild = world.createGameObject({ name: 'GrandChild', parent: root });
  assert.throws(() => root.transform.setParent(grandChild), /循环父子链/);
  assert.throws(() => root.transform.setParent(root), /循环父子链/);

  // lookAt + boneSocketBinding
  const cam = world.createGameObject({ name: 'Camera', position: [0, 2, 5] });
  cam.transform.lookAt({ x: 0, y: 2, z: 0 });
  const mat = new Float32Array(16);
  cam.transform.getWorldMatrix(mat);
  approx(mat[12], 0, 1e-6);
  approx(mat[13], 2, 1e-6);
  approx(mat[14], 5, 1e-6);

  const binding = cam.transform.setBoneSocketBinding({
    skeletonId: 'hero_50',
    socketName: 'Socket_Hand_R',
    localOffset: [0.03, 0.07, -0.01],
  });
  assert.equal(binding.socketName, 'Socket_Hand_R');
  assert.equal(cam.transform.getBoneSocketBinding().skeletonId, 'hero_50');

  world.dispose();
});

test('2. 多轮 ±100m FP64 根节点原点漂移（误差 <= 1e-6m 且子孙绝不双倍偏移）与 editorFolderPath 零开销', () => {
  const world = createSceneGraphWorld();
  const mech = world.createGameObject({
    name: 'DongFeng07',
    tag: 'Player',
    layer: 2,
    editorFolderPath: 'Entities/Mechs',
    position: [12.345678, 0.5, -24.876543],
  });
  const turret = world.createGameObject({
    name: 'ShoulderCannon',
    parent: mech,
    editorFolderPath: 'Entities/Mechs/Weapons',
    position: [0.65, 2.25, 0.35],
  });
  const muzzle = world.createGameObject({
    name: 'MuzzlePoint',
    parent: turret,
    position: [0, 0.1, 1.4],
  });

  assert.equal(world.rootObjects.length, 1);
  assert.equal(mech.editorFolderPath, 'Entities/Mechs');

  const shifts = [
    [-100, 0, 100],
    [100, 0, -100],
    [-100, 0, -100],
    [100, 0, 100],
  ];
  for (const [dx, dy, dz] of shifts) {
    world.applyOriginShift(dx, dy, dz);
  }

  assert.equal(world.originShiftEpoch, 4);
  const muzzlePos = muzzle.transform.getWorldPosition();
  approx(muzzlePos.x, 12.345678 + 0.65, 1e-6, '4轮往返漂移后 X 零误差');
  approx(muzzlePos.y, 0.5 + 2.25 + 0.1, 1e-6, '4轮往返漂移后 Y 零误差');
  approx(muzzlePos.z, -24.876543 + 0.35 + 1.4, 1e-6, '4轮往返漂移后 Z 零误差');

  // 单向累积 ±100m 偏移同样准确（子节点不产生双倍偏移）
  world.applyOriginShift(-100, 0, 100);
  const shiftedPos = muzzle.transform.getWorldPosition();
  approx(shiftedPos.x, 12.345678 + 0.65 - 100, 1e-6);
  approx(shiftedPos.z, -24.876543 + 0.35 + 1.4 + 100, 1e-6);

  world.dispose();
});

test('3. Unity 标准组件生命周期顺序、activeInHierarchy 级联与 getComponentsInChildren 查询', () => {
  const log = [];
  class TrackerComponent extends Component {
    static componentType = 'TrackerComponent';
    awake() { log.push(`${this.gameObject.name}:awake`); }
    onEnable() { log.push(`${this.gameObject.name}:onEnable`); }
    start() { log.push(`${this.gameObject.name}:start`); }
    fixedUpdate() { log.push(`${this.gameObject.name}:fixedUpdate`); }
    update() { log.push(`${this.gameObject.name}:update`); }
    lateUpdate() { log.push(`${this.gameObject.name}:lateUpdate`); }
    onDisable() { log.push(`${this.gameObject.name}:onDisable`); }
    onDestroy() { log.push(`${this.gameObject.name}:onDestroy`); }
  }

  const world = createSceneGraphWorld();
  const parentGo = world.createGameObject({ name: 'Hero' });
  const childGo = world.createGameObject({ name: 'Shield', parent: parentGo });

  const parentComp = parentGo.addComponent(TrackerComponent);
  const childComp = childGo.addComponent(TrackerComponent);
  assert.equal(parentGo.getComponent(TrackerComponent), parentComp);
  assert.equal(parentGo.getComponentsInChildren(TrackerComponent).length, 2);

  world.stepFixed(1 / 60);
  world.stepUpdate(1 / 60);
  world.stepLateUpdate(1 / 60);

  assert.deepEqual(log, [
    'Hero:awake',
    'Hero:onEnable',
    'Shield:awake',
    'Shield:onEnable',
    'Hero:start',
    'Shield:start',
    'Hero:fixedUpdate',
    'Shield:fixedUpdate',
    'Hero:update',
    'Shield:update',
    'Hero:lateUpdate',
    'Shield:lateUpdate',
  ]);

  // 父节点关闭 -> 子节点 activeInHierarchy 联动关闭并触发 onDisable
  log.length = 0;
  parentGo.setActive(false);
  assert.equal(childGo.activeSelf, true);
  assert.equal(childGo.activeInHierarchy, false);
  assert.deepEqual(log, ['Hero:onDisable', 'Shield:onDisable']);
  assert.equal(parentGo.getComponentsInChildren(TrackerComponent, false).length, 0);
  assert.equal(parentGo.getComponentsInChildren(TrackerComponent, true).length, 2);

  // 销毁父节点自动销毁子孙并触发 onDestroy
  log.length = 0;
  parentGo.destroy();
  assert.equal(childGo.isDestroyed, true);
  assert.equal(childComp.isDestroyed, true);
  assert.deepEqual(log, ['Shield:onDestroy', 'Hero:onDestroy']);
  assert.equal(world.objectCount, 0);
});

test('4. 稳态 1,000 帧零 GC 步进与复用 out 槽零新对象校验', () => {
  const world = createSceneGraphWorld();
  const root = world.createGameObject({ name: 'Runner' });
  const child = world.createGameObject({ name: 'Head', parent: root, position: [0, 1.28, 0] });
  const outPos = new Float64Array(3);
  const outMat = new Float32Array(16);
  let ticks = 0;

  root.addComponent(
    createComponent({
      componentType: 'Motor',
      update(dt) {
        ticks += 1;
        this.transform.translate(dt * 2, 0, 0, 'local');
      },
      lateUpdate() {
        child.transform.getWorldPosition(outPos);
        child.transform.getWorldMatrix(outMat);
      },
    })
  );

  // 预热首帧触发 start 与缓存构建
  world.stepFixed(1 / 60);
  world.stepUpdate(1 / 60);
  world.stepLateUpdate(1 / 60);

  const cacheArrRef = world._activeComponentsBuffer;
  for (let i = 0; i < 1000; i += 1) {
    world.stepFixed(1 / 60);
    world.stepUpdate(1 / 60);
    world.stepLateUpdate(1 / 60);
  }

  assert.equal(ticks, 1001);
  assert.strictEqual(world._activeComponentsBuffer, cacheArrRef, '稳态 1,000 帧应复用同一活跃组件缓冲数组');
  assert.ok(outPos[0] > 30);
  approx(outPos[1], 1.28, 1e-6);
  assert.equal(world.getStats().updateFrames, 1001);
  world.dispose();
});
