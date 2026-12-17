// Transform.js — FTCommonTools/scene-graph 唯一父子链与 Hybrid OOP-Facade 变换组件（底层直连 TransformSoAStore 16B 连续存储，零 Three.js、零 DOM、热路径零 GC）。

import {
  sanitizeFinite,
  normalizeQuatInto,
  multiplyQuatInto,
  rotateVec3ByQuatInto,
  basisToQuatInto,
  readVec3Args,
} from './TransformMath.js';
import { TransformSoAStore } from './TransformSoAStore.js';

const DEFAULT_STANDALONE_STORE = new TransformSoAStore({ initialCapacity: 64 });
const SCRATCH_VEC3 = new Float64Array(3);
const SCRATCH_QUAT = new Float64Array(4);
const SCRATCH_QUAT_INV = new Float64Array(4);
const EMPTY_VEC3 = new Float64Array([0, 0, 0]);
const EMPTY_QUAT = new Float32Array([0, 0, 0, 1]);
const EMPTY_SCALE = new Float32Array([1, 1, 1]);
const EMPTY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function writeVec3SliceOut(arr, offset, out) {
  if (!out) return { x: arr[offset], y: arr[offset + 1], z: arr[offset + 2] };
  if (ArrayBuffer.isView(out) || Array.isArray(out)) {
    out[0] = arr[offset]; out[1] = arr[offset + 1]; out[2] = arr[offset + 2];
    return out;
  }
  out.x = arr[offset]; out.y = arr[offset + 1]; out.z = arr[offset + 2];
  return out;
}

function writeQuatSliceOut(arr, offset, out) {
  if (!out) return { x: arr[offset], y: arr[offset + 1], z: arr[offset + 2], w: arr[offset + 3] };
  if (ArrayBuffer.isView(out) || Array.isArray(out)) {
    out[0] = arr[offset]; out[1] = arr[offset + 1]; out[2] = arr[offset + 2]; out[3] = arr[offset + 3];
    return out;
  }
  out.x = arr[offset]; out.y = arr[offset + 1]; out.z = arr[offset + 2]; out.w = arr[offset + 3];
  return out;
}

/**
 * Unity 风格 Transform 薄 Facade：持有 TransformSoAStore 实体句柄槽位，100% 保持既有 OOP API 兼容。
 */
export class Transform {
  constructor(gameObject = null, options = {}) {
    this.gameObject = gameObject;
    this._parent = null;
    this._children = [];
    this._boneSocketBinding = null;
    this._disposed = false;

    this._store = options.transformStore instanceof TransformSoAStore
      ? options.transformStore
      : DEFAULT_STANDALONE_STORE;
    this._entityId = this._store.allocateEntity(options.entityId);

    if (options.position) this.setLocalPosition(options.position);
    if (options.rotation) this.setLocalRotation(options.rotation);
    if (options.scale) this.setLocalScale(options.scale);
    if (options.boneSocketBinding) this.setBoneSocketBinding(options.boneSocketBinding);
  }

  get parent() { return this._parent; }
  get children() { return this._children; }
  get childCount() { return this._children.length; }
  get soaStore() { return this._store; }
  get soaEntityId() { return this._entityId; }
  get denseIndex() { return this._store.getDenseIndex(this._entityId); }
  get isWorldDirty() { return this._store.isDirty(this._entityId); }
  get worldRevision() { return this._store.getWorldRevision(this._entityId); }

  get localPosition() {
    const d = this._store.getDenseIndex(this._entityId);
    return d >= 0 ? this._store.getFieldArray('localPositionF64').subarray(d * 3, d * 3 + 3) : EMPTY_VEC3;
  }

  get localRotation() {
    const d = this._store.getDenseIndex(this._entityId);
    return d >= 0 ? this._store.getFieldArray('localRotation').subarray(d * 4, d * 4 + 4) : EMPTY_QUAT;
  }

  get localScale() {
    const d = this._store.getDenseIndex(this._entityId);
    return d >= 0 ? this._store.getFieldArray('localScale').subarray(d * 3, d * 3 + 3) : EMPTY_SCALE;
  }

