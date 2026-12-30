// FtBuildDeployService.js — 5 平台统一打包与设备发布编排服务（<=320L，零跨模块 import，零第三方依赖）。
// 同时支持 Node API 与 HTTP JSON 路由挂载（/__ft_build/* 与 /__ft_build_preview/*），联动包体分析、SVG 二维码与 ADB 探测。

import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { generateCapacitorShellSkeleton } from './CapacitorTemplateGenerator.js';
import {
  enumerateLanIpv4Addresses,
  formatCompactBuildTimestamp,
  FT_BUILD_PROFILES,
  generateMinigameAdapterSkeleton,
  isLoopbackRemoteAddr,
  PREVIEW_MIME_BY_EXT,
  probeAdbDevices,
  readBuildJsonBody,
  resolveSafeWorkspacePath,
  validateSafeProjectRelativeFile,
  writeBuildJsonResponse,
} from './FtBuildDeployHelpers.js';
import { analyzeBuildOutputSize, PLATFORM_SIZE_BUDGETS } from './FtBuildSizeReporter.js';
import { renderQrSvg } from './FtQrSvgGenerator.js';
import { buildDefaultShellConfigTemplate, validateAndNormalizeShellConfig } from './ShellConfigContract.js';
import { generateTauriShellSkeleton } from './TauriTemplateGenerator.js';
import {
  packageReleaseWebBundle,
  resolveNonOverwritingOutputDirectory,
  rewriteBundledHtmlImportMap,
  shouldIncludeInReleaseWebBundle,
} from './WebBundlePackager.js';

export const FT_BUILD_API_PREFIX = '/__ft_build';
export const FT_BUILD_PREVIEW_PREFIX = '/__ft_build_preview';

