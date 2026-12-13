# FTCommonTools (`v0.0.1.40`)

Reusable, framework-free modules shared by our game projects (mobile + Steam).

通用模块库（当前基线 **`v0.0.1.40`** · 含根 `package.json` · 共 **24 个独立模块** · **16 个统一 `index.js` 门面** · **30 套 / 184 条零依赖 Node 单测全绿** · 全仓执行 `SPEC-ENG-KISS-001` `<= 600` 行防膨胀门禁）：跨项目的复用模块，不依赖任何游戏工程与渲染引擎。

> **统一门面（`index.js` · 16/24 模块）**：`core-math`、`data-memory`、`physics-core`、`net-sync`、`ktx2-pipeline`、`hlod-bake-pipeline`、`sync-ft-engine`、`anim-texture`、`input-actions`、`cross-platform-shell`、`audio-mixer`、`world-streaming`、`responsive-viewport`、`floating-joystick`、`csv-binary-table`、`structured-logger`（全部严守零跨模块 `import` 与 100% 向后兼容细粒度子文件路径导入；其余 8 个离线 CLI / 单文件工具保持独立入口）。

---

## Rules / 规则

1. One directory per module; the directory name is the module name. 一个模块一个目录，目录名即模块名。
2. Modules never import each other and never import a game project. 模块之间不互相引用，也不引用游戏工程。
3. No dependency on a specific rendering engine. When an engine needs adapting, expose pure computation or an interface contract instead. 不依赖具体渲染引擎。
4. Every module ships a `Readme.md` with its contract, inputs, outputs and how to verify it. 每个模块必须有 Readme，写清契约与验证方式。
5. Code comments are in Chinese; identifiers are spelled out in full, no abbreviations. 代码注释中文，标识符不缩写。
6. Pure computation lives in its own file so it can be tested in Node without a DOM. 纯计算单独成文件，便于在 Node 里测试。

## Modules / 模块

