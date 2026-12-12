// QaProbeProtocol.js — 统一只读 QA 探针协议（首选 window.__ftProfiler.getSnapshot() 桥接，平滑降级 window.__FT_QA_PROBE__ / 历史调试钩子 / WebGL Hook）、CDP 零侵入注入脚本与显存单调增长分析器。
// 纯计算与协议定义独立成文件，零渲染引擎强耦合，可在 Node 与浏览器两侧复用。

export const QA_PROBE_PROTOCOL_VERSION = '1.2.0';
export const MAX_PASS_TEXTURE_UNITS = 16;

/**
 * 校验分 Pass 纹理槽位占用（{ forward, water, box, post }）是否全部满足 WebGL2 硬上限 max(passTextureUnits) <= 16。
 * @param {Record<string, number> | null | undefined} passTextureUnits - 分 Pass 纹理槽位对象。
 * @param {number} [maxAllowedUnits=16] - 单 Pass 纹理槽硬上限（默认 16）。
 * @returns {{
 *   passed: boolean,
 *   maxAllowedUnits: number,
 *   maxUsedUnits: number,
 *   passTextureUnits: { forward: number, water: number, box: number, post: number },
 *   exceededPasses: Array<{ pass: string, used: number, limit: number }>
 * }} 分 Pass 纹理槽位校验结论。
 */
export function assertPassTextureUnitsBudget(passTextureUnits, maxAllowedUnits = MAX_PASS_TEXTURE_UNITS) {
  const limit = Number.isFinite(Number(maxAllowedUnits)) && Number(maxAllowedUnits) > 0
    ? Math.floor(Number(maxAllowedUnits))
    : MAX_PASS_TEXTURE_UNITS;
  const source = passTextureUnits && typeof passTextureUnits === 'object' ? passTextureUnits : {};
  const toUnits = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : 0;
  };
  const normalized = {
    forward: toUnits(source.forward),
    water: toUnits(source.water),
    box: toUnits(source.box),
    post: toUnits(source.post),
  };
  const exceededPasses = [];
  let maxUsedUnits = 0;
  for (const [passName, rawValue] of Object.entries(Object.assign({}, normalized, source))) {
    const used = toUnits(rawValue);
    if (used > maxUsedUnits) maxUsedUnits = used;
    if (used > limit) {
      exceededPasses.push({ pass: passName, used, limit });
    }
  }
  return {
    passed: exceededPasses.length === 0,
    maxAllowedUnits: limit,
    maxUsedUnits,
    passTextureUnits: normalized,
    exceededPasses,
  };
}

/**
 * 判断并提取 window.__ftProfiler.getSnapshot() 六组冻结标准字段，返回归一化结构（若非 profiler 快照则返回 null）。
 * @param {Record<string, unknown>} rawSource - 原始采集对象或 __ftProfiler 快照。
 * @returns {Record<string, unknown> | null} 归一化后的 profiler 扩展字段对象。
 */
