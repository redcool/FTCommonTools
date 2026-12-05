# data-memory

零引擎耦合、零 DOM 依赖的 **GPU 16 字节内存对齐缓冲区**与**引用计数资源生命周期管理器**，服务 WebGL2（UBO / `InstancedBuffer`）与 WebGPU（WGSL `StorageBuffer`）双轨渲染及大世界区块流式显存防泄漏。

## 模块划分

- `AlignedStructLayout.js`：根据字段表（`f32` / `u32` / `i32` / `vec2` / `vec3` / `vec4` / `mat4`）自动计算 `std140` / `std430` 偏移与 16 字节步长对齐；提供 `verifyStructLayoutAlignment` 对齐自检与 `generateShaderStructSnippets`（自动生成字节级一致的 GLSL 与 WGSL 结构体）。
- `AlignedStructBuffer.js`：统一管理 CPU SoA 连续通道（`getSoaChannel` + `syncSoaToGpuBuffer`）与 16 字节对齐的底层 `ArrayBuffer` / `Float32Array`，并通过 `getUploadDescriptor()` 返回零拷贝脏区段视图，直传 WebGL2 `bufferSubData` 与 WebGPU `queue.writeBuffer`。
- `ResourceRegistry.js`：提供异步去重加载（`acquireAsync`）、同步复用（`acquireSync`）、引用计数（`release`）、按区块标签批量释放（`releaseByTag`）与 LRU / 手动淘汰自动触发 `dispose()` / `destroy()` 回调，防止大世界长跑显存泄漏。
- `index.js`：统一聚合导出入口。

## 验证

```powershell
node --test .\data-memory\DataMemory.test.mjs
```
