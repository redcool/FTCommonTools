# sync-ft-engine

FT 工作室官方零依赖 `FTEngine` 统一递归同步与漂移门禁 CLI（`v0.0.1.26` · 决策 #49），用于替代各游戏项目手工碎片化的同步脚本。离线工具模块，已加入 `module-sync` 离线排除名单，不会同步入游戏运行期目录。

## 一、核心能力

1. **声明式清单驱动（`ft-engine.sync.json`）**：项目根目录声明源引擎路径、目标 `vendor/FTEngine` 路径、所需模块清单及是否包含开发态 `ft-editor`；严格校验 `targetDir` 不得逃逸出项目目录。
2. **相对 `import` 依赖自动闭合**：静态扫描所有选中模块内 `.js/.mjs` 的跨兄弟模块相对引用（如 `../ft-animation/`、`../scene-spatial/`），BFS 自动补齐缺失依赖模块，免疫循环依赖，输出拓扑顺序与自动补齐提示。
3. **递归全量同步与严格过滤**：递归同步模块及全部子目录中的 `.js` / `.mjs` / `.wgsl` / `.json` / `README.md`，严格排除 `tmp/`、`tests/`、`.trash/`、`*.test.*` 与商业二进制媒体（`.glb`/`.png`/`.mp4` 等）；全程零物理删除。
4. **版本与 SHA-256 指纹锁文件**：自动写入 `vendor/FTEngine/.ft-engine-sync-lock.json`（记录 `FTEngine/package.json` 版本号、完整模块清单、文件数与确定性内容 SHA-256），供 `--check` 门禁检测版本与文件漂移；正式包打包器（`WebBundlePackager`）与审计器（`ReleaseBundleAuditor`）自动放行该锁文件同时继续 0 KB 剥离/阻断 `ft-editor/`。

## 二、`ft-engine.sync.json` 示例

```json
{
  "enginePath": "../FTEngine",
  "targetDir": "vendor/FTEngine",
  "modules": [
    "ft-animation",
    "scene-spatial",
    "vfx-runtime",
    "weather-daytime"
  ],
  "includeDevEditor": true
}
```

## 三、命令行用法

```powershell
# 1. 演练依赖闭合与变更计划（零磁盘写入）
node .\sync-ft-engine\sync-ft-engine.mjs --project ..\FeiTuGameWorld --dry-run

# 2. 执行递归同步并生成 vendor/FTEngine/.ft-engine-sync-lock.json
node .\sync-ft-engine\sync-ft-engine.mjs --project ..\FeiTuGameWorld

# 3. 漂移门禁检测（缺失文件、手改漂移或版本锁不一致时退出码为 1）
node .\sync-ft-engine\sync-ft-engine.mjs --project ..\FeiTuGameWorld --check --json
```

## 四、验证命令

```powershell
node --test .\sync-ft-engine\SyncFtEngine.test.mjs
```