export function normalizeFtProfilerSnapshot(rawSource) {
  const source = rawSource && typeof rawSource === 'object' ? rawSource : null;
  if (!source) return null;
  const candidate =
    source.profiler && typeof source.profiler === 'object'
      ? source.profiler
      : source;

  const hasProfilerSignal =
    candidate.schemaVersion !== undefined ||
    candidate.backend !== undefined ||
    candidate.qualityPreset !== undefined ||
    candidate.drsScale !== undefined ||
    candidate.resolutionScale !== undefined ||
    candidate.frameTimeMs !== undefined ||
    candidate.gpuMemory !== undefined ||
    candidate.soakDelta !== undefined ||
    candidate.viewport !== undefined ||
    candidate.streaming !== undefined ||
    candidate.ai !== undefined ||
    candidate.domains !== undefined ||
    candidate.passTextureUnits !== undefined ||
    candidate.postProcess !== undefined ||
    candidate.sdfText !== undefined ||
    candidate.contextLostCount !== undefined ||
    candidate.contextRestoredCount !== undefined;

  if (!hasProfilerSignal) return null;

  const toFiniteNumber = (value, fallback = 0) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const toNonNegativeInt = (value) => Math.max(0, Math.round(toFiniteNumber(value, 0)));
  const clonePlainObject = (value) =>
    value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : null;

  const rawDrs =
    candidate.drsScale !== undefined ? candidate.drsScale : candidate.resolutionScale;

  const normalizedPassUnits =
    candidate.passTextureUnits && typeof candidate.passTextureUnits === 'object'
      ? {
          forward: toNonNegativeInt(candidate.passTextureUnits.forward),
          water: toNonNegativeInt(candidate.passTextureUnits.water),
          box: toNonNegativeInt(candidate.passTextureUnits.box),
          post: toNonNegativeInt(candidate.passTextureUnits.post),
        }
      : null;

  const normalizedPostProcess =
    candidate.postProcess && typeof candidate.postProcess === 'object'
      ? {
          ...candidate.postProcess,
          rtRebuildCount: toNonNegativeInt(candidate.postProcess.rtRebuildCount),
          drsUvClampActive: Boolean(candidate.postProcess.drsUvClampActive),
          bloomLevels: toNonNegativeInt(candidate.postProcess.bloomLevels),
          gtaoActive: Boolean(candidate.postProcess.gtaoActive),
        }
      : null;

  const normalizedSdfText =
    candidate.sdfText && typeof candidate.sdfText === 'object'
      ? {
          ...candidate.sdfText,
          atlasBytes: toNonNegativeInt(candidate.sdfText.atlasBytes),
          activeGlyphCount: toNonNegativeInt(candidate.sdfText.activeGlyphCount),
          lruEvictions: toNonNegativeInt(candidate.sdfText.lruEvictions),
          drawCalls: toNonNegativeInt(candidate.sdfText.drawCalls),
        }
      : null;

  return {
    schemaVersion: String(candidate.schemaVersion || '1.0.0'),
    backend: String(candidate.backend || 'unknown'),
    qualityPreset: String(candidate.qualityPreset || 'unknown'),
    drsScale: rawDrs !== undefined ? Number(toFiniteNumber(rawDrs, 1).toFixed(3)) : 1,
    frameTimeMs:
      candidate.frameTimeMs && typeof candidate.frameTimeMs === 'object'
        ? { ...candidate.frameTimeMs }
        : Number(toFiniteNumber(candidate.frameTimeMs, 0).toFixed(2)),
    memory: clonePlainObject(candidate.memory),
    gpuMemory: clonePlainObject(candidate.gpuMemory),
    soakDelta: clonePlainObject(candidate.soakDelta),
    viewport: clonePlainObject(candidate.viewport),
    streaming: clonePlainObject(candidate.streaming),
    ai: clonePlainObject(candidate.ai),
    domains: clonePlainObject(candidate.domains),
    passTextureUnits: normalizedPassUnits,
    postProcess: normalizedPostProcess,
    sdfText: normalizedSdfText,
    contextLostCount: toNonNegativeInt(candidate.contextLostCount),
    contextRestoredCount: toNonNegativeInt(candidate.contextRestoredCount),
  };
}

/**
 * 校验并归一化一条 QA 探针指标快照（同时兼容 window.__ftProfiler.getSnapshot() 6 组冻结字段与既有 __FT_QA_PROBE__ 结构），确保跨 5 个游戏项目字段结构完全一致。
 * @param {Record<string, unknown>} rawMetrics - 原始采集数据或 __ftProfiler 快照。
 * @returns {{
 *   protocolVersion: string,
 *   fps: number,
 *   drawCalls: number,
 *   triangles: number,
 *   renderer: { info: { memory: { geometries: number, textures: number } } },
 *   assetMode: string,
 *   errorCount: number,
 *   adapterSource: string,
 *   activeKeysAfterBlur: number | null,
 *   profiler: Record<string, unknown> | null,
 *   timestampMs: number
 * }} 标准化指标对象。
 */
