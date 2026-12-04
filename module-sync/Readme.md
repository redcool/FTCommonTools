# module-sync

跨项目的 **FTCommonTools 运行期模块单向同步工具**（离线构建期工具）。解决每个游戏工程都要重写一遍 `sync-common-tools.mjs` 的重复劳动，自动过滤离线工具（`unitypackage-fbx-glb-pipeline` / `module-sync`）、单测文件与 `Readme.md`。

## 目录职责

| 文件 | 职责 | 依赖 |
| --- | --- | --- |
| `ModuleSynchronizer.js` | 运行期模块过滤与单向同步核心函数 + 独立 CLI | Node 18+ |
| `ModuleSynchronizer.test.mjs` | Node 单元测试 | 只依赖同目录文件 |

## 用法

```powershell
# 同步全部运行期模块到指定游戏工程的 vendor/FTCommonTools
node H:\aiworks\openGamePrj\FTCommonTools\module-sync\ModuleSynchronizer.js --target H:\aiworks\openGamePrj\FeiTuTeamPrj

# 仅同步指定子集
node H:\aiworks\openGamePrj\FTCommonTools\module-sync\ModuleSynchronizer.js --target H:\Works\MyGame --modules anim-texture,csv-binary-table
```

## 验证

```powershell
node --test .\module-sync\ModuleSynchronizer.test.mjs
```
