// RenderTargetGenerationPool.js — 带单调版本号(generation)的 VirtualMesh 渲染靶资源池（FTCommonTools v0.3.1.0 · <=95L）。
// 职责：唯一拥有 VisBuffer / Depth32Float 的生命周期与分辨率状态；任何分辨率或 TSR 缩放变化都会递增 rtGeneration / outGeneration，
// 下游所有 Pass 只需比对 generation 即可自动重建 BindGroup，彻底根治 1080p↔4K 切换漏绑导致的整屏闪烁！

export function createRenderTargetGenerationPool({ device }) {
  let rtW = 0, rtH = 0, outW = 0, outH = 0;
  let rtGeneration = 0, outGeneration = 0;
  let visTex = null, visView = null, depthTex = null, depthView = null;
  let disposed = false;

  /**
   * 确保渲染靶与输出分辨率对齐；返回 `{ rtChanged, outChanged, rtGeneration, outGeneration }` 供各 Pass 精确响应。
   */
  function ensureSize(rw, rh, ow = rw, oh = rh) {
    if (disposed) return { rtChanged: false, outChanged: false, rtGeneration, outGeneration };
    const nrw = Math.max(1, Math.trunc(rw)), nrh = Math.max(1, Math.trunc(rh));
    const now = Math.max(1, Math.trunc(ow)), noh = Math.max(1, Math.trunc(oh));
    const outChanged = now !== outW || noh !== outH;
    const rtChanged = nrw !== rtW || nrh !== rtH || !visTex;

    if (outChanged) {
      outW = now; outH = noh;
      outGeneration += 1;
    }
    if (rtChanged) {
      visTex?.destroy(); depthTex?.destroy();
      rtW = nrw; rtH = nrh;
      const texUsage = (globalThis.GPUTextureUsage?.RENDER_ATTACHMENT ?? 0x10) | (globalThis.GPUTextureUsage?.TEXTURE_BINDING ?? 0x04);
      visTex = device.createTexture({ size: [nrw, nrh], format: 'r32uint', usage: texUsage });
      visView = visTex.createView();
      depthTex = device.createTexture({ size: [nrw, nrh], format: 'depth32float', usage: texUsage });
      depthView = depthTex.createView();
      rtGeneration += 1;
    }
    return { rtChanged, outChanged, rtGeneration, outGeneration };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    visTex?.destroy(); depthTex?.destroy();
    visTex = null; visView = null; depthTex = null; depthView = null;
  }

  return {
    ensureSize,
    dispose,
    get rtWidth() { return rtW; },
    get rtHeight() { return rtH; },
    get outWidth() { return outW; },
    get outHeight() { return outH; },
    get rtGeneration() { return rtGeneration; },
    get outGeneration() { return outGeneration; },
    get visView() { return visView; },
    get depthView() { return depthView; },
  };
}
