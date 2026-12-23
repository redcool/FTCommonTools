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
  let hdr = textureSampleLevel(hdrTex, linSamp, in.uv, 0.0);
  let gammaRgb = pow(acesToneMap(max(hdr.rgb, vec3<f32>(0.0))), vec3<f32>(1.0 / 2.2));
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

  let w = 0, h = 0;
  let hdrTex = null, hdrView = null, gammaTex = null, gammaView = null;
  let hdrToGammaBg = null, blitBg = null;
  let disposed = false;

  function ensureSize(nw, nh) {
    const tw = Math.max(1, Math.trunc(nw)), th = Math.max(1, Math.trunc(nh));
    if (tw === w && th === h && hdrTex) return false;
    hdrTex?.destroy(); gammaTex?.destroy();
    w = tw; h = th;
    hdrTex = device.createTexture({
      size: [w, h], format: hdrFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    hdrView = hdrTex.createView();
    gammaTex = device.createTexture({
      size: [w, h], format: gammaFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    gammaView = gammaTex.createView();
    hdrToGammaBg = device.createBindGroup({
      layout: hdrToGammaPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: hdrView }, { binding: 1, resource: linSampler }],
    });
    blitBg = device.createBindGroup({
      layout: blitPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: gammaView }, { binding: 1, resource: linSampler }],
    });
    return true;
  }

  function encodeHdrToGamma(encoder, onGammaOverlay = null, timestampWrites = undefined) {
    if (disposed || !gammaView) return;
    const pass = encoder.beginRenderPass({
      ...(timestampWrites ? { timestampWrites } : {}),
      colorAttachments: [{ view: gammaView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
    });
    pass.setPipeline(hdrToGammaPipe);
    pass.setBindGroup(0, hdrToGammaBg);
    pass.draw(3, 1, 0, 0);
    pass.end();
    // 预留 Gamma 颜色空间 UI / 部分特效叠加槽位（严格在 Gamma 空间绘制后再 Blit 至 Backbuffer！）
    if (typeof onGammaOverlay === 'function') onGammaOverlay(encoder, gammaView, w, h);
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
