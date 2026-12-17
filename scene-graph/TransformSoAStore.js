// TransformSoAStore.js — FTCommonTools/scene-graph L0 层级连续变换存储（DenseSoAStore + 16B 对齐连续 TypedArray + 深度拓扑线性批算世界矩阵）。
// 零 DOM、零 Three.js、零跨模块 import、零递归爆栈、稳态热路径零 GC，天然对接 WorkerJobSystem / InstancedMesh / WebGPU StorageBuffer。

import { DenseSoAStore } from './DenseSoAStore.js';
import { computeDenseTransformWorldRow, sanitizeFinite } from './TransformMath.js';

const IDENTITY_MAT4 = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

const TRANSFORM_SOA_SCHEMA = Object.freeze({
  localPosition: { type: 'f32', components: 3, defaultValue: [0, 0, 0] },
  localPositionF64: { type: 'f64', components: 3, defaultValue: [0, 0, 0] },
  localRotation: { type: 'f32', components: 4, defaultValue: [0, 0, 0, 1] },
  localScale: { type: 'f32', components: 3, defaultValue: [1, 1, 1] },
  worldPosition: { type: 'f32', components: 3, defaultValue: [0, 0, 0] },
  worldPositionF64: { type: 'f64', components: 3, defaultValue: [0, 0, 0] },
  worldRotation: { type: 'f32', components: 4, defaultValue: [0, 0, 0, 1] },
  worldScale: { type: 'f32', components: 3, defaultValue: [1, 1, 1] },
  worldMatrix: { type: 'f32', components: 16, defaultValue: IDENTITY_MAT4 },
  parentDenseIndex: { type: 'i32', components: 1, defaultValue: -1 },
  parentEntityId: { type: 'i32', components: 1, defaultValue: -1 },
  firstChildEntity: { type: 'i32', components: 1, defaultValue: -1 },
  nextSiblingEntity: { type: 'i32', components: 1, defaultValue: -1 },
  prevSiblingEntity: { type: 'i32', components: 1, defaultValue: -1 },
  depth: { type: 'i32', components: 1, defaultValue: 0 },
  dirtyFlags: { type: 'u8', components: 1, defaultValue: 1 },
  worldRevision: { type: 'u32', components: 1, defaultValue: 0 },
});

/** 连续变换存储（按 depth 深度拓扑排序线性批算 worldMatrix，循环父子检测，swap-remove 同步修正 parentDenseIndex）。 */
export class TransformSoAStore {
  constructor(options = {}) {
    this._nextAutoEntityId = 1;
    this._topologyDirty = true;
    this._maxDepth = 0;
    this._workStack = new Int32Array(64);
    this._sortedDenseOrder = new Int32Array(64);
    this._depthCounts = new Int32Array(32);
    this._depthOffsets = new Int32Array(32);
    this._soa = new DenseSoAStore(TRANSFORM_SOA_SCHEMA, {
      initialCapacity: options.initialCapacity || 64,
      initialSparseCapacity: options.initialSparseCapacity || 128,
      onSwapMove: (_movedEntityId, _fromDense, toDense) => {
        this._syncChildrenParentDenseIndex(toDense);
        this._topologyDirty = true;
      },
    });
  }

  get count() { return this._soa.count; }
  get capacity() { return this._soa.capacity; }
  get maxDepth() { return this._maxDepth; }
  get denseStore() { return this._soa; }

  has(entityId) { return this._soa.has(entityId); }
  getDenseIndex(entityId) { return this._soa.getDenseIndex(entityId); }
  getEntityId(denseIndex) { return this._soa.getEntityId(denseIndex); }
  getFieldArray(fieldName) { return this._soa.getFieldArray(fieldName); }
  getBackingBuffer(fieldName) { return this._soa.getBackingBuffer(fieldName); }
  forEachDense(callback) { this._soa.forEachDense(callback); }

  _ensureWorkStack(required) {
    if (required <= this._workStack.length) return;
    let next = this._workStack.length;
    while (next < required) next *= 2;
    const grown = new Int32Array(next);
    grown.set(this._workStack);
    this._workStack = grown;
  }

  _syncChildrenParentDenseIndex(parentDense) {
    const firstChild = this._soa.getFieldArray('firstChildEntity');
    const nextSibling = this._soa.getFieldArray('nextSiblingEntity');
    const parentDenseArr = this._soa.getFieldArray('parentDenseIndex');
    let childId = firstChild[parentDense];
    while (childId !== -1) {
      const childDense = this._soa.getDenseIndex(childId);
      if (childDense < 0) break;
      parentDenseArr[childDense] = parentDense;
      childId = nextSibling[childDense];
    }
  }