export function normalizeProbeMetrics(rawMetrics) {
  const source = rawMetrics && typeof rawMetrics === 'object' ? rawMetrics : {};
  const rendererInfo =
    source.renderer &&
    typeof source.renderer === 'object' &&
    source.renderer.info &&
    typeof source.renderer.info === 'object'
      ? source.renderer.info
      : {};
  const gpuMemoryInfo =
    source.gpuMemory && typeof source.gpuMemory === 'object'
      ? source.gpuMemory
      : source.profiler && source.profiler.gpuMemory && typeof source.profiler.gpuMemory === 'object'
        ? source.profiler.gpuMemory
        : null;
  const memoryInfo =
    rendererInfo.memory && typeof rendererInfo.memory === 'object'
      ? rendererInfo.memory
      : gpuMemoryInfo ||
        (source.memory && typeof source.memory === 'object'
          ? source.memory
          : source.profiler && source.profiler.memory && typeof source.profiler.memory === 'object'
            ? source.profiler.memory
            : {});

  const toNonNegativeNumber = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  };

  const geometries = Math.round(
    toNonNegativeNumber(
      memoryInfo.geometries !== undefined ? memoryInfo.geometries : gpuMemoryInfo?.geometries
    )
  );
  const textures = Math.round(
    toNonNegativeNumber(
      memoryInfo.textures !== undefined ? memoryInfo.textures : gpuMemoryInfo?.textures
    )
  );

  const normalizedProfiler = normalizeFtProfilerSnapshot(source);
  const rawDrawCalls =
    source.drawCalls !== undefined
      ? source.drawCalls
      : source.render && typeof source.render === 'object'
        ? source.render.drawCalls
        : 0;
  const rawTriangles =
    source.triangles !== undefined
      ? source.triangles
      : source.render && typeof source.render === 'object'
        ? source.render.triangles
        : 0;

  return {
    protocolVersion: QA_PROBE_PROTOCOL_VERSION,
    fps: Number(toNonNegativeNumber(source.fps).toFixed(1)),
    drawCalls: Math.round(toNonNegativeNumber(rawDrawCalls)),
    triangles: Math.round(toNonNegativeNumber(rawTriangles)),
    renderer: {
      info: {
        memory: {
          geometries,
          textures,
        },
      },
    },
    assetMode: String(source.assetMode || (normalizedProfiler ? `profiler:${normalizedProfiler.backend}` : 'unknown')),
    errorCount: Math.round(toNonNegativeNumber(source.errorCount)),
    adapterSource: String(source.adapterSource || (normalizedProfiler ? 'ft-profiler' : 'unknown')),
    activeKeysAfterBlur:
      typeof source.activeKeysAfterBlur === 'number' ? source.activeKeysAfterBlur : null,
    profiler: normalizedProfiler,
    timestampMs: Number(source.timestampMs) || Date.now(),
  };
}

/**
 * 生成供游戏内一行注册的统一只读探针对象（游戏可直接赋值给 window.__FT_QA_PROBE__）。
 * @param {object} bindings - 游戏侧只读读取回调。
 * @param {() => { info?: { memory?: { geometries?: number, textures?: number }, render?: { calls?: number, triangles?: number } } } | null} bindings.getRenderer - 返回 Three.js 渲染器或兼容对象。
 * @param {() => number} [bindings.getFps] - 返回实时帧率。
 * @param {() => string} [bindings.getAssetMode] - 返回当前素材模式（如 'commercial' / 'procedural-fallback'）。
 * @param {() => number} [bindings.getErrorCount] - 返回累计运行错误数。
 * @param {() => number | null} [bindings.getHeldKeyCount] - 返回当前仍按下的键数量（用于 blur 防卡键探测）。
 * @returns {{ protocolVersion: string, getMetrics: () => ReturnType<typeof normalizeProbeMetrics> }} 标准只读探针实例。
 */
