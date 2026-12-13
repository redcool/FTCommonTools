# `ktx2-pipeline` — 离线 KTX2 纹理压缩与线性法线 XY 双通道打包管线

> **定位**：`FTCommonTools` 离线资产构建模块（已在 `module-sync/ModuleSynchronizer.js` 的 `OFFLINE_ONLY_MODULE_NAMES` 中登记隔离，严禁同步至任何游戏运行期 `vendor/FTCommonTools/`）。  
> **对齐目标**：与 `FTEngine/ft-pbr/` 运行期材质与 KTX2 解码契约对齐，服务大世界 2K PBR 重纹理与全端硬件显存压缩（桌面 BC7/BC5、移动 ASTC 4×4 / ETC2、兜底 RGBA8），实现同等 2K PBR 场景显存降幅 **`>= 75%`**。  
> **零依赖红线**：零外部必需 npm 依赖、零跨模块 `import`、零外网 CDN、零硬编码盘符；在无 `toktx` / `basisu` 环境下自动启用**确定性纯 JS 离线打包回退**。

---

## 1. 模块组成

| 文件 | 职责 |
| --- | --- |
| `NormalMapXyEncoder.js` | 切线空间 RGB 法线转线性双通道 XY（`R=nx, G=ny`）、`reconstructNormalZ(nx, ny)` 精度往返校验（误差 `< 0.01`）、**`RG+BA` 双法线打包（`packDualNormalRgBa` + 独立 3D Mip 重归一化 `generateDualNormalMipChain` + 强锁 `ASTC 4×4/BC7` 拒绝 `BC5/ASTC 8×8`）**、`packOrmChannels` 与全级 Mip 链降采样 |
| `Ktx2ContainerCodec.js` | 严格符合 Khronos KTX2 v2.0 规范的二进制编解码器（12B 魔数、80B Header、Level Index、Basic DFD、`ASTC 4×4/6×6/8×8` 块级 VRAM 估算、`layerCount > 1` `Texture2DArray` 多层往返、按字节序排列的 KVD 元数据与 ZLIB 超压缩）及 `validateKtx2Buffer` 完整性校验器 |
| `PngPixelCodec.js` | 零依赖纯 JS 8-bit PNG 编解码器（`decodePngBuffer` / `encodePngBuffer`）与可选本机 `ffmpeg` 非 PNG 像素加载器（`loadTexturePixelsFromFile`） |
| `NativeCliToolDiscovery.js` | 隔离 `<studio_root>/tools-bin/` 自动探测（`FT_TOOLS_BIN_DIR -> ../tools-bin/ -> PATH`）、`toktx`/`astcenc`/`basisu`/`ffmpeg` 版本探测及原生 `toktx`/`astcenc` 子进程实压封装 |
| `Ktx2PresetPlanner.js` | 纹理语义类型推断、`ASTC 4×4/6×6/8×8` / `RG+BA` 双法线锁 `4×4` 拒 `BC5/8×8` 契约、桌面/移动双变体映射与零盘符 `ktx2-manifest.json` 显存预算规划器 |
| `Ktx2TexturePacker.js` | 离线 KTX2 单文件/批处理编排器（`<750` 行）：协调纯 JS 回退、原生 `toktx`/`astcenc` 双轨编码与 `--skip-existing` 增量跳过，并 100% 重导出上述子模块既有公开符号以保持向后兼容 |
| `pack-ktx2.mjs` | 离线命令行打包 CLI 入口（支持 `--astc-block 4x4|6x6|8x8`、`--type dual_normal`、`--detail-normal`、`--tools-bin`、`--fallback-js`） |
| `TerrainSplatGenerator.js` | Phase F1 地形 `BaseMap + 4-Splat` 契约校验（锁死 `ORM` 拒 `ROM`、`splat_weight` 强制 `uastc` 逐像素归一化）、程序化无缝地表与清单显存预算纯核心子单元（`<= 550L`，零 fs 依赖、零反向导入） |
| `TerrainSplatPacker.js` | Phase F1 地形 `BaseMap + 4-Splat` 双档套图打包主调度器（`<= 480L`，100% 兼容重导出 `TerrainSplatGenerator` 既有符号）：输出省电档（`<= 3.0 MB`）与高配档（`+4 Normal_XY +4 ORM`，降幅 `>= 70%`）及零盘符 `terrain-splat-manifest.json` |
| `pack-terrain-splat.mjs` | 地形 `BaseMap + 4-Splat` 双档套图离线 CLI 入口 |
| `JonswapOceanSpectrum.js` | 纯无状态周期 JONSWAP 频谱海面合成器与单层 2D 3D 法线重归一降采样核心子单元（`<= 600L`，零 fs/子进程依赖、零反向导入） |
| `OceanKtx2ArrayEncoder.js` | Blender 5.2+ 无头海面桥接与 64 帧海面 KTX2 Texture2DArray（纯 JS ZLIB + 原生 `astcenc` 并发块压）编码核心子单元（`<= 600L`，零反向导入） |
| `OceanSequenceBaker.js` / `blender_ocean_baker.py` / `bake-ocean-sequence.mjs` | Phase I 64 帧无缝循环海面烘焙主调度器（`<= 550L`，100% 兼容重导出上述子单元符号）：支持 `--native-astc` 与 `--skip-existing` |
| `LutAndMatcapGenerator.js` / `generate-lut-matcap.mjs` | Phase I 双舞台 ColorGrading Strip LUT（`256×16` 无 Mip 无损 `VK_FORMAT_R8G8B8A8_SRGB` 4 套废土色板，严禁有损块压）与低饱和废土 MatCap（`64×64` 3 套质感球，支持 `--native-astc` 原生 `astcenc 4×4 SRGB`）离线生成器 |
| `VfxProceduralPatterns.js` / `generate-vfx-textures.mjs` | PowerVFX 6 套废土噪点/序列/刀光拖尾/2×2 贴花图集程序化纯子单元与原生 `toktx`/`astcenc` 压缩 CLI（无缝 Perlin-Worley 消融、`4×4` 硝烟 Flipbook、`VFX-DEFLECT-0` 柔边火花、奥森 `BoxScan` 六边形脉冲环、`vfx_trail_slash_256` 刀光拖尾遮罩、`vfx_box_decal_atlas_512` 2×2 弹痕/焦痕/油渍/划痕贴花图集 + `--no-commercial` 兜底规格） |
| `index.js` | 统一 ESM 导出入口 |
| `tests/Ktx2Pipeline.test.mjs` | 基础 KTX2 / 法线 XY / ASTC 块级常量 / `layerCount=64` 容器与隔离门禁单元测试 |
| `tests/TerrainSplatPacker.test.mjs` | Phase F1 地形套图 ORM/权重硬门禁、双档显存预算与跨仓兼容单元测试 |
| `tests/PhaseIAssetPipelines.test.mjs` | Phase I 双法线 3D Mip 重归一与拒 `BC5/ASTC 8×8`、ASTC `6×6/8×8` 双变体、64 帧海面闭环/零跨帧 Mip 串扰、LUT/MatCap 单元测试 |

