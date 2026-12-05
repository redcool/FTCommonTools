// QaProbeProtocol.js — 统一只读 QA 探针协议（window.__FT_QA_PROBE__）、CDP 零侵入注入脚本与显存单调增长分析器。
// 纯计算与协议定义独立成文件，零渲染引擎强耦合，可在 Node 与浏览器两侧复用。

export const QA_PROBE_PROTOCOL_VERSION = '1.0.0';

/**
 * 校验并归一化一条 QA 探针指标快照，确保跨 5 个游戏项目字段结构完全一致。
 * @param {Record<string, unknown>} rawMetrics - 原始采集数据。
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
  const memoryInfo =
    rendererInfo.memory && typeof rendererInfo.memory === 'object'
      ? rendererInfo.memory
      : source.memory && typeof source.memory === 'object'
        ? source.memory
        : {};

  const toNonNegativeNumber = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  };

  const geometries = Math.round(toNonNegativeNumber(memoryInfo.geometries));
  const textures = Math.round(toNonNegativeNumber(memoryInfo.textures));

  return {
    protocolVersion: QA_PROBE_PROTOCOL_VERSION,
    fps: Number(toNonNegativeNumber(source.fps).toFixed(1)),
    drawCalls: Math.round(toNonNegativeNumber(source.drawCalls)),
    triangles: Math.round(toNonNegativeNumber(source.triangles)),
    renderer: {
      info: {
        memory: {
          geometries,
          textures,
        },
      },
    },
    assetMode: String(source.assetMode || 'unknown'),
    errorCount: Math.round(toNonNegativeNumber(source.errorCount)),
    adapterSource: String(source.adapterSource || 'unknown'),
    activeKeysAfterBlur:
      typeof source.activeKeysAfterBlur === 'number' ? source.activeKeysAfterBlur : null,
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

  const geometryValues = list.map((sample) => Number(sample.geometries) || 0);
  const textureValues = list.map((sample) => Number(sample.textures) || 0);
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
        const legacy = readLegacyDebugMetrics();
        const fps = (legacy && legacy.fps > 0) ? legacy.fps : computeMeasuredFps();
        const drawCalls = (legacy && legacy.drawCalls > 0) ? legacy.drawCalls : stats.lastFrameDrawCalls;
        const triangles = (legacy && legacy.triangles > 0) ? legacy.triangles : stats.lastFrameTriangles;
        const geometries = (legacy && typeof legacy.geometries === 'number') ? legacy.geometries : stats.activeBuffers;
        const textures = (legacy && typeof legacy.textures === 'number') ? legacy.textures : stats.activeTextures;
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
          assetMode: (legacy && legacy.assetMode) ? legacy.assetMode : 'webgl-observed',
          errorCount: stats.errorCount,
          adapterSource: (legacy && legacy.adapterSource) ? (legacy.adapterSource + '+webgl-hook') : 'webgl-hook',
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
