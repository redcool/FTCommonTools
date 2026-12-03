# unitypackage-fbx-glb-pipeline

跨项目的 **Unity `.unitypackage` 解包 + Blender FBX / Synty 角色动作重定向与轻量共享贴图 GLB 批量导出工具链**（离线构建期工具，不打包进游戏运行期）。

## 目录职责

| 文件 | 职责 | 运行依赖 |
| --- | --- | --- |
| `unitypackage_extractor.py` | 零依赖列出/提取 `.unitypackage` 内 `.fbx` / `.png` / 音效文件，支持单包或清单批量解包 | Python 3 标准库 |
| `fbx_to_glb_exporter.py` | Blender 无头批量/单文件 FBX→GLB 导出器：WORLD 空间动作重定向烘焙（修复 Synty T-pose）、巨型 Boss 仅旋转重定向、多部件道具合并单网格、剥离内嵌贴图以复用外部图集 | Blender 4.x / 5.x |
| `ManifestContract.js` | 纯 JS 清单 JSON 契约校验器 | Node 18+ |
| `SyntyGlbPipeline.test.mjs` | 清单校验与 `.unitypackage` 解包闭环测试 | Node + Python 3 |

## 典型用法

### 1. 查看 UnityPackage 内资产列表
```powershell
python H:\aiworks\openGamePrj\FTCommonTools\unitypackage-fbx-glb-pipeline\unitypackage_extractor.py `
  --package "F:\Assets\Assets\Synty Studios\Polygon\POLYGON - APOCALYPSE PACK.unitypackage" `
  --list --filter SM_Wep_
```

### 2. 单文件快速 FBX → GLB（可选合并多部件用于 InstancedMesh）
```powershell
blender --background --python H:\aiworks\openGamePrj\FTCommonTools\unitypackage-fbx-glb-pipeline\fbx_to_glb_exporter.py -- `
  --input tmp\SM_Prop_Car_Wrecked_01.fbx `
  --output assets\models\prop_car_wrecked.glb `
  --merge-parts
```

### 3. 清单驱动一键解包 + 批量导出全项目角色、Boss、武器与场景道具
项目只需维护一份声明式 `synty-assets.manifest.json`（含 `packages` / `textures` / `characters` / `staticAssets` 四段），依次执行：
```powershell
python H:\aiworks\openGamePrj\FTCommonTools\unitypackage-fbx-glb-pipeline\unitypackage_extractor.py --manifest tools\synty-assets.manifest.json
blender --background --python H:\aiworks\openGamePrj\FTCommonTools\unitypackage-fbx-glb-pipeline\fbx_to_glb_exporter.py -- --manifest tools\synty-assets.manifest.json
```

### 关键设计说明
- **Synty T-pose 修复**：常规人形角色设置 `"retargetHipsLocation": true`，自动以 `WORLD` 空间 `COPY_ROTATION` + `Hips COPY_LOCATION` 烘焙动作到 NLA 轨道。
- **巨型 Boss 骨架保护**：如 `POLYGON - Boss Zombies` 骨架显著高于常规人形，设置 `"retargetHipsLocation": false` 仅复制旋转，避免压扁 Boss 身高。
- **实例化道具合批**：静态建筑/车辆/集装箱设置 `"mergeParts": true`，自动拆父级、合并多子网格并应用旋转缩放，导出后可直接交给 Three.js 单 DrawCall `InstancedMesh`。

## 验证

```powershell
node --test .\unitypackage-fbx-glb-pipeline\SyntyGlbPipeline.test.mjs
```