  allocate(entityId = null) {
    const resolvedId = entityId === null || entityId === undefined ? this._nextAutoEntityId++ : entityId;
    if (resolvedId >= this._nextAutoEntityId) this._nextAutoEntityId = resolvedId + 1;
    const denseIndex = this._soa.allocate(resolvedId);
    this._topologyDirty = true;
    return { entityId: resolvedId, denseIndex };
  }

  allocateEntity(entityId = null) { return this.allocate(entityId).entityId; }

  _unlinkFromParent(entityId, denseIndex) {
    const parentEntityArr = this._soa.getFieldArray('parentEntityId');
    const oldParentId = parentEntityArr[denseIndex];
    if (oldParentId === -1) return;
    const parentDenseArr = this._soa.getFieldArray('parentDenseIndex');
    const firstChild = this._soa.getFieldArray('firstChildEntity');
    const nextSibling = this._soa.getFieldArray('nextSiblingEntity');
    const prevSibling = this._soa.getFieldArray('prevSiblingEntity');
    const oldParentDense = this._soa.getDenseIndex(oldParentId);
    const prevId = prevSibling[denseIndex];
    const nextId = nextSibling[denseIndex];

    if (prevId !== -1) {
      const prevDense = this._soa.getDenseIndex(prevId);
      if (prevDense >= 0) nextSibling[prevDense] = nextId;
    } else if (oldParentDense >= 0 && firstChild[oldParentDense] === entityId) {
      firstChild[oldParentDense] = nextId;
    }
    if (nextId !== -1) {
      const nextDense = this._soa.getDenseIndex(nextId);
      if (nextDense >= 0) prevSibling[nextDense] = prevId;
    }
    parentEntityArr[denseIndex] = -1; parentDenseArr[denseIndex] = -1;
    prevSibling[denseIndex] = -1; nextSibling[denseIndex] = -1;
  }

  free(entityId) {
    const denseIndex = this._soa.getDenseIndex(entityId);
    if (denseIndex < 0) return false;
    this._unlinkFromParent(entityId, denseIndex);
    const firstChild = this._soa.getFieldArray('firstChildEntity');
    while (firstChild[denseIndex] !== -1) this.setParent(firstChild[denseIndex], -1);
    const removed = this._soa.free(entityId);
    this._topologyDirty = true;
    return removed;
  }

  getParentEntityId(entityId) { const d = this._soa.getDenseIndex(entityId); return d >= 0 ? this._soa.getFieldArray('parentEntityId')[d] : -1; }
  getDepth(entityId) { const d = this._soa.getDenseIndex(entityId); return d >= 0 ? this._soa.getFieldArray('depth')[d] : -1; }
  isDirty(entityId) { const d = this._soa.getDenseIndex(entityId); return d >= 0 ? this._soa.getFieldArray('dirtyFlags')[d] !== 0 : false; }
  getWorldRevision(entityId) { const d = this._soa.getDenseIndex(entityId); return d >= 0 ? this._soa.getFieldArray('worldRevision')[d] : 0; }

  isAncestorOf(ancestorId, candidateId) {
    if (!this._soa.has(ancestorId) || !this._soa.has(candidateId)) return false;
    const parentEntityArr = this._soa.getFieldArray('parentEntityId');
    let cursor = candidateId;
    while (cursor !== -1) {
      if (cursor === ancestorId) return true;
      const d = this._soa.getDenseIndex(cursor);
      if (d < 0) break;
      cursor = parentEntityArr[d];
    }
    return false;
  }

