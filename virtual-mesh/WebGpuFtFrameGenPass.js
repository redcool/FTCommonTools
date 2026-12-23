// WebGpuFtFrameGenPass.js — 纯 WebGPU 双向运动矢量 ×2 帧生成插帧子管线 FT-FrameGen（严格运行于 Linear 3D HDR 空间，Gamma/UI 独立后叠绝不重影，FTCommonTools v0.2.8.0 · <=175L）。
// 零外部驱动/DLL 依赖：利用 Reversed-Z 精确解析重投影矩阵在 Frame N-1 与 Frame N 之间合成 t=0.5 居中过渡帧，配合双向颜色一致性置信度消除遮挡揭露重影！

export const WGSL_FT_FRAMEGEN_COMPUTE = /* wgsl */ `
struct FgUniforms {
  currToPrev : mat4x4<f32>,
  dims : vec4<u32>,             // x=renderW, y=renderH, z=outW, w=outH
  params : vec4<f32>,           // x=t (0.5), y=maxMvFrac (0.12), z=pad, w=pad
};

@group(0) @binding(0) var<uniform> uFg : FgUniforms;
@group(0) @binding(1) var prevHdrTex : texture_2d<f32>;
@group(0) @binding(2) var currHdrTex : texture_2d<f32>;
@group(0) @binding(3) var hwDepthTex : texture_depth_2d;
@group(0) @binding(4) var<storage, read> swDepthBuf : array<u32>;
@group(0) @binding(5) var linSamp : sampler;
@group(0) @binding(6) var outInterpTex : texture_storage_2d<rgba16float, write>;

fn loadMergedDepth(p : vec2<i32>, rw : i32, rh : i32) -> f32 {
  let c = clamp(p, vec2<i32>(0), vec2<i32>(rw - 1, rh - 1));
  let hw = textureLoad(hwDepthTex, c, 0);
  let idx = u32(c.y) * u32(rw) + u32(c.x);
  let sw = select(0.0, bitcast<f32>(swDepthBuf[idx]), idx < arrayLength(&swDepthBuf));
  return max(hw, sw);
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let ow = uFg.dims.z; let oh = uFg.dims.w;
  if (gid.x >= ow || gid.y >= oh) { return; }
  let rw = i32(uFg.dims.x); let rh = i32(uFg.dims.y);
  let outSize = vec2<f32>(f32(ow), f32(oh));
  let renSize = vec2<f32>(f32(rw), f32(rh));
  let uv = (vec2<f32>(f32(gid.x), f32(gid.y)) + 0.5) / outSize;

  // 1. 极速 5-Tap Cross 膨胀最近深度（Reversed-Z 取最大）求精确解析运动矢量 mv = prevUv - uv
  let cp = vec2<i32>(clamp(floor(uv * renSize), vec2<f32>(0.0), renSize - vec2<f32>(1.0)));
  let pN = clamp(cp + vec2<i32>(0, -1), vec2<i32>(0), vec2<i32>(rw - 1, rh - 1));
  let pS = clamp(cp + vec2<i32>(0, 1), vec2<i32>(0), vec2<i32>(rw - 1, rh - 1));
  let pW = clamp(cp + vec2<i32>(-1, 0), vec2<i32>(0), vec2<i32>(rw - 1, rh - 1));
  let pE = clamp(cp + vec2<i32>(1, 0), vec2<i32>(0), vec2<i32>(rw - 1, rh - 1));
  var bestD = loadMergedDepth(cp, rw, rh); var bestPix = cp;
  let dN = textureLoad(hwDepthTex, pN, 0); if (dN > bestD) { bestD = dN; bestPix = pN; }
  let dS = textureLoad(hwDepthTex, pS, 0); if (dS > bestD) { bestD = dS; bestPix = pS; }
  let dW = textureLoad(hwDepthTex, pW, 0); if (dW > bestD) { bestD = dW; bestPix = pW; }
  let dE = textureLoad(hwDepthTex, pE, 0); if (dE > bestD) { bestD = dE; bestPix = pE; }
  let velUv = (vec2<f32>(bestPix) + 0.5) / renSize;
  let ndc = vec4<f32>(velUv.x * 2.0 - 1.0, 1.0 - velUv.y * 2.0, 1.0 - 2.0 * bestD, 1.0);
  let prevClip = uFg.currToPrev * ndc;
  let validW = prevClip.w > 1e-4;
  let prevUv = select(uv, vec2<f32>(prevClip.x / prevClip.w * 0.5 + 0.5, 0.5 - prevClip.y / prevClip.w * 0.5), validW);
  let rawMv = prevUv - velUv;
  let mvLen = length(rawMv);
  let maxMv = max(0.02, uFg.params.y);

  // 2. 剧烈瞬移/越界保护：运动矢量超阈值或越界直接返回当前真帧，绝不拖影扯丝！
  if (!validW || mvLen > maxMv) {
    let cur = textureSampleLevel(currHdrTex, linSamp, uv, 0.0).rgb;
    textureStore(outInterpTex, vec2<i32>(gid.xy), vec4<f32>(cur, 1.0));
    return;
  }

  // 3. 双向半步运动补偿重投影（t = 0.5）+ 颜色一致性防揭露重影混合
  let t = clamp(uFg.params.x, 0.0, 1.0);
  let uvPrevHalf = uv + rawMv * (1.0 - t);
  let uvCurrHalf = uv - rawMv * t;
  let inPrev = uvPrevHalf.x > 0.001 && uvPrevHalf.x < 0.999 && uvPrevHalf.y > 0.001 && uvPrevHalf.y < 0.999;
  let inCurr = uvCurrHalf.x > 0.001 && uvCurrHalf.x < 0.999 && uvCurrHalf.y > 0.001 && uvCurrHalf.y < 0.999;
  let colPrev = textureSampleLevel(prevHdrTex, linSamp, clamp(uvPrevHalf, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb;
  let colCurr = textureSampleLevel(currHdrTex, linSamp, clamp(uvCurrHalf, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb;

  var blended : vec3<f32>;
  if (!inPrev) {
    blended = colCurr;
  } else if (!inCurr) {
    blended = colPrev;
  } else {
    // 颜色一致性检测：遮挡揭露边界两帧亮度/色相突跳时偏向最新真帧，彻底避免双影！
    let diff = length(colCurr - colPrev) / max(0.15, length(colCurr) + length(colPrev));
    let wCurr = clamp(t + smoothstep(0.28, 0.65, diff) * (1.0 - t), 0.0, 1.0);
    blended = mix(colPrev, colCurr, wCurr);
  }
  textureStore(outInterpTex, vec2<i32>(gid.xy), vec4<f32>(max(blended, vec3<f32>(0.0)), 1.0));
}
`;

