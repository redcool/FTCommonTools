# sync-ft-engine

FT 工作室官方零依赖 `FTEngine` 统一递归同步与漂移门禁 CLI（`v0.0.1.43` · sync-ft-engine v2 · 决策 #49 / #54 / #63 / #66），用于替代各游戏项目手工碎片化的同步脚本。离线工具模块，已加入 `module-sync` 离线排除名单，不会同步入游戏运行期目录。

### 模块分层（践行 `SPEC-ENG-KISS-001`）

- `EngineModuleClosureResolver.js`（`<= 600L`）：1/2 段子域发现、安全路径校验、文件白名单过滤与 BFS/Kahn 依赖闭合纯核心子单元（零反向导入，同时覆盖内联 `new Worker(new URL(...))` 与两行变量 `new URL('./...Worker.js', import.meta.url)` 静态依赖闭合）；
- `EngineLegacyShimScanner.js`（`<= 600L`）：SHA-256 指纹计算、版本读取、报告格式化与 23 个历史薄壳 0 引用扫描核心子单元（零反向导入）；
- `SyncFtEngineCore.js`（`<= 550L`）：清单读取、零删盘递归落盘与锁文件状态机主调度器，100% 向后兼容重导出全部既有公开符号。

## 一、核心能力

1. **声明式清单驱动（`ft-engine.sync.json`）**：项目根目录声明源引擎路径、目标 `vendor/FTEngine` 路径、所需 1 段顶级域（如 `core`、`physics`）或 2 段子域（如 `rendering/box-render`、`rendering/sky`、`Plugins/rapier3d`）及是否包含开发态编辑器；严格校验 `targetDir` 不得逃逸出项目目录。
2. **两段子域精度相对 `import` 依赖闭合（防薄壳炸包）**：静态扫描选中模块内 `.js/.mjs` 跨模块相对引用，自动识别 2 段独立子域——遇到旧目录薄兼容重导出壳（如 `box-render/index.js` re-export `../rendering/box-render/index.js`）时仅精准闭合 `rendering/box-render` 及其真实传递依赖，**绝不把整棵 `rendering/`（含未引用的 `rendering/pipeline/` 或其他子域）拉进小游戏**；免疫循环依赖，输出拓扑顺序与自动补齐提示。
3. **双轨开发态编辑器与隔离守门**：`includeDevEditor: true` 优先纳管新版 `editor/` 并在过渡薄壳 `ft-editor/` 存在时双轨同步（保证旧项目零断链）；`includeDevEditor: false` 时若运行期模块违规 `import` `editor/` 或 `ft-editor/` 直接抛错拦截。
4. **递归全量同步与确定性锁文件**：递归同步 `.js` / `.mjs` / `.wgsl` / `.json` / `README.md`，严格排除 `tmp/`、`tests/`、`.trash/`、`*.test.*` 与商业二进制媒体；自动写入 `vendor/FTEngine/.ft-engine-sync-lock.json` 供 `--check` 门禁检测漂移，全程零物理删除。正式包打包器（`WebBundlePackager`）与审计器（`ReleaseBundleAuditor`）自动放行该锁文件同时双轨 0 KB 剥离/阻断 `editor/` 与 `ft-editor/`。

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