| Module | Purpose | Runtime dependency |
| --- | --- | --- |
| [core-math](core-math/Readme.md) | L1 foundational deterministic math: Mulberry32 + FNV-1a PRNG, framerate-independent damping, 1D/3D second-order damped springs, 2D/3D vectors & column-major mat4 helpers, AABB/sphere/circle/capsule/ray intersections, and 2D/3D spatial hash grids. | none |
| [physics-core](physics-core/Readme.md) | L1/L2 framework-free pure-math physics core (`v0.0.1.28`): AABB / 15-axis SAT OBB / Capsule / Sphere / Ray narrowphase + MTV, 32B linear SAH BLAS `TriangleFlatBvh` (zero-copy serialization, fixed-stack zero-GC `raycast` / exact continuous `sphereCast` / `closestPoint` / `overlapSphere` + `±100m` origin shift), full scene query & high-speed CCD sweeper, 16B SoA `XpbdParticleSolver` (Distance / Bending / Breakable-Self-Healing Adhesion / Shape-Matching Polar Decomposition / PBF Fluid + WGSL Compute contract), `ForceFieldMath`, 10-layer `CollisionLayerMatrix`, `PhysicsMaterialRegistry`, and 60Hz `FixedTimestepClock`. | none |
| [data-memory](data-memory/Readme.md) | 16-byte GPU-aligned struct layout/buffer (`AlignedStructLayout` + `AlignedStructBuffer` with CPU SoA mirror, dirty-range zero-copy views for WebGL2 UBO & WebGPU StorageBuffer, GLSL/WGSL struct generator) and reference-counted `ResourceRegistry` (async deduplication, tag release, LRU auto-dispose). | none |
| [responsive-viewport](responsive-viewport/Readme.md) | Viewport adaptation for phone portrait/landscape, desktop windows and Steam fullscreen: letterbox or fill, pixel-ratio cap, safe-area insets, suggested vertical field of view. | none |
| [floating-joystick](floating-joystick/Readme.md) | Unified floating virtual joystick math and browser Pointer listener for mouse drag (PC) and single-finger drag (mobile). | none |
| [input-actions](input-actions/Readme.md) | Unifies keyboard, gamepad and injected analog sources (e.g. the floating joystick) into named actions with per-frame press/release edges. Does not import the joystick module; the game wires them together. | none |
| [structured-logger](structured-logger/Readme.md) | Ring-buffered structured JSON logger for Node and browser runtimes, avoiding scattered console.log calls. | none |
| [procedural-audio](procedural-audio/Readme.md) | Zero-asset WebAudio unlock, mute toggle, parameter normalization and tone envelope synthesizer. | none |
| [audio-mixer](audio-mixer/Readme.md) | 3-bus WebAudio mixer (master/music/effects + dynamics compressor), clip cache with cooldown throttling, pitch jitter, no-repeat variation picker, polyphony ducking, and layered noise+tone synth fallback. | none |
| [csv-binary-table](csv-binary-table/Readme.md) | Excel-friendly UTF-8 BOM CSV parser/formatter, compact FTBT binary table compiler/decoder, and zero-async frozen ESM table compiler (with float32 precision sanitization). | none |
| [anim-texture](anim-texture/Readme.md) | Bone-matrix animation texture (VAT / BoneTexture) codec, FTAT v1 binary format, crossfade playback state machine, N-clip GPU blend tree (WebGL2 GLSL + WebGPU WGSL + bone masks), dual-track GPU `SocketRegistry` (16-byte aligned `SocketMatrixBuffer`, WebGL2 single-bone vertex attachment & WebGPU WGSL `@compute` batch sockets), `BoneSpringPhysics` solver for capes/pendants/antennas, and Three.js InstancedMesh adapter. | none (Three.js injected) |
| [world-streaming](world-streaming/Readme.md) | Engine-agnostic 100×100 large-world chunk streaming planner supporting both `quad2x2` (at most 4 chunks with quadrant hysteresis) and `grid3x3` (compatible 9-chunk mode), plus double-precision integer-chunk floating-origin shift orchestrator. | none |
| [net-sync](net-sync/Readme.md) | `@deprecated-in-favor-of FTEngine/network/`（历史兼容与独立纯逻辑参考实现，保留 100% 兼容与单测不物理删除；全工作室新建联机统一采用 `FTEngine/network/` 28B 冻结协议 魔数 `0x4654`）：`ParallelWorldProtocol` (`FTNS`)、`SnapshotInterpolator`、`ClientPredictionRollback` 与 `TransportAdapter`。 | none |
| [static-dev-server](static-dev-server/Readme.md) | Zero-dependency local static dev server (`v0.0.1.38`, `DEV_ONLY`) with port fallback, `.wgsl`/`.ktx2` MIME support, malformed percent-encoding `400 Bad Request` guard, path traversal guard, and opt-in dev-only localhost `GET /__ft-editor/health` & `POST /__ft-editor/save` atomic JSON writeback with loopback IP + `Origin` / `Sec-Fetch-Site` CSRF `403` protection (10-prefix whitelist, `<= 2 MB`, `.tmp` atomic rename). | Node 18+ (dev only) |
| [unitypackage-fbx-glb-pipeline](unitypackage-fbx-glb-pipeline/Readme.md) | Offline build tool: Unity `.unitypackage` extractor + Blender headless FBX/Synty-to-GLB batch exporter + `SharedAssets` catalog-first pipeline (`--shared-root`, `catalog.json`/`CATALOG.md`, `ffmpeg` JPG/WebP atlas optimization, `/shared-assets/*` dev mount helper, hardlink/copy project sync). | Python 3 + Blender + FFmpeg (offline only) |
| [mesh-decimation-pipeline](mesh-decimation-pipeline/Readme.md) | Offline build tool: declarative mesh decimation & multi-level LOD (`LOD0/LOD1/LOD2`) pipeline via headless Blender `Decimate` (`COLLAPSE` + UV/seam/boundary & skinned weight normalization protection) with before/after report and automatic `SharedAssets/catalog.json` + `CATALOG.md` writeback. | Node 18+ + Blender (offline only) |
| [meshlet-bake-pipeline](meshlet-bake-pipeline/Readme.md) | Offline build tool: zero-dependency GLB geometry parser & 64-tri Morton-clustered `.mlet.bin` Meshlet sidecar baker (with `--single-sided` 6-axis normal cone clustering & `SharedAssets` catalog writeback). | Node 18+ (offline only) |
| [fracture-bake-pipeline](fracture-bake-pipeline/Readme.md) | Offline build tool: M1.3-B pre-fracture VAT baker (`.fvat.bin` Float16/Float32 + headless Blender `bmesh` Voronoi fracture + deterministic JS fallback). | Node 18+ + optional Blender (offline only) |
| [ktx2-pipeline](ktx2-pipeline/README.md) | Offline build tool (`v0.0.1.40`): modularized Khronos KTX2 v2.0 container codec (`Ktx2ContainerCodec.js`), zero-dep PNG/ffmpeg pixel loader (`PngPixelCodec.js`), `<studio_root>/tools-bin/` auto-discovery & native `toktx`/`astcenc` wrapper (`NativeCliToolDiscovery.js`), ASTC/dual-normal preset & manifest planner (`Ktx2PresetPlanner.js`), linear Normal XY & `RG+BA` dual-normal encoder (`NormalMapXyEncoder.js`), lean batch orchestrator (`Ktx2TexturePacker.js`), Phase F1 `BaseMap + 4-Splat` terrain packer, modular Phase I 64-frame JONSWAP ocean pipeline (`JonswapOceanSpectrum.js` + `OceanKtx2ArrayEncoder.js` + lean `OceanSequenceBaker.js` `<= 550L`), dual-stage lossless no-Mip LUT + MatCap generator, and Phase J-1 PowerVFX 4-asset generator. | Node 18+ + optional tools-bin (toktx/astcenc)/Blender/ffmpeg (offline only) |
| [hlod-bake-pipeline](hlod-bake-pipeline/README.md) | Offline build tool (`v0.0.1.40`): modular 100m chunk static HLOD pipeline (`GlbStaticMeshCodec.js` + `SpatialMeshDecimator.js` + lean `ChunkHlodMeshMerger.js` `<= 550L`, `<= 2` DrawCalls, `>= 60%` triangle reduction), valid GLB 2.0 + `.hlod.json` sidecar + shared low-res `etc1s` KTX2 atlas baker (`bake-chunk-hlod.mjs`), aligned with `FTEngine` `ThreeRingStreamingController` Tier 1 (`200~800m`). | Node 18+ (offline only) |
| [qa-automation-toolkit](qa-automation-toolkit/Readme.md) | Offline QA tool (`v0.0.1.38`): zero-dependency commercial asset (incl. `.ktx2`), GPL-3.0 `Forma`, offline `refs/PowerXXX`, **`static-dev-server` browser runtime leak** & **AI Debug Gizmos (`AiDebugGizmosOverlay` / `_debug_ai` / `editor/AiDebug`, allowing L1 `core/AiDebugSnapshotContract.js`)** zero-leak compliance gate, **FTEngine legacy shim `0`-reference scanner (`scanLegacyShimImports` / `--check-legacy-shims` / `legacy-shims` covering all 23 Stage R1 thin shims without false positives on new 13-Domain subpaths)**, workspace `node --check` + `node --test` runner, headless Chrome WebGL2 smoke (`1280×800` + `390×844`, `.wgsl`/`.ktx2` MIME) preferring `window.__ftProfiler.getSnapshot()`, `--editor-check` real DOM assertions, `--no-commercial` fallback simulator, and release bundle auditor (`editor/` + `ft-editor/` + `editor-layouts/` + `static-dev-server/` + `AiDebugGizmosOverlay`/`_debug_ai` 0 KB strip, `SimpleFileBrain/`, undeclared `Plugins/*`, offline Worker URL + bare-specifier & standalone `.wgsl` URL 404 audit). | Node 18+ + Chrome/Edge (offline only) |
| [cross-platform-shell](cross-platform-shell/Readme.md) | Offline packaging tool & unified runtime bridge (`v0.0.1.38`): generates Steam/PC/SteamDeck Tauri 2 (`src-tauri/`, CSP with `worker-src 'self' blob:`) and Android/iOS Capacitor 6+ (`capacitor.config.json`, same-origin Transferable Module Worker guide) shell skeletons, packages offline `dist-web/` preserving all 9 runtime declarative JSON directories & L1 `core/AiDebugSnapshotContract.js` while 0 KB stripping `SimpleFileBrain/`, dual-track `editor/` + `ft-editor/` + `editor-layouts/`, `static-dev-server/`, `AiDebugGizmosOverlay` + `_debug_ai/`, and undeclared `Plugins/*`, and provides unified gamepad/fullscreen/offline-save (`window.__FT_SHELL_BRIDGE__`) contract. | Node 18+ (offline CLI; zero-dep browser bridge) |
| [sync-ft-engine](sync-ft-engine/README.md) | Offline build tool (`v0.0.1.40` · v2): modular zero-dependency declarative `FTEngine` recursive synchronizer (`EngineModuleClosureResolver.js` + `EngineLegacyShimScanner.js` + lean `SyncFtEngineCore.js` `<= 550L`), drift gate & **legacy shim `0`-reference scanner (`--check-legacy-shims` / `scanProjectLegacyShimImports`)** (`ft-engine.sync.json`, supports 1-segment domains & 2-segment subdomains like `rendering/box-render` / `Plugins/rapier3d`, anti-explosion subdomain closure, offline Worker URL closure, dual-track `includeDevEditor`, deterministic `.ft-engine-sync-lock.json` SHA-256 lockfile, `--dry-run` / `--check` / `--check-legacy-shims` / `--json`). | Node 18+ (offline only) |
| [module-sync](module-sync/Readme.md) | Offline build tool (`v0.0.1.40`): one-way synchronizer copying runtime FTCommonTools modules into any game project's `vendor/FTCommonTools` while excluding offline tools, tests, readmes, and `DEV_ONLY_TOOL_MODULE_NAMES` (`static-dev-server` excluded by default; opt-in via `--include-dev-tools` or `--modules`), with deterministic `.ft-common-tools-sync-lock.json` SHA-256 lockfile, `--dry-run`, `--check`, 16-facade regression tests (`RuntimeModuleFacades.test.mjs`), and `SPEC-ENG-KISS-001` 600-line anti-bloat guard (`ModuleSizeGuard.test.mjs`). | Node 18+ (offline only) |