  /** @internal 将当前节点及整棵子树迁移至目标 TransformSoAStore，确保同 World 共用连续内存 */
  _bindStore(nextStore) {
    if (!(nextStore instanceof TransformSoAStore) || nextStore === this._store || this._disposed) return;
    const oldStore = this._store;
    const oldId = this._entityId;
    const oldDense = oldStore.getDenseIndex(oldId);

    let lx = 0, ly = 0, lz = 0;
    let rx = 0, ry = 0, rz = 0, rw = 1;
    let sx = 1, sy = 1, sz = 1;
    if (oldDense >= 0) {
      const lp64 = oldStore.getFieldArray('localPositionF64');
      const lr = oldStore.getFieldArray('localRotation');
      const ls = oldStore.getFieldArray('localScale');
      lx = lp64[oldDense * 3]; ly = lp64[oldDense * 3 + 1]; lz = lp64[oldDense * 3 + 2];
      rx = lr[oldDense * 4]; ry = lr[oldDense * 4 + 1]; rz = lr[oldDense * 4 + 2]; rw = lr[oldDense * 4 + 3];
      sx = ls[oldDense * 3]; sy = ls[oldDense * 3 + 1]; sz = ls[oldDense * 3 + 2];
    }

    const nextId = nextStore.allocateEntity();
    nextStore.setLocalPosition(nextId, lx, ly, lz);
    nextStore.setLocalRotation(nextId, rx, ry, rz, rw);
    nextStore.setLocalScale(nextId, sx, sy, sz);

    oldStore.free(oldId);
    this._store = nextStore;
    this._entityId = nextId;

    if (this._parent && this._parent._store === nextStore) {
      nextStore.setParent(nextId, this._parent._entityId);
    }
    for (let i = 0; i < this._children.length; i += 1) {
      this._children[i]._bindStore(nextStore);
    }
  }

  markWorldDirty() {
    this._store.markDirty(this._entityId);
  }

  isAncestorOf(candidate) {
    let cursor = candidate;
    while (cursor) {
      if (cursor === this) return true;
      cursor = cursor._parent;
    }
    return false;
  }

  setParent(nextParent, worldPositionStays = true) {
    const targetParent = nextParent && nextParent.transform instanceof Transform ? nextParent.transform : nextParent || null;
    if (targetParent === this._parent) return this;
    if (targetParent === this || (targetParent && this.isAncestorOf(targetParent))) {
      throw new Error('Transform.setParent 禁止构造循环父子链');
    }

    let savedPosX = 0, savedPosY = 0, savedPosZ = 0;
    let savedRotX = 0, savedRotY = 0, savedRotZ = 0, savedRotW = 1;
    let savedSclX = 1, savedSclY = 1, savedSclZ = 1;
    if (worldPositionStays) {
      this._store.ensureWorldUpdated(this._entityId);
      const d = this._store.getDenseIndex(this._entityId);
      const wp64 = this._store.getFieldArray('worldPositionF64');
      const wr = this._store.getFieldArray('worldRotation');
      const ws = this._store.getFieldArray('worldScale');
      savedPosX = wp64[d * 3]; savedPosY = wp64[d * 3 + 1]; savedPosZ = wp64[d * 3 + 2];
      savedRotX = wr[d * 4]; savedRotY = wr[d * 4 + 1]; savedRotZ = wr[d * 4 + 2]; savedRotW = wr[d * 4 + 3];
      savedSclX = ws[d * 3]; savedSclY = ws[d * 3 + 1]; savedSclZ = ws[d * 3 + 2];
    }

    const oldParent = this._parent;
    if (oldParent) {
      const idx = oldParent._children.indexOf(this);
      if (idx >= 0) oldParent._children.splice(idx, 1);
    }

    this._parent = targetParent;
    if (targetParent) {
      if (targetParent._store !== this._store) {
        this._bindStore(targetParent._store);
      }
      targetParent._children.push(this);
      this._store.setParent(this._entityId, targetParent._entityId);
    } else {
      this._store.setParent(this._entityId, -1);
    }

    if (worldPositionStays) {
      if (targetParent) {
        targetParent._store.ensureWorldUpdated(targetParent._entityId);
        const pd = targetParent._store.getDenseIndex(targetParent._entityId);
        const pPos = targetParent._store.getFieldArray('worldPositionF64');
        const pRot = targetParent._store.getFieldArray('worldRotation');
        const pScl = targetParent._store.getFieldArray('worldScale');
        const p3 = pd * 3, p4 = pd * 4;

        SCRATCH_QUAT_INV[0] = -pRot[p4]; SCRATCH_QUAT_INV[1] = -pRot[p4 + 1];
        SCRATCH_QUAT_INV[2] = -pRot[p4 + 2]; SCRATCH_QUAT_INV[3] = pRot[p4 + 3];
        rotateVec3ByQuatInto(savedPosX - pPos[p3], savedPosY - pPos[p3 + 1], savedPosZ - pPos[p3 + 2], SCRATCH_QUAT_INV, SCRATCH_VEC3);

        this._store.setLocalPosition(
          this._entityId,
          Math.abs(pScl[p3]) > 1e-12 ? SCRATCH_VEC3[0] / pScl[p3] : 0,
          Math.abs(pScl[p3 + 1]) > 1e-12 ? SCRATCH_VEC3[1] / pScl[p3 + 1] : 0,
          Math.abs(pScl[p3 + 2]) > 1e-12 ? SCRATCH_VEC3[2] / pScl[p3 + 2] : 0
        );
        SCRATCH_QUAT[0] = savedRotX; SCRATCH_QUAT[1] = savedRotY; SCRATCH_QUAT[2] = savedRotZ; SCRATCH_QUAT[3] = savedRotW;
        multiplyQuatInto(SCRATCH_QUAT_INV, SCRATCH_QUAT, SCRATCH_QUAT);
        this._store.setLocalRotation(this._entityId, SCRATCH_QUAT[0], SCRATCH_QUAT[1], SCRATCH_QUAT[2], SCRATCH_QUAT[3]);
        this._store.setLocalScale(
          this._entityId,
          Math.abs(pScl[p3]) > 1e-12 ? savedSclX / pScl[p3] : savedSclX,
          Math.abs(pScl[p3 + 1]) > 1e-12 ? savedSclY / pScl[p3 + 1] : savedSclY,
          Math.abs(pScl[p3 + 2]) > 1e-12 ? savedSclZ / pScl[p3 + 2] : savedSclZ
        );
      } else {
        this._store.setLocalPosition(this._entityId, savedPosX, savedPosY, savedPosZ);
        this._store.setLocalRotation(this._entityId, savedRotX, savedRotY, savedRotZ, savedRotW);
        this._store.setLocalScale(this._entityId, savedSclX, savedSclY, savedSclZ);
      }
    }

    if (this.gameObject && typeof this.gameObject._onParentHierarchyChanged === 'function') {
      this.gameObject._onParentHierarchyChanged(oldParent, targetParent);
    }
    return this;
  }

