# FTEngine 与 FTCommonTools 统一工具类与跨设备抽象层架构设计案

- **文档编号**：`DESIGN-ENG-TOOLS-001`
- **版本状态**：`v1.2`（**决策 #61 Phase K1 + Phase K2 全绿收官封版** · `FTEngine v0.2.2.0` & `FTCommonTools v0.0.1.37`）
- **责任人**：`FTEngineMaster`（FT 引擎开发大师）
- **基线版本**：`FTEngine v0.2.2.0`（纯净 13+1 Domain）｜`FTCommonTools v0.0.1.37`（24 模块 · 9 高频运行期模块薄 `index.js` 齐备）
- **设计依据**：人类主理人 `SimpleFileBrain/8 制作经验分享.txt` 第 4 条「工具类的设计哲学」与 `DESIGN-ENG-ARCH-2.0 v1.2`（L0→L4 单向 DAG 架构总纲）

---

## 1. 设计初心与核心目标（践行 8 号文档第 4 条）

随着 `FTEngine` 演进至 `v0.2.0.1`、覆盖 WebGPU/WebGL2 双轨渲染、XPBD 统一粒子、71 骨机甲动画、2.5D AI 与全栈后效，全仓运行期脚本已达 **236 份**。实盘代码审计表明，当前引擎最显著的复杂度来源并非单个算法过难，而是**同一类跨设备能力探测、WebGPU Compute 派发与降级、Shader 基础算子、GPU 纹理格式择优与上传约束，被分散手写在几十个 Pass 与子系统中**。

践行人类主理人 8 号文档第 4 条「工具类的设计哲学」的核心抓手有二：
1. **复杂多步骤流程收口为见名知意的统一入口**：借鉴经典 C# 扩展方法与 Compute 宿主/着色器函数库双层解耦思路，在 JS 端按领域沉淀高内聚工具类，同时在 WGSL/GLSL 着色器层同步沉淀可组合工具函数库。
2. **用统一工具类吸收跨设备差异，实现调用方零 `if (device/backend)` 污染**：调用方只表达「我要做什么（What）」，由工具类内部统一处理 WebGPU vs WebGL2 vs Headless、Desktop vs SteamDeck vs Mobile、BC7 vs ASTC vs RGBA8、奇数视口 DRS 与失上下文恢复（How），这是 **KISS 原则** 的直接落地。

---

## 2. 现网痛点与复杂度实盘扫描（基于真实文件与行号）

本轮对 `FTEngine/` 全 13+1 Domain（236 份运行期 `.js/.mjs`）及 `FTCommonTools/` 全 24 个独立模块进行只读全量扫描，定位出 **5 类高价值重复热点** 与 **1 处实锤签名偏差**：

### 2.1 跨设备 / 跨后端分散判断热点清单

