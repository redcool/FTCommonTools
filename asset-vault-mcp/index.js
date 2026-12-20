// index.js — asset-vault-mcp 薄门面统一导出（仅重导出同模块纯逻辑与 MCP 服务端，0 跨模块 import）。

export {
  GLB_MAGIC_UINT32,
  GLB_VERSION_SUPPORTED,
  GLB_CHUNK_TYPE_JSON,
  GLB_CHUNK_TYPE_BIN,
  normalizeSafeRelativePath,
  resolveSafeVaultPath,
  parseGlbHeaderAndMetrics,
  auditGlbFile,
} from './GlbQuickAuditor.js';

export {
  RESERVED_VAULT_SLOTS,
  resolveSharedAssetsRoot,
  normalizeVaultRelPath,
  tokenizeSearchText,
  createAssetVaultIndex,
} from './AssetVaultIndexer.js';

export {
  queryVaultStats,
  queryVaultPacks,
  querySearchAssets,
  queryAssetBounds,
  queryUiSprites,
  queryPreviews,
} from './AssetVaultQueryEngine.js';

export {
  MCP_PROTOCOL_VERSION,
  ASSET_VAULT_SERVER_INFO,
  ASSET_VAULT_TOOLS,
  createAssetVaultMcpServer,
} from './AssetVaultMcpServer.js';