export function createStandardQaProbe(bindings) {
  const safeBindings = bindings || {};
  return Object.freeze({
    protocolVersion: QA_PROBE_PROTOCOL_VERSION,
    getMetrics() {
      const renderer = typeof safeBindings.getRenderer === 'function' ? safeBindings.getRenderer() : null;
      const renderInfo = renderer && renderer.info && renderer.info.render ? renderer.info.render : {};
      const memoryInfo = renderer && renderer.info && renderer.info.memory ? renderer.info.memory : {};
      return normalizeProbeMetrics({
        fps: typeof safeBindings.getFps === 'function' ? safeBindings.getFps() : 0,
        drawCalls: renderInfo.calls || 0,
        triangles: renderInfo.triangles || 0,
        renderer: {
          info: {
            memory: {
              geometries: memoryInfo.geometries || 0,
              textures: memoryInfo.textures || 0,
            },
          },
        },
        assetMode: typeof safeBindings.getAssetMode === 'function' ? safeBindings.getAssetMode() : 'unknown',
        errorCount: typeof safeBindings.getErrorCount === 'function' ? safeBindings.getErrorCount() : 0,
        activeKeysAfterBlur:
          typeof safeBindings.getHeldKeyCount === 'function' ? safeBindings.getHeldKeyCount() : null,
        adapterSource: 'native-ft-qa-probe',
        timestampMs: Date.now(),
      });
    },
  });
}

/**
 * 分析多轮重开/切场景采样序列是否存在显存（geometries / textures）单调上涨泄漏。
 * @param {Array<{ round: number, geometries: number, textures: number }>} samples - 采样序列。
 * @param {object} [thresholds] - 告警阈值配置。
 * @param {number} [thresholds.maxAllowedGrowth] - 首尾最大允许净增长（默认 10）。
 * @param {number} [thresholds.minMonotonicSteps] - 连续单调上涨步数阈值（默认 4）。
 * @returns {{
 *   sampleCount: number,
 *   leaked: boolean,
 *   geometriesDelta: number,
 *   texturesDelta: number,
 *   geometriesMonotonicStreak: number,
 *   texturesMonotonicStreak: number,
 *   verdict: string
 * }} 显存趋势分析结论。
 */