| 热点类别 | 真实落点与精确行号 | 现网痛点与维护风险 |
| :--- | :--- | :--- |
| **1. WebGPU Compute 管线/工作组/降级判断分散（13 个 `@compute` 入口散落 9 模块）** | • `rendering/reflections/SsprPlanarReflectionPass.js:78-79, 200, 233, 293, 341, 369, 388, 394, 408`<br>• `rendering/meshlet/TwoStageBvhMeshletCuller.js:54, 118`<br>• `rendering/meshlet/GpuDrivenShadersAndTSL.js:29, 87`<br>• `rendering/meshlet/HiZOcclusionPyramid.js:27`<br>• `rendering/meshlet/PrefabGpuDrivenBridge.js:507, 525`<br>• `rendering/meshlet/GpuDrivenSceneRenderer.js:33, 114`<br>• `rendering/terrain/DeformableHeightField.js:149` / `TerrainMeshletBuilder.js:115`<br>• `rendering/interactive-field/LocalInteractiveField2D.js:153`<br>• `rendering/vfx/DeclarativeGpuVfxSystem.js:119`<br>• `physics/core/XpbdParticleSolver.js:38` | 每个模块自行手写 `backend === 'webgpu'` 分支、`Math.ceil(n / groupSize)` 与 CPU/WebGL2 回退；真机防呆「零工作项禁派发 `dispatchWorkgroups(0)`」仅在 `PrefabGpuDrivenBridge.js:507` 单点防护，其余 8 处缺失统一护栏；`SsprPlanarReflectionPass.js` 甚至把同一 `SsprUniforms` 结构体定义在 3 个 Compute Shader 里拷贝了 3 遍。 |
| **2. 压缩纹理硬件能力探测与格式红线双轨重复** | • `rendering/device/GraphicsCapabilityProbe.js:27-65, 115-120` (`probeWebgl2TextureCapabilities`)<br>• `rendering/pbr/Ktx2RuntimeTranscoder.js:291-331, 337-376` (`detectCompressedTextureSupport` / `selectTranscodeTargetFormat`)<br>• `rendering/pbr/FtPbrPhaseI1Extensions.js:448-467` (`RG+BA` 双法线格式白/黑名单) | `GraphicsCapabilityProbe` 与 `Ktx2RuntimeTranscoder` 重复写了 2 套 WebGL2 扩展（`bptc`/`rgtc`/`astc`/`etc`）与 WebGPU `adapter.features` 探测逻辑；`RG+BA` 双法线禁用 `BC5`/`ASTC 8×8` 的红线规则在 2 个文件各自维护，存在漂移风险。 |
| **3. GPU 局部上传、RT 预分配与失上下文恢复样板分散** | • `ui/SdfTextRenderer.js:248-269`（`gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)` + 恢复原值）<br>• `ui/SdfTextRenderer.js:453-456` / `rendering/pipeline/FtWorldRenderPipeline.js:260-263` / `rendering/device/GraphicsCapabilityProbe.js:274-359`<br>• `rendering/box-render/ThreeBoxRenderAdapter.js:164` 与 `rendering/vfx/SharedVfxPool.js:917,924,966,981`（仍残留硬件 `AdditiveBlending`） | `R8` 单通道局部上传的 `UNPACK_ALIGNMENT=1` 防斜切护栏仅藏在 `SdfTextRenderer`，地形 `HeightDelta`/`HoleMask`/`WarFog` 无法复用；失上下文恢复回调靠各模块手写 `eventBus.on` 拼装；移动端/iOS `AdditiveBlending` 过曝禁区未收口到统一混合模式安全工具。 |
| **4. Shader 公共算子尚未完全收敛，Compute 函数库空白** | • 已建雏形：`rendering/common/GlslWgslCommonSnippets.js:1-75`（仅 4 组片段，WGSL 缺 `ftEncodeOctNormal`）<br>• 仍在外部重复手写 IGN（`52.9829189`）：`rendering/box-render/BoxSceneFog.js:172`、`rendering/pbr/FtPbrShaderCore.js:896-938`、`rendering/pbr/StandardMaterialDitherInjector.js:19-37`<br>• 仍在外部重复手写 OctNormal：`rendering/pbr/HybridForwardNormalPass.js:184-234`<br>• 仍在外部手写 Rec.709 Luma：`rendering/post-process/ToneMapping.js:214` | Shader 片段存在「一份在 `common/`、四份散落原地」的半收敛状态；13 个 WGSL `@compute` 入口均缺乏统一的 1D/2D 越界检查、2D 像素中心 UV、位打包/解包、视锥 AABB/球剔除与无分支 Hash 工具库。 |
| **5. 跨端设备画像、`prefersReducedMotion` 与标量护栏分散** | • SteamDeck / 移动识别：`input/InputManager.js:306` vs `quality/QualityPresetMatrix.js:118-135`（缺统一只读设备画像源）<br>• `prefersReducedMotion` 减动效限幅 4 处独立维护：`SimpleBloomPass.js:108,367`、`SharedVfxPool.js:194,843`、`WastelandMechWeathering.js:23,126,283`、`SafeAreaLayoutAdapter.js:38,116`<br>• `sanitizeFinite`/`clampScalar`/`clampNumber`/`clamp01` 在全仓 **126 份文件** 中重复定义 | 设备类型判断（Desktop/SteamDeck/Mobile）与无障碍减动效策略分散，调用方需要把 `isMobile`、`isSteamDeck`、`prefersReducedMotion` 层层透传；126 份脚本各写一遍标量护栏（注：该项仅针对新模块与热点模块渐进收口，严禁无意义全仓搅动）。 |

### 2.2 `FTCommonTools`（24 个独立模块 / 28 套单测）现状实盘审计

- **优势巩固**：`FTCommonTools v0.0.1.36` 全部 24 个目录模块均严格遵守「零跨模块 `import`、零 DOM、零 Three.js」铁律，定位极其清晰。
- **核心发现（门面不齐）**：磁盘扫描显示，仅 **7/24** 模块提供统一 `index.js` 入口（`core-math`、`data-memory`、`hlod-bake-pipeline`、`ktx2-pipeline`、`net-sync`、`physics-core`、`sync-ft-engine`），而其余 **17/24** 模块缺失 `index.js` 聚合门面——尤其是运行期高频多文件模块如 `anim-texture`（9 文件）、`cross-platform-shell`（8 文件）、`input-actions`（6 文件）、`audio-mixer`（3 文件）、`world-streaming`（3 文件）、`responsive-viewport`（3 文件）、`floating-joystick`（3 文件），游戏业务与引擎适配层不得不记忆零散的内部文件名。

### 2.3 实锤遗留缺陷（纳入 Phase K1 顺手根治）

- **落点**：`FTEngine/world/camera/SoulsCameraRig.js:229-233` vs `FTEngine/animation/character-camera-rig/ThirdPersonFollowCamera.js:767`
- **根因**：`ThirdPersonFollowCamera.update(deltaSeconds, targetState)` 接受 **2 个位置参数**（其中 `targetState` 读取 `position` / `focusPosition`），而 `SoulsCameraRig.js:229` 误以单对象 `{ deltaSeconds: dt, targetPosition, focusTargetPosition }` 调用，导致 `deltaSeconds` 收到对象并回退默认 `1/60`、`targetState` 丢失。Phase K1 将同步修正调用并补齐回归单测锁死。

