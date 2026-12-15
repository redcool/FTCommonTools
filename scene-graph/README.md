# scene-graph (`FTCommonTools/scene-graph`)

Unity 风格、零 Three.js、零 DOM 的轻量组件化场景图与父子链底座（`DESIGN-ENG-ARCH-3.0` Phase M1）。

## 核心模块

- `Transform.js`：唯一父子链（`parent`/`children`/`setParent(parent, worldPositionStays)`）、`Float64Array(3)` 局部坐标、脏标记延迟求值世界矩阵（列主序 4×4）、`translate`、`lookAt` 与 `boneSocketBinding` 骨骼挂点元数据。
- `Component.js`：标准 Unity 生命周期（`awake → onEnable → start → fixedUpdate → update → lateUpdate → onDisable → onDestroy`）与函数式工厂 `createComponent`。
- `GameObject.js`：薄组件容器（`id`/`name`/`tag`/`layer`/`activeSelf`/`activeInHierarchy`/`editorFolderPath` UE 虚拟文件夹零运行时矩阵开销、`addComponent`/`getComponent`/`getComponentsInChildren`/`removeComponent`）。
- `SceneGraphWorld.js`：根节点列表管理、`applyOriginShift(dx, dy, dz)` 根节点一键 FP64 原点漂移（误差 `<= 1e-6m`，杜绝双倍漂移）与预分配零 GC 生命周期调度器。

## 验证

```powershell
node --test .\scene-graph\SceneGraph.test.mjs
```
