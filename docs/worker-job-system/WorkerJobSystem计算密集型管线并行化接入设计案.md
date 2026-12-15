# `WorkerJobSystem` 计算密集型管线零拷贝并行化接入设计案

- **文档编号**：`DESIGN-ENG-JOBS-001`（`v1.1` · 圆桌 `M-20261214-GRAPHICS-JOBS` 3/3 全票定案，纳入决策 #66 7 条强制条款）
- **归属域**：`FTEngine/core/`（L1 核心线程池调度器，1:1 对应 `EngineDev/core/`）
- **实施基线**：`FTEngine v0.4.0.0`（Wave 1 Phase J-A：零拷贝通道 + P0-1/P0-2）→ `v0.4.1.0`（Wave 2 Phase J-B：P1-3/P1-4）→ `v0.4.2.0`（Wave 3 Phase J-C：P2-5）
- **核心铁律（人类主理人拍板）**：**计算密集模块优先接入 `WorkerJobSystem`，但必须严守「零数据拷贝（Zero-Copy Transferable 归还池）」，严禁为并行引入结构化克隆拷贝开销与 `SharedArrayBuffer` 环境门槛！**

---

## 1. 为什么必须坚持“零拷贝”红线？

在 JS/WebWorker 环境中，普通 `postMessage(bigObject)` 会触发主线程同步 **Structured Clone（深拷贝）**，拷贝几 MB 顶点/网格/高度图甚至比主线程直接算还慢，还会引发剧烈 GC。
因此，本设计案确立 **「三不传 + 双向归还池」零拷贝铁律**：
1. **绝不传 Three.js 对象、嵌套 JS 对象树或大字符串**；
2. **只传 16 字节对齐的连续 TypedArray 底层 `ArrayBuffer`（`Float32Array` / `Uint32Array` / `Uint16Array` / `Uint8Array`）**，通过 `postMessage(msg, [buf])` 做 **O(1) 指针所有权转移（Transferable，耗时 < 0.02ms，0 字节内存复制）**；
3. **双向归还池（Ping-Pong Transferable Pool）**：
   - 主线程从 `TransferableBufferPool` 借出 `ArrayBuffer`（或直接转移闲置的 `backBuffer`）→ 移交 Worker 原地写入计算结果 → Worker 将同一块 `ArrayBuffer` 经 `transferList` 归还主线程 → 主线程直接 `gl.bufferSubData` / `texSubImage2D` 上传或交换前后缓冲指针，完毕后回池复用；
   - **稳态结果**：主线程 0 深拷贝、0 新 `ArrayBuffer` 分配、0 GC 尖刺，且完全无需 `COOP/COEP` 响应头（兼容 Steam 叠层、本地离线页与移动端 WebView）。

---

## 2. 底座升级：`WorkerJobSystem` 零拷贝作业通道增强

在现有 `FTEngine/core/WorkerJobSystem.js`（425L，保持 `<= 450L`，新增能力拆独立子单元）上补齐 3 项关键工程能力：

```text
FTEngine/core/
├── WorkerJobSystem.js             # 现有主调度器（<=450L）：线程池、优先级队列、AbortToken、Node/file:// 降级
├── WorkerJobPoolWorker.js         # 现有 Worker 入口：零 bare specifier 纯相对 ESM 内置核路由
└── worker-jobs/
    ├── index.js                   # 纯向下导出入口（0 ../）
    ├── ZeroCopyJobChannel.js      # 新增（<=300L）：Ping-Pong 双缓冲所有权管理 + 防忘写 transferables 守门断言
    └── BuiltinComputeKernels.js   # 新增（<=420L）：可插拔纯数学内核注册表（KTX2 解码 / FlowField / BVH / XPBD）
```

### 2.1 `ZeroCopyJobChannel`（Ping-Pong 零拷贝契约）
- **双缓冲交替（Front / Back Buffer）**：适合每帧/高频异步计算（如 FlowField 扇区重算、XPBD 粒子/布料步进、软件剔除）：
  - 主线程渲染永远读 `frontBuffer`；
  - `backBuffer` 的底层 `ArrayBuffer` 通过 Transferable 移交 Worker 原地写新结果；
  - Worker 算完将 `backBuffer` 指针零拷贝还回主线程 → 主线程执行 `swap(front, back)`（O(1) 指针交换，0 拷贝、0 锁、0 画面撕裂）；