---

## 3. 「工具类 + 跨设备统一入口」总体分层架构（严守 L0→L4 DAG）

### 3.1 四条防呆铁律（反膨胀、反上帝类护栏）

1. **严禁新建顶级 Domain，严禁上帝类 `GlobalUtils.js`**：全部新工具类按职责归位至现有 **13+1 Domain**（L1 `core/` 或 L2 `rendering/common/`），单文件严格单一职责（建议 `<= 350` 行），见名知意。
2. **严守 L0 → L4 单向 DAG 与 `FTCommonTools` 零跨模块依赖**：
   - `FTCommonTools`（L0）永远不引入 Three.js / WebGPU / WebGL2 / DOM，且模块间永不互相 `import`；
   - L1 `core/` 仅提供纯数学/设备画像/并发作业等与图形 API 无关的底座工具，**绝不反向依赖 L2 `rendering/`**；
   - L2 `rendering/common/` 供 `rendering/*` 与 L3 `rendering/pipeline/` 复用，不向上依赖 `world/` 或 `editor/`；
   - L4 `editor/` 与 `Plugins/` 保持 **`0 KB` 正式包物理剥离**。
3. **热路径严格零 GC（Zero Per-Frame Allocation）**：所有每帧调用的工具方法（工作组计算、绑定组缓存命中、视口/UV Clamp、安全混合查询、设备分发）严禁在热路径 `new` 临时对象或数组，支持预分配 `out` 参数原地写入。
4. **纯自研洁净实现红线**：仅吸收架构封装思想，严禁任何外部商业源码抄录、绝对盘符路径或离线参考仓路径进入设计案与运行期源码。

### 3.2 跨层归属与依赖流向图

```mermaid
flowchart TD
    subgraph L0["L0: FTCommonTools（零 DOM / 零 Three.js / 模块间 0 互相 import）"]
        CT_IDX["单模块内部 index.js 统一门面<br/>anim-texture / input-actions / world-streaming / audio-mixer 等"]
        CT_CORE["纯算法底座: core-math / physics-core / data-memory / net-sync"]
    end

    subgraph L1["L1: FTEngine/core/（零图形 API 依赖）"]
        DEV_PROF["DeviceDispatchTools.js<br/>统一设备画像(Desktop/SteamDeck/Mobile) + 减动效 + Worker/主线程透明分发"]
        NUM_GUARD["NumericGuards.js<br/>极薄标量护栏(sanitizeFinite/clamp/damp/ceilDiv)"]
        EVT_BUS["EngineEventBus.js + WorkerJobSystem.js"]
    end

    subgraph L2["L2: FTEngine/rendering/common/（图形与跨后端统一工具层）"]
        CS_TOOLS["ComputeShaderTools.js<br/>WebGPU 管线/BindGroup 缓存/防 0 派发 + WebGL2/CPU 透明降级"]
        SH_TOOLS["ShaderLibTools.js（演进自 GlslWgslCommonSnippets.js）<br/>CsLibWgsl + GlslCommonLib 模块化按需拼装"]
        GPU_TEX["GpuTextureAndBufferTools.js<br/>统一压缩格式择优 + R8 UNPACK_ALIGNMENT=1 上传 + 安全混合 + 失上下文资源表"]
        DRS_MATH["DrsViewportAndUvMath.js（已有 · 保持零破坏）"]
    end

    subgraph L2B["L2: FTEngine 各渲染 Pass & 能力域（调用方 0 设备 if）"]
        PASSES["Sspr / Meshlet / HiZ / Terrain / VFX / Bloom / GTAO / PBR / SdfText"]
    end

    subgraph L3["L3: FTEngine/world/ & rendering/pipeline/"]
        PIPE["FtWorldRenderPipeline + world/camera(SoulsCameraRig)"]
    end

    CT_CORE -.->|"零耦合纯算法复用"| L1
    DEV_PROF --> L2
    NUM_GUARD --> L2
    EVT_BUS --> GPU_TEX
    CS_TOOLS --> PASSES
    SH_TOOLS --> PASSES
    GPU_TEX --> PASSES
    DRS_MATH --> PASSES
    PASSES --> PIPE
```

---

## 4. 五大高内聚工具类详细契约与 `FTCommonTools` 合理边界

### 4.1 `FTEngine/rendering/common/ComputeShaderTools.js`（宿主层 Compute 统一门面）

**定位**：把 WebGPU Compute Shader 的编译、管线缓存、BindGroup 自动装配、工作组维度向上取整、零工作项拦截以及 **WebGL2 / Headless CPU 透明降级** 收口为一个统一工具入口。

