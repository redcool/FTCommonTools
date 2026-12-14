# qa-automation-toolkit

离线 QA 自动化基建工具集（零第三方 npm 依赖，Node 18+ 原生 ESM，由 `ToolsDev` 与 `QA` 共建，不随 `module-sync` 同步至游戏运行期目录）。

## 一、四大核心能力

1. **一键全仓语法检查与单元测试（`WorkspaceTestRunner.js`）**
   - 串行扫描仓库自有 `.js/.mjs` 执行 `node --check`，并运行全量 `*.test.mjs` 汇总通过/失败数与耗时。
2. **无头浏览器 0 报错冒烟、显存长跑采样与无商业素材回退模拟（`HeadlessSmokeRunner.js` + `QaProbeProtocol.js`）**
   - 自动拉起项目 `tools/dev-server.mjs`（缺省回退内置零依赖静态服），退出时强制回收浏览器与服务器进程。
   - 强制传入 `--disable-webgpu` 验证 **SteamDeck WebGL2 保底（`1280×800`）** 与 **手机竖屏（`390×844`）**，捕获 `console.error`、`pageerror`、`HTTP >= 400` 与横向滚动条溢出。
   - 零侵入注入统一只读探针 **`window.__FT_QA_PROBE__.getMetrics()`**（兼容 5 款游戏既有 `__FEITU_DEBUG__` / `__FEITU_RPG_DEBUG__` / `__feituTeamDebug` / `__omGame` 并被动统计 WebGL DrawCall / 三角面 / `renderer.info.memory.{geometries,textures}` / FPS / `blur` 防卡键监听）。
   - 支持 `--memory-rounds 10` 连续重开显存单调增长泄漏判定，以及 `--no-commercial`（`dev-server --no-commercial` + CDP 网络拦截 `/shared-assets/*` 与 `synty/*`）程序化回退实机验证。
3. **商业资产零泄漏、GPL-3.0 与开发态编辑器隔离门禁（`ComplianceGateScanner.js`）**
   - 扫描 `git ls-files`、暂存区（或 `--git-ref <commit>` 历史树），拦截非白名单 `.glb`/`.fbx`/`.unitypackage`/`.mp4`/`.mp3`/`SharedAssets/`/`.dsh-vision-toolkit/`、`Forma` 运行期 GPL-3.0 引用、外部 CDN、硬编码本机路径、`static-dev-server`、以及非开发加载器源码直接导入 `(?:ft-)?editor/*`（含 `editor/viewport/*`、`editor/workbench/*`，仅放行 `*.editor.dev.js`、`*.ft-editor.dev.js`、`tools/`、`tests/` 与 L1 `core/AiDebugSnapshotContract.js`；建议各游戏开发态按需加载器统一采用 `*.editor.dev.js` 命名规范，例如 RPG 的 `FtEditorDevLoader.js` 在 Stage 2 按规范托管），并核对 `.gitignore` 必备规则。
4. **跨端发行包体检器（`ReleaseBundleAuditor.js`）**
   - 体检 `dist-web` / Tauri 2 / Capacitor 产物：校验 `index.html` 与所有本地引用离线存在（零 404）、零外部 CDN、完整放行 9 类运行期声明式 JSON 资产目录；同时覆盖 `*.worker.(js|mjs)` / `*Worker.(js|mjs)` 文件与单行/两行变量 `new URL('./...js', import.meta.url)` Worker 入口的离线 200 与 bare specifier 阻断体检，并对 `SimpleFileBrain/`、`editor/` & `ft-editor/`（含空目录、`*.editor.dev.js` / `*.ft-editor.dev.js` 及任意 `(?:ft-)?editor/*` 残留静态引用）、`content/data/editor-layouts/`（含空目录）、`static-dev-server/`、`ftInspector`/`__ftEditor`/`AiDebugGizmosOverlay` 开发态引用及测试与调试残留报 `ERROR` 红线阻断。

## 二、统一只读探针协议（`window.__FT_QA_PROBE__`）

游戏若希望提供更精准的原生业务指标，可直接按以下契约暴露只读对象：

```js
window.__FT_QA_PROBE__ = {
  protocolVersion: '1.0.0',
  getMetrics() {
    return {
      fps: currentFps,
      drawCalls: renderer.info.render.calls,
      triangles: renderer.info.render.triangles,
      renderer: {
        info: {
          memory: {
            geometries: renderer.info.memory.geometries,
            textures: renderer.info.memory.textures,
          },
        },
      },
      assetMode: 'commercial', // 或 'procedural-fallback'
      errorCount: runtimeErrorCount,
    };
  },
};
```

未接入原生探针的旧项目，本工具会通过 CDP 预加载脚本自动桥接并输出完全一致的字段结构。

## 三、命令行用法

```powershell
# 1. 商业资产零泄漏门禁（单仓 / 全工作室 5 游戏 / 历史提交回溯验证）
node .\qa-automation-toolkit\run-qa-toolkit.mjs gate --workspace ..
node .\qa-automation-toolkit\run-qa-toolkit.mjs gate --target ..\FeiTuTeamPrj --git-ref 6e231d9

# 2. 一键全仓语法检查 + 单元测试
node .\qa-automation-toolkit\run-qa-toolkit.mjs test --workspace ..

# 3. 无头 Chrome WebGL2 冒烟（1280x800 + 390x844）+ 无商业素材回退模拟 + 10 轮显存采样
node .\qa-automation-toolkit\run-qa-toolkit.mjs smoke --target ..\FeiTuGameWorld --dwell 5000 --no-commercial --memory-rounds 10 --report-json .\tmp\qa-smoke.json --report-md .\tmp\qa-smoke.md

# 4. 跨端发行包体检（dist-web / Tauri 2 / Capacitor）
node .\qa-automation-toolkit\run-qa-toolkit.mjs bundle --dir ..\FeiTuFortress\dist-web --platform web

# 5. 全套流水线（gate + test + smoke）
node .\qa-automation-toolkit\run-qa-toolkit.mjs all --target ..\FeiTuGameWorld --target ..\FeiTuGamePrj_rpg --report-json .\tmp\qa-all.json --report-md .\tmp\qa-all.md
```

## 四、单元测试验证

```powershell
node --test .\qa-automation-toolkit\QaAutomationToolkit.test.mjs
```
