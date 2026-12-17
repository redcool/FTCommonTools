// DenseSoAStore.js — FTCommonTools/scene-graph L0 通用密集数组存储（SparseSet + O(1) swap-remove + 16B 对齐连续 TypedArray）。
// 零 DOM、零 Three.js、零跨模块 import、热路径零 GC，天然支持零拷贝对接 WorkerJobSystem / InstancedMesh / WebGPU StorageBuffer。

const TYPED_ARRAY_CTORS = Object.freeze({
  f32: Float32Array,
  f64: Float64Array,
  i32: Int32Array,
  u32: Uint32Array,
  i16: Int16Array,
  u16: Uint16Array,
  i8: Int8Array,
  u8: Uint8Array,
});

export const SOA_ALIGNMENT_BYTES = 16;

/** 将字节长度向上对齐至 16 字节边界（满足 WebGPU StorageBuffer / SIMD 要求）。 */
export function alignByteLength16(byteLength) {
  const safeBytes = Math.max(1, Math.ceil(Number(byteLength) || 0));
  return (safeBytes + (SOA_ALIGNMENT_BYTES - 1)) & ~(SOA_ALIGNMENT_BYTES - 1);
}

function resolveTypedArrayConstructor(typeSpec) {
  if (typeof typeSpec === 'string') {
    const ctor = TYPED_ARRAY_CTORS[typeSpec.toLowerCase()];
    if (ctor) return ctor;
  }
  if (typeof typeSpec === 'function' && Number.isInteger(typeSpec.BYTES_PER_ELEMENT)) {
    return typeSpec;
  }
  throw new Error(`DenseSoAStore 不支持的字段类型：${String(typeSpec)}`);
}

function allocateAlignedTypedArray(TypedArrayCtor, elementCount) {
  const alignedBytes = alignByteLength16(elementCount * TypedArrayCtor.BYTES_PER_ELEMENT);
  return new TypedArrayCtor(new ArrayBuffer(alignedBytes), 0, elementCount);
}

function normalizeSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error('DenseSoAStore 需要非空字段 Schema 对象');
  }
  const names = Object.keys(schema);
  if (names.length === 0) throw new Error('DenseSoAStore Schema 至少需要包含 1 个字段');
  return names.map((name) => {
    const spec = schema[name];
    if (!spec || typeof spec !== 'object') throw new Error(`DenseSoAStore 字段 "${name}" 配置必须为对象`);
    const ctor = resolveTypedArrayConstructor(spec.type);
    const components = Number.isInteger(spec.components) && spec.components > 0 ? spec.components : 1;
    let defaults = null;
    if (spec.defaultValue !== undefined) {
      defaults = new Float64Array(components);
      if (Array.isArray(spec.defaultValue) || ArrayBuffer.isView(spec.defaultValue)) {
        for (let i = 0; i < components; i += 1) defaults[i] = Number(spec.defaultValue[i]) || 0;
      } else {
        defaults.fill(Number(spec.defaultValue) || 0);
      }
    }
    return { name, ctor, components, defaults };
  });
}

/** 通用密集 SoA 存储（SparseSet + O(1) swap-remove + 16B 对齐连续 TypedArray + 自动 2× 扩容）。 */
export class DenseSoAStore {
  constructor(schema, options = {}) {
    const fieldSpecs = normalizeSchema(schema);
    this._capacity = Number.isInteger(options.initialCapacity) && options.initialCapacity > 0 ? options.initialCapacity : 64;
    const initialSparse = Number.isInteger(options.initialSparseCapacity) && options.initialSparseCapacity > 0
      ? options.initialSparseCapacity
      : Math.max(128, this._capacity * 2);

    this._count = 0;
    this._onSwapMove = typeof options.onSwapMove === 'function' ? options.onSwapMove : null;
    this._entityToDense = new Int32Array(initialSparse).fill(-1);
    this._denseToEntity = allocateAlignedTypedArray(Uint32Array, this._capacity);
    this._fieldList = [];
    this._fieldsByName = new Map();

    for (let i = 0; i < fieldSpecs.length; i += 1) {
      const spec = fieldSpecs[i];
      const entry = {
        name: spec.name,
        ctor: spec.ctor,
        components: spec.components,
        defaults: spec.defaults,
        array: allocateAlignedTypedArray(spec.ctor, this._capacity * spec.components),
      };
      this._fieldList.push(entry);
      this._fieldsByName.set(spec.name, entry);
    }
  }

  get count() { return this._count; }
  get capacity() { return this._capacity; }
  get sparseCapacity() { return this._entityToDense.length; }
  get fieldNames() { return this._fieldList.map((f) => f.name); }

  _ensureSparseCapacity(requiredLength) {
    if (requiredLength <= this._entityToDense.length) return;
    let nextLength = this._entityToDense.length;
    while (nextLength < requiredLength) nextLength *= 2;
    const nextSparse = new Int32Array(nextLength).fill(-1);
    nextSparse.set(this._entityToDense);
    this._entityToDense = nextSparse;
  }

