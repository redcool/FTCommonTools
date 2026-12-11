# FTCommonTools (`v0.0.1.30`)

Reusable, framework-free modules shared by our game projects (mobile + Steam).

通用模块库（当前基线 **`v0.0.1.30`** · 共 **24 个独立模块** · **27 套 / 151 条零依赖 Node 单测全绿**）：跨项目的复用模块，不依赖任何游戏工程与渲染引擎。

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
| [net-sync](net-sync/Readme.md) | Zero-dependency multiplayer sync foundation aligned with `GD-GW-NET-001`: `ParallelWorldProtocol` (`FTNS` binary codec + 16B input frame + named parallel world & QMRT phase-drift slot allocator), `SnapshotInterpolator` (slerp/shortest-angle/bounded extrapolation/100m origin shift), `ClientPredictionRollback` (reconciliation replay + visual error decay), and pluggable `TransportAdapter` (WebSocket / WebRTC DataChannel + deterministic in-memory `LoopbackTransport`). | none |
| [static-dev-server](static-dev-server/Readme.md) | Zero-dependency local static dev server (`v0.0.1.30`) with port fallback, `.wgsl`/`.ktx2` MIME support, path traversal guard, and opt-in dev-only localhost `GET /__ft-editor/health` & `POST /__ft-editor/save` atomic JSON writeback (10-prefix whitelist: `content/data/{worlds,scenes,prefabs,stories,animations,vfx,weather,daytime,audio,editor-layouts}/*.json`, `<= 2 MB`, `.tmp` atomic rename). | Node 18+ (dev only) |
| [unitypackage-fbx-glb-pipeline](unitypackage-fbx-glb-pipeline/Readme.md) | Offline build tool: Unity `.unitypackage` extractor + Blender headless FBX/Synty-to-GLB batch exporter + `SharedAssets` catalog-first pipeline (`--shared-root`, `catalog.json`/`CATALOG.md`, `ffmpeg` JPG/WebP atlas optimization, `/shared-assets/*` dev mount helper, hardlink/copy project sync). | Python 3 + Blender + FFmpeg (offline only) |
| [mesh-decimation-pipeline](mesh-decimation-pipeline/Readme.md) | Offline build tool: declarative mesh decimation & multi-level LOD (`LOD0/LOD1/LOD2`) pipeline via headless Blender `Decimate` (`COLLAPSE` + UV/seam/boundary & skinned weight normalization protection) with before/after report and automatic `SharedAssets/catalog.json` + `CATALOG.md` writeback. | Node 18+ + Blender (offline only) |
| [meshlet-bake-pipeline](meshlet-bake-pipeline/Readme.md) | Offline build tool: zero-dependency GLB geometry parser & 64-tri Morton-clustered `.mlet.bin` Meshlet sidecar baker (with `--single-sided` 6-axis normal cone clustering & `SharedAssets` catalog writeback). | Node 18+ (offline only) |
| [fracture-bake-pipeline](fracture-bake-pipeline/Readme.md) | Offline build tool: M1.3-B pre-fracture VAT baker (`.fvat.bin` Float16/Float32 + headless Blender `bmesh` Voronoi fracture + deterministic JS fallback). | Node 18+ + optional Blender (offline only) |
| [ktx2-pipeline](ktx2-pipeline/README.md) | Offline build tool (`v0.0.1.22` → `v0.0.1.24`): Khronos KTX2 v2.0 container codec, linear tangent-space Normal XY dual-channel encoder (`z = sqrt(1 - x^2 - y^2)`), ORM channel packer, full Mip-chain generator, `toktx`/`basisu` auto-detection with deterministic pure-JS ZLIB fallback CLI (`pack-ktx2.mjs`), and Phase F1 `BaseMap + 4-Splat` dual-tier terrain texture packer (`TerrainSplatPacker.js` / `pack-terrain-splat.mjs`, locked `ORM`, forced `uastc` normalized `splat_weight`, `low_power <= 3.0 MB` & `full_pbr >= 70%` VRAM savings). | Node 18+ + optional toktx/ffmpeg (offline only) |
| [hlod-bake-pipeline](hlod-bake-pipeline/README.md) | Offline build tool (`v0.0.1.23`): 100m chunk static HLOD merger & deterministic spatial vertex-clustering decimator (`<= 2` DrawCalls, `>= 60%` triangle reduction), valid GLB 2.0 + `.hlod.json` sidecar + shared low-res `etc1s` KTX2 atlas baker (`bake-chunk-hlod.mjs`), aligned with `FTEngine` `ThreeRingStreamingController` Tier 1 (`200~800m`). | Node 18+ (offline only) |
| [qa-automation-toolkit](qa-automation-toolkit/Readme.md) | Offline QA tool (`v0.0.1.30`): zero-dependency commercial asset & GPL-3.0 zero-leak compliance gate (`git ls-files`/staged/ref, word-boundary `gpl-forma-contamination` guard), workspace `node --check` + `node --test` runner, headless Chrome WebGL2 smoke (`1280×800` + `390×844`, `.wgsl`/`.ktx2` MIME) preferring `window.__ftProfiler.getSnapshot()` (6-group frozen contract) with smooth fallback to `window.__FT_QA_PROBE__`/WebGL Hook, `--editor-check` real DOM assertions (`#ftEdCanvas >= 0.80` / 1:1 pixel ratio / `commandBridge` / 0 normal editor requests), `--no-commercial` fallback simulator, and release bundle auditor (dual-track `editor/` + `ft-editor/`, `editor-layouts/`, `SimpleFileBrain/`, undeclared `Plugins/*`, offline `new URL(...worker.js, import.meta.url)` 404 & Module Worker bare-specifier audit while preserving all 9 runtime declarative JSON directories). | Node 18+ + Chrome/Edge (offline only) |
| [cross-platform-shell](cross-platform-shell/Readme.md) | Offline packaging tool & unified runtime bridge (`v0.0.1.30`): generates Steam/PC/SteamDeck Tauri 2 (`src-tauri/`, CSP with `worker-src 'self' blob:`) and Android/iOS Capacitor 6+ (`capacitor.config.json`, same-origin Transferable Module Worker guide) shell skeletons, packages offline `dist-web/` preserving all 9 runtime declarative JSON directories with manifest-pruned `SharedAssets` & full-depth `SimpleFileBrain/` + dual-track `editor/` + `ft-editor/` + `editor-layouts/` + undeclared `Plugins/*` 0 KB stripping, and provides unified gamepad/fullscreen/offline-save (`window.__FT_SHELL_BRIDGE__`) contract. | Node 18+ (offline CLI; zero-dep browser bridge) |
| [sync-ft-engine](sync-ft-engine/README.md) | Offline build tool (`v0.0.1.30` · v2): zero-dependency declarative `FTEngine` recursive synchronizer & drift gate (`ft-engine.sync.json`, supports 1-segment domains & 2-segment subdomains like `rendering/box-render` / `Plugins/rapier3d`, anti-explosion subdomain closure for legacy thin re-export shells & offline `new URL(...worker.js, import.meta.url)` references, dual-track `includeDevEditor` for `editor/` + `ft-editor/`, deterministic `vendor/FTEngine/.ft-engine-sync-lock.json` SHA-256 lockfile, `--dry-run` / `--check` / `--json`). | Node 18+ (offline only) |
| [module-sync](module-sync/Readme.md) | Offline build tool: one-way synchronizer copying runtime FTCommonTools modules into any game project's `vendor/FTCommonTools` while excluding offline tools, tests and readmes. | Node 18+ (offline only) |