| 核心导出 API | 职责与行为契约 | 消除的现网样板 |
| :--- | :--- | :--- |
| `computeDispatchDimensions(countX, countY, countZ, workgroupSize, out?)` | 统一 `ceil(count / group)` 与最大值校验；若任一有效工作项数 `<= 0` 返回 `{ skipped: true, x: 0, y: 0, z: 0 }`（彻底根治真机 `dispatchWorkgroups(0)` 异常）；支持 `out` 零 GC 复用。 | 消除 `PrefabGpuDrivenBridge.js:507,525`、`SsprPlanarReflectionPass.js:78-79` 等分散计算。 |
| `createComputeKernelRegistry(gpuDeviceOrNull, options)` | 按 `kernelId + definesHash` 缓存 `GPUShaderModule` 与 `GPUComputePipeline`（一次编译终身复用，切档零重建）；支持注册 `bindGroup` 槽位布局与双缓冲 ping-pong 绑定复用，杜绝每帧重建 BindGroup。 | 收口全部 9 个模块共 13 个 `@compute` 入口的管线与绑定样板。 |
| `dispatchComputeOrFallback(registry, descriptor)` | **核心跨设备统一入口**：接收 `{ kernelId, wgsl, entryPoint, workgroupSize, dispatchCount, bindings, cpuFallback }`。当运行在有效 WebGPU 设备时自动编码 `beginComputePass → setPipeline → setBindGroup → dispatchWorkgroups`；当运行在 WebGL2 / Node Headless / `forceCpuFallback` 时，**零 `if` 自动执行同源 `cpuFallback(ctx)`** 并上报统一耗时统计至 `FtProfiler`。 | 彻底消除各 Pass 内重复的 `if (activeBackend === 'webgpu') ... else ...` 分支。 |
| `createPingPongStorageBuffer(gpuDeviceOrNull, byteLength, label)` | 封装双缓冲读写交换（`read / write / swap() / dispose()`），无 WebGPU 设备时优雅回退为预分配 `ArrayBuffer` / `TypedArray` 视图，保证 `4` 轮重入显存严格 `+0/+0`。 | 统一 `LocalInteractiveField2D`、`XpbdParticleSolver`、`HiZOcclusionPyramid` 双缓冲管理。 |

### 4.2 `FTEngine/rendering/common/ShaderLibTools.js`（Shader 层工具函数库 · 向后兼容 `GlslWgslCommonSnippets.js`）

**定位**：保留 `GlslWgslCommonSnippets.js` 全部既有导出 100% 零破坏（转为薄重导出），在其之上演进为可按需组合、自动去重的 **WGSL Compute 函数库（`CS_LIB_WGSL`）+ GLSL 300 es 通用片段库（`GLSL300_COMMON_LIB`）**，杜绝同一段着色器数学在 5 个文件里各自手写漂移。

| 分组模块 | WGSL (`CS_LIB_WGSL`) | GLSL 300 es (`GLSL300_COMMON_LIB`) | 解决的现网重复 |
| :--- | :--- | :--- | :--- |
| `thread`（线程与坐标） | `ftIsOutOfBounds1D/2D/3D`、`ftPixelCenterUv(gid.xy, activeSize)`、`ftFlatIndex2D(xy, stride)` | —（片元使用 `gl_FragCoord`） | 13 个 `@compute` 入口手写越界与像素中心 UV 样板 |
| `noise`（噪声与抖动） | `ftIgnNoise`、`ftHash12/13`、`ftHashCurl3D` | `ftIgnNoise`、`ftHash12` | 根治 `BoxSceneFog.js:172`、`FtPbrShaderCore.js:918,938`、`StandardMaterialDitherInjector.js:37` 4 处 IGN 重复 |
| `normal`（法线与位打包） | `ftEncodeOctNormal`（补齐缺失）、`ftDecodeOctNormal`、`ftPackPixelKey10_10_12` / `ftUnpackPixelKey10_10_12` | `ftEncodeOctNormal`、`ftDecodeOctNormal` | 收口 `HybridForwardNormalPass.js:184-234` 与 `SsprPlanarReflectionPass.js:260-261,312-313` |
| `viewport`（DRS 与色彩） | `ftClampDrsUvWithBounds`、`ftLumaRec709`、`ftSafeSmoothstep`、`ftLinearToSrgb / ftSrgbToLinear` | `ftClampDrsUvWithBounds`、`ftLumaRec709`、`ftSafeSmoothstep` | 收口 `ToneMapping.js:214` 及全部后效/反射 Pass |
| `culling`（空间剔除） | `ftAabbOutsideFrustum(minP, maxP, planes)`、`ftSphereOutsideFrustum`、`ftBackfaceConeCulled` | — | 收口 `TwoStageBvhMeshletCuller.js:45-52,124-127` 与 `GpuDrivenShadersAndTSL.js` 重复剔除逻辑 |
| **组合入口** | `composeShaderSource({ target: 'wgsl' \| 'glsl300', modules: ['thread', 'viewport'], sharedStructs: [...], body })` | 自动按拓扑去重拼接、附加 `// [FTShaderLib: ...]` 源码行号标记，零重复声明（同时消除 `SsprPlanarReflectionPass.js` 重复粘贴 3 次 `SsprUniforms` 的问题）。 | 统一全引擎 Shader 源码拼装与离线 `.wgsl` 语法审计口径 |

