# cross-platform-shell

FT 工作室统一跨端打包壳公共模板与首期骨架（**Steam Tauri 2** + **移动端 Capacitor** + 离线 Web 裁剪打包 + 统一运行期桥接层），零第三方 npm 依赖，由 `ToolsDev` 主责维护（离线构建模块，已加入 `module-sync` 离线排除名单，仅在发版打包时按需拷贝轻量 `RuntimeShellBridge.js`）。

## 一、核心组成

- `ShellConfigContract.js`：`tools/shell.config.json` 声明式配置校验与 SemVer 版本归一化。
- `WebBundlePackager.js`：离线纯净 `dist-web/` 打包器，完整保留 9 类运行期声明式 JSON 资产目录（`content/data/{worlds,scenes,prefabs,stories,animations,vfx,weather,daytime,audio}/`），同时自动全深度 0 KB 剔除 `SimpleFileBrain/`、`ft-editor/`、`content/data/editor-layouts/`、`*.ft-editor.dev.js`、`*.test.mjs` / `tmp` / `.trash`；支持 `procedural-only`（零商业资产演示包）与 `commercial-bundled`（按 `assets.deps.json` 精准裁剪 `SharedAssets` 至 `dist-web/shared-assets/` 并自动产出离线 `__asset-availability.json`），同名目录永不覆盖。
- `TauriTemplateGenerator.js`：生成完整 Tauri 2（Windows / Steam / SteamDeck Linux）工程骨架，内置 `appDataDir` 离线存档（带 `.bak` 防坏档备份）与原生窗口全屏命令。
- `CapacitorTemplateGenerator.js`：生成完整 Capacitor 6+（Android / iOS）移动端壳骨架与安全区/横竖屏指引。
- `RuntimeShellBridge.js`：零依赖运行期桥接协议（`window.__FT_SHELL_BRIDGE__`），统一封装平台探测（`tauri`/`capacitor`/`web`）、全屏切换、标准手柄死区归一化（SteamDeck / Xbox / DualSense）与坏档容错本地存档。
- `ShellOrchestrator.js` & `build-cross-platform-shell.mjs`：统一编排器与独立 CLI。

## 二、命令行用法

```powershell
# 1. 为游戏项目生成默认声明式配置（不覆盖已有文件）
node .\cross-platform-shell\build-cross-platform-shell.mjs init-config --project ..\FeiTuTeamPrj --name "废土小队" --version 0.0.3.8

# 2. 一键产出离线 dist-web + Tauri 2 骨架 + Capacitor 骨架（零商业演示包）
node .\cross-platform-shell\build-cross-platform-shell.mjs build-all --project ..\FeiTuTeamPrj --commercial-mode procedural-only

# 3. 商业发行包（按 tools/assets.deps.json 精准裁剪 SharedAssets 进 dist-web/shared-assets/）
node .\cross-platform-shell\build-cross-platform-shell.mjs build-all --project ..\FeiTuTeamPrj --commercial-mode commercial-bundled
```

## 三、验证命令

```powershell
node --test .\cross-platform-shell\CrossPlatformShell.test.mjs
```