## 双仓单一真源与职责边界表（`FTCommonTools` vs `FTEngine`）

- **总体分工铁律**：
  - **`FTCommonTools`（L0 底座与离线工具链）**：专注 **「纯无状态基础算法 + 离线资产/构建/QA 工具链」**，严守零 DOM、零 Three.js、零跨模块 `import`；
  - **`FTEngine`（L1~L4 运行期引擎）**：专注 **「运行期游戏引擎全栈」**（跨后端 WebGPU/WebGL2 渲染、ECS/状态机、音频空间化、网络联机全栈、物理封装、UI 与开发期编辑器）。
- **7 组重叠领域单一真源定界清单**：

| # | `FTCommonTools` 模块 | `FTEngine` 对应域 | 单一真源归属与分层协作策略 |
| --- | --- | --- | --- |
| 1 | `net-sync/` | `FTEngine/network/` | **`FTEngine/network/` 为全工作室唯一联机真源**（28B 冻结协议，魔数 `0x4654`）；`FTCommonTools/net-sync/` 正式标注 `@deprecated-in-favor-of FTEngine/network/` 作为历史兼容与独立纯逻辑参考实现，保留 100% 既有导出与单测且绝不物理删除。 |
| 2 | `physics-core/` | `FTEngine/physics/core/` | **6/6 核心文件严格保持跨仓 SHA-256 同源镜像**（纯数学窄相/BVH/CCD/XPBD 底座）；引擎端 `FTEngine/physics/` 在其上提供世界封装与可选 `Plugins/rapier3d` 适配。 |
| 3 | `audio-mixer/` | `FTEngine/audio/` | `audio-mixer/` 提供零引擎依赖的底层三总线混音、压限与防连播纯计算，可作为共享 `AudioContext` 底层混音器注入 `FTEngine/audio/`；3D 空间音效、材质脚步与自适应战区配乐归 `FTEngine/audio/`。 |
| 4 | `input-actions/` | `FTEngine/input/` | `input-actions/` 提供轻量无引擎依赖的动作快照与键鼠/手柄纯逻辑映射；全栈跨设备输入（SteamDeck/触屏/连招缓冲/辅助瞄准）统一归 `FTEngine/input/`。 |
| 5 | `responsive-viewport/` | `FTEngine/ui/`（`SafeAreaLayoutAdapter`） | `responsive-viewport/` 提供纯数学视口比例、安全区与 FOV 建议计算；运行期画布缩放、DRS 与游戏 UI 布局适配归 `FTEngine/ui/`。 |
| 6 | `world-streaming/` | `FTEngine/world/`（`ThreeRingStreamingController`） | `world-streaming/` 提供 100×100 大世界纯数学九宫格/田字分块与整数原点漂移换算；三环异步流式调度、HLOD 切换与场景实体挂载归 `FTEngine/world/`。 |
| 7 | `core-math/` | `FTEngine/core/`（`NumericGuards` 等） | `core-math/` 提供无状态纯数学算法库（PRNG、弹簧阻尼、向量矩阵、几何求交、空间哈希）；运行期事件总线、设备画像、Worker 作业池与极薄标量护栏归 `FTEngine/core/`。 |

