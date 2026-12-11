# physics-core（L1/L2 纯数学物理核心与 32B BLAS TriangleFlatBvh）

`FTCommonTools v0.0.1.28` 下沉的框架无关纯数学物理底层，服务 `FTEngine/physics/` 及全部兄弟游戏项目：
- **零 DOM / 零 Three.js / 零外部依赖 / 零跨模块 `import`**；
- **基础碰撞形体与窄相 MTV**：`AABB`、`旋转 OBB（15 轴 SAT）`、`Capsule`、`Sphere`、`Ray`；
- **32B BLAS `TriangleFlatBvh`**：与 `FTEngine/scene-spatial/StaticFlatBvh` 同源 32 字节线性 SAH 节点布局，零拷贝 `ArrayBuffer` 序列化，预分配 `Int32Array(64)` 固定栈零 GC 遍历，内置精确双面 Möller–Trumbore `raycast`、真连续 **`sphereCast`**（覆盖初始重叠 + 三角形内面 + 3 棱边 + 3 顶点，彻底根治墙角/45° 斜屋顶/薄隔板穿面）、`closestPoint`、`overlapSphere` 与 `±100m` 原点漂移不变性；
- **16B 对齐 SoA 统一粒子求解器 `XpbdParticleSolver`（+ WGSL Compute 同源契约）**：统吃距离、等距弯曲、可断裂自愈粘结键、3×3 极分解 Shape-Matching 刚体簇与 PBF 流体密度约束，1,000 粒子 `<1.2ms/step`，`±100m` 三连原点漂移误差 `0.000000m` 且速度增量严格 `=== 0`；
- **纯数学力场核 `ForceFieldMath`**：支持正反径向爆炸（外推/内吸）、漩涡、定向阵风、水体浮力与阻力零 GC 求值；
- **完整场景查询套件**：`sphereCastObstacles`、`capsuleCastObstacles`、`overlapSphereObstacles`、`overlapBoxObstacles`、`closestPointOnObstacles`、`moveAndSlideContinuous`、`sweepProjectileRayCcd`；
- **基础物理契约**：10 组标准位掩码 `CollisionLayerMatrix`（严格隔离 `CAMERA_COLLISION` 与 `CAMERA_DITHER`）、`PhysicsMaterialRegistry`、`FixedTimestepClock`（60Hz `maxSubSteps=4` + 插值 `alpha`）。

## 验证命令

```powershell
node --test .\physics-core\PhysicsCore.test.mjs
```
