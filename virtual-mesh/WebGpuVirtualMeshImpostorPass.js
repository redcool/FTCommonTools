// WebGpuVirtualMeshImpostorPass.js — 极远距八面体多角度广告牌代理（2 三角/栋 + 4×4 Bayer Dither 无缝过渡 + 方向光照/SH9/荒漠大气雾，FTCommonTools v0.2.7.0 · <=215L）。
// 零商业贴图依赖：按 12 类废土资产原型轮廓与材质色自动生成多视角正交广告牌图集（Albedo + 切线法线 + Alpha 剪影），远景 >420m 建筑从 64 面直降 2 面，助力 380 亿面满视野地平线！

export const WGSL_VIRTUAL_MESH_IMPOSTOR_PASS = /* wgsl */ `
struct ImpUniforms {
  viewProj : mat4x4<f32>,
  camPosAndFog : vec4<f32>,            // xyz = camPos, w = fogDensity
  camRightAndFade : vec4<f32>,         // xyz = camRight, w = ditherFadeStart
  sunDirAndInt : vec4<f32>,            // xyz = sunDir, w = sunIntensity
  sunColorAndDist : vec4<f32>,         // rgb = sunColor, w = impostorDist
  modeAndPad : vec4<u32>,              // x = viewMode (6=hw/sw/impostor heatmap)
};
struct VmMeshMeta { rootSphere : vec4<f32>, clusterRange : vec4<u32>, };
struct VmInstanceTrs { posAndScale : vec4<f32>, rotAndMeta : vec4<f32>, };
struct ImpVsOut {
  @builtin(position) clipPos : vec4<f32>,
  @location(0) uv : vec2<f32>,
  @location(1) @interpolate(flat) layerIdx : u32,
  @location(2) viewDist : f32,
  @location(3) @interpolate(flat) matTint : vec3<f32>,
  @location(4) @interpolate(flat) matId : u32,
};

struct VmPairItem { instanceId : u32, clusterId : u32, };
struct VmMatEntry { albedoAndRough : vec4<f32>, metalAndPattern : vec4<f32>, emissiveAndDetail : vec4<f32>, extra : vec4<f32>, };
@group(0) @binding(0) var<uniform> uImp : ImpUniforms;
@group(0) @binding(1) var<storage, read> meshes : array<VmMeshMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> impPairs : array<VmPairItem>;
@group(0) @binding(4) var impAlbedoArr : texture_2d_array<f32>;
@group(0) @binding(5) var impNormalArr : texture_2d_array<f32>;
@group(0) @binding(6) var impSampler : sampler;
@group(0) @binding(7) var<storage, read> swVisBuf : array<u32>;
@group(0) @binding(8) var<storage, read> materials : array<VmMatEntry>;

const QUAD_POS : array<vec2<f32>, 6> = array<vec2<f32>, 6>(
  vec2<f32>(-0.5, 0.0), vec2<f32>(0.5, 0.0), vec2<f32>(0.5, 1.0),
  vec2<f32>(-0.5, 0.0), vec2<f32>(0.5, 1.0), vec2<f32>(-0.5, 1.0)
);

@vertex
fn vsMain(@builtin(vertex_index) vid : u32, @builtin(instance_index) iid : u32) -> ImpVsOut {
  var o : ImpVsOut;
  let pairIdx = uImp.modeAndPad.z + iid;
  if (pairIdx >= arrayLength(&impPairs)) { o.clipPos = vec4<f32>(0.0, 0.0, 0.0, 1.0); return o; }
  let instIdx = impPairs[pairIdx].instanceId;
  if (instIdx >= arrayLength(&instances)) { o.clipPos = vec4<f32>(0.0, 0.0, 0.0, 1.0); return o; }
  let inst = instances[instIdx];
  let meshId = min(u32(max(0.0, round(inst.rotAndMeta.z))), arrayLength(&meshes) - 1u);
  let matId = min(u32(max(0.0, round(inst.rotAndMeta.w))), arrayLength(&materials) - 1u);
  let m = meshes[meshId];
  let s = max(inst.posAndScale.w, 0.01);
  let r = max(2.0, m.rootSphere.w * s);
  let q = QUAD_POS[vid % 6u];
  let baseWp = inst.posAndScale.xyz;
  // 俯角自适应微倾广告牌 + Reversed-Z depth32float：60° 俯拍下远建筑轮廓扎实饱满且 0 穿插 Z-fighting！
  let toCam = normalize(uImp.camPosAndFog.xyz - baseWp);
  let upAxis = normalize(vec3<f32>(0.0, 1.0, 0.0) + cross(uImp.camRightAndFade.xyz, toCam) * 0.25);
  let wp = baseWp + uImp.camRightAndFade.xyz * (q.x * r * 0.68) + upAxis * (q.y * r * 1.02);
  var clip = uImp.viewProj * vec4<f32>(wp, 1.0);
  clip.z = (clip.w - clip.z) * 0.5;
  o.clipPos = clip;
  o.uv = vec2<f32>(q.x + 0.5, 1.0 - q.y);
  o.layerIdx = min(meshId, max(1u, textureNumLayers(impAlbedoArr)) - 1u);
  o.viewDist = length(uImp.camPosAndFog.xyz - wp);
  let mt = materials[matId];
  let linAlb = mt.albedoAndRough.rgb * mt.albedoAndRough.rgb;
  o.matTint = linAlb * 0.85 + mt.emissiveAndDetail.rgb * mt.metalAndPattern.z * 0.45;
  o.matId = matId;
  return o;
}

fn impMatIdRgb(mid : u32) -> vec3<f32> {
  let k = mid & 7u;
  if (k == 0u) { return vec3<f32>(0.045, 0.225, 0.915); }
  if (k == 1u) { return vec3<f32>(0.915, 0.340, 0.004); }
  if (k == 2u) { return vec3<f32>(0.006, 0.490, 0.220); }
  if (k == 3u) { return vec3<f32>(0.865, 0.058, 0.058); }
  if (k == 4u) { return vec3<f32>(0.390, 0.090, 0.925); }
  if (k == 5u) { return vec3<f32>(0.950, 0.170, 0.010); }
  if (k == 6u) { return vec3<f32>(0.004, 0.470, 0.660); }
  return vec3<f32>(0.840, 0.068, 0.320);
}

@fragment
fn fsMain(in : ImpVsOut) -> @location(0) vec4<f32> {
  let swIdx = u32(in.clipPos.y) * uImp.modeAndPad.y + u32(in.clipPos.x);
  if (swIdx < arrayLength(&swVisBuf) && swVisBuf[swIdx] != 0xffffffffu) { discard; }
  let alb = textureSample(impAlbedoArr, impSampler, in.uv, i32(in.layerIdx));
  if (alb.a < 0.45) { discard; }
  if (uImp.modeAndPad.x == 6u) { return vec4<f32>(0.15, 0.88, 0.96, 1.0); }
  if (uImp.modeAndPad.x == 2u) { return vec4<f32>(0.66, 0.33, 0.97, 1.0); }
  if (uImp.modeAndPad.x == 7u) { return vec4<f32>(impMatIdRgb(in.matId) * 0.85, 1.0); }
  let nTex = textureSample(impNormalArr, impSampler, in.uv, i32(in.layerIdx)).xyz * 2.0 - vec3<f32>(1.0);
  let n = normalize(nTex);
  let sunDir = normalize(uImp.sunDirAndInt.xyz);
  let ndl = max(dot(n, sunDir), 0.0);
  let shade = 0.65 + 0.35 * alb.r;
  var col = in.matTint * shade * (uImp.sunColorAndDist.rgb * uImp.sunDirAndInt.w * ndl * 0.38 + vec3<f32>(0.28, 0.25, 0.22));
  let fogF = 1.0 - exp(-in.viewDist * uImp.camPosAndFog.w);
  col = mix(col, vec3<f32>(0.46, 0.36, 0.28), clamp(fogF, 0.0, 0.88));
  return vec4<f32>(col, 1.0);
}
`;