### 4.3 `FTEngine/rendering/common/GpuTextureAndBufferTools.js`（跨设备纹理 / 缓冲 / 混合 / 恢复统一工具）

**定位**：将分散在 `GraphicsCapabilityProbe`、`Ktx2RuntimeTranscoder`、`FtPbrPhaseI1Extensions`、`SdfTextRenderer` 与 `SharedVfxPool` 中的底层 GPU 纹理与状态差异收口到单一真源。

| 核心导出 API | 职责与行为契约 | 消除的现网重复 |
| :--- | :--- | :--- |
| `probeGpuTextureFormatCapabilities(glOrAdapterOrMock)` | **全仓唯一压缩纹理能力探测真源**（统一探测 `BC7/BC5/ASTC(4×4,6×6,8×8)/ETC2/Anisotropy`）。`GraphicsCapabilityProbe` 与 `Ktx2RuntimeTranscoder` 均直接调用本函数，彻底消灭 2 套重复探测。 | 合并 `GraphicsCapabilityProbe.js:27-65` 与 `Ktx2RuntimeTranscoder.js:291-331`。 |
| `resolveOptimalTextureFormat(caps, semanticProfile)` | 唯一语义选型真源（内置 `dual_normal_rg_ba_linear` 强制禁 `BC5` / `ASTC 8×8`、桌面优先 `BC7`、移动/Apple Silicon 优先 `ASTC 6×6/8×8/4×4`、老设备无缝降级 `RGBA8`）。 | 合并 `Ktx2RuntimeTranscoder.js:337-376` 与 `FtPbrPhaseI1Extensions.js:448-467`。 |
| `uploadSubTextureSafe(gl, target, params)` | 自动保存/设置/恢复 `gl.UNPACK_ALIGNMENT`（`R8`/`RG8` 强制设 `1` 并做 4px 槽宽校验，防 WebGL2 斜切撕裂），支持 Three.js 纹理属性读取与无头 mock 安全直通。 | 抽离 `SdfTextRenderer.js:248-269`，供 3D SDF、地形 `HeightDelta`、`WarFog` 共享。 |
| `resolveSafeBlendingMode(threeNamespace, intent, deviceProfile)` | 统一将语义混合意图（`'alpha'` / `'premultiplied_glow'` / `'cold_iron_opaque'` / `'post_bloom_composite'`）映射至安全混合参数；在 iOS / 移动端或 `post_bloom_composite` / `0 伤冷铁` 语义下**硬禁止硬件 `AdditiveBlending`**，自动降级为预乘/片元求和或 `NormalBlending`。 | 统一收口 `SimpleBloomPass`、`DeclarativeVfxSixCore`、`SharedVfxPool.js:917`、`ThreeBoxRenderAdapter.js:164` 混合策略。 |
| `createManagedGpuResourceRegistry(eventBus)` | 托管所有需要在 `graphics:context_restored` 时原地重建的 GPU 资源（`register(id, { rebuildInPlace, dispose, getVramBytes })`），恢复时按确定性注册序原地重载，确保 4 轮往返显存严格 `+0/+0` 与一键总账统计。 | 统一收口 `FtWorldRenderPipeline.js:260`、`SdfTextRenderer.js:453` 等分散订阅。 |

### 4.4 `FTEngine/core/DeviceDispatchTools.js`（L1 跨端设备画像、减动效与并发调度统一入口）

**定位**：位于 L1 `core/`（零图形 API 依赖），为 `quality/`、`input/`、`ui/`、`rendering/` 提供唯一的只读设备画像与跨端降级分发入口。

| 核心导出 API | 职责与行为契约 | 消除的现网重复 |
| :--- | :--- | :--- |
| `detectRuntimeDeviceProfile(envOverrides?)` | 一次性生成冻结的 `DeviceProfile` 快照：`{ platformTier: 'desktop' \| 'steamdeck' \| 'mobile', isMobile, isSteamDeck, isIos, hasTouch, hardwareConcurrency, maxTouchPoints, devicePixelRatioCap, prefersReducedMotion }`（兼容浏览器、Tauri、Capacitor 与 Node 无头环境，支持 URL/测试注入覆写）。 | 合并 `InputManager.js:306`、`QualityPresetMatrix.js:118-135`、`SafeAreaLayoutAdapter.js:38` 分散环境判断。 |
| `createReducedMotionPolicy(deviceProfile, eventBus?)` | 唯一减动效策略中心：统一输出 `{ enabled, bloomScale: 0.5, hitFlashCap: 0.45, vfxSpawnScale: 0.5, uiTransitionMs: 0 }`，各模块订阅或直接读取，杜绝 4 处各自硬编码阈值。 | 收口 `SimpleBloomPass`、`SharedVfxPool`、`WastelandMechWeathering`、`SafeAreaLayoutAdapter`。 |
| `dispatchParallelOrSync(workerJobSystem, taskSpec)` | 统一并发任务分发入口：有可用 `WorkerJobSystem` 且任务规模超过阈值（如 `itemCount >= minBatchForWorker`）时自动走纯 `Transferable` Worker 池；在 Node/小批量/Worker 受限时透明同步执行并返回一致结构（含 `AbortToken` 贯通）。 | 统一 `AssetStreamingScheduler`、地形生成、Meshlet/BVH 构建、KTX2 转码的 Worker 回退分支。 |

