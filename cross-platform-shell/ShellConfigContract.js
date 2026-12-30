// ShellConfigContract.js — 跨端打包壳声明式配置（shell.config.json）校验器与默认值归一化模块。
// 零第三方依赖，纯计算函数，支持 Web / Tauri 2（Steam）/ Capacitor（Android & iOS）统一配置契约。

const SAFE_APP_ID_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,5}$/;
const SAFE_SEMVER_LIKE_PATTERN = /^\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?$/;
const VALID_ORIENTATIONS = new Set(['landscape', 'portrait', 'any']);
const VALID_COMMERCIAL_MODES = new Set(['procedural-only', 'commercial-bundled']);

export const DEFAULT_RUNTIME_ENTRIES = Object.freeze([
  'index.html',
  'style.css',
  'src',
  'vendor',
  'content',
  'data',
]);

/**
 * 将四段式工作室版本号（如 0.0.3.8）安全映射为 Tauri / Cargo / SemVer 三段式版本号（如 0.0.3-b8 或 0.0.3）。
 * @param {string} studioVersion - 工作室四段式或三段式版本号。
 * @returns {string} 合法 SemVer 2.0 版本号。
 */
export function normalizeSemverVersion(studioVersion) {
  const cleaned = String(studioVersion || '0.1.0').trim();
  const fourPartMatch = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(cleaned);
  if (fourPartMatch) {
    const [, major, minor, patch, build] = fourPartMatch;
    return Number(build) > 0 ? `${major}.${minor}.${patch}` : `${major}.${minor}.${patch}`;
  }
  const threePartMatch = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(cleaned);
  if (threePartMatch) {
    return cleaned;
  }
  return '0.1.0';
}

/**
 * 校验并归一化跨端打包壳配置对象。
 * @param {Record<string, unknown>} rawConfig - 原始配置对象。
 * @returns {{ valid: boolean, errors: string[], config: Record<string, unknown> | null }} 校验与归一化结果。
 */
