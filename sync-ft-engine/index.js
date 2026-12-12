// index.js — sync-ft-engine 模块统一导出入口。

export {
  DEFAULT_LOCK_FILE_NAME,
  DEFAULT_SYNC_MANIFEST_NAME,
  DEFAULT_TARGET_DIRECTORY,
  FT_ENGINE_LEGACY_SHIM_DIRECTORIES,
  SYNC_LOCK_SCHEMA_VERSION,
  computeAggregateContentSha256,
  computeBufferSha256,
  discoverAvailableEngineModules,
  extractCrossModuleDependenciesFromSource,
  extractRelativeWorkerUrlSpecifiers,
  formatSyncReportText,
  isValidEngineModuleName,
  loadSyncManifest,
  readEnginePackageVersion,
  resolveModuleDependencyClosure,
  scanProjectLegacyShimImports,
  shouldIncludeEngineFile,
  syncFtEngineToProject,
} from './SyncFtEngineCore.js';

export { parseSyncCliArguments } from './sync-ft-engine.mjs';
