// Transform.js — FTCommonTools/scene-graph 唯一父子链与 FP64 脏标记变换组件（零 Three.js、零 DOM、热路径零 GC）。
// 核心职责：
//   1. 参照 Unity Transform，作为唯一维护父子链（parent / children）与局部/世界矩阵的必选组件；
//   2. 局部坐标采用 Float64Array(3) 支撑大世界 ±100m 连续原点漂移误差 <= 1e-6m；
//   3. 脏标记延迟求值世界位置/旋转/缩放/列主序 4x4 矩阵，支持外部 out 槽零 GC 写入；
//   4. 原生支持 setParent(parent, worldPositionStays)、translate、lookAt 与 boneSocketBinding 骨骼挂点元数据。

import {
  sanitizeFinite,
  normalizeQuatInto,
  multiplyQuatInto,
  rotateVec3ByQuatInto,
  composeTrsColumnMajorInto,
  basisToQuatInto,
  writeVec3Out,
  writeQuatOut,
  readVec3Args,
} from './TransformMath.js';

/**
 * Unity 风格 Transform 组件：唯一父子链、FP64 局部坐标、脏标记延迟求值世界矩阵与骨骼挂点元数据。
 */
export class Transform {
  constructor(gameObject = null, options = {}) {
    this.gameObject = gameObject;
    this._parent = null;
    this._children = [];
    this._localPosition = new Float64Array([0, 0, 0]);
    this._localRotation = new Float64Array([0, 0, 0, 1]);
    this._localScale = new Float64Array([1, 1, 1]);

    this._worldPosition = new Float64Array([0, 0, 0]);
    this._worldRotation = new Float64Array([0, 0, 0, 1]);
    this._worldScale = new Float64Array([1, 1, 1]);
    this._worldMatrix = new Float64Array(16);
    this._worldDirty = true;
    this._worldRevision = 0;

    this._scratchVec3 = new Float64Array(3);
    this._scratchQuat = new Float64Array(4);
    this._scratchQuatInv = new Float64Array(4);
    this._boneSocketBinding = null;

    if (options.position) this.setLocalPosition(options.position);
    if (options.rotation) this.setLocalRotation(options.rotation);
    if (options.scale) this.setLocalScale(options.scale);
    if (options.boneSocketBinding) this.setBoneSocketBinding(options.boneSocketBinding);
  }

  get parent() { return this._parent; }
  get children() { return this._children; }
  get childCount() { return this._children.length; }
  get isWorldDirty() { return this._worldDirty; }
  get worldRevision() { return this._worldRevision; }

  get localPosition() { return this._localPosition; }
  get localRotation() { return this._localRotation; }
  get localScale() { return this._localScale; }

  markWorldDirty() {
    if (this._worldDirty) return;
    this._worldDirty = true;
    for (let i = 0; i < this._children.length; i += 1) {
      this._children[i].markWorldDirty();
    }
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
      this._ensureWorldUpdated();
      savedPosX = this._worldPosition[0]; savedPosY = this._worldPosition[1]; savedPosZ = this._worldPosition[2];
      savedRotX = this._worldRotation[0]; savedRotY = this._worldRotation[1]; savedRotZ = this._worldRotation[2]; savedRotW = this._worldRotation[3];
      savedSclX = this._worldScale[0]; savedSclY = this._worldScale[1]; savedSclZ = this._worldScale[2];
    }

    const oldParent = this._parent;
    if (oldParent) {
      const idx = oldParent._children.indexOf(this);
      if (idx >= 0) oldParent._children.splice(idx, 1);
    }

    this._parent = targetParent;
    if (targetParent) {
      targetParent._children.push(this);
    }

    if (worldPositionStays) {
      if (targetParent) {
        targetParent._ensureWorldUpdated();
        const pPos = targetParent._worldPosition;
        const pRot = targetParent._worldRotation;
        const pScl = targetParent._worldScale;
        const invRot = this._scratchQuatInv;
        invRot[0] = -pRot[0]; invRot[1] = -pRot[1]; invRot[2] = -pRot[2]; invRot[3] = pRot[3];

        rotateVec3ByQuatInto(savedPosX - pPos[0], savedPosY - pPos[1], savedPosZ - pPos[2], invRot, this._scratchVec3);
        this._localPosition[0] = Math.abs(pScl[0]) > 1e-12 ? this._scratchVec3[0] / pScl[0] : 0;
        this._localPosition[1] = Math.abs(pScl[1]) > 1e-12 ? this._scratchVec3[1] / pScl[1] : 0;
        this._localPosition[2] = Math.abs(pScl[2]) > 1e-12 ? this._scratchVec3[2] / pScl[2] : 0;

        this._scratchQuat[0] = savedRotX; this._scratchQuat[1] = savedRotY;
        this._scratchQuat[2] = savedRotZ; this._scratchQuat[3] = savedRotW;
        multiplyQuatInto(invRot, this._scratchQuat, this._localRotation);

        this._localScale[0] = Math.abs(pScl[0]) > 1e-12 ? savedSclX / pScl[0] : savedSclX;
        this._localScale[1] = Math.abs(pScl[1]) > 1e-12 ? savedSclY / pScl[1] : savedSclY;
        this._localScale[2] = Math.abs(pScl[2]) > 1e-12 ? savedSclZ / pScl[2] : savedSclZ;
      } else {
        this._localPosition[0] = savedPosX; this._localPosition[1] = savedPosY; this._localPosition[2] = savedPosZ;
        normalizeQuatInto(savedRotX, savedRotY, savedRotZ, savedRotW, this._localRotation);
        this._localScale[0] = savedSclX; this._localScale[1] = savedSclY; this._localScale[2] = savedSclZ;
      }
    }