- **零拷贝硬校验（开发期/单测门禁）**：在 `dispatchZeroCopy(taskType, buffers, meta)` 中自动验证移交后 `inputBuffer.byteLength === 0`（确认发生真所有权转移而非拷贝），并在 `main_fallback` 降级模式下保证**同一份纯函数确定性产出逐字节一致结果**；
- **时间片与取消保护**：
  - 保留 `CRITICAL / HIGH / NORMAL / LOW` 四级优先级与 `AbortToken`（玩家快速跑出旧区块时立即丢弃过时作业并强制回收归还 `ArrayBuffer`）；
  - 遇到 Node 或受限环境自动回退主线程时间片预算（`<= 2.5ms/frame`），绝不卡死主循环。

---

## 3. 五大计算密集型场景接入清单与零拷贝数据契约（按性价比排序）

> **准入判定公式**：只有同时满足 **① 单次 CPU 耗时 >= 1.0ms** 且 **② 输入/输出可压为纯 `TypedArray` 零拷贝传输** 的模块，才接入 `WorkerJobSystem`；微小高频逻辑（如单角色移动、相机弹簧臂、单帧动画状态机 `< 0.05ms`）坚决留在主线程，绝不画蛇添足。

| 优先级 | 接入模块群 | 典型负载场景 | 零拷贝 Transferable 契约（输入 → 输出） | 预期主线程减负 |
| :---: | :--- | :--- | :--- | :---: |
| **P0-1** | **流式资产与纹理后台解码**<br>`AssetStreamingScheduler` + `Ktx2ZlibInflateUnit` / `Ktx2RuntimeTranscoder` | 大世界跨区流式加载 35+ 张 KTX2（ZLIB/WASM 解压）、64 帧海面切片生成 | `rawKtx2Buf (ArrayBuffer)` → `decodedRgba/AstcBuf (ArrayBuffer)` + 轻量头元数据；主线程仅限 `<=2.0ms/frame` 上传 GPU | 消除切区 `15~60ms` 解码尖刺 |
| **P0-2** | **千人群怪 2.5D 寻路与 FlowField 刷新**<br>`HierarchicalFlowField` + `LocalSectorFlowSolver` + `SquadPatrolAndFlowCoordinator` | 240~1,000 群怪追击目标移动、炮弹炸出弹坑修改局部地形代价图 | `costGrid (Uint8Array)` + `portalDirtyMask` → `flowDirXY (Float32Array)`（Ping-Pong 双缓冲交换） | 重算期间主线程耗时 `6~18ms → <0.2ms` |
| **P1-3** | **区块构树与程序化体素/噪声生成**<br>`FlatBvhSahBuilder`、`MeshletBuilder`、`SemanticTerrainGenerator`、`ProceduralSkyMathAndNoise` (`64³` 云噪声) | 大世界 9 区块流式入场构树、64-Tri 莫顿 Meshlet 切块、1MB `64³` 3D 云噪声冷启 | `primBounds (Float32Array)` → `bvhNodes32B (ArrayBuffer)` / `cloudNoiseRgba8 (Uint8Array 1MB)` | 切图与冷启主线程阻塞归零 |
| **P1-4** | **WebGL2 软件遮挡剔除与千体宽相**<br>`SoftwareOccluderRasterizer`、`TwoStageBvhMeshletCuller`（WebGL2 降级轨） | 无 WebGPU Compute 的移动/SteamDeck WebGL2 千体同屏场景 | `frustumPlanes + instanceBounds (Float32Array)` → `visibilityBitset (Uint32Array)` | WebGL2 千体剔除移出主线程，保稳 60fps |
| **P2-5** | **统一粒子 XPBD / 布料 / 融球与 WASM 物理**<br>`XpbdParticleSolver`、`ClothSimulator`、`SoftBodyMetaballSystem` | 大规模旗帜披风、死亡粘结细胞融球、数百碎块与爆炸力场 | 现成 **16B 对齐 SoA `Float32Array`**（`posInvMass` / `vel`）Ping-Pong 双向转移 | 主线程零物理求解压力，直连 GPU 实例缓冲 |

---

## 4. 工程红线与圆桌定案强制条款（`M-20261214-GRAPHICS-JOBS` `v1.1` 定稿）

1. **零拷贝与防误 detach 守门（条款 #4）**：
   - `dispatchZeroCopy` 强校验 **`typedArray.byteOffset === 0 && typedArray.byteLength === typedArray.buffer.byteLength`**（严禁把共享大 slab 的子切片误整块 detach）；移交后断言 `inputBuffer.byteLength === 0`（`copiedBytes === 0`）；
   - `WorkerJobPoolWorker.js` 强制 `try { ... } finally { postMessage(..., returnTransfers); }` 保证成功、抛错、取消三种路径 **100% 归还全部 `ArrayBuffer`**；