## Verify / 验证

```powershell
node --test .\core-math\CoreMath.test.mjs .\physics-core\PhysicsCore.test.mjs .\data-memory\DataMemory.test.mjs .\responsive-viewport\ViewportLayout.test.mjs .\floating-joystick\JoystickMath.test.mjs .\structured-logger\StructuredLogger.test.mjs .\procedural-audio\ProceduralAudio.test.mjs .\audio-mixer\AudioMixer.test.mjs .\csv-binary-table\CsvBinaryTable.test.mjs .\input-actions\ActionSnapshot.test.mjs .\anim-texture\AnimTexture.test.mjs .\anim-texture\MultiClipBlendTree.test.mjs .\anim-texture\SocketAndSpring.test.mjs .\world-streaming\WorldStreaming.test.mjs .\net-sync\NetSync.test.mjs .\static-dev-server\StaticDevServer.test.mjs .\unitypackage-fbx-glb-pipeline\SyntyGlbPipeline.test.mjs .\mesh-decimation-pipeline\MeshDecimationPipeline.test.mjs .\meshlet-bake-pipeline\MeshletBakePipeline.test.mjs .\fracture-bake-pipeline\FractureBakePipeline.test.mjs .\ktx2-pipeline\tests\Ktx2Pipeline.test.mjs .\ktx2-pipeline\tests\TerrainSplatPacker.test.mjs .\ktx2-pipeline\tests\PhaseIAssetPipelines.test.mjs .\hlod-bake-pipeline\tests\HlodBakePipeline.test.mjs .\qa-automation-toolkit\QaAutomationToolkit.test.mjs .\cross-platform-shell\CrossPlatformShell.test.mjs .\sync-ft-engine\SyncFtEngine.test.mjs .\module-sync\ModuleSynchronizer.test.mjs .\module-sync\RuntimeModuleFacades.test.mjs .\module-sync\ModuleSizeGuard.test.mjs
```

## Consuming / 引用方式

Copy or submodule this repository into a project's `vendor/FTCommonTools` directory. Games are served from their own folder, so modules must live inside the game folder at runtime; do not import across project boundaries.

把这个库整目录复制或 submodule 到项目的 `vendor/FTCommonTools` 下使用。游戏在浏览器里只服务自己的目录，运行期不能跨项目引用。

## License

MIT. See [LICENSE](LICENSE).
