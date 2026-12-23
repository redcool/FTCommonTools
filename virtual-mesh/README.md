# virtual-mesh (`FTCommonTools/virtual-mesh`)

零 Three.js / 零 DOM / 零跨模块静态依赖的 **WebGPU 虚拟微多边形（VirtualMesh / Nanite 级）+ WebGL2 同源降级**全栈通用渲染底座（支撑 **15M ~ 380 亿 ~ 1000 亿源三角面**开放世界单屏 O(1) 渲染）。

## 核心管线架构（全链路 Reversed-Z `depth32float`）

```
CPU 零阻塞直通（或 64m BVH / HTTP Range 206 按需流式页池）
  ↓
Pass -1  GPU L1 空间块粗剔除（128m~160m Chunk 视锥 + Prev-Hi-Z）
  ↓
Pass  0  GPU L2 实例级剔除（视锥 + Prev-Hi-Z + 独立 nearDyn 65k / midDyn 393k / Far Impostor 专槽零溢出）
  ↓
Pass  1  GPU L3 Cluster DAG 逐簇切割（屏幕误差 <= 0.75px + 视锥 + 法线背锥 + Prev-Hi-Z + HW/SW 自动分流）
  ↓
Phase 1  HW 4B/px r32uint VisBuffer + SW 32-bit Reversed-Z 确定性 Compute 软光栅（16 簇/WG = 1,048,560 槽，满溢自动回落 HW）
  ↓
Hi-Z     HW+SW 深度合流构建 Reversed-Z 保守 Min-Depth 金字塔（@ft/common/gpu-hiz）
  ↓
Phase 2  Two-Phase 遮挡恢复（单簇 & 整栋实例补画 + 越界槽位硬门禁，杜绝快甩镜头单帧黑洞）
  ↓
CSM      3-Cascade Texel-Snapped 正交阴影（Power 3/5/9-Tap + 分帧刷新 + 快速转向 >16° 全级联即时强制刷新）
  ↓
Resolve  8×8 Tile Compute 材质分拣延迟着色（齐次解析重心 + 解析 ddx/ddy + 8×256² Texture2DArray PBR）
  ↓
Post     极远距 Impostor（万向锁安全 camRight + LOD/Hybrid 热力着色）→ Linear HDR → ACES/Gamma → Backbuffer Blit
```

## 模块文件契约（全量严守 `ModuleSizeGuard` 行数红线）

| 文件 | 职责 |
| --- | --- |
| `FtvmBinaryFormat.js` | `.ftvm v2` 二进制格式编解码（96B ClusterMeta 含同源 `selfLodSphere`/`parentLodSphere`、16-bit 局部量化、UV 保真与分页表） |
| `VirtualMeshQemSimplifier.js` | Garland-Heckbert QEM 简化器：强制开放边与外部组边界锁死（零解锁脚枪）+ 严格 2-流形 **Link Condition** 护栏（杜绝 LOD1/2 折叠打洞） |
| `VirtualMeshDagBuilder.js` | 128-Tri 邻接图分簇 + 紧凑 2×2 共享边界成组 + Ritter 紧致最小外接球 Cluster DAG 烘焙器（与 Rust 1.95 `baker-rs` 同构） |
| `VirtualMeshMegabufferPacker.js` | 多独特资产 GPU Megabuffer 打包与 8 套默认 `FT_PBR` 材质表 |
| `WebGpuVirtualMeshPagePool.js` | 固定预算 Demand-Paged 流式页池（根页钉驻 + GPU 缺页优先级反馈 + 热点保护 LRU 淘汰 + HTTP/2 Range 206 渐进拉页） |
| `WebGpuVirtualMeshChunkCull.js` | Pass -1 / Pass 0 三级 GPU 空间格子剔除与 380 亿~1000 亿程序化大陆生成器 |
| `VirtualMeshWgslShaders.js` | Pass 1 DAG 切割 + Phase 2 恢复 + 4B/px Reversed-Z VisBuffer 顶点/片元原生 WGSL |
| `WebGpuVirtualMeshSwRaster.js` | 32-bit Reversed-Z 确定性 Compute 软光栅（Pass A 深度 `atomicMax` + Top-Left 填充规则 + Pass B `atomicMin` 零竞态写 VisID，16 簇/WG = 104 万槽） |
| `WebGpuTileMaterialResolve.js` | 8×8 Tile Compute 材质分拣延迟 FT_PBR 着色器（含 7 种 X-Ray 透视模式：`lit/meshlet/lod/normals/csm/uv/hybrid`） |
| `WebGpuVirtualMeshCsm.js` | 3 级联 Texel-Snapped GPU-Driven CSM 阴影管线（支持 C0/C1/C2 分帧 + 快速转向全刷新） |
| `WebGpuVirtualMeshImpostorPass.js` | 极远距 2-Tri 广告牌合帧通道（万向锁安全 `camRight` + 深度/SW Vis 融合） |
| `WebGpuHdrGammaBlitPass.js` | Linear HDR 离屏目标 → RCAS 锐化 + ACES/Gamma 转换 → Backbuffer Blit 三段管线（支持分离内渲/输出分辨率） |
| `WebGpuFtTsrPass.js` | 纯 WebGPU 原生时域超分 FT-TSR（Halton 16 相亚像素抖动 + Reversed-Z 精确解析重投影 + 5-Tap Catmull-Rom + YCoCg 方差裁剪抗鬼影；支持 `native 100% / quality 67% / balanced 58% / performance 50%`） |
| `WebGpuFtFrameGenPass.js` | 纯 WebGPU 双向运动矢量 ×2 帧生成插帧 FT-FrameGen（严格运行于 Linear 3D HDR 空间，Gamma/UI 独立后叠绝不重影） |
| `WebGpuTimestampProfiler.js` | `timestamp-query` 硬件硅片纳秒级计时器（剔除 / 光栅 / 解析分桶耗时） |
| `WebGpuVirtualMeshRenderer.js` | 主调度器（`<=450L`）：串联全链路、事件驱动 `onGpuFrameDone` 三/四缓冲无空转泵帧、`applyOriginShift`、`device.lost` 保护与零泄漏 `dispose()` |
| `VirtualMeshDagSelector.js` / `ThreeVirtualMeshAdapter.js` | WebGL2 / CPU 同源 DAG 逐簇切割与 Three.js 适配层（与 WebGPU 共享同一 `.ftvm v2` 烘焙真源） |
| `bake-virtual-mesh.mjs` / `ft-vm-bake.mjs` / `baker-rs/` | Rust 1.95 零外部 crate 多核离线烘焙 CLI（支持单物体 / 全场景 / 64m 增量哈希重烘） |

## 验证命令

```powershell
# 运行 VirtualMesh 全 12 项单测（含 Rust Baker、QEM DAG 球包含不变量、Range 206、38B 契约）
node --test .\virtual-mesh\VirtualMesh.test.mjs

# 运行全仓 268 项单测 + ModuleSizeGuard 行数门禁
$files = Get-ChildItem -Recurse -Filter "*.test.mjs" | ForEach-Object { $_.FullName }; node --test @files
```