  _growDenseCapacity() {
    const nextCapacity = this._capacity * 2;
    const nextDenseToEntity = allocateAlignedTypedArray(Uint32Array, nextCapacity);
    nextDenseToEntity.set(this._denseToEntity.subarray(0, this._count));
    this._denseToEntity = nextDenseToEntity;
    for (let i = 0; i < this._fieldList.length; i += 1) {
      const field = this._fieldList[i];
      const nextArray = allocateAlignedTypedArray(field.ctor, nextCapacity * field.components);
      nextArray.set(field.array.subarray(0, this._count * field.components));
      field.array = nextArray;
    }
    this._capacity = nextCapacity;
  }

  has(entityId) {
    return Number.isInteger(entityId) && entityId >= 0 && entityId < this._entityToDense.length && this._entityToDense[entityId] !== -1;
  }

  getDenseIndex(entityId) {
    return Number.isInteger(entityId) && entityId >= 0 && entityId < this._entityToDense.length ? this._entityToDense[entityId] : -1;
  }

  getEntityId(denseIndex) {
    return Number.isInteger(denseIndex) && denseIndex >= 0 && denseIndex < this._count ? this._denseToEntity[denseIndex] : -1;
  }

  allocate(entityId) {
    if (!Number.isInteger(entityId) || entityId < 0) {
      throw new Error(`DenseSoAStore.allocate 需要非负整数 entityId，收到：${entityId}`);
    }
    if (this.has(entityId)) return this._entityToDense[entityId];
    this._ensureSparseCapacity(entityId + 1);
    if (this._count >= this._capacity) this._growDenseCapacity();

    const denseIndex = this._count++;
    this._entityToDense[entityId] = denseIndex;
    this._denseToEntity[denseIndex] = entityId;
    for (let i = 0; i < this._fieldList.length; i += 1) {
      const field = this._fieldList[i];
      const base = denseIndex * field.components;
      for (let c = 0; c < field.components; c += 1) {
        field.array[base + c] = field.defaults ? field.defaults[c] : 0;
      }
    }
    return denseIndex;
  }

  free(entityId) {
    if (!this.has(entityId)) return false;
    const denseIndex = this._entityToDense[entityId];
    const lastIndex = this._count - 1;
    if (denseIndex !== lastIndex) {
      const movedEntityId = this._denseToEntity[lastIndex];
      for (let i = 0; i < this._fieldList.length; i += 1) {
        const field = this._fieldList[i];
        const comp = field.components;
        const dstBase = denseIndex * comp;
        const srcBase = lastIndex * comp;
        for (let c = 0; c < comp; c += 1) field.array[dstBase + c] = field.array[srcBase + c];
      }
      this._denseToEntity[denseIndex] = movedEntityId;
      this._entityToDense[movedEntityId] = denseIndex;
      if (this._onSwapMove) this._onSwapMove(movedEntityId, lastIndex, denseIndex);
    }
    for (let i = 0; i < this._fieldList.length; i += 1) {
      const field = this._fieldList[i];
      field.array.fill(0, lastIndex * field.components, (lastIndex + 1) * field.components);
    }
    this._denseToEntity[lastIndex] = 0;
    this._entityToDense[entityId] = -1;
    this._count = lastIndex;
    return true;
  }

  forEachDense(callback) {
    for (let denseIndex = 0; denseIndex < this._count; denseIndex += 1) {
      callback(denseIndex, this._denseToEntity[denseIndex]);
    }
  }

  getFieldArray(fieldName) {
    const field = this._fieldsByName.get(fieldName);
    if (!field) throw new Error(`DenseSoAStore 不存在字段：${fieldName}`);
    return field.array;
  }

  getActiveFieldView(fieldName) {
    const field = this._fieldsByName.get(fieldName);
    if (!field) throw new Error(`DenseSoAStore 不存在字段：${fieldName}`);
    return field.array.subarray(0, this._count * field.components);
  }

  getBackingBuffer(fieldName) {
    const field = this._fieldsByName.get(fieldName);
    if (!field) throw new Error(`DenseSoAStore 不存在字段：${fieldName}`);
    return field.array.buffer;
  }

  getDenseToEntityArray() {
    return this._denseToEntity;
  }

  clear() {
    for (let i = 0; i < this._count; i += 1) {
      this._entityToDense[this._denseToEntity[i]] = -1;
      this._denseToEntity[i] = 0;
    }
    for (let i = 0; i < this._fieldList.length; i += 1) {
      const field = this._fieldList[i];
      field.array.fill(0, 0, this._count * field.components);
    }
    this._count = 0;
  }
}

export function createDenseSoAStore(schema, options = {}) {
  return new DenseSoAStore(schema, options);
}