2. **缓冲池封顶与移动省电护栏（条款 #4）**：
   - `TransferableBufferPool` 强制封顶 **单块 `<= 4 MiB`、总池 `<= 32 MiB`**（超大如 21.3 MiB PC 64 帧海面 RGBA8 兜底上传即释不驻池）；
   - 移动端 **惰性拉起 Worker 且线程上限 `<= 2` 核**；`--no-commercial` 在主线程前置硬短路，绝不向 Worker 派发商业 URL；
3. **2 段子域 0 向上 `../` 重导出与依赖注入（条款 #4）**：
   - `FTEngine/core/worker-jobs/` 严格 0 向上 `../` 重导出，`ZeroCopyJobChannel` 通过依赖注入接收 `workerJobSystem` 实例；Worker 内核全部走纯静态相对导入（0 bare specifier、0 DOM），与 `main_fallback` 逐字节一致；
4. **`P0-1` 整包零拷贝 KTX2/海面解码（条款 #5）**：
   - 单次 Transferable 送入整包 `rawKtx2Buf` 完成容器头解析 + ZLIB 解压 + `vkFormat` 同构守门，返回单块连续 `packedLevelsBuf` + `levelOffsets[]`，彻底消除主线程双拷贝；
5. **`P0-2` 大世界 `±100m` 与切场双令牌防倒灌（条款 #6）**：
   - FlowField/BVH 严守未漂移逻辑坐标；漂移/瞬移/切场/读档递增 `originShiftEpoch + generationId` 并 `abort()` 过期作业，**过期回包必须先将 `ArrayBuffer` 归还池再丢弃结果**；同帧多油桶连爆自动合并单次 `dirtyRect` 派发。

---

## 5. 分阶段落地路线（Wave 1→3 与 `FTGraphics` 并轨）

| 阶段 | 交付内容 | 验收硬指标 |
| :---: | :--- | :--- |
| **Phase J-A（零拷贝通道 + P0 两路落地）** | 落地 `core/worker-jobs/{ZeroCopyJobChannel,BuiltinComputeKernels}.js`；打通 **P0-1（KTX2/海面后台零拷贝解码）** 与 **P0-2（2.5D FlowField 扇区 Worker 重算）** | 真实 Chromium Module Worker 下 `copiedBytes === 0`、Buffer 池复用率 `>=95%`、主线程单帧解码/寻路尖刺 `< 2.0ms`、`AbortToken` 取消零泄漏 |
| **Phase J-B（P1 构树/噪声/剔除迁入）** | 打通 **P1-3（SAH BVH / Meshlet / 地形 / `64³` 云噪声）** 与 **P1-4（WebGL2 软件遮挡剔除）** | 千体同屏 + 9 区块流式切换实机 Demo 主线程 `p95 < 8ms` |
| **Phase J-C（P2 统一粒子/物理并轨）** | 打通 **P2-5（XPBD SoA 16B 粒子/布料/融球 Ping-Pong Worker）**，并与 `FTGraphics` 联动无缝对接 WebGPU Compute | WebGPU 走 Compute、WebGL2 自动走 Worker Ping-Pong，双端显存 `+0/+0` |

---

## 6. 精简 SWOT 分析

- **S（优势）**：直击千人同屏与大世界流式加载的真实 CPU 瓶颈；严守 Transferable 零拷贝归还池，0 深拷贝、0 GC 抖动、0 `COOP/COEP` 门槛；直接复用已有 `WorkerJobSystem` 与 16B SoA 数据契约。
- **W（短板）**：异步计算会为部分非即时视觉（如 FlowField 扇区重算、远景区块生成）引入 1 帧异步交付窗口，需做好过期帧号（`generationId`）防旧结果倒灌。
- **O（机会）**：与 `FTGraphics` 形成完美双翼——`FTGraphics` 统一吃掉 WebGL2/WebGPU 图形差异，`WorkerJobSystem` 吃掉所有可切块重 CPU 负载，为大世界重载场景提供 PC/SteamDeck/移动端一致流畅体验。
- **T（风险）**：须严防滥用 Worker（把 `<0.1ms` 轻逻辑或非连续对象扔进 Worker 反而增加调度开销），坚持用实测耗时与零拷贝门禁准入。