  setLocalPosition(x, y, z) {
    readVec3Args(x, y, z, SCRATCH_VEC3);
    this._store.setLocalPosition(this._entityId, SCRATCH_VEC3[0], SCRATCH_VEC3[1], SCRATCH_VEC3[2]);
    return this;
  }

  setLocalRotation(x, y, z, w) {
    if (x && typeof x === 'object') {
      if (ArrayBuffer.isView(x) || Array.isArray(x)) {
        this._store.setLocalRotation(this._entityId, x[0], x[1], x[2], x[3]);
      } else {
        this._store.setLocalRotation(this._entityId, x.x, x.y, x.z, x.w);
      }
    } else {
      this._store.setLocalRotation(this._entityId, x, y, z, w);
    }
    return this;
  }

  setLocalScale(x, y, z) {
    if (typeof x === 'number' && y === undefined && z === undefined) {
      const s = sanitizeFinite(x, 1);
      this._store.setLocalScale(this._entityId, s, s, s);
    } else {
      readVec3Args(x, y, z, SCRATCH_VEC3);
      this._store.setLocalScale(this._entityId, SCRATCH_VEC3[0], SCRATCH_VEC3[1], SCRATCH_VEC3[2]);
    }
    return this;
  }

  setWorldPosition(x, y, z) {
    readVec3Args(x, y, z, SCRATCH_VEC3);
    if (!this._parent) {
      this._store.setLocalPosition(this._entityId, SCRATCH_VEC3[0], SCRATCH_VEC3[1], SCRATCH_VEC3[2]);
    } else {
      this._parent._store.ensureWorldUpdated(this._parent._entityId);
      const pd = this._parent._store.getDenseIndex(this._parent._entityId);
      const pPos = this._parent._store.getFieldArray('worldPositionF64');
      const pRot = this._parent._store.getFieldArray('worldRotation');
      const pScl = this._parent._store.getFieldArray('worldScale');
      const p3 = pd * 3, p4 = pd * 4;
      SCRATCH_QUAT_INV[0] = -pRot[p4]; SCRATCH_QUAT_INV[1] = -pRot[p4 + 1];
      SCRATCH_QUAT_INV[2] = -pRot[p4 + 2]; SCRATCH_QUAT_INV[3] = pRot[p4 + 3];
      rotateVec3ByQuatInto(SCRATCH_VEC3[0] - pPos[p3], SCRATCH_VEC3[1] - pPos[p3 + 1], SCRATCH_VEC3[2] - pPos[p3 + 2], SCRATCH_QUAT_INV, SCRATCH_VEC3);
      this._store.setLocalPosition(
        this._entityId,
        Math.abs(pScl[p3]) > 1e-12 ? SCRATCH_VEC3[0] / pScl[p3] : 0,
        Math.abs(pScl[p3 + 1]) > 1e-12 ? SCRATCH_VEC3[1] / pScl[p3 + 1] : 0,
        Math.abs(pScl[p3 + 2]) > 1e-12 ? SCRATCH_VEC3[2] / pScl[p3 + 2] : 0
      );
    }
    return this;
  }