/** 创建纯 WebGPU 双向运动矢量 ×2 帧生成插帧器（Linear HDR 空间，dispose 零泄漏）。 */
export function createWebGpuFtFrameGenPass({ device }) {
  const pipe = device.createComputePipeline({
    layout: 'auto',
    compute: { module: device.createShaderModule({ code: WGSL_FT_FRAMEGEN_COMPUTE }), entryPoint: 'main' },
  });
  const uniformGpu = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const linSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
  const uBuf = new ArrayBuffer(96), uF32 = new Float32Array(uBuf), uU32 = new Uint32Array(uBuf);

  let outW = 0, outH = 0, hasPrev = false, disposed = false;
  let prevTex = null, prevView = null, interpTex = null, interpView = null;
  let bg = null, boundCurr = null, boundDep = null, boundSw = null;

  function ensureSize(w, h) {
    const nw = Math.max(1, Math.trunc(w)), nh = Math.max(1, Math.trunc(h));
    if (nw === outW && nh === outH && interpTex) return false;
    prevTex?.destroy(); interpTex?.destroy();
    outW = nw; outH = nh; hasPrev = false; bg = null;
    prevTex = device.createTexture({ size: [nw, nh], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    interpTex = device.createTexture({ size: [nw, nh], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING });
    prevView = prevTex.createView(); interpView = interpTex.createView();
    return true;
  }

  function reset() { hasPrev = false; }

  /** 生成 t=0.5 中间过渡 HDR 帧（需先有上一帧 prevTex）。 */
  function encodeInterpolate(encoder, { renderW, renderH, currHdrView, hwDepthView, swDepthBuf, currToPrevMat, t = 0.5 }) {
    if (disposed || !hasPrev || !interpView || !currHdrView || !hwDepthView || !swDepthBuf) return null;
    if (!bg || boundCurr !== currHdrView || boundDep !== hwDepthView || boundSw !== swDepthBuf) {
      boundCurr = currHdrView; boundDep = hwDepthView; boundSw = swDepthBuf;
      bg = device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uniformGpu } }, { binding: 1, resource: prevView },
          { binding: 2, resource: currHdrView }, { binding: 3, resource: hwDepthView },
          { binding: 4, resource: { buffer: swDepthBuf } }, { binding: 5, resource: linSamp },
          { binding: 6, resource: interpView },
        ],
      });
    }
    uF32.set(currToPrevMat, 0);
    uU32[16] = renderW; uU32[17] = renderH; uU32[18] = outW; uU32[19] = outH;
    uF32[20] = t; uF32[21] = 0.14; uF32[22] = 0; uF32[23] = 0;
    device.queue.writeBuffer(uniformGpu, 0, uBuf);
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipe); pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(outW / 8), Math.ceil(outH / 8), 1);
    pass.end();
    return interpView;
  }

  /** 将当前完整 HDR 帧硬件拷贝至 prevTex 供下一帧插帧复用。 */
  function captureCurrentAsPrev(encoder, srcHdrTexture) {
    if (disposed || !prevTex || !srcHdrTexture) return;
    encoder.copyTextureToTexture({ texture: srcHdrTexture }, { texture: prevTex }, [outW, outH, 1]);
    hasPrev = true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    prevTex?.destroy(); interpTex?.destroy(); uniformGpu.destroy();
  }
  return { ensureSize, reset, encodeInterpolate, captureCurrentAsPrev, getInterpView: () => interpView, get hasPrevFrame() { return hasPrev; }, dispose };
}