export function analyzeMemoryGrowthSeries(samples, thresholds = {}) {
  const list = Array.isArray(samples) ? samples : [];
  const maxAllowedGrowth = Number.isFinite(thresholds.maxAllowedGrowth)
    ? thresholds.maxAllowedGrowth
    : 10;
  const minMonotonicSteps = Number.isFinite(thresholds.minMonotonicSteps)
    ? thresholds.minMonotonicSteps
    : 4;

  if (list.length < 2) {
    return {
      sampleCount: list.length,
      leaked: false,
      geometriesDelta: 0,
      texturesDelta: 0,
      geometriesMonotonicStreak: 0,
      texturesMonotonicStreak: 0,
      verdict: '样本不足（少于 2 轮），跳过单调增长判定',
    };
  }

  function computeMaxIncreasingStreak(values) {
    let bestStreak = 0;
    let currentStreak = 0;
    for (let index = 1; index < values.length; index += 1) {
      if (values[index] > values[index - 1]) {
        currentStreak += 1;
        if (currentStreak > bestStreak) bestStreak = currentStreak;
      } else if (values[index] < values[index - 1]) {
        currentStreak = 0;
      }
    }
    return bestStreak;
  }

  function readSampleGeometryCount(sample) {
    if (!sample || typeof sample !== 'object') return 0;
    if (sample.geometries !== undefined) return Number(sample.geometries) || 0;
    if (sample.gpuMemory && sample.gpuMemory.geometries !== undefined) return Number(sample.gpuMemory.geometries) || 0;
    if (sample.memory && sample.memory.geometries !== undefined) return Number(sample.memory.geometries) || 0;
    if (sample.renderer && sample.renderer.info && sample.renderer.info.memory) {
      return Number(sample.renderer.info.memory.geometries) || 0;
    }
    return 0;
  }

  function readSampleTextureCount(sample) {
    if (!sample || typeof sample !== 'object') return 0;
    if (sample.textures !== undefined) return Number(sample.textures) || 0;
    if (sample.gpuMemory && sample.gpuMemory.textures !== undefined) return Number(sample.gpuMemory.textures) || 0;
    if (sample.memory && sample.memory.textures !== undefined) return Number(sample.memory.textures) || 0;
    if (sample.renderer && sample.renderer.info && sample.renderer.info.memory) {
      return Number(sample.renderer.info.memory.textures) || 0;
    }
    return 0;
  }

  const geometryValues = list.map(readSampleGeometryCount);
  const textureValues = list.map(readSampleTextureCount);
  const geometriesDelta = geometryValues[geometryValues.length - 1] - geometryValues[0];
  const texturesDelta = textureValues[textureValues.length - 1] - textureValues[0];
  const geometriesMonotonicStreak = computeMaxIncreasingStreak(geometryValues);
  const texturesMonotonicStreak = computeMaxIncreasingStreak(textureValues);

  const geometryLeak =
    geometriesDelta > maxAllowedGrowth && geometriesMonotonicStreak >= minMonotonicSteps;
  const textureLeak =
    texturesDelta > maxAllowedGrowth && texturesMonotonicStreak >= minMonotonicSteps;
  const leaked = geometryLeak || textureLeak;

  const verdict = leaked
    ? `疑似显存泄漏：geometries 净增 +${geometriesDelta}（连续上涨 ${geometriesMonotonicStreak} 步），textures 净增 +${texturesDelta}（连续上涨 ${texturesMonotonicStreak} 步）`
    : `显存稳定：geometries 净变化 ${geometriesDelta >= 0 ? '+' : ''}${geometriesDelta}，textures 净变化 ${texturesDelta >= 0 ? '+' : ''}${texturesDelta}`;

  return {
    sampleCount: list.length,
    leaked,
    geometriesDelta,
    texturesDelta,
    geometriesMonotonicStreak,
    texturesMonotonicStreak,
    verdict,
  };
}

/**
 * 构建注入浏览器页面首帧前的零侵入探针桥接脚本（经 CDP Page.addScriptToEvaluateOnNewDocument 注入）。
 * 功能：
 * 1. 被动挂钩 WebGL/WebGL2 上下文以统计真实 drawCalls / triangles / buffer(geometry) / texture 计数与 rAF FPS；
 * 2. 自动兼容并聚合 5 款既有游戏的调试全局对象（__FEITU_DEBUG__ / __FEITU_RPG_DEBUG__ / __feituTeamDebug / __omGame）；
 * 3. 自动记录 window.addEventListener('blur') 注册与 errorCount，并对外暴露标准 window.__FT_QA_PROBE__.getMetrics()。
 * @returns {string} 可直接注入页面的浏览器 JS 源码。
 */
