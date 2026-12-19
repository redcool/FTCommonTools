# scene-grid-ir (`FTSceneGridIR v1.0`)

依据《工作室 AI 自主游戏制作总宪章》§2.2 落地的 **多尺度迭代网格场景 IR 与单 JSON 四路编译器**（纯无状态 ES 模块，零第三方依赖、零 DOM、零 Three.js、零跨模块 `import`）。

## 核心设计

- **三层迭代局部展开（数据恒定不爆炸）**：
  - **`L0_Macro`（`2.5m` / `3.0m`）**：分层平地切片（`layers`）、区域类型（`road / plaza / room / door / cliff / gully / underground / shortcut / spawn / wall`）、玩法锚点与跨层垂直连接（`verticalLinks`）。
  - **`L1_Region`（`0.1m` 稀疏局部补丁）**：仅在活跃区域展开门洞净空、半身/全身掩体（`1.15m / 2.3m`）、Synty 商业模块吸附表（直连 `SharedAssets/synty-boundaries.json`）与 SDF 有机崖壁/洞穴体素参数。
  - **`L2_Micro`（`0.01m` 焦点精摆）**：仅在关键交互区精摆 `1cm` 精度道具（工作台/宝箱/机关）。
- **算法各司其职**：
  - `SdfMarchingCubesAndSquares.js`：2D Marching Squares 等高线提取 + 3D 稀疏 SDF Dual Surface Nets 等值面网格提取（支持 `union / subtract / intersect / smoothUnion / smoothSubtract` 与确定性 3D 噪声，直接输出 `Float32Array positions/normals + Uint32Array indices`）。
  - `SceneGridFourWayCompiler.js`：单份 JSON 同步编译 **4 路零分歧数据**：
    1. `renderManifest`（按 Chunk/材质分组的 Synty 自动贴地实例 + SDF 有机网格 + 2D 等高线 + 正交切片元数据）；
    2. `physicsAndCameraColliders`（行走面/固墙/掩体 + `max(白盒占格, 实模 Synty AABB)` 外扩防穿墙相机碰撞壳）；
    3. `aiNavigationAndTactics`（扣减 L1 阻挡格的跨层 `NavGrid` + A\* 寻路器 + 掩体节点 + 巡逻环 + 视野遮挡图）；
    4. `gameplayTriggers`（交互门洞、可攀爬点、单向捷径、刷怪点、物资点与 1cm 精摆交互机关）。

## 文件职责

| 文件 | 行数上限 | 职责 |
| --- | ---: | --- |
| `SceneGridSchemaAndValidator.js` | `<= 340L` | `FTSceneGridIR v1.0` 模板、零盘符 Schema 校验、跨层 BFS 孤立死区/堵门检测与 A\* 最短路径 |
| `SdfMarchingCubesAndSquares.js` | `<= 360L` | 3D 确定性噪声、SDF 布尔组合、2D Marching Squares 等高线、3D 稀疏 Surface Nets 流形网格提取 |
| `SceneGridFourWayCompiler.js` | `<= 360L` | 单 JSON 四路编译器（消费 `synty-boundaries.json` 贴地对齐 + 防穿墙相机包络壳 + AI 战术图 + 触发器） |
| `index.js` | 薄门面 | 统一导出全部常量与纯函数 |
| `SceneGridIR.test.mjs` | 单测 | 覆盖 L0 连通/断路/堵门、L1/L2 细化、Marching Squares/3D 双室地下洞穴网格、Synty 防穿墙相机壳与 AI 绕掩体寻路 |

## 验证

```powershell
node --test .\scene-grid-ir\SceneGridIR.test.mjs
```
