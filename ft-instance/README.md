# FTCommonTools / ft-instance

零跨模块依赖的通用 GPU 实例化、CDLOD 块实例化地形与 VS 矢量置换(VDM)自然物底座（`FTCommonTools v0.2.9.0`），面向移动端/WebGL2 保底与 100K+ 规模场景的高效合批通道。

- `FtInstanceBatchKernel.js`：纯数据 SoA 16B 对齐矩阵存储、6 平面视锥裁剪、3 档 LOD 滞回、±100m 浮点原点漂移（零 Three.js/DOM 硬依赖）。
- `ThreeFtInstanceAdapter.js`：轻量 Three.js `InstancedMesh` 挂载器，稳态零 GC 打包可见矩阵，4 轮 `+0/+0` 释放。
- `CdlodTerrainQuadtree.js`：纯零依赖 CDLOD 四叉树地形调度器（单份 8×8/81顶 或 16×16/289顶单位 Patch + 16B/块实例属性 `[originX, originZ, patchSize, morph]`、叶节点精确 `[minH, maxH]` AABB 视锥裁剪、`applyOriginShift`），附带 RG8 16-bit 高度图编码器（精度 `<0.003m`、零浮点纹理依赖）与配对世界法线/AO 烘焙。
- `VdmDisplacementCatalog.js`：统一 117 顶基础球 + 8 类 3D 矢量置换场（层状砂岩、玄武岩棱柱、真 3D 悬挑蘑菇风蚀岩、风蚀斜崖、荒漠灌木、阔叶树冠、扭曲古木桩、陨石黑曜岩）`Texture2DArray` 与配对对象空间法线/粗糙度烘焙器，以及自动叠加最大置换余量的膨胀包围球零 GC 视锥裁剪器。