### 4.5 `FTEngine/core/NumericGuards.js`（极薄标量护栏 · 渐进收口，不强行全仓搅动）

- 仅导出 6 个零分配基础纯函数：`sanitizeFinite(v, fallback)`、`clampScalar(v, lo, hi)`、`clamp01(v)`、`dampScalar(cur, target, lambda, dt)`、`ceilDiv(n, divisor)`、`alignUp(value, alignment)`。
- **使用纪律**：所有新模块与 Phase K 改造到的热点模块优先从 `core/NumericGuards.js` 引入；既有稳定模块（126 处历史局部 3 行函数）**严禁为了形式统一做无价值全仓大扫荡**，避免制造大面积无收益 diff。

### 4.6 `FTCommonTools`（L0 24 模块）合理工具边界梳理

严守 `FTCommonTools` **「模块间 0 互相 `import`、零 DOM、零 Three.js」** 铁律，**绝不把图形跨设备工具塞进 `FTCommonTools`**，只做单模块内部的统一门面补齐与定位清晰化：

| 分类 | 涉及模块 | 合理边界策略（Phase K2 轻量落地） |
| :--- | :--- | :--- |
| **A. 已具备 `index.js` 统一门面（7 个）** | `core-math`、`data-memory`、`physics-core`、`net-sync`、`ktx2-pipeline`、`hlod-bake-pipeline`、`sync-ft-engine` | 保持现有稳定契约，零破坏改动。 |
| **B. 运行期高频多文件缺门面（9 个 · 建议补薄 `index.js`）** | `anim-texture`(9)、`input-actions`(6)、`cross-platform-shell`(8)、`audio-mixer`(3)、`world-streaming`(3)、`responsive-viewport`(3)、`floating-joystick`(3)、`csv-binary-table`(4)、`structured-logger`(2) | **仅在各自目录内新增 1 份只做重导出的薄 `index.js`**（0 跨模块 import，100% 兼容原有细粒度路径导入），让业务方 `import { ... } from './vendor/FTCommonTools/anim-texture/index.js'` 一站直达，同时兼容 `module-sync` 白名单。 |
| **C. 离线 CLI / 工具管线（8 个 · 保持独立）** | `unitypackage-fbx-glb-pipeline`、`mesh-decimation-pipeline`、`meshlet-bake-pipeline`、`fracture-bake-pipeline`、`qa-automation-toolkit`、`static-dev-server`、`module-sync`、`procedural-audio` | CLI 脚本与专用单文件工具天然入口明确，**严禁强行合并或过度包装**。 |

---

## 5. 真实模块 Before vs After 代码对比（KISS 威力直览）

### 对比 1：`SsprPlanarReflectionPass.js`（WebGPU Compute 3 Pass 派发 + WebGL2 透明降级 + Shader 拼装）

**Before（现网 `rendering/reflections/SsprPlanarReflectionPass.js:78-79, 190-295, 341-409`）**：
```js
// 痛点 1：SsprUniforms 结构体在 3 个 WGSL 常量里复制粘贴 3 遍（~45 行重复）
// 痛点 2：Pass 内散布 7 处 `if (activeBackend !== 'webgpu')` 手动判别与工作组手算
if (activeBackend !== 'webgpu') return SSPR_MODES.WEBGL2_IBL_FALLBACK;
const workgroupsX = Math.ceil(layout.viewport.width / 8);
const workgroupsY = Math.ceil(layout.viewport.height / 8);
// 若 activeSize 为 0 未拦截，真机 WebGPU 抛验证告警
```

**After（接入 `ComputeShaderTools` + `ShaderLibTools` 后）**：
```js
// 1. Shader 侧：1 份共享结构体 + 按需拼装 CsLib（零重复声明、零手写位打包）
const WGSL_SSPR_RESOLVE = composeShaderSource({
  target: 'wgsl',
  modules: ['thread', 'viewport', 'normal'],
  sharedStructs: [SSPR_UNIFORMS_STRUCT_WGSL],
  body: SSPR_HASH_RESOLVE_BODY_WGSL,
});

// 2. 宿主侧：1 行透明分发，自动处理管线缓存、防 0 派发与 WebGL2 IBL 静默降级
const result = dispatchComputeOrFallback(computeRegistry, {
  kernelId: 'sspr_hash_resolve',
  wgsl: WGSL_SSPR_RESOLVE,
  entryPoint: 'csHashResolve',
  workgroupSize: [8, 8, 1],
  dispatchCount: [layout.viewport.width, layout.viewport.height, 1],
  bindings: ssprBindings,
  cpuFallback: () => evaluateIblFallback(probeSystem, cameraPos, plane),
});
```
> **实效**：单文件删去 ~65 行重复 WGSL 结构体与 7 处手动后端判断，同时自动获得「零工作项防护 + 管线缓存 + 统一 Profiler 计时」。