export function buildBrowserProbeInjectionScript() {
  return `(function () {
  if (window.__FT_QA_PROBE_BRIDGE_INSTALLED__) return;
  window.__FT_QA_PROBE_BRIDGE_INSTALLED__ = true;

  const stats = {
    errorCount: 0,
    frameTimestamps: [],
    frameDrawCalls: 0,
    frameTriangles: 0,
    lastFrameDrawCalls: 0,
    lastFrameTriangles: 0,
    activeBuffers: 0,
    activeTextures: 0,
    blurListenerCount: 0,
    visibilityListenerCount: 0,
    syntheticHeldKeys: new Set(),
  };

  // 监测页面是否注册了 blur / visibilitychange 失焦防卡键监听
  const originalWindowAddEventListener = window.addEventListener.bind(window);
  window.addEventListener = function patchedWindowAddEventListener(type, listener, options) {
    if (type === 'blur') stats.blurListenerCount += 1;
    return originalWindowAddEventListener(type, listener, options);
  };
  const originalDocAddEventListener = document.addEventListener.bind(document);
  document.addEventListener = function patchedDocumentAddEventListener(type, listener, options) {
    if (type === 'visibilitychange') stats.visibilityListenerCount += 1;
    return originalDocAddEventListener(type, listener, options);
  };

  window.addEventListener('error', function () { stats.errorCount += 1; });
  window.addEventListener('unhandledrejection', function () { stats.errorCount += 1; });
  const originalConsoleError = console.error.bind(console);
  console.error = function patchedConsoleError() {
    stats.errorCount += 1;
    return originalConsoleError.apply(console, arguments);
  };

  // 被动统计 WebGL / WebGL2 GPU 资源与每帧 DrawCall / 三角面数
  function patchWebGLPrototype(proto) {
    if (!proto || proto.__ftQaPatched__) return;
    proto.__ftQaPatched__ = true;

    function trianglesFromMode(mode, count) {
      if (mode === 4) return Math.floor(count / 3); // TRIANGLES
      if (mode === 5 || mode === 6) return Math.max(0, count - 2); // TRIANGLE_STRIP / FAN
      return 0;
    }

    const origDrawArrays = proto.drawArrays;
    if (origDrawArrays) {
      proto.drawArrays = function (mode, first, count) {
        stats.frameDrawCalls += 1;
        stats.frameTriangles += trianglesFromMode(mode, count || 0);
        return origDrawArrays.apply(this, arguments);
      };
    }
    const origDrawElements = proto.drawElements;
    if (origDrawElements) {
      proto.drawElements = function (mode, count, type, offset) {
        stats.frameDrawCalls += 1;
        stats.frameTriangles += trianglesFromMode(mode, count || 0);
        return origDrawElements.apply(this, arguments);
      };
    }
    const origDrawArraysInstanced = proto.drawArraysInstanced;
    if (origDrawArraysInstanced) {
      proto.drawArraysInstanced = function (mode, first, count, instanceCount) {
        stats.frameDrawCalls += 1;
        stats.frameTriangles += trianglesFromMode(mode, count || 0) * Math.max(1, instanceCount || 1);
        return origDrawArraysInstanced.apply(this, arguments);
      };
    }
    const origDrawElementsInstanced = proto.drawElementsInstanced;
    if (origDrawElementsInstanced) {
      proto.drawElementsInstanced = function (mode, count, type, offset, instanceCount) {
        stats.frameDrawCalls += 1;
        stats.frameTriangles += trianglesFromMode(mode, count || 0) * Math.max(1, instanceCount || 1);
        return origDrawElementsInstanced.apply(this, arguments);
      };
    }
    const origCreateBuffer = proto.createBuffer;
    if (origCreateBuffer) {
      proto.createBuffer = function () {
        const res = origCreateBuffer.apply(this, arguments);
        if (res) stats.activeBuffers += 1;
        return res;
      };
    }
    const origDeleteBuffer = proto.deleteBuffer;
    if (origDeleteBuffer) {
      proto.deleteBuffer = function (buf) {
        if (buf && stats.activeBuffers > 0) stats.activeBuffers -= 1;
        return origDeleteBuffer.apply(this, arguments);
      };
    }
    const origCreateTexture = proto.createTexture;
    if (origCreateTexture) {
      proto.createTexture = function () {
        const res = origCreateTexture.apply(this, arguments);
        if (res) stats.activeTextures += 1;
        return res;
      };
    }
    const origDeleteTexture = proto.deleteTexture;
    if (origDeleteTexture) {
      proto.deleteTexture = function (tex) {
        if (tex && stats.activeTextures > 0) stats.activeTextures -= 1;
        return origDeleteTexture.apply(this, arguments);
      };
    }
  }

  try { patchWebGLPrototype(window.WebGLRenderingContext && window.WebGLRenderingContext.prototype); } catch (e) {}
  try { patchWebGLPrototype(window.WebGL2RenderingContext && window.WebGL2RenderingContext.prototype); } catch (e) {}

  function onAnimationTick(timestamp) {
    stats.frameTimestamps.push(timestamp);
    while (stats.frameTimestamps.length > 60) stats.frameTimestamps.shift();
    if (stats.frameDrawCalls > 0) {
      stats.lastFrameDrawCalls = stats.frameDrawCalls;
      stats.lastFrameTriangles = stats.frameTriangles;
      stats.frameDrawCalls = 0;
      stats.frameTriangles = 0;
    }
    window.requestAnimationFrame(onAnimationTick);
  }
  window.requestAnimationFrame(onAnimationTick);

  function computeMeasuredFps() {
    if (stats.frameTimestamps.length < 2) return 0;
    const spanMs = stats.frameTimestamps[stats.frameTimestamps.length - 1] - stats.frameTimestamps[0];
    if (spanMs <= 0) return 0;
    return Number((((stats.frameTimestamps.length - 1) * 1000) / spanMs).toFixed(1));
  }

  function readFtProfilerSnapshot() {
    try {
      if (window.__ftProfiler && typeof window.__ftProfiler.getSnapshot === 'function') {
        const snap = window.__ftProfiler.getSnapshot();
        if (snap && typeof snap === 'object') {
          const gpuMem = snap.gpuMemory && typeof snap.gpuMemory === 'object' ? snap.gpuMemory : null;
          const mem = snap.memory && typeof snap.memory === 'object' ? snap.memory : null;
          const rendererMem =
            snap.renderer && snap.renderer.info && snap.renderer.info.memory
              ? snap.renderer.info.memory
              : null;
          const geometries =
            gpuMem && typeof gpuMem.geometries === 'number'
              ? gpuMem.geometries
              : mem && typeof mem.geometries === 'number'
                ? mem.geometries
                : rendererMem && typeof rendererMem.geometries === 'number'
                  ? rendererMem.geometries
                  : undefined;
          const textures =
            gpuMem && typeof gpuMem.textures === 'number'
              ? gpuMem.textures
              : mem && typeof mem.textures === 'number'
                ? mem.textures
                : rendererMem && typeof rendererMem.textures === 'number'
                  ? rendererMem.textures
                  : undefined;
          return {
            adapterSource: 'ft-profiler',
            fps: typeof snap.fps === 'number' ? snap.fps : 0,
            drawCalls: typeof snap.drawCalls === 'number' ? snap.drawCalls : 0,
            triangles: typeof snap.triangles === 'number' ? snap.triangles : 0,
            geometries: geometries,
            textures: textures,
            assetMode: snap.assetMode || (snap.backend ? ('profiler:' + snap.backend) : 'profiler'),
            errorCount: typeof snap.errorCount === 'number' ? snap.errorCount : 0,
            profiler: {
              schemaVersion: snap.schemaVersion || '1.0.0',
              backend: snap.backend || 'unknown',
              qualityPreset: snap.qualityPreset || 'unknown',
              drsScale: snap.drsScale !== undefined ? snap.drsScale : (snap.resolutionScale !== undefined ? snap.resolutionScale : 1),
              frameTimeMs: snap.frameTimeMs !== undefined ? snap.frameTimeMs : 0,
              memory: mem,
              gpuMemory: gpuMem,
              soakDelta: snap.soakDelta || null,
              viewport: snap.viewport || null,
              streaming: snap.streaming || null,
              ai: snap.ai || null,
              domains: snap.domains || null,
              passTextureUnits: snap.passTextureUnits || null,
              postProcess: snap.postProcess || null,
              sdfText: snap.sdfText || null,
              contextLostCount: typeof snap.contextLostCount === 'number' ? snap.contextLostCount : 0,
              contextRestoredCount: typeof snap.contextRestoredCount === 'number' ? snap.contextRestoredCount : 0,
            },
          };
        }
      }
    } catch (e) {}
    return null;
  }

  function readLegacyDebugMetrics() {
    try {
      if (window.__feituTeamDebug && typeof window.__feituTeamDebug.getStateSnapshot === 'function') {
        const snap = window.__feituTeamDebug.getStateSnapshot();
        return {
          adapterSource: 'legacy:__feituTeamDebug',
          fps: snap.fps || 0,
          drawCalls: snap.drawCalls || 0,
          triangles: snap.triangles || 0,
          assetMode: snap.assetMode || (snap.proceduralFallback ? 'procedural-fallback' : 'runtime'),
          geometries: snap.geometries,
          textures: snap.textures,
        };
      }
      if (window.__FEITU_DEBUG__) {
        const dbg = window.__FEITU_DEBUG__;
        const snap = typeof dbg.getStateSnapshot === 'function' ? dbg.getStateSnapshot() : dbg;
        return {
          adapterSource: 'legacy:__FEITU_DEBUG__',
          fps: snap.fps || 0,
          drawCalls: snap.drawCalls || 0,
          triangles: snap.triangles || 0,
          assetMode: snap.assetMode || 'runtime',
        };
      }
      if (window.__FEITU_RPG_DEBUG__ && typeof window.__FEITU_RPG_DEBUG__.getStateSnapshot === 'function') {
        const snap = window.__FEITU_RPG_DEBUG__.getStateSnapshot();
        return {
          adapterSource: 'legacy:__FEITU_RPG_DEBUG__',
          fps: snap.fps || 0,
          drawCalls: snap.drawCalls || 0,
          triangles: snap.triangles || 0,
          assetMode: snap.assetMode || 'procedural-or-runtime',
        };
      }
      if (window.__omGame) {
        const om = window.__omGame;
        const snap = typeof om.getSummarySnapshot === 'function' ? om.getSummarySnapshot() : {};
        return {
          adapterSource: 'legacy:__omGame',
          fps: snap.fps || 0,
          drawCalls: snap.drawCalls || 0,
          triangles: snap.triangles || 0,
          assetMode: snap.assetMode || 'runtime',
        };
      }
    } catch (e) {}
    return null;
  }

  if (!window.__FT_QA_PROBE__) {
    window.__FT_QA_PROBE__ = {
      protocolVersion: '${QA_PROBE_PROTOCOL_VERSION}',
      getMetrics: function () {
        const ftProfiler = readFtProfilerSnapshot();
        const legacy = ftProfiler ? null : readLegacyDebugMetrics();
        const primary = ftProfiler || legacy;
        const fps = (primary && primary.fps > 0) ? primary.fps : computeMeasuredFps();
        const drawCalls = (primary && primary.drawCalls > 0) ? primary.drawCalls : stats.lastFrameDrawCalls;
        const triangles = (primary && primary.triangles > 0) ? primary.triangles : stats.lastFrameTriangles;
        const geometries = (primary && typeof primary.geometries === 'number') ? primary.geometries : stats.activeBuffers;
        const textures = (primary && typeof primary.textures === 'number') ? primary.textures : stats.activeTextures;
        const mergedErrors = Math.max(stats.errorCount, (primary && typeof primary.errorCount === 'number') ? primary.errorCount : 0);
        return {
          protocolVersion: '${QA_PROBE_PROTOCOL_VERSION}',
          fps: fps,
          drawCalls: drawCalls,
          triangles: triangles,
          renderer: {
            info: {
              memory: {
                geometries: geometries,
                textures: textures,
              },
            },
          },
          assetMode: (primary && primary.assetMode) ? primary.assetMode : 'webgl-observed',
          errorCount: mergedErrors,
          adapterSource: ftProfiler
            ? 'ft-profiler'
            : ((legacy && legacy.adapterSource) ? (legacy.adapterSource + '+webgl-hook') : 'webgl-hook'),
          profiler: ftProfiler ? ftProfiler.profiler : null,
          blurGuardInstalled: stats.blurListenerCount > 0 || stats.visibilityListenerCount > 0,
          blurListenerCount: stats.blurListenerCount,
          visibilityListenerCount: stats.visibilityListenerCount,
          timestampMs: Date.now(),
        };
      },
    };
  }
})();`;
}
