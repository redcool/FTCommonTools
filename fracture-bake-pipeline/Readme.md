# `fracture-bake-pipeline` — M1.3-B 离线预破碎 VAT 烘焙管线

> **定位**：`FTCommonTools` 离线资产烘焙模块（已在 `module-sync/ModuleSynchronizer.js` 登记为 `OFFLINE_ONLY_MODULE_NAMES`，绝不同步至游戏运行期 `vendor/`）。  
> **运行期收益**：零实时刚体物理计算开销，单 `InstancedMesh` / GPU 顶点动画即可 1 DrawCall 流畅播放爆炸破碎、倒放或定格废墟残骸。  
> **零依赖约束**：纯 Node.js ESM + 无头 Blender 4.x/5.x 内置 `bmesh`（零外部插件、零 npm 依赖、零跨模块 `import`）。

## 模块组成

| 文件 | 职责 |
| --- | --- |
| `FractureVatCodec.js` | `.fvat.bin`（魔数 `FVAT` v1）Float16 / Float32 二进制编解码、任意时刻插值采样（含倒放/残骸定格）与物理合法性校验 |
| `DeterministicFractureSimulator.js` | 确定性 Mulberry32 纯 JS 刚体碎片爆裂坍塌仿真器与合法多碎片 GLB 打包器（用于单测及无 Blender 环境回退） |
| `blender_fracture_baker.py` | 无头 Blender 4.x/5.x 实机预破碎脚本：Voronoi/BSP 空间平面切割（自动封口保留 UV）+ 质心归零导出 `.pieces.glb` + Y-up 刚体弹跳轨迹烘焙 |
| `FractureBakeOrchestrator.js` | 单件/批量编排器（支持 `auto / blender / deterministic` 模式、`--skip-existing` 查库跳过幂等更新） |
| `SharedCatalogFractureUpdater.js` | 将破碎包登记至 `SharedAssets/catalog.json`（`kind: 'fracture'` + 源资产 `fracturePack` 引用）并更新 `SharedAssets/CATALOG.md` |
| `bake-fractures.mjs` | 命令行 CLI 入口 |
| `FractureBakePipeline.test.mjs` | Node 单元测试（涵盖 Float16/Float32 往返、任意时刻采样、确定性端到端闭环、查库跳过与真实 `SharedAssets/fractures/` 校验） |
