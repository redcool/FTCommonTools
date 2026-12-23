// WebGpuHiZPyramid.js — 通用原生 WebGPU 保守 2×2 Max-Depth 多级 Hi-Z 金字塔构造器（FTCommonTools/gpu-hiz v0.2.1.0 · <=230L）。
// 零 Three.js/DOM 依赖，可直接供 VirtualMesh、GPU-Driven Meshlet、阴影遮挡、SSR 等任意 WebGPU 渲染器复用：
//   - Pass A (WGSL_HIZ_DEPTH_TO_R32_COMPUTE): 将全分辨率硬件 depth24plus 深度图保守下采样至 2 的幂 r32float Mip 0；
//   - Pass B (WGSL_HIZ_DOWNSAMPLE_COMPUTE): 逐级执行 2×2 保守 max-depth 下采样直至 1×1（常规深度 [0=近,1=远]，绝不误剔）；
//   - Pass C (WGSL_HIZ_CLEAR_COMPUTE): 重置 Hi-Z 至 1.0 远平面（首帧或传送切场景零误剔）。

/** 将硬件 texture_depth_2d 保守最大深度下采样拷贝至 r32float Hi-Z Mip 0。 */
export const WGSL_HIZ_DEPTH_TO_R32_COMPUTE = /* wgsl */ `
struct HiZCopyParams { srcSize : vec2<u32>, dstSize : vec2<u32>, flags : vec4<u32>, }; // flags.x=reverseZ, flags.y=hasSwDepth

@group(0) @binding(0) var<uniform> params : HiZCopyParams;
@group(0) @binding(1) var srcDepth : texture_depth_2d;
@group(0) @binding(2) var dstHiZ : texture_storage_2d<r32float, write>;
@group(0) @binding(3) var<storage, read> swDepthBuf : array<u32>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= params.dstSize.x || gid.y >= params.dstSize.y) { return; }
  let fx0 = (gid.x * params.srcSize.x) / max(params.dstSize.x, 1u);
  let fy0 = (gid.y * params.srcSize.y) / max(params.dstSize.y, 1u);
  let fx1 = min(((gid.x + 1u) * params.srcSize.x + params.dstSize.x - 1u) / max(params.dstSize.x, 1u), params.srcSize.x);
  let fy1 = min(((gid.y + 1u) * params.srcSize.y + params.dstSize.y - 1u) / max(params.dstSize.y, 1u), params.srcSize.y);
  let maxC = params.srcSize - vec2<u32>(1u, 1u);
  let rev = params.flags.x != 0u; let hasSw = params.flags.y != 0u;
  var dAcc : f32 = select(0.0, 1.0, rev);
  let yEnd = max(fy0 + 1u, fy1); let xEnd = max(fx0 + 1u, fx1);
  for (var y : u32 = fy0; y < yEnd; y = y + 1u) {
    for (var x : u32 = fx0; x < xEnd; x = x + 1u) {
      let c = min(vec2<u32>(x, y), maxC);
      let hwS = textureLoad(srcDepth, vec2<i32>(c), 0);
      let swIdx = c.y * params.srcSize.x + c.x;
      let swS = select(0.0, bitcast<f32>(swDepthBuf[swIdx]), hasSw && swIdx < arrayLength(&swDepthBuf));
      let s = select(hwS, max(hwS, swS), rev && hasSw);
      dAcc = select(max(dAcc, s), min(dAcc, s), rev);
    }
  }
  textureStore(dstHiZ, vec2<i32>(gid.xy), vec4<f32>(dAcc, 0.0, 0.0, 1.0));
}
`;

/** 标准 WGSL Compute：从上一级 r32float Hi-Z Mip 执行 2×2 保守 max-depth 下采样。 */
export const WGSL_HIZ_DOWNSAMPLE_COMPUTE = /* wgsl */ `
struct HiZParams { srcSize : vec2<u32>, dstSize : vec2<u32>, flags : vec4<u32>, };

@group(0) @binding(0) var<uniform> params : HiZParams;
@group(0) @binding(1) var srcDepthTex : texture_2d<f32>;
@group(0) @binding(2) var dstHiZTex : texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= params.dstSize.x || gid.y >= params.dstSize.y) { return; }
  let baseCoord = gid.xy * 2u; let maxCoord = params.srcSize - vec2<u32>(1u, 1u);
  let d00 = textureLoad(srcDepthTex, vec2<i32>(min(baseCoord + vec2<u32>(0u, 0u), maxCoord)), 0).r;
  let d10 = textureLoad(srcDepthTex, vec2<i32>(min(baseCoord + vec2<u32>(1u, 0u), maxCoord)), 0).r;
  let d01 = textureLoad(srcDepthTex, vec2<i32>(min(baseCoord + vec2<u32>(0u, 1u), maxCoord)), 0).r;
  let d11 = textureLoad(srcDepthTex, vec2<i32>(min(baseCoord + vec2<u32>(1u, 1u), maxCoord)), 0).r;
  let conservative = select(max(max(d00, d10), max(d01, d11)), min(min(d00, d10), min(d01, d11)), params.flags.x != 0u);
  textureStore(dstHiZTex, vec2<i32>(gid.xy), vec4<f32>(conservative, 0.0, 0.0, 1.0));
}
`;

