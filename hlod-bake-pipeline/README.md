# `hlod-bake-pipeline` — 100m 区块静态 HLOD 合并减面与共享低清 KTX2 离线烘焙管线

> **定位**：`FTCommonTools` 离线资产烘焙模块（`v0.0.1.40`，已在 `module-sync/ModuleSynchronizer.js` 的 `OFFLINE_ONLY_MODULE_NAMES` 中登记隔离，严禁同步至游戏运行期 `vendor/FTCommonTools/`）。  
> **对齐目标**：面向大世界宏观三环流式中的 **中环（Tier 1，`200~800m`）**，将每个 `100m×100m` 区块内多栋静态建筑/墙体/废车合并减面为 **`1~2` DrawCall**（`opaque` 主体 + 可选 `alphaTest` 镂空铁网桶）的紧凑 `.hlod.glb`，配套 `.hlod.json` 元数据 Sidecar 与共享低清 `etc1s` 档 `.ktx2` 贴图，100% 对齐 `FTEngine` `ThreeRingStreamingController` 契约并免疫 100m 整格原点漂移。  
> **零外部依赖红线**：零外部必需 npm 依赖、零跨仓引用、零外网 CDN、零硬编码盘符；无需外部 Blender 即可在任意 CI/开发机确定性压降三角面 `>= 60%`。

---

## 1. 模块组成

| 文件 | 职责 |
| --- | --- |
| `GlbStaticMeshCodec.js` | 纯无状态 GLB 2.0 静态网格解析、完整性校验、列主序 4×4 变换矩阵与细分代理盒核心子单元（`<= 600L`，零反向导入） |
| `SpatialMeshDecimator.js` | 纯无状态包围体计算、面积加权平滑法线重算、确定性空间体素顶点聚类与大面优先三角形裁剪减面核心子单元（`<= 600L`，零反向导入） |
| `ChunkHlodMeshMerger.js` | 100m 区块静态 HLOD 合并减面与 GLB 2.0 封装主调度器（`<= 550L`）：编排上述两核心子单元并 100% 向后兼容重导出全部既有公开符号 |
| `ChunkHlodBaker.js` | 串联 `ChunkHlodMeshMerger` 与同仓 `ktx2-pipeline` 生成区块共享低清 `etc1s` `.ktx2`（支持真实贴图重采样或确定性色板图集）、单区块与批量区块烘焙、`--skip-existing` 增量跳过及无盘符 `hlod-manifest.json` 汇总 |
| `bake-chunk-hlod.mjs` | 离线命令行 CLI 入口 |
| `index.js` | 统一 ESM 导出入口 |
| `tests/HlodBakePipeline.test.mjs` | 完整 Node 单元测试套件 |

---

## 2. 区块 Sidecar（`.hlod.json`）契约

每个烘焙区块同时落盘 `<chunkKey>.hlod.glb`、`<chunkKey>.hlod.json` 与 `<chunkKey>.albedo.etc1s.ktx2`：

- `chunkKey`：区块键（如 `chunk_0_0`）
- `tier`：`1`（中环 HLOD）
- `ringRangeMeters`：`[200, 800]`
- `drawCallCount`：`1` 或 `2`（严格 `<= 2`）
- `sourceTriangles` / `hlodTriangles` / `reductionRatio`（压降比例 `>= 0.60`）
- `aabb` / `boundingSphere`（区块局部坐标，天然免疫 100m 原点漂移）
- `sharedTextureKtx2`：区块共享低清 `etc1s` KTX2 文件名（相对路径）

---

## 3. CLI 使用方法

```bash
node ./hlod-bake-pipeline/bake-chunk-hlod.mjs \
  --manifest ./tmp/chunks.json \
  --output ./tmp/hlod-out \
  --target-ratio 0.25 \
  --texture-size 256 \
  --skip-existing
```

---

## 4. 验证方式

```bash
node --test ./hlod-bake-pipeline/tests/HlodBakePipeline.test.mjs
```
