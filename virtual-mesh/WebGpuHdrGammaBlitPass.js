// WebGpuHdrGammaBlitPass.js — 现代 3A 离屏三段式渲染靶与 Gamma/UI 后效链路（FTCommonTools v0.2.7.0 · <=165L）。
// 链路：Linear HDR (rgba16float) -> ToneMap+Gamma Encode -> Gamma/UI Target (rgba8unorm, 供 UI/特效在 Gamma 空间叠加) -> Device Backbuffer Blit！
// 核心价值：
//   1. 彻底解耦主渲染管线与设备交换链格式，支持未来 Bloom/TAA/UI/特效无缝插槽；
//   2. 配合 VSync OFF 模式，允许完整 GPU 管线在离屏全速跑满 RTX 5090 真实算力，rAF 仅轻量 Blit 最新 Gamma 帧上屏，彻底突破 Windows DWM 60/109Hz 限制！

export const WGSL_HDR_TO_GAMMA_PASS = /* wgsl */ `
@group(0) @binding(0) var hdrTex : texture_2d<f32>;
@group(0) @binding(1) var linSamp : sampler;
struct VsOut { @builtin(position) pos : vec4<f32>, @location(0) uv : vec2<f32>, };
@vertex
fn vsMain(@builtin(vertex_index) vid : u32) -> VsOut {
  var o : VsOut;
  let x = f32((vid & 1u) << 2u) - 1.0;
  let y = f32((vid & 2u) << 1u) - 1.0;
  o.pos = vec4<f32>(x, y, 0.0, 1.0);
  o.uv = vec2<f32>(x * 0.5 + 0.5, 0.5 - y * 0.5);
  return o;
}
fn acesToneMap(x : vec3<f32>) -> vec3<f32> {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), vec3<f32>(0.0), vec3<f32>(1.0));
}
@fragment
fn fsMain(in : VsOut) -> @location(0) vec4<f32> {
  let c = max(textureSampleLevel(hdrTex, linSamp, in.uv, 0.0).rgb, vec3<f32>(0.0));
  let dim = vec2<f32>(textureDimensions(hdrTex));
  let px = 1.0 / max(dim, vec2<f32>(1.0));
  let n = max(textureSampleLevel(hdrTex, linSamp, in.uv + vec2<f32>(0.0, -px.y), 0.0).rgb, vec3<f32>(0.0));
  let s = max(textureSampleLevel(hdrTex, linSamp, in.uv + vec2<f32>(0.0, px.y), 0.0).rgb, vec3<f32>(0.0));
  let w = max(textureSampleLevel(hdrTex, linSamp, in.uv + vec2<f32>(-px.x, 0.0), 0.0).rgb, vec3<f32>(0.0));
  let e = max(textureSampleLevel(hdrTex, linSamp, in.uv + vec2<f32>(px.x, 0.0), 0.0).rgb, vec3<f32>(0.0));
  let hi = c - (n + s + w + e) * 0.25;
  let sharp = max(c + hi * 0.22, vec3<f32>(0.0));
  let gammaRgb = pow(acesToneMap(sharp), vec3<f32>(1.0 / 2.2));
  return vec4<f32>(gammaRgb, 1.0);
}
`;

export const WGSL_GAMMA_TO_BACKBUFFER_BLIT = /* wgsl */ `
@group(0) @binding(0) var gammaTex : texture_2d<f32>;
@group(0) @binding(1) var linSamp : sampler;
struct VsOut { @builtin(position) pos : vec4<f32>, @location(0) uv : vec2<f32>, };
@vertex
fn vsMain(@builtin(vertex_index) vid : u32) -> VsOut {
  var o : VsOut;
  let x = f32((vid & 1u) << 2u) - 1.0;
  let y = f32((vid & 2u) << 1u) - 1.0;
  o.pos = vec4<f32>(x, y, 0.0, 1.0);
  o.uv = vec2<f32>(x * 0.5 + 0.5, 0.5 - y * 0.5);
  return o;
}
@fragment
fn fsMain(in : VsOut) -> @location(0) vec4<f32> {
  return textureSampleLevel(gammaTex, linSamp, in.uv, 0.0);
}
`;