export function validateAndNormalizeShellConfig(rawConfig) {
  const errors = [];
  if (!rawConfig || typeof rawConfig !== 'object') {
    return { valid: false, errors: ['配置必须为 JSON 对象'], config: null };
  }

  const projectId = String(rawConfig.projectId || '').trim();
  if (!projectId || !/^[A-Za-z0-9_-]{2,48}$/.test(projectId)) {
    errors.push('projectId 必填且仅允许 2~48 位字母、数字、下划线或连字符');
  }

  const productName = String(rawConfig.productName || projectId).trim();
  if (!productName) {
    errors.push('productName 不能为空');
  }

  const appIdentifier = String(rawConfig.appIdentifier || `com.feitu.${projectId.toLowerCase().replace(/[^a-z0-9]/g, '')}`).trim();
  if (!SAFE_APP_ID_PATTERN.test(appIdentifier)) {
    errors.push(`appIdentifier 格式不合法（应为反向域名如 com.feitu.squad）：${appIdentifier}`);
  }

  const version = String(rawConfig.version || '0.1.0.0').trim();
  if (!SAFE_SEMVER_LIKE_PATTERN.test(version)) {
    errors.push(`version 格式不合法（支持 x.y.z 或 x.y.z.w）：${version}`);
  }

  const entryHtml = String(rawConfig.entryHtml || 'index.html').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!entryHtml.toLowerCase().endsWith('.html')) {
    errors.push(`entryHtml 必须为 HTML 入口路径：${entryHtml}`);
  }

  const runtimeEntries = Array.isArray(rawConfig.runtimeEntries) && rawConfig.runtimeEntries.length > 0
    ? rawConfig.runtimeEntries.map((item) => String(item || '').trim()).filter(Boolean)
    : [...DEFAULT_RUNTIME_ENTRIES];

  const commercialMode = String(rawConfig.commercialMode || 'procedural-only').trim().toLowerCase();
  if (!VALID_COMMERCIAL_MODES.has(commercialMode)) {
    errors.push(`commercialMode 仅支持 procedural-only 或 commercial-bundled，收到：${commercialMode}`);
  }

  const desktop = rawConfig.desktop && typeof rawConfig.desktop === 'object' ? rawConfig.desktop : {};
  const mobile = rawConfig.mobile && typeof rawConfig.mobile === 'object' ? rawConfig.mobile : {};
  const save = rawConfig.save && typeof rawConfig.save === 'object' ? rawConfig.save : {};
  const rawRemoteDebug =
    rawConfig.remoteDebugConfig && typeof rawConfig.remoteDebugConfig === 'object'
      ? rawConfig.remoteDebugConfig
      : {};
  const developmentBuild = Boolean(rawConfig.developmentBuild);

  const orientation = String(mobile.orientation || 'landscape').trim().toLowerCase();
  if (!VALID_ORIENTATIONS.has(orientation)) {
    errors.push(`mobile.orientation 仅支持 landscape / portrait / any，收到：${orientation}`);
  }

  const windowWidth = Number(desktop.width) || 1280;
  const windowHeight = Number(desktop.height) || 800;
  if (windowWidth < 320 || windowHeight < 240) {
    errors.push('desktop.width / desktop.height 不得小于 320×240');
  }

  if (errors.length > 0) {
    return { valid: false, errors, config: null };
  }

  return {
    valid: true,
    errors: [],
    config: {
      projectId,
      productName,
      appIdentifier,
      version,
      semverVersion: normalizeSemverVersion(version),
      entryHtml,
      webRoot: String(rawConfig.webRoot || '.').trim() || '.',
      runtimeEntries,
      commercialMode,
      sharedAssetsDepsFile: String(rawConfig.sharedAssetsDepsFile || '').trim(),
      includeLocalAssetsDirs: Array.isArray(rawConfig.includeLocalAssetsDirs)
        ? rawConfig.includeLocalAssetsDirs.map((d) => String(d || '').trim()).filter(Boolean)
        : [],
      enabledPlugins: Array.isArray(rawConfig.enabledPlugins)
        ? rawConfig.enabledPlugins.map((p) => String(p || '').trim()).filter(Boolean)
        : [],
      developmentBuild,
      remoteDebugConfig: {
        enabled: Boolean(rawRemoteDebug.enabled ?? developmentBuild),
        hostUrl: String(rawRemoteDebug.hostUrl || '').trim(),
        token: String(rawRemoteDebug.token || '').trim(),
        autoconnect: rawRemoteDebug.autoconnect !== false,
      },
      desktop: {
        width: Math.round(windowWidth),
        height: Math.round(windowHeight),
        minWidth: Math.round(Number(desktop.minWidth) || 960),
        minHeight: Math.round(Number(desktop.minHeight) || 540),
        fullscreenDefault: Boolean(desktop.fullscreenDefault),
        resizable: desktop.resizable !== false,
        steamAppId: String(desktop.steamAppId || '').trim(),
      },
      mobile: {
        orientation,
        statusBarHidden: mobile.statusBarHidden !== false,
        safeAreaInset: mobile.safeAreaInset !== false,
        hapticsEnabled: mobile.hapticsEnabled !== false,
      },
      save: {
        namespace: String(save.namespace || `ft_save_${projectId.toLowerCase()}`).trim(),
        schemaVersion: Math.max(1, Number(save.schemaVersion) || 1),
        maxBackupCount: Math.max(1, Math.min(10, Number(save.maxBackupCount) || 3)),
      },
    },
  };
}

/**
 * 为指定游戏项目生成一份推荐的默认 shell.config.json 模板。
 * @param {object} options - 项目基本信息。
 * @param {string} options.projectId - 项目 ID（如 FeiTuTeamPrj）。
 * @param {string} [options.productName] - 游戏中文/发行名。
 * @param {string} [options.version] - 当前版本号。
 * @param {string} [options.orientation] - 移动端方向偏好。
 * @returns {Record<string, unknown>} 默认配置对象。
 */
export function buildDefaultShellConfigTemplate(options) {
  const projectId = String(options.projectId || 'FeiTuGame').trim();
  const slug = projectId.toLowerCase().replace(/[^a-z0-9]/g, '');
  return {
    projectId,
    productName: options.productName || projectId,
    appIdentifier: `com.feitu.${slug || 'game'}`,
    version: options.version || '0.1.0.0',
    webRoot: '.',
    entryHtml: 'index.html',
    runtimeEntries: ['index.html', 'style.css', 'src', 'vendor', 'content'],
    commercialMode: 'procedural-only',
    sharedAssetsDepsFile: 'tools/assets.deps.json',
    includeLocalAssetsDirs: [],
    desktop: {
      width: 1280,
      height: 800,
      minWidth: 960,
      minHeight: 540,
      fullscreenDefault: false,
      resizable: true,
      steamAppId: '',
    },
    mobile: {
      orientation: options.orientation || 'landscape',
      statusBarHidden: true,
      safeAreaInset: true,
      hapticsEnabled: true,
    },
    save: {
      namespace: `ft_save_${slug || 'game'}`,
      schemaVersion: 1,
      maxBackupCount: 3,
    },
  };
}