## Verify / 验证

```powershell
node --test .\core-math\CoreMath.test.mjs .\physics-core\PhysicsCore.test.mjs .\data-memory\DataMemory.test.mjs .\responsive-viewport\ViewportLayout.test.mjs .\floating-joystick\JoystickMath.test.mjs .\structured-logger\StructuredLogger.test.mjs .\procedural-audio\ProceduralAudio.test.mjs .\audio-mixer\AudioMixer.test.mjs .\csv-binary-table\CsvBinaryTable.test.mjs .\input-actions\ActionSnapshot.test.mjs .\anim-texture\AnimTexture.test.mjs .\anim-texture\MultiClipBlendTree.test.mjs .\anim-texture\SocketAndSpring.test.mjs .\world-streaming\WorldStreaming.test.mjs .\net-sync\NetSync.test.mjs .\static-dev-server\StaticDevServer.test.mjs .\unitypackage-fbx-glb-pipeline\SyntyGlbPipeline.test.mjs .\mesh-decimation-pipeline\MeshDecimationPipeline.test.mjs .\meshlet-bake-pipeline\MeshletBakePipeline.test.mjs .\fracture-bake-pipeline\FractureBakePipeline.test.mjs .\ktx2-pipeline\tests\Ktx2Pipeline.test.mjs .\ktx2-pipeline\tests\TerrainSplatPacker.test.mjs .\hlod-bake-pipeline\tests\HlodBakePipeline.test.mjs .\qa-automation-toolkit\QaAutomationToolkit.test.mjs .\cross-platform-shell\CrossPlatformShell.test.mjs .\sync-ft-engine\SyncFtEngine.test.mjs .\module-sync\ModuleSynchronizer.test.mjs
```

## Consuming / 引用方式

Copy or submodule this repository into a project's `vendor/FTCommonTools` directory. Games are served from their own folder, so modules must live inside the game folder at runtime; do not import across project boundaries.

把这个库整目录复制或 submodule 到项目的 `vendor/FTCommonTools` 下使用。游戏在浏览器里只服务自己的目录，运行期不能跨项目引用。

## License

MIT. See [LICENSE](LICENSE).
