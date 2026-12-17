// SceneGraphWorld.js — FTCommonTools/scene-graph 场景图世界调度器（根节点管理 + 一键 FP64 原点漂移 + 零 GC 生命周期步进）。
// 核心铁律：
//   1. applyOriginShift(dx, dy, dz) 仅平移根节点（parent === null），全子树自动零误差漂移（<= 1e-6m），杜绝双倍偏移；
//   2. 稳态步进复用预分配活跃组件数组（_activeComponentsBuffer），1,000 帧严格 0 新数组/对象分配；
//   3. 100% 零 DOM、零 Three.js 硬绑定，Node 无头单测与 Worker 环境开箱可用。

import { GameObject } from './GameObject.js';
import { TransformSoAStore } from './TransformSoAStore.js';

function sanitizeFinite(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 场景图世界：托管根节点树、按 ID/Name/Tag 查询、根节点 FP64 原点漂移与 Unity 标准帧生命周期调度。
 */
export class SceneGraphWorld {
  constructor(options = {}) {
    this.worldName = String(options.worldName || 'FtSceneGraphWorld');
    this._transformStore = options.transformStore instanceof TransformSoAStore
      ? options.transformStore
      : new TransformSoAStore({ initialCapacity: options.initialTransformCapacity || 64 });
    this._rootObjects = [];
    this._objectsById = new Map();
    this._activeComponentsBuffer = [];
    this._componentCacheDirty = true;
    this._originShiftEpoch = 0;
    this._originShiftTotal = new Float64Array([0, 0, 0]);
    this._fixedSteps = 0;
    this._updateFrames = 0;
    this._lateUpdateFrames = 0;
    this._disposed = false;
  }

  get rootObjects() { return this._rootObjects; }
  get transformStore() { return this._transformStore; }
  get objectCount() { return this._objectsById.size; }
  get originShiftEpoch() { return this._originShiftEpoch; }
  get originShiftTotal() { return this._originShiftTotal; }
  get isDisposed() { return this._disposed; }

  _markComponentCacheDirty() {
    this._componentCacheDirty = true;
  }

  _registerSubtree(go) {
    if (!go || go.isDestroyed) return;
    if (go.transform.soaStore !== this._transformStore) {
      go.transform._bindStore(this._transformStore);
    }
    if (!this._objectsById.has(go.id)) {
      this._objectsById.set(go.id, go);
    }
    go._world = this;
    const children = go.transform.children;
    for (let i = 0; i < children.length; i += 1) {
      if (children[i].gameObject) this._registerSubtree(children[i].gameObject);
    }
    this._componentCacheDirty = true;
  }

  _onGameObjectParentChanged(go, _oldParent, newParent) {
    if (!go || go.isDestroyed) return;
    if (!this._objectsById.has(go.id)) this._registerSubtree(go);
    const rootIdx = this._rootObjects.indexOf(go);
    if (newParent === null) {
      if (rootIdx < 0) this._rootObjects.push(go);
    } else if (rootIdx >= 0) {
      this._rootObjects.splice(rootIdx, 1);
    }
    this._componentCacheDirty = true;
  }

  _onGameObjectDestroyed(go) {
    const rootIdx = this._rootObjects.indexOf(go);
    if (rootIdx >= 0) this._rootObjects.splice(rootIdx, 1);
    this._objectsById.delete(go.id);
    this._componentCacheDirty = true;
  }

  createGameObject(options = {}) {
    if (this._disposed) throw new Error('SceneGraphWorld 已销毁');
    const go = new GameObject({ ...options, transformStore: this._transformStore });
    const parentTarget = options.parent || null;
    this.addGameObject(go, parentTarget, options.worldPositionStays === true);
    return go;
  }

  flushTransforms() {
    if (this._disposed) return 0;
    return this._transformStore.updateWorldMatrices();
  }

  addGameObject(gameObject, parent = null, worldPositionStays = false) {
    if (this._disposed) throw new Error('SceneGraphWorld 已销毁');
    if (!(gameObject instanceof GameObject)) {
      throw new Error('addGameObject 需要传入 GameObject 实例');
    }
    this._registerSubtree(gameObject);
    if (parent) {
      const parentGo = parent instanceof GameObject ? parent : parent.gameObject;
      if (parentGo && !this._objectsById.has(parentGo.id)) {
        this.addGameObject(parentGo, null, false);
      }
      gameObject.transform.setParent(parent, worldPositionStays);
    } else if (!gameObject.transform.parent && this._rootObjects.indexOf(gameObject) < 0) {
      this._rootObjects.push(gameObject);
    }
    gameObject._recomputeHierarchyActive();
    this._componentCacheDirty = true;
    return gameObject;
  }

  removeGameObject(gameObjectOrId) {
    const go = typeof gameObjectOrId === 'string' ? this._objectsById.get(gameObjectOrId) : gameObjectOrId;
    if (!go) return false;
    go.destroy();
    return true;
  }

  findById(id) {
    return this._objectsById.get(String(id || '')) || null;
  }

  findByName(name) {
    const target = String(name || '');
    for (const go of this._objectsById.values()) {
      if (!go.isDestroyed && go.name === target) return go;
    }
    return null;
  }

  findByTag(tag, out = []) {
    out.length = 0;
    const target = String(tag || '');
    for (const go of this._objectsById.values()) {
      if (!go.isDestroyed && go.tag === target) out.push(go);
    }
    return out;
  }

  /**
   * 根节点一键 FP64 原点漂移：仅平移 parent === null 的根节点，整棵父子链自动零误差平移（杜绝双倍偏移）。
   */
  applyOriginShift(dx, dy, dz) {
    const sx = sanitizeFinite(dx, 0);
    const sy = sanitizeFinite(dy, 0);
    const sz = sanitizeFinite(dz, 0);
    for (let i = 0; i < this._rootObjects.length; i += 1) {
      const root = this._rootObjects[i];
      if (!root.isDestroyed && root.transform.parent === null) {
        root.transform.applyOriginShift(sx, sy, sz);
      }
    }
    this._originShiftEpoch += 1;
    this._originShiftTotal[0] += sx;
    this._originShiftTotal[1] += sy;
    this._originShiftTotal[2] += sz;
    return this._originShiftEpoch;
  }

  _rebuildActiveComponentCache() {
    if (!this._componentCacheDirty) return;
    const buf = this._activeComponentsBuffer;
    buf.length = 0;
    const visit = (go) => {
      if (!go || go.isDestroyed || !go.activeInHierarchy) return;
      const comps = go.components;
      for (let i = 0; i < comps.length; i += 1) {
        const c = comps[i];
        if (c.isActiveAndEnabled) buf.push(c);
      }
      const children = go.transform.children;
      for (let i = 0; i < children.length; i += 1) {
        if (children[i].gameObject) visit(children[i].gameObject);
      }
    };
    for (let i = 0; i < this._rootObjects.length; i += 1) {
      visit(this._rootObjects[i]);
    }
    this._componentCacheDirty = false;
  }

  flushPendingStarts() {
    this._rebuildActiveComponentCache();
    const buf = this._activeComponentsBuffer;
    let startedCount = 0;
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i]._invokeStartIfNeeded()) startedCount += 1;
    }
    return startedCount;
  }

  stepFixed(fixedDeltaSeconds) {
    if (this._disposed) return;
    const fdt = Math.max(0, sanitizeFinite(fixedDeltaSeconds, 1 / 60));
    this.flushPendingStarts();
    const buf = this._activeComponentsBuffer;
    for (let i = 0; i < buf.length; i += 1) {
      const comp = buf[i];
      if (comp.isActiveAndEnabled && typeof comp.fixedUpdate === 'function') {
        comp.fixedUpdate(fdt);
      }
    }
    this._fixedSteps += 1;
  }

  stepUpdate(deltaSeconds) {
    if (this._disposed) return;
    const dt = Math.max(0, sanitizeFinite(deltaSeconds, 1 / 60));
    this.flushPendingStarts();
    const buf = this._activeComponentsBuffer;
    for (let i = 0; i < buf.length; i += 1) {
      const comp = buf[i];
      if (comp.isActiveAndEnabled && typeof comp.update === 'function') {
        comp.update(dt);
      }
    }
    this._updateFrames += 1;
  }

  stepLateUpdate(deltaSeconds) {
    if (this._disposed) return;
    const dt = Math.max(0, sanitizeFinite(deltaSeconds, 1 / 60));
    this._rebuildActiveComponentCache();
    const buf = this._activeComponentsBuffer;
    for (let i = 0; i < buf.length; i += 1) {
      const comp = buf[i];
      if (comp.isActiveAndEnabled && typeof comp.lateUpdate === 'function') {
        comp.lateUpdate(dt);
      }
    }
    this._lateUpdateFrames += 1;
  }

  getStats() {
    this._rebuildActiveComponentCache();
    return {
      worldName: this.worldName,
      rootCount: this._rootObjects.length,
      objectCount: this._objectsById.size,
      activeComponentCount: this._activeComponentsBuffer.length,
      originShiftEpoch: this._originShiftEpoch,
      fixedSteps: this._fixedSteps,
      updateFrames: this._updateFrames,
      lateUpdateFrames: this._lateUpdateFrames,
      disposed: this._disposed,
    };
  }

  dispose() {
    if (this._disposed) return;
    while (this._rootObjects.length > 0) {
      this._rootObjects[this._rootObjects.length - 1].destroy();
    }
    this._objectsById.clear();
    this._activeComponentsBuffer.length = 0;
    this._transformStore.clear();
    this._disposed = true;
  }
}

export function createSceneGraphWorld(options = {}) {
  return new SceneGraphWorld(options);
}