/** 创建跨端打包与设备发布服务实例。 */
export function createFtBuildDeployService(serviceOptions = {}) {
  const allowedWorkspaceRoot = path.resolve(serviceOptions.allowedWorkspaceRoot || process.cwd());
  const defaultProjectRoot = serviceOptions.defaultProjectRoot
    ? resolveSafeWorkspacePath(serviceOptions.defaultProjectRoot, allowedWorkspaceRoot, 'defaultProjectRoot')
    : allowedWorkspaceRoot;
  const engineRootDirectory = serviceOptions.engineRootDirectory
    ? path.resolve(serviceOptions.engineRootDirectory)
    : path.resolve(allowedWorkspaceRoot, 'FTEngine');
  const commonToolsRootDirectory = serviceOptions.commonToolsRootDirectory
    ? path.resolve(serviceOptions.commonToolsRootDirectory)
    : path.resolve(allowedWorkspaceRoot, 'FTCommonTools');
  const sharedAssetsDirectory = serviceOptions.sharedAssetsDirectory
    ? path.resolve(serviceOptions.sharedAssetsDirectory)
    : path.resolve(allowedWorkspaceRoot, 'SharedAssets');
  const networkInterfacesFn = serviceOptions.networkInterfacesFn;
  const execFileFn = serviceOptions.execFileFn;

  let serverPort = Number(serviceOptions.port) || 4180;
  let debugSessionToken = String(serviceOptions.debugSessionToken || '');
  const hostedBuilds = new Map();
  const buildHistory = [];

  function setServerEndpointInfo(info = {}) {
    if (Number.isFinite(Number(info.port)) && Number(info.port) > 0) serverPort = Number(info.port);
    if (info.debugSessionToken !== undefined) debugSessionToken = String(info.debugSessionToken || '');
  }

  function normalizeScenesList(rawScenes, projectRoot, fallbackEntry) {
    if (!Array.isArray(rawScenes) || rawScenes.length === 0) {
      const checked = validateSafeProjectRelativeFile(fallbackEntry || 'index.html', projectRoot, 'entryHtml');
      return [checked.normalizedPosix];
    }
    const enabled = [];
    for (const item of rawScenes) {
      if (item && typeof item === 'object' && item.enabled === false) continue;
      const rawPath = typeof item === 'string' ? item : item?.path;
      if (!rawPath) continue;
      const checked = validateSafeProjectRelativeFile(rawPath, projectRoot, 'scenesInBuild');
      if (!enabled.includes(checked.normalizedPosix)) enabled.push(checked.normalizedPosix);
    }
    if (enabled.length === 0) {
      const checked = validateSafeProjectRelativeFile(fallbackEntry || 'index.html', projectRoot, 'entryHtml');
      enabled.push(checked.normalizedPosix);
    }
    return enabled;
  }

  async function buildProfile(reqOpts = {}) {
    const profileId = String(reqOpts.profile || 'web_static').trim().toLowerCase();
    const profileMeta = FT_BUILD_PROFILES[profileId];
    if (!profileMeta) {
      const err = new Error(`不支持的构建平台 Profile：${profileId}`);
      err.statusCode = 400;
      throw err;
    }
    const projectRoot = reqOpts.projectRootDirectory
      ? resolveSafeWorkspacePath(reqOpts.projectRootDirectory, allowedWorkspaceRoot, 'projectRootDirectory')
      : defaultProjectRoot;
    if (reqOpts.outputSubdir !== undefined) {
      validateSafeProjectRelativeFile(`${String(reqOpts.outputSubdir)}/manifest.json`, projectRoot, 'outputSubdir');
    }

    const defaultCfgPath = path.join(projectRoot, 'tools', 'shell.config.json');
    const baseRaw = existsSync(defaultCfgPath)
      ? JSON.parse(await readFile(defaultCfgPath, 'utf8'))
      : buildDefaultShellConfigTemplate({
          projectId: reqOpts.projectId || path.basename(projectRoot).replace(/[^A-Za-z0-9_-]/g, '_'),
          productName: reqOpts.productName || path.basename(projectRoot),
          version: reqOpts.version || '0.1.0.0',
        });
    const enabledScenes = normalizeScenesList(reqOpts.scenesInBuild, projectRoot, reqOpts.entryHtml || baseRaw.entryHtml);
    const entryHtml = enabledScenes[0];
    const developmentBuild = Boolean(reqOpts.developmentBuild ?? baseRaw.developmentBuild);
    const lanInfo = enumerateLanIpv4Addresses(networkInterfacesFn);
    const hostPort = Number(reqOpts.port) || serverPort;
    const rdIn = reqOpts.remoteDebugConfig && typeof reqOpts.remoteDebugConfig === 'object' ? reqOpts.remoteDebugConfig : {};
    const remoteDebugConfig = {
      enabled: developmentBuild ? rdIn.enabled !== false : false,
      hostUrl: String(rdIn.hostUrl || (developmentBuild ? `ws://${lanInfo.primaryIp}:${hostPort}/__ft_debug_ws` : '')),
      token: String(rdIn.token ?? debugSessionToken ?? ''),
      autoconnect: rdIn.autoconnect !== false,
    };
    const mergedRaw = {
      ...baseRaw,
      ...(reqOpts.playerSettings && typeof reqOpts.playerSettings === 'object' ? reqOpts.playerSettings : {}),
      entryHtml,
      commercialMode: reqOpts.commercialMode || baseRaw.commercialMode || 'procedural-only',
      version: reqOpts.version || reqOpts.playerSettings?.version || baseRaw.version || '0.1.0.0',
      developmentBuild,
      remoteDebugConfig,
      desktop: { ...(baseRaw.desktop || {}), ...(profileMeta.defaultWindow || {}), ...(reqOpts.desktop || {}) },
    };
    if (Array.isArray(reqOpts.runtimeEntries) && reqOpts.runtimeEntries.length > 0) {
      for (const entry of reqOpts.runtimeEntries) validateSafeProjectRelativeFile(entry, projectRoot, 'runtimeEntries');
      mergedRaw.runtimeEntries = [...reqOpts.runtimeEntries];
    }
    if (!mergedRaw.runtimeEntries.includes(entryHtml)) {
      mergedRaw.runtimeEntries = [entryHtml, ...mergedRaw.runtimeEntries];
    }

    const validated = validateAndNormalizeShellConfig(mergedRaw);
    if (!validated.valid) {
      const err = new Error(`构建配置校验失败：${validated.errors.join('; ')}`);
      err.statusCode = 400;
      throw err;
    }
    const shellConfig = validated.config;

    const stamp = formatCompactBuildTimestamp();
    const desiredBuildRoot = path.join(projectRoot, 'tmp', 'builds', `${profileId}_${stamp}`);
    const buildRootDirectory = resolveNonOverwritingOutputDirectory(desiredBuildRoot);
    const distWebDirectory = path.join(buildRootDirectory, 'dist-web');

    // 预拷贝除主入口外的其余勾选场景，使其一并参与 WorkspaceClosurePacker 零拷贝闭包重写
    const webSourceRoot = path.resolve(projectRoot, shellConfig.webRoot || '.');
    for (let i = 1; i < enabledScenes.length; i += 1) {
      const sceneRel = enabledScenes[i];
      const srcScene = path.join(webSourceRoot, sceneRel);
      if (existsSync(srcScene) && shouldIncludeInReleaseWebBundle(srcScene, { developmentBuild, enabledPlugins: shellConfig.enabledPlugins })) {
        const dstScene = path.join(distWebDirectory, sceneRel);
        await mkdir(path.dirname(dstScene), { recursive: true });
        await copyFile(srcScene, dstScene);
      }
    }

    const webBundle = await packageReleaseWebBundle({
      projectRootDirectory: projectRoot,
      shellConfig,
      outputDirectory: distWebDirectory,
      engineRootDirectory,
      commonToolsRootDirectory,
      sharedAssetsDirectory,
      developmentBuild,
      remoteDebugConfig,
    });

    // 确保附加勾选场景若在 packageReleaseWebBundle 后补入也完成 importmap 离线重写
    for (let i = 1; i < enabledScenes.length; i += 1) {
      const dstScene = path.join(distWebDirectory, enabledScenes[i]);
      if (existsSync(dstScene)) {
        const depth = enabledScenes[i].includes('/') ? enabledScenes[i].split('/').length - 1 : 0;
        const rewritten = rewriteBundledHtmlImportMap(await readFile(dstScene, 'utf8'), {
          hasEngine: webBundle.zeroCopyClosure.engineFileCount > 0 || webBundle.zeroCopyClosure.devProbeInjected,
          hasEngineRootIndex: webBundle.zeroCopyClosure.engineFiles.includes('index.js'),
          hasCommon: webBundle.zeroCopyClosure.commonFileCount > 0,
          relativePrefix: depth === 0 ? './' : '../'.repeat(depth),
          developmentBuild,
          remoteDebugConfig,
          includeProbeScript: webBundle.zeroCopyClosure.devProbeInjected,
        });
        await writeFile(dstScene, rewritten, 'utf8');
      }
    }

    let platformArtifact = null;
    if (profileId === 'desktop_tauri') {
      platformArtifact = await generateTauriShellSkeleton({ shellConfig, shellRootDirectory: buildRootDirectory });
    } else if (profileId === 'android_capacitor' || profileId === 'ios_capacitor') {
      platformArtifact = await generateCapacitorShellSkeleton({ shellConfig, shellRootDirectory: buildRootDirectory });
    } else if (profileId === 'minigame_adapter') {
      platformArtifact = await generateMinigameAdapterSkeleton({ shellConfig, shellRootDirectory: buildRootDirectory });
    }

    const sizeReport = await analyzeBuildOutputSize(distWebDirectory, { profile: profileId });
    const buildId = path.basename(buildRootDirectory);
    hostedBuilds.set(buildId, { buildId, profile: profileId, distWebDirectory, entryHtml, developmentBuild, builtAt: new Date().toISOString() });
    while (hostedBuilds.size > 32) hostedBuilds.delete(hostedBuilds.keys().next().value);

    const previewRelPath = `${FT_BUILD_PREVIEW_PREFIX.slice(1)}/${encodeURIComponent(buildId)}/${entryHtml}`;
    const debugQuery =
      developmentBuild && remoteDebugConfig.enabled && remoteDebugConfig.autoconnect
        ? `?ftDebugHost=${encodeURIComponent(remoteDebugConfig.hostUrl)}${remoteDebugConfig.token ? `&ftDebugToken=${encodeURIComponent(remoteDebugConfig.token)}` : ''}`
        : '';
    const localUrl = `http://127.0.0.1:${hostPort}/${previewRelPath}${debugQuery}`;
    const lanUrl = `http://${lanInfo.primaryIp}:${hostPort}/${previewRelPath}${debugQuery}`;
    const qr = renderQrSvg(lanUrl, { ecc: 'M', pixelSize: 220 });
    const adb = profileMeta.supportsAdb || reqOpts.probeAdb
      ? await probeAdbDevices({ execFileFn, port: hostPort, previewPath: `${previewRelPath}${debugQuery}` })
      : null;

    const report = {
      ok: true, buildId, profile: profileId, profileLabel: profileMeta.label, developmentBuild,
      scenesInBuild: enabledScenes, entryHtml, buildRootDirectory, distWebDirectory,
      webBundle, platformArtifact, sizeReport,
      lan: { primaryIp: lanInfo.primaryIp, addresses: lanInfo.addresses },
      preview: { buildId, localUrl, lanUrl, qrSvg: qr.svg, qrDataUri: qr.dataUri, qrVersion: qr.version, qrSize: qr.size },
      adb, builtAt: new Date().toISOString(),
    };
    await writeFile(path.join(buildRootDirectory, 'build-deploy-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    buildHistory.unshift({ buildId, profile: profileId, profileLabel: profileMeta.label, developmentBuild, totalBytes: sizeReport.totalBytes, totalFormatted: sizeReport.totalFormatted, budgetStatus: sizeReport.budget.status, localUrl, lanUrl, builtAt: report.builtAt });
    if (buildHistory.length > 25) buildHistory.length = 25;
    return report;
  }

  async function handlePreviewRequest(pathname, response) {
    const rest = pathname.slice(`${FT_BUILD_PREVIEW_PREFIX}/`.length);
    const slashIdx = rest.indexOf('/');
    let buildId = '', relPath = '';
    try {
      buildId = decodeURIComponent(slashIdx >= 0 ? rest.slice(0, slashIdx) : rest);
      relPath = decodeURIComponent(slashIdx >= 0 ? rest.slice(slashIdx + 1) : '');
    } catch (uriErr) {
      response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); response.end(`Forbidden: ${uriErr.message}`); return true;
    }
    const hosted = hostedBuilds.get(buildId);
    if (!hosted) { response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); response.end('Build preview not found'); return true; }
    const cleanRel = relPath.replace(/^\/+/, '') || hosted.entryHtml;
    const resolved = path.resolve(hosted.distWebDirectory, cleanRel);
    if (resolved !== hosted.distWebDirectory && !resolved.startsWith(`${hosted.distWebDirectory}${path.sep}`)) {
      response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); response.end('Forbidden'); return true;
    }
    try {
      const bytes = await readFile(resolved);
      const ext = path.extname(resolved).toLowerCase();
      response.writeHead(200, { 'Content-Type': PREVIEW_MIME_BY_EXT[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      response.end(bytes);
    } catch {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); response.end('Not Found');
    }
    return true;
  }

  async function handleHttpRequest(request, response, preParsedUrl) {
    const reqUrl = preParsedUrl instanceof URL ? preParsedUrl : new URL(request.url || '/', `http://127.0.0.1:${serverPort}`);
    const pathname = reqUrl.pathname;
    if (pathname.startsWith(`${FT_BUILD_PREVIEW_PREFIX}/`)) return handlePreviewRequest(pathname, response);
    if (!pathname.startsWith(`${FT_BUILD_API_PREFIX}/`)) return false;

    const remoteAddr = request?.socket?.remoteAddress || '127.0.0.1';
    if (!isLoopbackRemoteAddr(remoteAddr)) {
      writeBuildJsonResponse(response, 403, { ok: false, error: 'forbidden_non_loopback', message: '打包编排 API 仅允许开发机本机回环调用' });
      return true;
    }
    const method = String(request.method || 'GET').toUpperCase();
    if (pathname === `${FT_BUILD_API_PREFIX}/profiles` && method === 'GET') {
      const lan = enumerateLanIpv4Addresses(networkInterfacesFn);
      writeBuildJsonResponse(response, 200, { ok: true, profiles: Object.values(FT_BUILD_PROFILES), budgets: PLATFORM_SIZE_BUDGETS, lan });
      return true;
    }
    if (pathname === `${FT_BUILD_API_PREFIX}/devices` && method === 'GET') {
      const lan = enumerateLanIpv4Addresses(networkInterfacesFn);
      const adb = await probeAdbDevices({ execFileFn, port: serverPort });
      writeBuildJsonResponse(response, 200, { ok: true, lan, adb });
      return true;
    }
    if (pathname === `${FT_BUILD_API_PREFIX}/qrcode` && method === 'GET') {
      const targetUrl = reqUrl.searchParams.get('url') || `http://${enumerateLanIpv4Addresses(networkInterfacesFn).primaryIp}:${serverPort}/`;
      const qr = renderQrSvg(targetUrl, { ecc: reqUrl.searchParams.get('ecc') || 'M' });
      writeBuildJsonResponse(response, 200, { ok: true, url: targetUrl, svg: qr.svg, dataUri: qr.dataUri, version: qr.version, size: qr.size });
      return true;
    }
    if (pathname === `${FT_BUILD_API_PREFIX}/history` && method === 'GET') {
      writeBuildJsonResponse(response, 200, { ok: true, builds: buildHistory });
      return true;
    }
    if (pathname === `${FT_BUILD_API_PREFIX}/run` && method === 'POST') {
      const parsed = await readBuildJsonBody(request);
      if (!parsed.ok) { writeBuildJsonResponse(response, parsed.statusCode, { ok: false, error: 'bad_request', message: parsed.error }); return true; }
      try {
        const report = await buildProfile(parsed.data || {});
        writeBuildJsonResponse(response, 200, report);
      } catch (err) {
        writeBuildJsonResponse(response, err.statusCode || 500, { ok: false, error: err.code || 'build_failed', message: err.message });
      }
      return true;
    }
    writeBuildJsonResponse(response, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  }

  return {
    allowedWorkspaceRoot,
    defaultProjectRoot,
    setServerEndpointInfo,
    buildProfile,
    handleHttpRequest,
    getBuildHistory: () => [...buildHistory],
    getHostedBuild: (id) => hostedBuilds.get(id) || null,
  };
}