---

## 2. KTX2 容器与 FT_PBR 元数据契约

生成的 `.ktx2` 文件严格满足 Khronos KTX2 v2.0 二进制规范，并在 KVD 段写入以下与 `FTEngine/ft-pbr/` 对齐的元数据键：

| KVD 键名 | 示例值 | 说明 |
| --- | --- | --- |
| `KTXwriter` | `FTCommonTools/ktx2-pipeline 0.0.1.42` | 离线生成器标识 |
| `ft_profile` | `uastc` / `etc1s` | 高画质（Albedo/Normal/ORM/DualNormal）或远景轻载档位 |
| `ft_channel_layout` | `rgba_srgb` / `normal_xy_linear` / `orm_linear` / `dual_normal_rgba_linear` / `ocean_array_rgba_linear` | 运行期着色器通道解包契约 |
| `ft_color_space` | `srgb` / `linear` | 纹理采样色彩空间 |
| `ft_astc_block_size` | `4x4` / `6x6` / `8x8` | 移动端 ASTC 块规格声明（`dual_normal` 强锁 `4x4`） |
| `ft_estimated_gpu_bytes_bc7` | `5592432` | 桌面端 BC7 完整 Mip 链显存估算（字节） |
| `ft_estimated_gpu_bytes_bc5` | `5592432` | 桌面端单法线 BC5 双通道完整 Mip 链显存估算（字节） |
| `ft_estimated_gpu_bytes_astc4x4` | `5592432` | 移动端 ASTC 4×4 完整 Mip 链显存估算（字节） |
| `ft_estimated_gpu_bytes_astc6x6` | `2485525` | 移动端 ASTC 6×6 完整 Mip 链显存估算（字节） |
| `ft_estimated_gpu_bytes_astc8x8` | `1398108` | 移动端 ASTC 8×8 完整 Mip 链显存估算（字节） |
| `ft_vram_saving_ratio` | `0.7500` | 相对未压缩 RGBA8 的保守显存节省比例（2K PBR 达 `75.0%`） |