  translate(dx, dy, dz, space = 'local') {
    const x = sanitizeFinite(dx, 0), y = sanitizeFinite(dy, 0), z = sanitizeFinite(dz, 0);
    if (space === 'world') {
      this._store.ensureWorldUpdated(this._entityId);
      const d = this._store.getDenseIndex(this._entityId);
      const wp64 = this._store.getFieldArray('worldPositionF64');
      return this.setWorldPosition(wp64[d * 3] + x, wp64[d * 3 + 1] + y, wp64[d * 3 + 2] + z);
    }
    const d = this._store.getDenseIndex(this._entityId);
    if (d < 0) return this;
    const lr = this._store.getFieldArray('localRotation');
    const lp64 = this._store.getFieldArray('localPositionF64');
    SCRATCH_QUAT[0] = lr[d * 4]; SCRATCH_QUAT[1] = lr[d * 4 + 1]; SCRATCH_QUAT[2] = lr[d * 4 + 2]; SCRATCH_QUAT[3] = lr[d * 4 + 3];
    rotateVec3ByQuatInto(x, y, z, SCRATCH_QUAT, SCRATCH_VEC3);
    this._store.setLocalPosition(this._entityId, lp64[d * 3] + SCRATCH_VEC3[0], lp64[d * 3 + 1] + SCRATCH_VEC3[1], lp64[d * 3 + 2] + SCRATCH_VEC3[2]);
    return this;
  }

  lookAt(targetPos, upPos = null) {
    this._store.ensureWorldUpdated(this._entityId);
    const d = this._store.getDenseIndex(this._entityId);
    if (d < 0) return this;
    const wp64 = this._store.getFieldArray('worldPositionF64');
    readVec3Args(targetPos, 0, 0, SCRATCH_VEC3);
    let fx = SCRATCH_VEC3[0] - wp64[d * 3], fy = SCRATCH_VEC3[1] - wp64[d * 3 + 1], fz = SCRATCH_VEC3[2] - wp64[d * 3 + 2];
    const fLen = Math.hypot(fx, fy, fz);
    if (fLen <= 1e-8) return this;
    fx /= fLen; fy /= fLen; fz /= fLen;

    let ux = 0, uy = 1, uz = 0;
    if (upPos) {
      readVec3Args(upPos, 0, 1, SCRATCH_VEC3);
      const uLen = Math.hypot(SCRATCH_VEC3[0], SCRATCH_VEC3[1], SCRATCH_VEC3[2]);
      if (uLen > 1e-8) { ux = SCRATCH_VEC3[0] / uLen; uy = SCRATCH_VEC3[1] / uLen; uz = SCRATCH_VEC3[2] / uLen; }
    }
    let rx = uy * fz - uz * fy, ry = uz * fx - ux * fz, rz = ux * fy - uy * fx;
    let rLen = Math.hypot(rx, ry, rz);
    if (rLen <= 1e-6) {
      ux = 0; uy = 0; uz = 1;
      rx = uy * fz - uz * fy; ry = uz * fx - ux * fz; rz = ux * fy - uy * fx;
      rLen = Math.max(1e-6, Math.hypot(rx, ry, rz));
    }
    rx /= rLen; ry /= rLen; rz /= rLen;
    basisToQuatInto(rx, ry, rz, fy * rz - fz * ry, fz * rx - fx * rz, fx * ry - fy * rx, fx, fy, fz, SCRATCH_QUAT);

    if (!this._parent) {
      this._store.setLocalRotation(this._entityId, SCRATCH_QUAT[0], SCRATCH_QUAT[1], SCRATCH_QUAT[2], SCRATCH_QUAT[3]);
    } else {
      this._parent._store.ensureWorldUpdated(this._parent._entityId);
      const pd = this._parent._store.getDenseIndex(this._parent._entityId);
      const pRot = this._parent._store.getFieldArray('worldRotation');
      SCRATCH_QUAT_INV[0] = -pRot[pd * 4]; SCRATCH_QUAT_INV[1] = -pRot[pd * 4 + 1];
      SCRATCH_QUAT_INV[2] = -pRot[pd * 4 + 2]; SCRATCH_QUAT_INV[3] = pRot[pd * 4 + 3];
      multiplyQuatInto(SCRATCH_QUAT_INV, SCRATCH_QUAT, SCRATCH_QUAT);
      this._store.setLocalRotation(this._entityId, SCRATCH_QUAT[0], SCRATCH_QUAT[1], SCRATCH_QUAT[2], SCRATCH_QUAT[3]);
    }
    return this;
  }