/** 创建离屏 Linear HDR (rgba16float) → Gamma/UI (rgba8unorm) → Backbuffer 三段式 Blit 管理器。 */
export function createWebGpuHdrGammaBlitPass(device, backbufferFormat) {
  const hdrFormat = 'rgba16float';
  const gammaFormat = 'rgba8unorm';
  const linSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });

  const hdrToGammaMod = device.createShaderModule({ code: WGSL_HDR_TO_GAMMA_PASS });
  const hdrToGammaPipe = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: hdrToGammaMod, entryPoint: 'vsMain' },
    fragment: { module: hdrToGammaMod, entryPoint: 'fsMain', targets: [{ format: gammaFormat }] },
    primitive: { topology: 'triangle-list' },
  });

  const blitMod = device.createShaderModule({ code: WGSL_GAMMA_TO_BACKBUFFER_BLIT });
  const blitPipe = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: blitMod, entryPoint: 'vsMain' },
    fragment: { module: blitMod, entryPoint: 'fsMain', targets: [{ format: backbufferFormat }] },
    primitive: { topology: 'triangle-list' },
  });

  let rw = 0, rh = 0, ow = 0, oh = 0;
  let hdrTex = null, hdrView = null, gammaTex = null, gammaView = null;
  let hdrToGammaBg = null, blitBg = null, boundSrcHdrView = null;
  let disposed = false;

  function ensureSize(renderW, renderH, outW = renderW, outH = renderH) {
    const trw = Math.max(1, Math.trunc(renderW)), trh = Math.max(1, Math.trunc(renderH));
    const tow = Math.max(1, Math.trunc(outW)), toh = Math.max(1, Math.trunc(outH));
    let changed = false;
    if (trw !== rw || trh !== rh || !hdrTex) {
      hdrTex?.destroy(); rw = trw; rh = trh; changed = true;
      hdrTex = device.createTexture({
        size: [rw, rh], format: hdrFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
      });
      hdrView = hdrTex.createView(); boundSrcHdrView = null;
    }
    if (tow !== ow || toh !== oh || !gammaTex) {
      gammaTex?.destroy(); ow = tow; oh = toh; changed = true;
      gammaTex = device.createTexture({
        size: [ow, oh], format: gammaFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      gammaView = gammaTex.createView();
      blitBg = device.createBindGroup({
        layout: blitPipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: gammaView }, { binding: 1, resource: linSampler }],
      });
    }
    return changed;
  }

  function encodeHdrToGamma(encoder, onGammaOverlay = null, timestampWrites = undefined, srcHdrView = null) {
    if (disposed || !gammaView) return;
    const useView = srcHdrView || hdrView;
    if (!useView) return;
    if (boundSrcHdrView !== useView) {
      boundSrcHdrView = useView;
      hdrToGammaBg = device.createBindGroup({
        layout: hdrToGammaPipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: useView }, { binding: 1, resource: linSampler }],
      });
    }
    const pass = encoder.beginRenderPass({
      ...(timestampWrites ? { timestampWrites } : {}),
      colorAttachments: [{ view: gammaView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
    });
    pass.setPipeline(hdrToGammaPipe);
    pass.setBindGroup(0, hdrToGammaBg);
    pass.draw(3, 1, 0, 0);
    pass.end();
    if (typeof onGammaOverlay === 'function') onGammaOverlay(encoder, gammaView, ow, oh);
  }

  function encodeBlitToBackbuffer(encoder, backbufferView) {
    if (disposed || !blitBg || !backbufferView) return;
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: backbufferView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
    });
    pass.setPipeline(blitPipe);
    pass.setBindGroup(0, blitBg);
    pass.draw(3, 1, 0, 0);
    pass.end();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    hdrTex?.destroy(); gammaTex?.destroy();
    hdrTex = null; gammaTex = null; hdrView = null; gammaView = null;
  }

  return {
    hdrFormat, gammaFormat,
    ensureSize,
    getHdrView: () => hdrView,
    getHdrTexture: () => hdrTex,
    getGammaView: () => gammaView,
    encodeHdrToGamma,
    encodeBlitToBackbuffer,
    dispose,
  };
}