---

## 3. CLI 使用方法

```bash
# 单文件打包（线性空间法线 XY 双通道）
node ./ktx2-pipeline/pack-ktx2.mjs \
  --input ./tmp/brick_normal.png \
  --output ./tmp/out/brick_normal.ktx2 \
  --profile uastc \
  --type normal \
  --fallback-js

# 目录批量打包 + 增量跳过 + 清单输出
node ./ktx2-pipeline/pack-ktx2.mjs \
  --input ./tmp/pbr-src \
  --output ./tmp/pbr-ktx2 \
  --profile uastc \
  --type auto \
  --skip-existing \
  --manifest ./tmp/pbr-ktx2/ktx2-manifest.json
# Phase F1 地形 BaseMap + 4-Splat 双档套图打包（强制 ORM + uastc 权重归一化）
node ./ktx2-pipeline/pack-terrain-splat.mjs \
  --biome wasteland_steelbone \
  --output ./tmp/terrain-ktx2/wasteland_steelbone \
  --tier both \
  --base-size 512 \
  --splat-size 512 \
  --skip-existing

# Phase I 双法线 RG+BA 打包（3D Mip 重归一，强锁 ASTC 4×4 / BC7）
node ./ktx2-pipeline/pack-ktx2.mjs \
  --input ./tmp/armor_main_normal.png \
  --detail-normal ./tmp/armor_detail_normal.png \
  --output ./tmp/out/armor_dual_normal.ktx2 \
  --type dual_normal \
  --astc-block 4x4 \
  --fallback-js

# Phase I 64 帧海面序列烘焙（Blender 5.2+ 主路径 / 纯 JS JONSWAP 回退）
node ./ktx2-pipeline/bake-ocean-sequence.mjs \
  --output ./tmp/ocean-ktx2 \
  --tiers mobile,pc \
  --frames 64 \
  --backend auto \
  --skip-existing

# Phase I 双舞台 256×16 无 Mip LUT（4 套）与 64×64 低饱和废土 MatCap（3 套）
node ./ktx2-pipeline/generate-lut-matcap.mjs \
  --luts-dir ./tmp/luts-ktx2 \
  --matcaps-dir ./tmp/matcaps-ktx2 \
  --skip-existing
```

---

## 4. 验证方式

```bash
node --test ./ktx2-pipeline/tests/Ktx2Pipeline.test.mjs ./ktx2-pipeline/tests/TerrainSplatPacker.test.mjs ./ktx2-pipeline/tests/PhaseIAssetPipelines.test.mjs
```