  setParent(childId, nextParentId = -1) {
    const childDense = this._soa.getDenseIndex(childId);
    if (childDense < 0) throw new Error(`TransformSoAStore.setParent 未知子节点：${childId}`);
    const parentId = nextParentId === null || nextParentId === undefined || nextParentId < 0 ? -1 : nextParentId;
    const parentEntityArr = this._soa.getFieldArray('parentEntityId');
    if (parentEntityArr[childDense] === parentId) return this;
    if (parentId !== -1) {
      if (!this._soa.has(parentId)) throw new Error(`TransformSoAStore.setParent 未知父节点：${parentId}`);
      if (parentId === childId || this.isAncestorOf(childId, parentId)) {
        throw new Error('TransformSoAStore.setParent 禁止构造循环父子链');
      }
    }

    this._unlinkFromParent(childId, childDense);
    const parentDenseArr = this._soa.getFieldArray('parentDenseIndex');
    const firstChild = this._soa.getFieldArray('firstChildEntity');
    const nextSibling = this._soa.getFieldArray('nextSiblingEntity');
    const prevSibling = this._soa.getFieldArray('prevSiblingEntity');
    const depthArr = this._soa.getFieldArray('depth');
    const dirtyArr = this._soa.getFieldArray('dirtyFlags');

    let parentDepth = -1;
    if (parentId !== -1) {
      const parentDense = this._soa.getDenseIndex(parentId);
      parentEntityArr[childDense] = parentId;
      parentDenseArr[childDense] = parentDense;
      const prevHead = firstChild[parentDense];
      nextSibling[childDense] = prevHead;
      prevSibling[childDense] = -1;
      if (prevHead !== -1) prevSibling[this._soa.getDenseIndex(prevHead)] = childId;
      firstChild[parentDense] = childId;
      parentDepth = depthArr[parentDense];
    }

    // 迭代更新整棵子树深度与脏标记（零递归爆栈）
    depthArr[childDense] = parentDepth + 1;
    dirtyArr[childDense] = 1;
    let top = 0;
    this._workStack[top++] = childId;
    while (top > 0) {
      const currDense = this._soa.getDenseIndex(this._workStack[--top]);
      const nextDepth = depthArr[currDense] + 1;
      let subId = firstChild[currDense];
      while (subId !== -1) {
        const subDense = this._soa.getDenseIndex(subId);
        depthArr[subDense] = nextDepth;
        dirtyArr[subDense] = 1;
        this._ensureWorkStack(top + 1);
        this._workStack[top++] = subId;
        subId = nextSibling[subDense];
      }
    }
    this._topologyDirty = true;
    return this;
  }

  markDirty(entityId) {
    const startDense = this._soa.getDenseIndex(entityId);
    if (startDense < 0) return;
    const dirtyArr = this._soa.getFieldArray('dirtyFlags');
    if (dirtyArr[startDense] === 1) return;
    const firstChild = this._soa.getFieldArray('firstChildEntity');
    const nextSibling = this._soa.getFieldArray('nextSiblingEntity');
    let top = 0;
    dirtyArr[startDense] = 1;
    this._workStack[top++] = startDense;
    while (top > 0) {
      const currDense = this._workStack[--top];
      let subId = firstChild[currDense];
      while (subId !== -1) {
        const subDense = this._soa.getDenseIndex(subId);
        if (subDense >= 0 && dirtyArr[subDense] === 0) {
          dirtyArr[subDense] = 1;
          this._ensureWorkStack(top + 1);
          this._workStack[top++] = subDense;
        }
        subId = nextSibling[subDense];
      }
    }
  }

  setLocalPosition(entityId, x, y, z) {
    const d = this._soa.getDenseIndex(entityId);
    if (d < 0) return this;
    const sx = sanitizeFinite(x, 0), sy = sanitizeFinite(y, 0), sz = sanitizeFinite(z, 0), o3 = d * 3;
    const lp32 = this._soa.getFieldArray('localPosition');
    const lp64 = this._soa.getFieldArray('localPositionF64');
    lp32[o3] = sx; lp32[o3 + 1] = sy; lp32[o3 + 2] = sz;
    lp64[o3] = sx; lp64[o3 + 1] = sy; lp64[o3 + 2] = sz;
    this.markDirty(entityId);
    return this;
  }

  setLocalRotation(entityId, x, y, z, w) {
    const d = this._soa.getDenseIndex(entityId);
    if (d < 0) return this;
    const qx = sanitizeFinite(x, 0), qy = sanitizeFinite(y, 0), qz = sanitizeFinite(z, 0), qw = sanitizeFinite(w, 1);
    const len = Math.hypot(qx, qy, qz, qw);
    const lr = this._soa.getFieldArray('localRotation'), o4 = d * 4;
    if (len <= 1e-12) { lr[o4] = 0; lr[o4 + 1] = 0; lr[o4 + 2] = 0; lr[o4 + 3] = 1; }
    else { const inv = 1 / len; lr[o4] = qx * inv; lr[o4 + 1] = qy * inv; lr[o4 + 2] = qz * inv; lr[o4 + 3] = qw * inv; }
    this.markDirty(entityId);
    return this;
  }