  applyOriginShift(dx, dy, dz) {
    const d = this._store.getDenseIndex(this._entityId);
    if (d < 0) return this;
    const lp64 = this._store.getFieldArray('localPositionF64');
    this._store.setLocalPosition(
      this._entityId,
      lp64[d * 3] + sanitizeFinite(dx, 0),
      lp64[d * 3 + 1] + sanitizeFinite(dy, 0),
      lp64[d * 3 + 2] + sanitizeFinite(dz, 0)
    );
    return this;
  }

  setBoneSocketBinding(binding) {
    if (!binding || typeof binding !== 'object' || !binding.socketName) {
      this._boneSocketBinding = null;
      return null;
    }
    this._boneSocketBinding = Object.freeze({
      skeletonId: String(binding.skeletonId || ''),
      socketName: String(binding.socketName),
      localOffset: Array.isArray(binding.localOffset)
        ? Object.freeze([sanitizeFinite(binding.localOffset[0], 0), sanitizeFinite(binding.localOffset[1], 0), sanitizeFinite(binding.localOffset[2], 0)])
        : Object.freeze([0, 0, 0]),
      localRotation: Array.isArray(binding.localRotation)
        ? Object.freeze([sanitizeFinite(binding.localRotation[0], 0), sanitizeFinite(binding.localRotation[1], 0), sanitizeFinite(binding.localRotation[2], 0), sanitizeFinite(binding.localRotation[3], 1)])
        : Object.freeze([0, 0, 0, 1]),
    });
    return this._boneSocketBinding;
  }

  clearBoneSocketBinding() { this._boneSocketBinding = null; }
  getBoneSocketBinding() { return this._boneSocketBinding; }

  getWorldPosition(out = null) {
    this._store.ensureWorldUpdated(this._entityId);
    const d = this._store.getDenseIndex(this._entityId);
    return d >= 0 ? writeVec3SliceOut(this._store.getFieldArray('worldPositionF64'), d * 3, out) : writeVec3SliceOut(EMPTY_VEC3, 0, out);
  }

  getWorldRotation(out = null) {
    this._store.ensureWorldUpdated(this._entityId);
    const d = this._store.getDenseIndex(this._entityId);
    return d >= 0 ? writeQuatSliceOut(this._store.getFieldArray('worldRotation'), d * 4, out) : writeQuatSliceOut(EMPTY_QUAT, 0, out);
  }

  getWorldScale(out = null) {
    this._store.ensureWorldUpdated(this._entityId);
    const d = this._store.getDenseIndex(this._entityId);
    return d >= 0 ? writeVec3SliceOut(this._store.getFieldArray('worldScale'), d * 3, out) : writeVec3SliceOut(EMPTY_SCALE, 0, out);
  }

  getWorldMatrix(out = null) {
    this._store.ensureWorldUpdated(this._entityId);
    const d = this._store.getDenseIndex(this._entityId);
    if (d < 0) return out ? (out.set(EMPTY_MAT4), out) : EMPTY_MAT4;
    const wm = this._store.getFieldArray('worldMatrix');
    const base = d * 16;
    if (!out) return wm.subarray(base, base + 16);
    for (let i = 0; i < 16; i += 1) out[i] = wm[base + i];
    return out;
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._store.free(this._entityId);
  }
}

export function createTransform(gameObject = null, options = {}) {
  return new Transform(gameObject, options);
}
