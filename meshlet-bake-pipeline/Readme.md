# `meshlet-bake-pipeline` — 离线 `.mlet.bin` Sidecar 预切管线

> **定位**：`FTCommonTools` 离线资产工具模块（已在 `module-sync/ModuleSynchronizer.js` 登记为 `OFFLINE_ONLY_MODULE_NAMES`，绝不同步至游戏运行期 `vendor/`）。  
> **格式契约**：100% 字节级对齐 `FTEngine/gpu-driven-render`（v0.0.1.8）的 64-Tri 莫顿聚类、16B 对齐布局与 `FTML` v1 `.mlet.bin` 二进制编码。  
> **零依赖约束**：纯 Node.js ESM，零 npm 依赖，零跨模块 `import`。

## 模块组成

| 文件 | 职责 |
| --- | --- |
| `GlbGeometryParser.js` | 零依赖 GLB 2.0 解析器，支持节点层级 TRS/Matrix 展开、负缩放镜像翻转绕序、3×3 逆转置法线变换与材质分桶识别 |
| `MeshletBinaryBaker.js` | 30-bit 3D 莫顿码聚类、64-Tri（192 固定槽位）切分、Ritter 包围球、背面法线锥计算、`.mlet.bin` 编解码与完整合法性自检 |
| `SharedCatalogMeshletUpdater.js` | 将 `.mlet.bin` 元数据回写至 `SharedAssets/catalog.json`（`meshletBin` 字段）并自动重新渲染 `SharedAssets/CATALOG.md` |
| `bake-meshlets.mjs` | 离线批量预切 CLI（支持 `--skip-existing` 查库跳过幂等更新、`--ids`、`--pack`、`--all-static`、`--update-catalog`） |
| `MeshletBakePipeline.test.mjs` | Node 单元测试（含与 `FTEngine/gpu-driven-render` 的 `decodeMeshletAssetBinary()` 无损往返与逐字节一致校验） |

## 快速用法

```bash
# 对指定资产预切 .mlet.bin 并幂等更新 SharedAssets 目录
node FTCommonTools/meshlet-bake-pipeline/bake-meshlets.mjs \
  --shared-root SharedAssets \
  --ids forma/steelbone_watchtower,synty-apocalypse/SM_Bld_AutoRepair_01 \
  --skip-existing \
  --update-catalog

# 强制对封闭厚体建筑启用单面背面法线锥剔除（忽略 Synty GLB 原生 doubleSided 标记）
node FTCommonTools/meshlet-bake-pipeline/bake-meshlets.mjs \
  --shared-root SharedAssets \
  --ids synty-apocalypse/SM_Bld_Warehouse_Concrete_01 \
  --single-sided \
  --skip-existing \
  --update-catalog

# 强制重切某资源包全部静态 GLB
node FTCommonTools/meshlet-bake-pipeline/bake-meshlets.mjs \
  --shared-root SharedAssets \
  --pack forma \
  --force \
  --update-catalog
```