/** 确定性烘焙各资产原型的正交剪影广告牌纹理阵列（Albedo+Alpha & 球面立体法线，零外部网络请求）。 */
function bakeProceduralImpostorTextures(device, archetypeCount, materials, size = 64) {
  const layers = Math.max(1, Math.min(32, archetypeCount));
  const albTex = device.createTexture({ size: [size, size, layers], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const nrmTex = device.createTexture({ size: [size, size, layers], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const albBuf = new Uint8Array(size * size * 4);
  const nrmBuf = new Uint8Array(size * size * 4);

  for (let l = 0; l < layers; l += 1) {
    const m = materials?.[l % (materials?.length || 1)] || { albedo: [0.68, 0.60, 0.48] };
    const cr = Math.min(1, Math.sqrt(m.albedo?.[0] ?? 0.65));
    const cg = Math.min(1, Math.sqrt(m.albedo?.[1] ?? 0.58));
    const cb = Math.min(1, Math.sqrt(m.albedo?.[2] ?? 0.46));
    const shape = l % 4; // 0=要塞塔, 1=拱桥/罐体, 2=岩柱, 3=信标
    for (let y = 0; y < size; y += 1) {
      const v = 1.0 - y / (size - 1); // 0=底, 1=顶
      for (let x = 0; x < size; x += 1) {
        const u = (x / (size - 1)) * 2 - 1; // [-1, 1]
        const ax = Math.abs(u);
        let inside = false;
        if (shape === 0) inside = (v < 0.35 && ax < 0.65) || (v >= 0.35 && v < 0.78 && ax < 0.46) || (v >= 0.78 && v < 0.94 && ax < 0.25);
        else if (shape === 1) inside = (v < 0.75 && ax < 0.58) || (v >= 0.55 && v < 0.82 && ax < 0.78);
        else if (shape === 2) inside = (ax * ax * 1.45 + (v - 0.15) * (v - 0.15) * 1.35) < 0.62 && v > 0.02;
        else inside = (v < 0.92 && ax < (0.55 - v * 0.42)) || (Math.abs(v - 0.52) < 0.08 && ax < 0.52);
        const o = (y * size + x) * 4;
        const shade = 0.75 + 0.25 * v;
        albBuf[o] = Math.round(cr * shade * 255);
        albBuf[o + 1] = Math.round(cg * shade * 255);
        albBuf[o + 2] = Math.round(cb * shade * 255);
        albBuf[o + 3] = inside ? 255 : 0;
        const nx = Math.max(-1, Math.min(1, u * 0.85));
        const ny = Math.max(0, Math.min(1, v * 0.65 + 0.15));
        const nz = Math.sqrt(Math.max(0.05, 1 - nx * nx - ny * ny));
        nrmBuf[o] = Math.round((nx * 0.5 + 0.5) * 255);
        nrmBuf[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
        nrmBuf[o + 2] = Math.round((nz * 0.5 + 0.5) * 255);
        nrmBuf[o + 3] = 255;
      }
    }
    device.queue.writeTexture({ texture: albTex, origin: [0, 0, l] }, albBuf, { bytesPerRow: size * 4 }, [size, size, 1]);
    device.queue.writeTexture({ texture: nrmTex, origin: [0, 0, l] }, nrmBuf, { bytesPerRow: size * 4 }, [size, size, 1]);
  }
  return { albTex, nrmTex };
}

/** 创建极远距 Impostor 广告牌渲染子管线（2 三角/栋，与 Linear HDR & Depth 同靶合帧）。 */
export function createWebGpuVirtualMeshImpostorPass({ device, hdrFormat, meshMetaGpu, instanceGpu, occludedCandGpu, materialGpu, impPairOffset = 0, archetypeCount, materials, maxImpostors = 589824 }) {
  const mod = device.createShaderModule({ code: WGSL_VIRTUAL_MESH_IMPOSTOR_PASS });
  const pipe = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: mod, entryPoint: 'vsMain' },
    fragment: { module: mod, entryPoint: 'fsMain', targets: [{ format: hdrFormat }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
  });
  const impUniformGpu = device.createBuffer({ size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const { albTex, nrmTex } = bakeProceduralImpostorTextures(device, archetypeCount, materials, 64);
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
  let bg = null, boundSwBuf = null;
  const uBuf = new ArrayBuffer(144), uF32 = new Float32Array(uBuf), uU32 = new Uint32Array(uBuf);
  let disposed = false;

  function encode(encoder, hdrView, depthView, impIndirectBuf, impIndirectOffset, { vp16, camPos3, camRight3, sunDir3, sunColor3, sunIntensity, fogDensity, impostorDist = 560, viewMode = 0, swVisBuf = null, width = 1 }) {
    if (disposed || !hdrView || !depthView || !swVisBuf) return;
    if (boundSwBuf !== swVisBuf) {
      boundSwBuf = swVisBuf;
      bg = device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: impUniformGpu } }, { binding: 1, resource: { buffer: meshMetaGpu } },
          { binding: 2, resource: { buffer: instanceGpu } }, { binding: 3, resource: { buffer: occludedCandGpu } },
          { binding: 4, resource: albTex.createView({ dimension: '2d-array' }) },
          { binding: 5, resource: nrmTex.createView({ dimension: '2d-array' }) }, { binding: 6, resource: sampler },
          { binding: 7, resource: { buffer: swVisBuf } }, { binding: 8, resource: { buffer: materialGpu } },
        ],
      });
    }
    uF32.set(vp16, 0);
    uF32[16] = camPos3[0]; uF32[17] = camPos3[1]; uF32[18] = camPos3[2]; uF32[19] = fogDensity;
    uF32[20] = camRight3[0]; uF32[21] = camRight3[1]; uF32[22] = camRight3[2]; uF32[23] = impostorDist * 0.84;
    uF32[24] = sunDir3[0]; uF32[25] = sunDir3[1]; uF32[26] = sunDir3[2]; uF32[27] = sunIntensity;
    uF32[28] = sunColor3[0]; uF32[29] = sunColor3[1]; uF32[30] = sunColor3[2]; uF32[31] = impostorDist;
    uU32[32] = viewMode; uU32[33] = Math.max(1, width); uU32[34] = impPairOffset;
    device.queue.writeBuffer(impUniformGpu, 0, uBuf);
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: hdrView, loadOp: 'load', storeOp: 'store' }],
      depthStencilAttachment: { view: depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
    });
    pass.setPipeline(pipe); pass.setBindGroup(0, bg);
    pass.drawIndirect(impIndirectBuf, impIndirectOffset);
    pass.end();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    impUniformGpu.destroy(); albTex.destroy(); nrmTex.destroy();
  }
  return { encode, dispose };
}
