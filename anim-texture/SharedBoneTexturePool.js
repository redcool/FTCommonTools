// SharedBoneTexturePool.js — 真硬件 Float16 纹理能力探测、大跨度骨架 float32 自动决策与引用计数共享 BoneTexture 池（FTCommonTools v0.1.2.0 · <= 240L）。
// 工程铁律（SPEC-ENG-ROBUSTNESS-001 R1/R4/R7/R8）：
//   1. 彻底根治仅检查 THREE.HalfFloatType 枚举常量的假探测漏洞：无真实 WebGL/WebGPU 渲染器上下文时诚实返回 supported=false, verifiedHardware=false；
//   2. 71 骨机甲等大跨度骨架（boneCount >= 60 或 maxSpanMeters >= 4.0m）在 precision='auto' 下自动切 float32 防末端挂点量化微颤；
//   3. 同骨架/动作集多实例（如 14 村民、5+1 编队）通过 acquire/release 共享唯一 GPU BoneTexture，4 轮创建/销毁严格 +0/+0。

export const LARGE_RIG_BONE_THRESHOLD = 60;
export const LARGE_RIG_SPAN_METERS_THRESHOLD = 4.0;

/**
 * 真实硬件 HalfFloat 骨骼贴图能力探测（严禁仅检查 THREE.HalfFloatType 枚举存在就假报 true）。
 */
export function probeHalfFloatTextureSupport({
  renderer = null,
  gl = null,
  gpuDevice = null,
  capabilities = null,
} = {}) {
  // 1. WebGPU 原生路径：核心标准强制支持 rgba16float 非过滤纹理加载（textureLoad）
  if (gpuDevice && typeof gpuDevice === 'object') {
    const hasF16 = typeof gpuDevice.features?.has === 'function' ? gpuDevice.features.has('shader-f16') : false;
    return {
      supported: true,
      linearFilterable: true,
      shaderF16: Boolean(hasF16),
      backend: 'webgpu',
      verifiedHardware: true,
      reason: 'webgpu_rgba16float_core',
    };
  }

  // 2. WebGL2 / WebGL1 真上下文探测
  const caps = capabilities || renderer?.capabilities || null;
  const ctx = gl || (typeof renderer?.getContext === 'function' ? renderer.getContext() : null);
  const isWebGpuRenderer = Boolean(renderer && renderer.isWebGPURenderer === true);
  if (isWebGpuRenderer) {
    return {
      supported: true,
      linearFilterable: true,
      shaderF16: false,
      backend: 'webgpu',
      verifiedHardware: true,
      reason: 'webgpu_renderer_rgba16float_core',
    };
  }

  const isWebGl2ByCap = Boolean(caps && caps.isWebGL2 === true);
  const isWebGl2ByCtor = typeof WebGL2RenderingContext !== 'undefined' && ctx instanceof WebGL2RenderingContext;
  const isWebGl2ByDuck = Boolean(ctx && ctx.RGBA16F !== undefined && typeof ctx.texStorage2D === 'function');
  const isWebGl2 = isWebGl2ByCap || isWebGl2ByCtor || isWebGl2ByDuck;

  if (isWebGl2) {
    const hasLinearExt = Boolean(
      (typeof ctx?.getExtension === 'function' && ctx.getExtension('OES_texture_half_float_linear')) ||
      (typeof renderer?.extensions?.has === 'function' && renderer.extensions.has('OES_texture_half_float_linear'))
    );
    const hasColorBuf = Boolean(
      (typeof ctx?.getExtension === 'function' && ctx.getExtension('EXT_color_buffer_half_float')) ||
      (typeof renderer?.extensions?.has === 'function' && renderer.extensions.has('EXT_color_buffer_half_float'))
    );
    return {
      supported: true,
      linearFilterable: hasLinearExt,
      colorBufferHalfFloat: hasColorBuf,
      backend: 'webgl2',
      verifiedHardware: true,
      reason: 'webgl2_rgba16f_nearest_core',
    };
  }

  if (ctx && typeof ctx.getExtension === 'function') {
    const ext = ctx.getExtension('OES_texture_half_float');
    if (ext) {
      return {
        supported: true,
        linearFilterable: Boolean(ctx.getExtension('OES_texture_half_float_linear')),
        backend: 'webgl1',
        verifiedHardware: true,
        reason: 'webgl1_oes_texture_half_float',
      };
    }
    return {
      supported: false,
      linearFilterable: false,
      backend: 'webgl1',
      verifiedHardware: true,
      reason: 'webgl1_missing_oes_texture_half_float',
    };
  }

  if (caps && caps.isWebGL2 === false) {
    const hasExt = typeof renderer?.extensions?.has === 'function' && renderer.extensions.has('OES_texture_half_float');
    return {
      supported: Boolean(hasExt),
      linearFilterable: false,
      backend: 'webgl1',
      verifiedHardware: true,
      reason: hasExt ? 'webgl1_caps_oes_half_float' : 'webgl1_caps_no_half_float',
    };
  }

  // 无真实渲染器上下文：诚实报告未验证（绝不凭 THREE.HalfFloatType 伪造 true！）
  return {
    supported: false,
    linearFilterable: false,
    backend: 'none',
    verifiedHardware: false,
    reason: 'no_renderer_context_unverified',
  };
}

