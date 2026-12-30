// index.js — cross-platform-shell 统一聚合导出入口（配置契约、运行期壳桥接、Web 打包、Tauri/Capacitor/小游戏壳、包体分析、离线 SVG QR 与设备发布服务）。
// 注：仅聚合库模块，不重导出 CLI 执行脚本 build-cross-platform-shell.mjs；纯浏览器运行期按需直引 ./RuntimeShellBridge.js 或 ./FtQrSvgGenerator.js。

export * from './ShellConfigContract.js';
export * from './RuntimeShellBridge.js';
export * from './WorkspaceClosurePacker.js';
export * from './WebBundlePackager.js';
export * from './TauriTemplateGenerator.js';
export * from './CapacitorTemplateGenerator.js';
export * from './ShellOrchestrator.js';
export * from './FtQrSvgGenerator.js';
export * from './FtBuildSizeReporter.js';
export * from './FtBuildDeployHelpers.js';
export * from './FtBuildDeployService.js';
