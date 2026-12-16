# core-math

零引擎耦合、零 DOM 依赖的 L1 基础数学库，为宽基组件化引擎的物理、相机、流式世界、骨骼弹簧与程序化资源提供确定性计算底座。

## 模块划分

- `DeterministicRandomGenerator.js`：Mulberry32 + FNV-1a 字符串哈希确定性伪随机数生成器，支持状态快照（`getState` / `setState`）与子流派生（`fork`）。
- `InterpolationAndSpring.js`：标量钳制/插值/重映射、`smoothStepScalar`、帧率无关指数阻尼（`dampScalar` / `dampAngleRadians`）与一维/三维二阶阻尼弹簧（`stepDampedSpringScalar` / `stepDampedSpringVector3`）。
- `VectorMath.js`：零 GC 友好的 2D/3D 向量运算与列主序 4×4 矩阵辅助（`createIdentityMatrix4Array`、`multiplyMatrix4Arrays`、`composeTranslationRotationScaleMatrix4`，直接对齐 WebGL2 / WebGPU `mat4x4<f32>` 布局）。
- `GeometryIntersection.js`：线段最近点、AABB、球体、2D 圆、3D 胶囊体相交求解与 Slab 射线-AABB / 射线-球体检测。
- `SpatialHashGrid.js`：2D 与 3D 空间哈希网格（缓存实体格范围减少搬迁开销，提供 `upsertEntity` / `removeEntity` / `queryBounds` / `queryRadius`）。
- `TwoBoneIkAndDamperMath.js`：零 GC 平面/3D 解析双骨 IK（`solveTwoBoneIkPlanar` / `solveTwoBoneIk3D`，严守伸直奇点防 NaN 与零翻转）、经典临界阻尼弹簧（`stepCriticallyDampedSpring`，`dt <= 0.05` 防发散）与保单调分段俯仰曲线（`samplePiecewisePitchCurve`）。
- `index.js`：统一聚合导出入口。

## 验证

```powershell
node --test .\core-math\CoreMath.test.mjs .\core-math\TwoBoneIkAndDamperMath.test.mjs
```
