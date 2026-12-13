# module-sync

跨项目的 **FTCommonTools 运行期模块单向同步与 SHA-256 锁校验工具**（离线构建期工具）。自动过滤离线工具（`OFFLINE_ONLY_MODULE_NAMES`）、开发态专用工具（`DEV_ONLY_TOOL_MODULE_NAMES`，默认不含 `static-dev-server`；按需通过 `--include-dev-tools` 或 `--modules` 显式放行）、单测文件与 `Readme.md`，并生成确定性 `.ft-common-tools-sync-lock.json` 锁文件支持 `--dry-run` 与 `--check` 漂移检测（零物理删除）。

## 目录职责

| 文件 | 职责 | 依赖 |
| --- | --- | --- |
| `ModuleSynchronizer.js` | 运行期模块过滤、单向同步、`--dry-run` / `--check` SHA-256 锁校验 + 独立 CLI | Node 18+ |
| `ModuleSynchronizer.test.mjs` | Node 单元测试（过滤规则、锁校验与漂移拦截） | 只依赖同目录文件 |
| `RuntimeModuleFacades.test.mjs` | 全仓 16 统一 `index.js` 门面回归与跨模块纯度单测 | Node 18+ |

## 用法

```powershell
# 同步全部纯运行期模块（不含 static-dev-server）并写入 .ft-common-tools-sync-lock.json
node .\module-sync\ModuleSynchronizer.js --target ..\FeiTuTeamPrj

# 仅同步指定子集（含显式点名开发态工具）
node .\module-sync\ModuleSynchronizer.js --target ..\FeiTuGameWorld --modules anim-texture,csv-binary-table,static-dev-server

# 预览计划（零写入）与 SHA-256 锁校验（漂移/缺失退出码非 0，过期文件仅汇报不物理删除）
node .\module-sync\ModuleSynchronizer.js --target ..\FeiTuTeamPrj --dry-run --json
node .\module-sync\ModuleSynchronizer.js --target ..\FeiTuTeamPrj --check --json
```

## 验证

```powershell
node --test .\module-sync\ModuleSynchronizer.test.mjs .\module-sync\RuntimeModuleFacades.test.mjs
```