/** 将整条 Hi-Z Mip 链重置为 1.0（无遮挡远平面，首帧/相机传送瞬间防误剔）。 */
export const WGSL_HIZ_CLEAR_COMPUTE = /* wgsl */ `
struct HiZClearParams { dstSize : vec2<u32>, reverseZ : u32, _pad : u32, };

@group(0) @binding(0) var<uniform> params : HiZClearParams;
@group(0) @binding(1) var dstHiZ : texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= params.dstSize.x || gid.y >= params.dstSize.y) { return; }
  textureStore(dstHiZ, vec2<i32>(gid.xy), vec4<f32>(select(1.0, 0.0, params.reverseZ != 0u), 0.0, 0.0, 1.0));
}
`;

function prevPow2(v, maxDim = 512) {
  let p = 1;
  while (p * 2 <= v && p * 2 <= maxDim) p *= 2;
  return Math.max(16, p);
}

/**
 * 创建原生 WebGPU 多级 r32float 保守 Hi-Z 金字塔（支持任意渲染器直接注入调用，dispose 零显存泄漏）。
 */
export function createWebGpuHiZPyramid({ device, maxBaseWidth = 512, maxBaseHeight = 256, reverseZ = false } = {}) {
  if (!device) throw new Error('createWebGpuHiZPyramid requires a WebGPU GPUDevice');
  const revFlag = reverseZ ? 1 : 0;

  const copyPipeline = device.createComputePipeline({
    layout: 'auto',
    compute: { module: device.createShaderModule({ code: WGSL_HIZ_DEPTH_TO_R32_COMPUTE }), entryPoint: 'main' },
  });
  const downPipeline = device.createComputePipeline({
    layout: 'auto',
    compute: { module: device.createShaderModule({ code: WGSL_HIZ_DOWNSAMPLE_COMPUTE }), entryPoint: 'main' },
  });
  const clearPipeline = device.createComputePipeline({
    layout: 'auto',
    compute: { module: device.createShaderModule({ code: WGSL_HIZ_CLEAR_COMPUTE }), entryPoint: 'main' },
  });

  let hiZTex = null;
  let fullView = null;
  let baseW = 0, baseH = 0, mipCount = 0;
  let mipViews = [];
  let mipDims = [];
  let mipParamBufs = [];
  let clearBindGroups = [];
  let downBindGroups = [];
  let copyParamBuf = null, copyParamBufSw = null, dummySwBuf = null;
  let lastDepthView = null, lastSwBuf = null, cachedCopyBg = null, cachedCopyBgSw = null;
  let hasValidDepth = false, disposed = false;

  function destroyMipResources() {
    hiZTex?.destroy?.(); hiZTex = null; fullView = null;
    for (const b of mipParamBufs) b?.destroy?.();
    copyParamBuf?.destroy?.(); copyParamBufSw?.destroy?.(); dummySwBuf?.destroy?.();
    mipViews = []; mipDims = []; mipParamBufs = []; clearBindGroups = []; downBindGroups = [];
    copyParamBuf = null; copyParamBufSw = null; dummySwBuf = null;
    lastDepthView = null; lastSwBuf = null; cachedCopyBg = null; cachedCopyBgSw = null;
    baseW = 0; baseH = 0; mipCount = 0; hasValidDepth = false;
  }

  function ensureSize(srcW, srcH) {
    const bw = prevPow2(Math.max(16, Math.trunc(srcW)), maxBaseWidth);
    const bh = prevPow2(Math.max(16, Math.trunc(srcH)), maxBaseHeight);
    if (bw === baseW && bh === baseH && hiZTex) return false;

    destroyMipResources();
    baseW = bw; baseH = bh;
    mipDims = [];
    let w = bw, h = bh;
    while (true) {
      mipDims.push([w, h]);
      if (w === 1 && h === 1) break;
      w = Math.max(1, w >> 1); h = Math.max(1, h >> 1);
    }
    mipCount = mipDims.length;

    hiZTex = device.createTexture({
      size: [bw, bh, 1],
      mipLevelCount: mipCount,
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    fullView = hiZTex.createView({ baseMipLevel: 0, mipLevelCount: mipCount });
    copyParamBuf = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    copyParamBufSw = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    dummySwBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });

    for (let m = 0; m < mipCount; m += 1) {
      const view = hiZTex.createView({ baseMipLevel: m, mipLevelCount: 1 });
      mipViews.push(view);
      const pb = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const prev = m > 0 ? mipDims[m - 1] : mipDims[0];
      const cur = mipDims[m];
      device.queue.writeBuffer(pb, 0, new Uint32Array([prev[0], prev[1], cur[0], cur[1], revFlag, 0, 0, 0]));
      mipParamBufs.push(pb);

      const clrBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(clrBuf, 0, new Uint32Array([cur[0], cur[1], revFlag, 0]));
      mipParamBufs.push(clrBuf);
      clearBindGroups.push(device.createBindGroup({
        layout: clearPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: clrBuf } }, { binding: 1, resource: view }],
      }));
      if (m > 0) {
        downBindGroups.push(device.createBindGroup({
          layout: downPipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: pb } },
            { binding: 1, resource: mipViews[m - 1] },
            { binding: 2, resource: view },
          ],
        }));
      }
    }
    return true;
  }

  function clearToFar(encoder) {
    if (disposed || !hiZTex) return;
    const pass = encoder.beginComputePass();
    pass.setPipeline(clearPipeline);
    for (let m = 0; m < mipCount; m += 1) {
      const [w, h] = mipDims[m];
      pass.setBindGroup(0, clearBindGroups[m]);
      pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1);
    }
    pass.end();
    hasValidDepth = false;
  }
  function buildFromDepth(encoder, depthTextureView, srcW, srcH, swDepthBuf = null) {
    if (disposed || !depthTextureView) return;
    ensureSize(srcW, srcH);
    const hasSw = Boolean(swDepthBuf && revFlag);
    const pBuf = hasSw ? copyParamBufSw : copyParamBuf;
    device.queue.writeBuffer(pBuf, 0, new Uint32Array([srcW, srcH, baseW, baseH, revFlag, hasSw ? 1 : 0, 0, 0]));
    let bg;
    if (hasSw) {
      if (lastDepthView !== depthTextureView || lastSwBuf !== swDepthBuf || !cachedCopyBgSw) {
        lastDepthView = depthTextureView; lastSwBuf = swDepthBuf;
        cachedCopyBgSw = device.createBindGroup({
          layout: copyPipeline.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer: pBuf } }, { binding: 1, resource: depthTextureView }, { binding: 2, resource: mipViews[0] }, { binding: 3, resource: { buffer: swDepthBuf } }],
        });
      }
      bg = cachedCopyBgSw;
    } else {
      if (lastDepthView !== depthTextureView || !cachedCopyBg) {
        lastDepthView = depthTextureView;
        cachedCopyBg = device.createBindGroup({
          layout: copyPipeline.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer: pBuf } }, { binding: 1, resource: depthTextureView }, { binding: 2, resource: mipViews[0] }, { binding: 3, resource: { buffer: dummySwBuf } }],
        });
      }
      bg = cachedCopyBg;
    }
    const copyPass = encoder.beginComputePass();
    copyPass.setPipeline(copyPipeline); copyPass.setBindGroup(0, bg);
    copyPass.dispatchWorkgroups(Math.ceil(baseW / 8), Math.ceil(baseH / 8), 1); copyPass.end();
    for (let m = 1; m < mipCount; m += 1) {
      const [w, h] = mipDims[m];
      const mPass = encoder.beginComputePass();
      mPass.setPipeline(downPipeline);
      mPass.setBindGroup(0, downBindGroups[m - 1]);
      mPass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1);
      mPass.end();
    }
    hasValidDepth = true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    destroyMipResources();
  }

  return {
    ensureSize,
    clearToFar,
    buildFromDepth,
    getTextureView: () => fullView,
    getDims: () => ({ width: baseW, height: baseH, mipCount, hasValidDepth }),
    dispose,
    get isDisposed() { return disposed; },
  };
}
