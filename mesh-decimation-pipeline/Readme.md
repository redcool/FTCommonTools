# mesh-decimation-pipeline

跨项目的 **无头 Blender 离线网格减面与多级 LOD（`LOD0 / LOD1 / LOD2`）批处理管线**（离线构建期工具，已在 `module-sync` 中排除，不进入游戏运行期 `vendor/`）。

## 目录职责

| 文件 | 职责 | 运行依赖 |
| --- | --- | --- |
| `DecimationManifestContract.js` | 声明式减面清单校验器（含 `default / vehicle-lowpoly / character-lowpoly` Profile 与参数校验）、LOD 路径推导、面数/体积对比计算与 UV/蒙皮验收红线判定 | Node 18+（纯逻辑） |
| `blender_mesh_decimator.py` | Blender 4.x / 5.x 无头减面导出器：支持 `vehicle-lowpoly`（温和 `PLANAR 5°` 溶合 + 轮毂/轮胎 `>=0.65` 圆度保护 + `UV/SEAM/SHARP/MATERIAL` 硬边保护）与 `character-lowpoly`、蒙皮 4 骨权重归一化、孤立顶点清理、`nonManifoldEdges` 与 JSON 统计输出 | Blender 4.x / 5.x |
| `SharedCatalogLodUpdater.js` | 将 LOD 元数据自动回写至 `SharedAssets/catalog.json` 与 `CATALOG.md`，并生成可读 Markdown 前后对比报告 | Node 18+ |
| `MeshDecimationOrchestrator.js` | 统一流程编排器（校验 → Blender 减面 → 红线验收 → 公共索引回写） | Node 18+ + Blender |
| `run-decimation-pipeline.mjs` | 命令行入口脚本 | Node 18+ + Blender |
| `MeshDecimationPipeline.test.mjs` | 清单契约、验收红线、公共库回写与无头 Blender 实机减面单测 | Node 18+ + Blender |

## 典型用法

### 1. 清单驱动批量产出 LOD0 / LOD1 / LOD2（支持 `--profile vehicle-lowpoly`）并自动回写 SharedAssets 索引
```powershell
node ..\FTCommonTools\mesh-decimation-pipeline\run-decimation-pipeline.mjs `
  --manifest ..\SharedAssets\manifests\decimation-vehicle-lowpoly.manifest.json `
  --shared-root ..\SharedAssets `
  --report-md ..\SharedAssets\reports\decimation-vehicle-lowpoly-report.md
```

### 2. 单文件快速减面（车辆低模专用 Profile）
```powershell
blender --background --python ..\FTCommonTools\mesh-decimation-pipeline\blender_mesh_decimator.py -- `
  --input ..\SharedAssets\glb\synty-apocalypse\SM_Veh_Buggy_01.glb `
  --output ..\SharedAssets\glb\synty-apocalypse\SM_Veh_Buggy_01.lod1.glb `
  --profile vehicle-lowpoly --ratio 0.50 --planar-angle-deg 5 --min-wheel-ratio 0.65
```

## 验收红线
1. **面数按目标比例收敛**：实际保留比例须落在 `targetRatio ± ratioTolerance` 之内（默认容差 `0.15`）。
2. **UV 不错乱不丢失**：UV 通道数不减少、零 NaN/Inf 坐标、UV 坐标包络不超出原始图集边界。
3. **蒙皮权重归一化保护**：若输入为蒙皮模型，减面后自动限制每顶点最多 4 根骨骼并归一化权重，最大权重偏差 `≤ 0.002`。

## 验证

```powershell
node --test .\mesh-decimation-pipeline\MeshDecimationPipeline.test.mjs
```
