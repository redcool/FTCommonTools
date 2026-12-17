# scene-graph (`FTCommonTools/scene-graph`)

Unity 风格、零 Three.js、零 DOM 的 Hybrid OOP-Facade / DOD-Storage 组件化场景图与父子链底座（`DESIGN-ENG-ARCH-3.1` · `v0.1.6.0`）。

## 核心模块

- `DenseSoAStore.js`：L0 通用密集数组存储（`SparseSet + O(1) swap-remove + 16B 对齐连续 TypedArray + 2× 自动扩容 + 零泄露 clear()`），天然零拷贝对接 `WorkerJobSystem` / `InstancedMesh` / WebGPU `StorageBuffer`。
- `TransformSoAStore.js`：L0 层级连续变换存储（`localPosition`/`localRotation`/`localScale`/`worldMatrix(16f)`/`parentDenseIndex`/`depth`/`dirtyFlags`），按 `depth` 深度拓扑线性批算全部脏节点世界矩阵（零递归爆栈、稳态零 GC、循环父子检测、`swap-remove` 同步修正子节点父索引）。
- `Transform.js`：极薄 OOP Facade 持有 `TransformSoAStore` 句柄槽位，100% 向下兼容既有父子链、`Float64` `±100m` 原点漂移、`setParent(parent, worldPositionStays)`、`lookAt` 与 `boneSocketBinding`。
- `Component.js`：标准 Unity 生命周期（`awake → onEnable → start → fixedUpdate → update → lateUpdate → onDisable → onDestroy`）与函数式工厂 `createComponent`。
- `GameObject.js`：薄组件容器（`id`/`name`/`tag`/`layer`/`activeSelf`/`activeInHierarchy`/`editorFolderPath`、`addComponent`/`getComponent`/`getComponentsInChildren`/`removeComponent`），`destroy()` 自动释放底层 `TransformSoAStore` 槽位。
- `SceneGraphWorld.js`：托管共享 `transformStore`、根节点列表、`flushTransforms()` 线性批算、`applyOriginShift(dx, dy, dz)` 与零 GC 生命周期调度器。

## 验证

```powershell
node --test .\scene-graph\SceneGraph.test.mjs .\scene-graph\DenseSoAStoreAndTransformSoA.test.mjs
```
