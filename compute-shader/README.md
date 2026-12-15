# compute-shader (`FTCommonTools/compute-shader`)

中层跨 WebGPU Compute 与 WebGL2/CPU 诚实降级的统一计算着色器工具链与模块化 WGSL/GLSL 函数库（`DESIGN-ENG-ARCH-3.0` Phase M1 单一真源，零 DOM、零 Three.js、零跨模块依赖）。

## 核心模块

- `ComputeDispatchMathAndBuffers.js`：工作组向上取整（防 `dispatchWorkgroups(0)`）、`COMPUTE_FALLBACK_REASONS`、`createPingPongStorageBuffer` 16B 对齐双缓冲。
- `ComputeShaderTools.js`：`createComputeKernelRegistry`（管线与多 `@group` BindGroup 缓存、单 Pass 合批）与 `dispatchComputeOrFallback`（无真实 `gpuDevice` 或 `commandEncoder` 诚实执行 `cpuFallback`）。
- `ShaderLibTools.js`：`CS_LIB_WGSL`、`GLSL300_COMMON_LIB`、`composeShaderSource` 拓扑去重拼装器与 CPU 同源 `evaluateIgnNoiseCpu` / `evaluateLumaRec709Cpu`。

## 验证

```powershell
node --test .\compute-shader\ComputeShader.test.mjs
```