### 对比 2：`GraphicsCapabilityProbe` + `Ktx2RuntimeTranscoder` + `SdfTextRenderer`（跨设备纹理探测与安全上传）

**Before（现网 `GraphicsCapabilityProbe.js:27-65` + `Ktx2RuntimeTranscoder.js:291-376` + `SdfTextRenderer.js:248-269`）**：
```js
// GraphicsCapabilityProbe.js 与 Ktx2RuntimeTranscoder.js 各自手写一遍：
const hasAstc = Boolean(gl.getExtension('WEBGL_compressed_texture_astc'));
const hasBc7 = Boolean(gl.getExtension('EXT_texture_compression_bptc'));
// ...
// SdfTextRenderer.js 独自硬编码 UNPACK_ALIGNMENT 切换：
const prevAlignment = gl.getParameter(gl.UNPACK_ALIGNMENT);
gl.pixelStorei(gl.UNPACK_ALIGNMENT ?? 0x0cf5, 1);
gl.texSubImage2D(...);
gl.pixelStorei(gl.UNPACK_ALIGNMENT ?? 0x0cf5, prevAlignment);
```

**After（统一收口至 `GpuTextureAndBufferTools`）**：
```js
// 1. 全引擎唯一压缩纹理能力探测与语义择优入口（内置 RG+BA 双法线禁 BC5/ASTC 8×8 红线）
const texCaps = probeGpuTextureFormatCapabilities(glOrAdapter);
const format = resolveOptimalTextureFormat(texCaps, {
  channelLayout: 'dual_normal_rg_ba_linear',
  preferredAstcBlock: deviceProfile.isMobile ? '8x8' : '6x6',
});

// 2. 全引擎任意 R8/RG8/RGBA8 局部更新复用同一安全上传入口（自动保护 UNPACK_ALIGNMENT=1）
uploadSubTextureSafe(gl, gl.TEXTURE_2D, {
  xOffset: slot.x, yOffset: slot.y, width: slot.w, height: slot.h,
  format: 'r8', pixels: glyphSdfBytes,
});
```
> **实效**：消除 2 套重复扩展探测与 2 处重复双法线红线表，且把 `UNPACK_ALIGNMENT=1` 防斜切护栏升级为全引擎共享资产。

### 对比 3：`DeviceDispatchTools`（跨端画像 + 减动效统一入口）

**Before（现网 `InputManager.js:306` + `QualityPresetMatrix.js:118` + 4 处 `prefersReducedMotion`）**：
```js
// 调用方需分别判断 SteamDeck/Mobile，并逐一给 Bloom、VFX、Weathering、UI 传 prefersReducedMotion
const isSteamDeck = /steam|valve|neptune/i.test(gamepad.id);
bloom.setPrefersReducedMotion(rm);
vfxPool.setPrefersReducedMotion(rm);
weathering.update({ prefersReducedMotion: rm });
safeArea.computeLayout({ prefersReducedMotion: rm });
```

**After（统一消费 `DeviceDispatchTools`）**：
```js
const deviceProfile = detectRuntimeDeviceProfile();
const reducedMotion = createReducedMotionPolicy(deviceProfile, eventBus);
// Quality / Input / Bloom / VFX / Weathering / SafeArea 共享同一份冻结画像与策略订阅
```

---

## 6. 分期落地路线图（Phase K · 先核心后铺开，严守零回归）

