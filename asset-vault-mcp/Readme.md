# `asset-vault-mcp` — 仓外 `SharedAssets` 零依赖标准 stdio MCP Server

> 离线开发工具（已注册至 `OFFLINE_ONLY_MODULE_NAMES`，严禁同步入游戏运行期 `vendor/` 或发行包）。

## 模块结构
- `GlbQuickAuditor.js`：纯 Node glTF 2.0 `.glb` 二进制健康审计与路径穿越防逃逸护栏（`<= 300L`）。
- `AssetVaultIndexer.js`：相对路径默认定位 `../../SharedAssets`（或 `FT_SHARED_ASSETS_ROOT`），构建全量内存倒排索引，聚合 `catalog.json`、`synty-boundaries.json`、专题子清单、`ui/*/manifest.json`、展板预览图及预留 `audio/`、`anim-library/` 目录槽位（`<= 355L`）。
- `AssetVaultQueryEngine.js`：纯计算统计、分包、中英文多维检索、包围盒、UI 精灵与展板查询单元（`<= 260L`）。
- `AssetVaultMcpServer.js`：标准 MCP stdio JSON-RPC 2.0 服务（同时兼容 NDJSON 与 `Content-Length` 帧）。
- `cli.mjs`：无依赖 CLI 启动入口，直接对接 `SimpleMcpServer`（`toolsPrefix: "assetvault"`）。

## 8 个标准工具
1. `assetvault.stats` — 资产库总览与预留槽位状态
2. `assetvault.list_packs` — 所有商业包与专题包清单
3. `assetvault.search` — 中英文多维语义检索（包/分类/面数/宽高/LOD1）
4. `assetvault.get_bounds` — 精准查询 AABB 尺寸、`minY`、pivot、Collider 与 LOD
5. `assetvault.list_ui_sprites` — 按分组检索商业 HUD UI PNG 贴图
6. `assetvault.get_preview` — 查询高清展板与预览图相对路径
7. `assetvault.audit_glb` — 实时二进制健康审计（严格拦截路径穿越）
8. `assetvault.reload_index` — 热刷新内存倒排索引

## 快速启动
```bash
node ./asset-vault-mcp/cli.mjs
# 或指定自定义资产库路径
FT_SHARED_ASSETS_ROOT=../SharedAssets node ./asset-vault-mcp/cli.mjs
```
