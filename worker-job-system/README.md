# worker-job-system (`FTCommonTools/worker-job-system`)

中层纯 Transferable 零拷贝多线程作业池与内置并行计算核（`DESIGN-ENG-ARCH-3.0` Phase M1 单一真源，零 DOM、零 Three.js、零跨模块依赖、Worker 内严格零 bare specifier）。

## 核心模块

- `WorkerJobSystem.js`：纯 Transferable 归还池（单块 `<=4 MiB` / 总池 `<=32 MiB`）、移动端惰性 `<=2` 核、AbortToken 取消与主线程分片回退。
- `WorkerJobPoolWorker.js`：100% 纯相对路径 Module Worker 宿主，`try / finally` 保证成功/抛错/取消 100% 归还全部 `ArrayBuffer`。
- `ZeroCopyJobChannel.js` & `XpbdZeroCopyChannel.js`：零拷贝 Ping-Pong 双缓冲、`originShiftEpoch + generationId` 防倒灌、`dirtyRect` 合并、`--no-commercial` 短路与 WebGPU/Worker 双轨 XPBD 粒子通道。
- `Ktx2BinaryCodec.js` / `BuiltinComputeKernels.js` / `SpatialAndCullingKernels.js` / `XpbdParticleKernels.js`：纯算法零拷贝计算核（KTX2 解码、FlowField、32B SAH BVH、地形块、64³ FBM 云噪、千体软件遮挡剔除、16B SoA XPBD 粒子）。

## 验证

```powershell
node --test .\worker-job-system\WorkerJobSystem.test.mjs
```