    this.markWorldDirty();
    if (this.gameObject && typeof this.gameObject._onParentHierarchyChanged === 'function') {
      this.gameObject._onParentHierarchyChanged(oldParent, targetParent);
    }
    return this;
  }

  setLocalPosition(x, y, z) {
    readVec3Args(x, y, z, this._localPosition);
    this.markWorldDirty();
    return this;
  }

  setLocalRotation(x, y, z, w) {
    if (x && typeof x === 'object') {
      if (ArrayBuffer.isView(x) || Array.isArray(x)) {
        normalizeQuatInto(sanitizeFinite(x[0], 0), sanitizeFinite(x[1], 0), sanitizeFinite(x[2], 0), sanitizeFinite(x[3], 1), this._localRotation);
      } else {
        normalizeQuatInto(sanitizeFinite(x.x, 0), sanitizeFinite(x.y, 0), sanitizeFinite(x.z, 0), sanitizeFinite(x.w, 1), this._localRotation);
      }
    } else {
      normalizeQuatInto(sanitizeFinite(x, 0), sanitizeFinite(y, 0), sanitizeFinite(z, 0), sanitizeFinite(w, 1), this._localRotation);
    }
    this.markWorldDirty();
    return this;
  }

  setLocalScale(x, y, z) {
    if (typeof x === 'number' && y === undefined && z === undefined) {
      const s = sanitizeFinite(x, 1);
      this._localScale[0] = s; this._localScale[1] = s; this._localScale[2] = s;
    } else {
      readVec3Args(x, y, z, this._localScale);
    }
    this.markWorldDirty();
    return this;
  }

  setWorldPosition(x, y, z) {
    readVec3Args(x, y, z, this._scratchVec3);
    if (!this._parent) {
      this._localPosition[0] = this._scratchVec3[0];
      this._localPosition[1] = this._scratchVec3[1];
      this._localPosition[2] = this._scratchVec3[2];
    } else {
      this._parent._ensureWorldUpdated();
      const pPos = this._parent._worldPosition;
      const pRot = this._parent._worldRotation;
      const pScl = this._parent._worldScale;
      this._scratchQuatInv[0] = -pRot[0]; this._scratchQuatInv[1] = -pRot[1];
      this._scratchQuatInv[2] = -pRot[2]; this._scratchQuatInv[3] = pRot[3];
      rotateVec3ByQuatInto(
        this._scratchVec3[0] - pPos[0],
        this._scratchVec3[1] - pPos[1],
        this._scratchVec3[2] - pPos[2],
        this._scratchQuatInv,
        this._scratchVec3
      );
      this._localPosition[0] = Math.abs(pScl[0]) > 1e-12 ? this._scratchVec3[0] / pScl[0] : 0;
      this._localPosition[1] = Math.abs(pScl[1]) > 1e-12 ? this._scratchVec3[1] / pScl[1] : 0;
      this._localPosition[2] = Math.abs(pScl[2]) > 1e-12 ? this._scratchVec3[2] / pScl[2] : 0;
    }
    this.markWorldDirty();
    return this;
  }

  translate(dx, dy, dz, space = 'local') {
    const x = sanitizeFinite(dx, 0), y = sanitizeFinite(dy, 0), z = sanitizeFinite(dz, 0);
    if (space === 'world') {
      this._ensureWorldUpdated();
      return this.setWorldPosition(this._worldPosition[0] + x, this._worldPosition[1] + y, this._worldPosition[2] + z);
    }
    rotateVec3ByQuatInto(x, y, z, this._localRotation, this._scratchVec3);
    this._localPosition[0] += this._scratchVec3[0];
    this._localPosition[1] += this._scratchVec3[1];
    this._localPosition[2] += this._scratchVec3[2];
    this.markWorldDirty();
    return this;
  }

  lookAt(targetPos, upPos = null) {
    this._ensureWorldUpdated();
    readVec3Args(targetPos, 0, 0, this._scratchVec3);
    let fx = this._scratchVec3[0] - this._worldPosition[0];
    let fy = this._scratchVec3[1] - this._worldPosition[1];
    let fz = this._scratchVec3[2] - this._worldPosition[2];
    const fLen = Math.hypot(fx, fy, fz);
    if (fLen <= 1e-8) return this;
    fx /= fLen; fy /= fLen; fz /= fLen;

    let ux = 0, uy = 1, uz = 0;
    if (upPos) {
      readVec3Args(upPos, 0, 1, this._scratchVec3);
      const uLen = Math.hypot(this._scratchVec3[0], this._scratchVec3[1], this._scratchVec3[2]);
      if (uLen > 1e-8) { ux = this._scratchVec3[0] / uLen; uy = this._scratchVec3[1] / uLen; uz = this._scratchVec3[2] / uLen; }
    }
    let rx = uy * fz - uz * fy;
    let ry = uz * fx - ux * fz;
    let rz = ux * fy - uy * fx;
    let rLen = Math.hypot(rx, ry, rz);
    if (rLen <= 1e-6) {
      ux = 0; uy = 0; uz = 1;
      rx = uy * fz - uz * fy; ry = uz * fx - ux * fz; rz = ux * fy - uy * fx;
      rLen = Math.max(1e-6, Math.hypot(rx, ry, rz));
    }
    rx /= rLen; ry /= rLen; rz /= rLen;
    const oux = fy * rz - fz * ry;
    const ouy = fz * rx - fx * rz;
    const ouz = fx * ry - fy * rx;

    basisToQuatInto(rx, ry, rz, oux, ouy, ouz, fx, fy, fz, this._scratchQuat);
    if (!this._parent) {
      this._localRotation.set(this._scratchQuat);
    } else {
      this._parent._ensureWorldUpdated();
      const pRot = this._parent._worldRotation;
      this._scratchQuatInv[0] = -pRot[0]; this._scratchQuatInv[1] = -pRot[1];
      this._scratchQuatInv[2] = -pRot[2]; this._scratchQuatInv[3] = pRot[3];
      multiplyQuatInto(this._scratchQuatInv, this._scratchQuat, this._localRotation);
    }
    this.markWorldDirty();
    return this;
  }

  applyOriginShift(dx, dy, dz) {
    this._localPosition[0] += sanitizeFinite(dx, 0);
    this._localPosition[1] += sanitizeFinite(dy, 0);
    this._localPosition[2] += sanitizeFinite(dz, 0);
    this.markWorldDirty();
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

  _ensureWorldUpdated() {
    if (!this._worldDirty) return;
    if (!this._parent) {
      this._worldPosition[0] = this._localPosition[0];
      this._worldPosition[1] = this._localPosition[1];
      this._worldPosition[2] = this._localPosition[2];
      this._worldRotation[0] = this._localRotation[0];
      this._worldRotation[1] = this._localRotation[1];
      this._worldRotation[2] = this._localRotation[2];
      this._worldRotation[3] = this._localRotation[3];
      this._worldScale[0] = this._localScale[0];
      this._worldScale[1] = this._localScale[1];
      this._worldScale[2] = this._localScale[2];
    } else {
      this._parent._ensureWorldUpdated();
      const pPos = this._parent._worldPosition;
      const pRot = this._parent._worldRotation;
      const pScl = this._parent._worldScale;
      const sx = this._localPosition[0] * pScl[0];
      const sy = this._localPosition[1] * pScl[1];
      const sz = this._localPosition[2] * pScl[2];
      rotateVec3ByQuatInto(sx, sy, sz, pRot, this._scratchVec3);
      this._worldPosition[0] = pPos[0] + this._scratchVec3[0];
      this._worldPosition[1] = pPos[1] + this._scratchVec3[1];
      this._worldPosition[2] = pPos[2] + this._scratchVec3[2];
      multiplyQuatInto(pRot, this._localRotation, this._worldRotation);
      this._worldScale[0] = pScl[0] * this._localScale[0];
      this._worldScale[1] = pScl[1] * this._localScale[1];
      this._worldScale[2] = pScl[2] * this._localScale[2];
    }
    composeTrsColumnMajorInto(this._worldPosition, this._worldRotation, this._worldScale, this._worldMatrix);
    this._worldDirty = false;
    this._worldRevision += 1;
  }

  getWorldPosition(out = null) {
    this._ensureWorldUpdated();
    return writeVec3Out(this._worldPosition, out);
  }

  getWorldRotation(out = null) {
    this._ensureWorldUpdated();
    return writeQuatOut(this._worldRotation, out);
  }

  getWorldScale(out = null) {
    this._ensureWorldUpdated();
    return writeVec3Out(this._worldScale, out);
  }

  getWorldMatrix(out = null) {
    this._ensureWorldUpdated();
    if (!out) return this._worldMatrix;
    for (let i = 0; i < 16; i += 1) out[i] = this._worldMatrix[i];
    return out;
  }
}

export function createTransform(gameObject = null, options = {}) {
  return new Transform(gameObject, options);
}