| 阶段 | 目标版本 | 核心落地范围 | 量化验收门禁 |
| :--- | :--- | :--- | :--- |
| **Phase K1（底座点火 + 热点样板改造 + 顺修相机缺陷）** | `FTEngine v0.2.1.0` | 1. 落地 L1 `core/DeviceDispatchTools.js`、`core/NumericGuards.js`；<br>2. 落地 L2 `rendering/common/{ComputeShaderTools,ShaderLibTools,GpuTextureAndBufferTools}.js`（`GlslWgslCommonSnippets.js` 保留 100% 薄重导出兼容）；<br>3. 率先改造 **4 个最高热点模块**：`SsprPlanarReflectionPass`、`TwoStageBvhMeshletCuller`、`Ktx2RuntimeTranscoder + GraphicsCapabilityProbe`、`SdfTextRenderer`；<br>4. **顺手架构级根治 `world/camera/SoulsCameraRig.js:229`** `followCamera.update(dt, { position, focusPosition })` 签名偏差并补专项回归单测。 | • 全仓 `node --check` 0 错<br>• DAG 自动化防腐单测 **0 违规**<br>• `ComputeShaderTools` 0-workgroup 拦截 + 1,000 次零 GC + WebGL2/CPU 自动降级全绿<br>• `audit-demos` `42/42` PASS + `0 KB` 剥离复核 PASS |
| **Phase K2（其余 Pass 全面收敛 + `FTCommonTools` 门面补齐）** | `FTEngine v0.2.2.0` + `FTCommonTools v0.0.1.37` | 1. `FTEngine` 剩余 Compute/Shader/混合热点收敛：`LocalInteractiveField2D`、`DeformableHeightField`、`TerrainMeshletBuilder`、`DeclarativeGpuVfxSystem`、`HybridForwardNormalPass`、`FtPbrShaderCore`、`BoxSceneFog`、`StandardMaterialDitherInjector`、`SharedVfxPool`（接入安全混合与统一减动效）；<br>2. `FTCommonTools` 为 9 个运行期高频多文件模块补齐薄 `index.js` 聚合门面（严守 0 跨模块 `import` 与 100% 向后兼容旧细粒度路径）。 | • 全仓重复 IGN / OctNormal / 重复压缩纹理探测清零<br>• `FTCommonTools` 28 套单测 0 回归 + 5 游戏 `gate` 5/5 PASS<br>• `FTEngine` 全套单测 + `42/42` Demos 全绿 |
| **Phase K3（双游戏接入瘦身 + 轨道 B 三端实机复验）** | 双游同步版本 | 1. 双游戏（`FeiTuGameWorld` / `FeiTuGamePrj_rpg`）经 `sync-ft-engine` 升级至 `v0.2.2.0`，删除游戏侧零散的后端/设备判断与临时相机绕过代码；<br>2. 跑通轨道 B 5 分钟三端（PC / SteamDeck / 手机）真机基准页确认 WebGPU 与 WebGL2 双轨指标零退化。 | • 双游 `gate` + `legacy-shims` 全绿<br>• 轨道 B 真机 0 报错、`rtRebuildCount === 0`、4 轮显存 `+0/+0` |

---

## 7. 精简 SWOT 与待人类/圆桌拍板清单（3 题）

- **S（优势）**：零新建顶级域、零上帝类，直接把散落在 9 个模块 13 处 `@compute` 与 2 套重复纹理探测的跨设备判断收口为 4 个高内聚工具类，代码量净减且调用方 0 `if (backend)`。
- **W（不足/风险点）**：`ShaderLibTools` 引入字符串按需拼装后，离线 `.wgsl` 审计与浏览器报错行号定位需要规范的源片段注释头，避免调试期难以定位原代码。
- **O（机会）**：为后续 WebGPU Compute 真机全量开启（如 XPBD 粒子、2D 滚动场、SSPR 反射、GPU VFX）提前铺平统一管线缓存与零工作项安全网，大幅降低后续新 Pass 的接入门槛。
- **T（威胁）**：若改造期把不相关的 126 处局部 `clampScalar` 强行全仓替换，会制造无收益的巨型 diff 并增加双游合并冲突，因此必须严守「只收口核心热点与新代码」的克制边界。

### 人类主理人拍板决议与 Phase K1 交付回写（`v1.1` · 2026-12-13）

1. **决议 1（已落地）**：图形工具类直接落位现有 **`FTEngine/rendering/common/`**（`ComputeShaderTools.js`、`ShaderLibTools.js`、`GpuTextureAndBufferTools.js`），不新增顶级域、不新建 `rendering/tools/`；同时在 L1 `core/GpuResourceLifecycleContract.js` 沉淀跨 L2 共享的 `uploadSubTextureSafe` 与 `createManagedGpuResourceRegistry`（由 `GpuTextureAndBufferTools.js` 同步重导出），确保 L2 `ui/SdfTextRenderer.js` 复用同源实现且严格 **0 L2 兄弟耦合 / 0 DAG 违规**。
2. **决议 2（已落地）**：`resolveSafeBlendingMode` 按「移动端/iOS 与后效合成/0 伤冷铁全平台强禁硬件 `AdditiveBlending`，桌面 3D 局部火花默认受控预乘或显式开启桌面限幅加色」正式落地。
3. **决议 3（Phase K1 + Phase K2 全部交付收官）**：
   - **Phase K1（`FTEngine v0.2.1.0` `02e7a06` + `FTCommonTools v0.0.1.37` `90674b9`）**：已完成 L1/L2 五大高内聚工具类、4 大热点改造、`SoulsCameraRig.js:129-130, 229` 根治与 `FTCommonTools` 9 模块薄 `index.js`；
   - **Phase K2（`FTEngine v0.2.2.0` 收官封版）**：已完成剩余 Compute/Shader/IGN/OctNormal/Rec.709 Luma/安全混合/设备画像与减动效热点全面收敛（严格不搅动 126 个不相关稳定老文件），新增架构防腐单测 `tests/PhaseK2FullConvergenceAudit.test.mjs` 锁死全仓 0 重复 IGN/OctNormal/压缩纹理探测/裸 `dispatchWorkgroups` 与 DAG 0 违规，并完成禁 WebGPU 3 图实拍目检，准备交付双游戏进入 Phase K3 同步接入。
