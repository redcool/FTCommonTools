# FTCommonTools / ft-instance

零跨模块依赖的通用 GPU 实例化与零 GC SoA 批裁剪组件（`FTCommonTools v0.1.7.0`），面向 100K+ 规模场景的 WebGL2 / WebGPU 实例化合批通道。

- `FtInstanceBatchKernel.js`：纯数据 SoA 16B 对齐矩阵存储、6 平面视锥裁剪、3 档 LOD 滞回、±100m 浮点原点漂移（零 Three.js/DOM 硬依赖）。
- `ThreeFtInstanceAdapter.js`：轻量 Three.js `InstancedMesh` 挂载器，稳态零 GC 打包可见矩阵，4 轮 `+0/+0` 释放。
