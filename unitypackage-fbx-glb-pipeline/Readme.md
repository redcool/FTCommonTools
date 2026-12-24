# unitypackage-fbx-glb-pipeline

跨项目的 **Unity `.unitypackage` 解包 + Blender FBX / Synty 角色动作重定向与轻量共享贴图 GLB 批量导出 + `SharedAssets` 公共资源库查库优先管线**（离线构建期工具，不打包进游戏运行期）。

## 目录职责

| 文件 | 职责 | 运行依赖 |
| --- | --- | --- |
| `unitypackage_extractor.py` | 零依赖列出/提取 `.unitypackage` 内 `.fbx` / `.png` / 音效文件，支持单包、清单批量解包与 `--shared-root` 原始缓存跳过 | Python 3 标准库 |
| `unitypackage_bounds_extractor.py` | 零依赖直读 `.unitypackage` 内 `.prefab` Unity YAML（`BoxCollider`/`MeshCollider`/`Transform`/GUID→`.fbx` 映射，兼容旧版二进制 prefab 降级）并合并 GLB 2.0 精确顶点 AABB（`min/max/size/pivotOffset/minY/snapGrid/category`），输出 0 盘符 `synty-boundaries.json` | Python 3 标准库 |
| `fbx_to_glb_exporter.py` | Blender 无头批量/单文件 FBX→GLB 导出器：WORLD 空间动作重定向烘焙（修复 Synty T-pose）、巨型 Boss 仅旋转重定向、多部件道具合并单网格、剥离内嵌贴图、统计面数/顶点并支持 `--shared-root` / `--report-json` | Blender 4.x / 5.x |
| `ManifestContract.js` | 纯 JS 资产清单与项目依赖清单（`assets.deps.json`）契约校验器（含 JPG/WebP 压缩配置校验） | Node 18+ |
| `SharedAssetsCatalog.js` | `SharedAssets/catalog.json` 与 `CATALOG.md` 索引读写、查库缓存命中判定与 Markdown 渲染 | Node 18+ |
| `SharedAssetsPipelineOrchestrator.js` + `run-shared-pipeline.mjs` | 查库优先管线总编排器与 CLI：先查 `catalog.json` 复用跳过 → 仅解包缺失 `raw/` → 仅转换缺失 GLB → `ffmpeg` 生成 JPG/WebP 优化图集 → 自动回写 `catalog.json` 与 `CATALOG.md` | Node 18+ + Python 3 + Blender + FFmpeg |
| `StaticAssetMount.js` | 统一 `/shared-assets/*` 开发服务器零拷贝只读挂载辅助函数（含路径穿越 403 防护与缺库 404 程序化回退） | Node 18+ |
| `ProjectAssetSync.js` + `sync-project-shared-assets.mjs` | 按项目 `assets.deps.json` 清单执行 Windows 硬链接（零额外磁盘占用，跨卷自动回退拷贝）或发版精准子集拷贝 | Node 18+ |
| `SyntyGlbPipeline.test.mjs` | 清单校验、解包缓存跳过、公共库读写、图集压缩、HTTP 挂载与硬链接/拷贝同步闭环测试 | Node + Python 3 + FFmpeg |

## 典型用法

### 1. 公共资源库查库优先入库（推荐，`--shared-root ../SharedAssets`）
```powershell
node ..\FTCommonTools\unitypackage-fbx-glb-pipeline\run-shared-pipeline.mjs `
  --manifest ..\SharedAssets\manifests\seed-wasteland-shared.manifest.json `
  --shared-root ..\SharedAssets
```
- 首次运行：从 `<ASSETS_ROOT>` 精准解包至 `SharedAssets/raw/<pack>/`，无头 Blender 转去贴图 GLB 至 `SharedAssets/glb/<pack>/`，拷贝原始 PNG 并用 `ffmpeg` 生成优化 JPG/WebP 至 `SharedAssets/textures/<pack>/`，自动更新 `SharedAssets/catalog.json` 与 `CATALOG.md`。
- 二次运行：查 `catalog.json` 命中且文件完整，**零解包、零启动 Blender 直接跳过**。

### 2. 开发服务器零拷贝挂载 `/shared-assets/*`
```js
import path from 'node:path';
import { createSharedAssetsMountHandler } from '../FTCommonTools/unitypackage-fbx-glb-pipeline/StaticAssetMount.js';

const handleSharedAssets = createSharedAssetsMountHandler({
  sharedRootDirectory: path.resolve(projectRoot, '../SharedAssets'),
});

// 在 http.createServer 回调顶部接入：
// if (await handleSharedAssets(request, response)) return;
```

### 3. 按项目 `assets.deps.json` 硬链接（DSH 开发）或拷贝（发版裁剪）
```powershell
node ..\FTCommonTools\unitypackage-fbx-glb-pipeline\sync-project-shared-assets.mjs `
  --deps tools\assets.deps.json `
  --shared-root ..\SharedAssets `
  --mode hardlink
```

### 4. 查看 UnityPackage 内资产列表与经典单文件/清单模式（100% 向下兼容）
```powershell
python ..\FTCommonTools\unitypackage-fbx-glb-pipeline\unitypackage_extractor.py `
  --package "<ASSETS_ROOT>\Assets\Synty Studios\Polygon\POLYGON - APOCALYPSE PACK.unitypackage" `
  --list --filter SM_Wep_

blender --background --python ..\FTCommonTools\unitypackage-fbx-glb-pipeline\fbx_to_glb_exporter.py -- `
  --input tmp\SM_Prop_Car_Wrecked_01.fbx `
  --output assets\models\prop_car_wrecked.glb `
  --merge-parts
```

## 验证

```powershell
node --test .\unitypackage-fbx-glb-pipeline\SyntyGlbPipeline.test.mjs
```