  setLocalScale(entityId, x, y, z) {
    const d = this._soa.getDenseIndex(entityId);
    if (d < 0) return this;
    const ls = this._soa.getFieldArray('localScale'), o3 = d * 3;
    ls[o3] = sanitizeFinite(x, 1); ls[o3 + 1] = sanitizeFinite(y, 1); ls[o3 + 2] = sanitizeFinite(z, 1);
    this.markDirty(entityId);
    return this;
  }

  _rebuildDepthOrder() {
    const count = this._soa.count;
    const depthArr = this._soa.getFieldArray('depth');
    if (this._sortedDenseOrder.length < count) this._sortedDenseOrder = new Int32Array(Math.max(count, this._soa.capacity));
    let maxD = 0;
    for (let d = 0; d < count; d += 1) if (depthArr[d] > maxD) maxD = depthArr[d];
    this._maxDepth = maxD;
    const bucketLen = maxD + 1;
    if (this._depthCounts.length < bucketLen) {
      const nextLen = Math.max(bucketLen, this._depthCounts.length * 2);
      this._depthCounts = new Int32Array(nextLen);
      this._depthOffsets = new Int32Array(nextLen);
    }
    this._depthCounts.fill(0, 0, bucketLen);
    for (let d = 0; d < count; d += 1) this._depthCounts[depthArr[d]] += 1;
    let running = 0;
    for (let lv = 0; lv < bucketLen; lv += 1) { this._depthOffsets[lv] = running; running += this._depthCounts[lv]; }
    for (let d = 0; d < count; d += 1) this._sortedDenseOrder[this._depthOffsets[depthArr[d]]++] = d;
    this._topologyDirty = false;
  }

  ensureWorldUpdated(entityId) {
    const startDense = this._soa.getDenseIndex(entityId);
    if (startDense < 0) return;
    const dirtyArr = this._soa.getFieldArray('dirtyFlags');
    if (dirtyArr[startDense] === 0) return;
    const parentDenseArr = this._soa.getFieldArray('parentDenseIndex');
    let top = 0, cursor = startDense;
    while (cursor >= 0 && dirtyArr[cursor] !== 0) {
      this._ensureWorkStack(top + 1);
      this._workStack[top++] = cursor;
      cursor = parentDenseArr[cursor];
    }
    const s = this._soa;
    const lp32 = s.getFieldArray('localPosition'), lp64 = s.getFieldArray('localPositionF64');
    const lr = s.getFieldArray('localRotation'), ls = s.getFieldArray('localScale');
    const wp32 = s.getFieldArray('worldPosition'), wp64 = s.getFieldArray('worldPositionF64');
    const wr = s.getFieldArray('worldRotation'), ws = s.getFieldArray('worldScale');
    const wm = s.getFieldArray('worldMatrix'), rev = s.getFieldArray('worldRevision');
    while (top > 0) computeDenseTransformWorldRow(this._workStack[--top], lp32, lp64, lr, ls, wp32, wp64, wr, ws, wm, parentDenseArr, dirtyArr, rev);
  }

  updateWorldMatrices() {
    const count = this._soa.count;
    if (count === 0) return 0;
    if (this._topologyDirty) this._rebuildDepthOrder();
    const s = this._soa, order = this._sortedDenseOrder;
    const lp32 = s.getFieldArray('localPosition'), lp64 = s.getFieldArray('localPositionF64');
    const lr = s.getFieldArray('localRotation'), ls = s.getFieldArray('localScale');
    const wp32 = s.getFieldArray('worldPosition'), wp64 = s.getFieldArray('worldPositionF64');
    const wr = s.getFieldArray('worldRotation'), ws = s.getFieldArray('worldScale');
    const wm = s.getFieldArray('worldMatrix'), pd = s.getFieldArray('parentDenseIndex');
    const dirty = s.getFieldArray('dirtyFlags'), rev = s.getFieldArray('worldRevision');
    let updated = 0;
    for (let k = 0; k < count; k += 1) {
      const d = order[k];
      if (dirty[d] === 0) continue;
      computeDenseTransformWorldRow(d, lp32, lp64, lr, ls, wp32, wp64, wr, ws, wm, pd, dirty, rev);
      updated += 1;
    }
    return updated;
  }

  getWorldMatrixView(entityId) {
    this.ensureWorldUpdated(entityId);
    const d = this._soa.getDenseIndex(entityId);
    return d >= 0 ? this._soa.getFieldArray('worldMatrix').subarray(d * 16, d * 16 + 16) : null;
  }

  clear() { this._soa.clear(); this._maxDepth = 0; this._topologyDirty = true; }
}

export function createTransformSoAStore(options = {}) {
  return new TransformSoAStore(options);
}
