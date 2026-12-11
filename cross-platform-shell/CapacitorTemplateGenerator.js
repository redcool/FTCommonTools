// CapacitorTemplateGenerator.js — Android / iOS 移动端跨端薄壳 Capacitor 工程骨架生成器。
// 零第三方依赖，依据 shell.config.json 生成 capacitor.config.json、package.json 与移动端构建指引。

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * 构建 Capacitor 6+ 配置文件对象（capacitor.config.json）。
 * @param {Record<string, unknown>} shellConfig - 已归一化配置。
 * @param {string} [webDir] - 相对 capacitor-shell 目录的 dist-web 路径。
 * @returns {Record<string, unknown>} Capacitor 配置对象。
 */
export function buildCapacitorConfigObject(shellConfig, webDir = '../dist-web') {
  const mobile = shellConfig.mobile || {};
  return {
    appId: shellConfig.appIdentifier,
    appName: shellConfig.productName,
    webDir,
    bundledWebRuntime: false,
    server: {
      // Android 采用 https://localhost、iOS 采用 capacitor://localhost 同源离线协议，保障无 COOP/COEP 纯 Transferable ESM Module Worker（new Worker(new URL(..., import.meta.url), { type: 'module' })）同源加载不触发 file:// SecurityError
      androidScheme: 'https',
      iosScheme: 'capacitor',
    },
    plugins: {
      StatusBar: {
        overlaysWebView: true,
        style: 'DARK',
      },
      ScreenOrientation: {
        preferredOrientation: mobile.orientation || 'landscape',
      },
    },
  };
}

/**
 * 将完整 Capacitor 移动端壳工程骨架写入目标目录。
 * @param {object} options - 生成选项。
 * @param {Record<string, unknown>} options.shellConfig - 已归一化配置。
 * @param {string} options.shellRootDirectory - 跨端壳输出根目录。
 * @returns {Promise<{ capacitorDirectory: string, generatedFiles: string[] }>} 生成报告。
 */
export async function generateCapacitorShellSkeleton(options) {
  const shellConfig = options.shellConfig;
  const capacitorDirectory = path.join(path.resolve(options.shellRootDirectory), 'capacitor-shell');
  await mkdir(capacitorDirectory, { recursive: true });

  const packageJson = {
    name: `${String(shellConfig.projectId).toLowerCase()}-capacitor-shell`,
    private: true,
    version: shellConfig.semverVersion,
    scripts: {
      'add:android': 'cap add android',
      'add:ios': 'cap add ios',
      sync: 'cap sync',
      'open:android': 'cap open android',
      'open:ios': 'cap open ios',
    },
    dependencies: {
      '@capacitor/core': '^6.2.0',
      '@capacitor/preferences': '^6.0.2',
      '@capacitor/status-bar': '^6.0.2',
      '@capacitor/haptics': '^6.0.2',
    },
    devDependencies: {
      '@capacitor/cli': '^6.2.0',
      '@capacitor/android': '^6.2.0',
      '@capacitor/ios': '^6.2.0',
    },
  };

  const buildNotes = [
    `# ${shellConfig.productName}（${shellConfig.projectId}）Capacitor 移动端构建指引`,
    '',
    `- **App ID**：\`${shellConfig.appIdentifier}\``,
    `- **版本**：\`${shellConfig.version}\`（SemVer \`${shellConfig.semverVersion}\`）`,
    `- **方向锁定建议**：\`${shellConfig.mobile?.orientation || 'landscape'}\``,
    `- **安全区适配**：保持 HTML \`viewport-fit=cover\` 与 CSS \`env(safe-area-inset-*)\``,
    '',
    '## Web Worker 与离线资源兼容约束（Android WebView / iOS WKWebView）',
    '',
    '- 移动端离线壳采用 `https://localhost`（Android）与 `capacitor://localhost`（iOS），默认不开启 COOP/COEP 响应头；',
    '- `FTEngine` `WorkerJobSystem` 必须严格使用 `Transferable`（`ArrayBuffer` 归还池），严禁强依赖 `SharedArrayBuffer`；',
    '- Worker 脚本严禁出现 bare specifier（如 `import ... from \'three\'`，WebView Module Worker 不继承主页面 `importmap`），并在低版本 WebView 构造受限时无缝回退主线程执行。',
    '',
    '## 首包构建命令',
    '',
    '```powershell',
    'npm install',
    'npx cap add android',
    'npx cap sync android',
    'npx cap open android',
    '```',
    '',
  ].join('\n');

  const filesToWrite = [
    ['package.json', `${JSON.stringify(packageJson, null, 2)}\n`],
    ['capacitor.config.json', `${JSON.stringify(buildCapacitorConfigObject(shellConfig, '../dist-web'), null, 2)}\n`],
    ['MOBILE_BUILD.md', buildNotes],
  ];

  const generatedFiles = [];
  for (const [relativePath, content] of filesToWrite) {
    const fullPath = path.join(capacitorDirectory, relativePath);
    await writeFile(fullPath, content, 'utf8');
    generatedFiles.push(relativePath);
  }

  return { capacitorDirectory, generatedFiles };
}