/**
 * 解析骨骼贴图目标精度：
 *   - 'auto': 大跨度骨架（boneCount >= 60 或 maxSpanMeters >= 4.0m，如 71 骨 6.8m 机甲）强制选 'float32' 消除末端微颤；
 *             普通人形（如 50 骨 <= 2m）在硬件支持时选 'float16'，否则诚实回退 'float32'。
 */
export function resolveBoneTexturePrecision({
  precision = 'auto',
  boneCount = 0,
  maxSpanMeters = 0,
  halfFloatProbe = null,
} = {}) {
  const mode = String(precision || 'auto').toLowerCase();
  const safeBones = Math.max(0, Math.trunc(Number(boneCount) || 0));
  const safeSpan = Math.max(0, Number(maxSpanMeters) || 0);

  if (mode === 'float32') {
    return { precision: 'float32', reason: 'explicit_float32', boneCount: safeBones, maxSpanMeters: safeSpan };
  }

  if (mode === 'auto') {
    if (safeBones >= LARGE_RIG_BONE_THRESHOLD || safeSpan >= LARGE_RIG_SPAN_METERS_THRESHOLD) {
      return {
        precision: 'float32',
        reason: 'large_rig_anti_jitter_float32',
        boneCount: safeBones,
        maxSpanMeters: safeSpan,
      };
    }
    if (halfFloatProbe && halfFloatProbe.supported === false) {
      return {
        precision: 'float32',
        reason: `half_float_unavailable_${halfFloatProbe.reason || 'fallback'}`,
        boneCount: safeBones,
        maxSpanMeters: safeSpan,
      };
    }
    return { precision: 'float16', reason: 'standard_humanoid_float16', boneCount: safeBones, maxSpanMeters: safeSpan };
  }

  // 显式请求 float16：仅当明确传入了失败的硬件探测时才安全降级到 float32
  if (halfFloatProbe && halfFloatProbe.supported === false) {
    return {
      precision: 'float32',
      reason: `explicit_float16_unsupported_${halfFloatProbe.reason || 'fallback'}`,
      boneCount: safeBones,
      maxSpanMeters: safeSpan,
    };
  }
  return { precision: 'float16', reason: 'explicit_float16', boneCount: safeBones, maxSpanMeters: safeSpan };
}

/**
 * 创建引用计数共享 BoneTexture 池（单一生命周期主权，4 轮创建/销毁严格 +0/+0）。
 */
export function createSharedBoneTexturePool() {
  const entries = new Map();
  let createdCount = 0;
  let reusedCount = 0;
  let disposedCount = 0;

  function acquire(poolKey, factoryFn) {
    const key = String(poolKey || '').trim();
    if (!key) throw new Error('[SharedBoneTexturePool] poolKey 不能为空');

    const existing = entries.get(key);
    if (existing) {
      existing.refCount += 1;
      reusedCount += 1;
      return { ...existing, reused: true };
    }

    if (typeof factoryFn !== 'function') {
      throw new Error(`[SharedBoneTexturePool] 首次获取 "${key}" 必须提供 factoryFn`);
    }
    const built = factoryFn(key);
    if (!built || !built.texture) {
      throw new Error(`[SharedBoneTexturePool] factoryFn("${key}") 必须返回包含 { texture } 的对象`);
    }

    const record = {
      poolKey: key,
      texture: built.texture,
      atlas: built.atlas || null,
      precision: built.precision || built.atlas?.precision || 'float32',
      hardwareProbe: built.hardwareProbe || null,
      refCount: 1,
    };
    entries.set(key, record);
    createdCount += 1;
    return { ...record, reused: false };
  }

  function release(poolKey) {
    const key = String(poolKey || '').trim();
    const record = entries.get(key);
    if (!record) return { released: false, disposed: false, refCount: 0 };

    record.refCount -= 1;
    if (record.refCount <= 0) {
      if (record.texture && typeof record.texture.dispose === 'function') {
        record.texture.dispose();
      }
      entries.delete(key);
      disposedCount += 1;
      return { released: true, disposed: true, refCount: 0 };
    }
    return { released: true, disposed: false, refCount: record.refCount };
  }

  function has(poolKey) {
    return entries.has(String(poolKey || '').trim());
  }

  function getStats() {
    let totalRefCount = 0;
    for (const rec of entries.values()) totalRefCount += rec.refCount;
    return {
      activeEntries: entries.size,
      totalRefCount,
      createdCount,
      reusedCount,
      disposedCount,
    };
  }

  function disposeAll() {
    let count = 0;
    for (const rec of entries.values()) {
      if (rec.texture && typeof rec.texture.dispose === 'function') {
        rec.texture.dispose();
      }
      count += 1;
      disposedCount += 1;
    }
    entries.clear();
    return count;
  }

  return {
    acquire,
    release,
    has,
    getStats,
    disposeAll,
  };
}
