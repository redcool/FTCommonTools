// WebGpuVirtualMeshRenderer.js — 真原生 WebGPU 两级 GPU-Driven VirtualMesh 渲染管线（纯 4B/px r32uint VisBuffer + 解析 ddx/ddy + 3×Texture2DArray FT_PBR + Demand-Paged GPU 页池 + Power 3/5/9-Tap CSM + 整栋 Hi-Z，FTCommonTools v0.2.5.0 · <=440L）。
// 零 Three.js/DOM 静态依赖、零跨模块 import；同时兼容内存 .ftvm[] 与 HTTP/2 Range 206 流式资产清单！

import { extractFrustumPlanes6Into } from './VirtualMeshDagSelector.js';
import {
  DEFAULT_FT_PBR_MATERIALS,
  DEFAULT_DAYLIGHT_SH9,
  packMaterialsToFloat32,
  packFtvmAssetsToGpuMegabuffer,
} from './VirtualMeshMegabufferPacker.js';
import {
  WGSL_VIRTUAL_MESH_INSTANCE_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_HIZ_PHASE2_COMPUTE,
  WGSL_VIRTUAL_MESH_VISBUFFER_VERT,
  WGSL_VIRTUAL_MESH_VISBUFFER_FRAG,
  WGSL_VIRTUAL_MESH_RESOLVE_VERT,
  WGSL_VIRTUAL_MESH_FT_PBR_RESOLVE_FRAG,
} from './VirtualMeshWgslShaders.js';
import { buildPagedAssetMetadata, createWebGpuVirtualMeshPagePool } from './WebGpuVirtualMeshPagePool.js';
import { createWebGpuVirtualMeshCsm } from './WebGpuVirtualMeshCsm.js';
import { createWebGpuVirtualMeshPbrTextureArrays } from './VirtualMeshPbrTextureArrayBuilder.js';
import { createWebGpuTimestampProfiler } from './WebGpuTimestampProfiler.js';

export { DEFAULT_FT_PBR_MATERIALS, packFtvmAssetsToGpuMegabuffer };

const MAX_VERTS_PER_INDIRECT_CLUSTER = 128 * 3;
const SHADOW_FILTER_MAP = Object.freeze({ off: 0, hard: 1, power3: 2, power5: 3, pcf9: 4 });

/** 创建真原生 WebGPU 两级 GPU-Driven VirtualMesh 渲染器（含固定显存流式页池 + Power 3-Tap 锐利阴影 + 分帧 CSM + 整栋 Hi-Z）。 */
export async function createWebGpuVirtualMeshRenderer({
  canvas,
  ftvmBuffers,
  instances = [],
  materials = null,
  errorThresholdPx = 0.75,
  maxVisibleClusters = 1024 * 1024,
  vramPagePoolBytes = 64 * 1024 * 1024,
  streamingMode = 'auto', // 'auto' | 'demand' | 'eager'
  createHiZPyramid = null,
  enableHiZ = true,
  enableCsm = true,
  csmTimeSlicing = true,
  shadowFilterMode = 'power3', // 默认 Power 包左上角 3-Tap（锐利不发糊、3×低带宽）
  csmShadowMapSize = 1024,
  csmSplits = [52, 165, 440],
  sunDirection = [0.58, 0.72, 0.38],
  sunIntensity = 3.1,
  sunColor = [1.0, 0.93, 0.80],
  fogDensity = 0.0022,
  pcfRadiusTexels = 1.15,
  pbrTextureSize = 256,
  customPbrTextures = null,
  maxFramesInFlight = 2,
  fetchImpl = null,
  onDeviceLost = null,
  navigatorObj = globalThis.navigator,
} = {}) {
  if (!navigatorObj?.gpu || !canvas) return { supported: false, reason: 'webgpu_unavailable' };
  if (!Array.isArray(ftvmBuffers) || ftvmBuffers.length === 0) return { supported: false, reason: 'empty_ftvm_assets' };
  const adapter = await navigatorObj.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) return { supported: false, reason: 'no_webgpu_adapter' };
  const reqLimits = {};
  if (adapter.limits?.maxStorageBufferBindingSize) reqLimits.maxStorageBufferBindingSize = Math.min(adapter.limits.maxStorageBufferBindingSize, 512 * 1024 * 1024);
  if (adapter.limits?.maxBufferSize) reqLimits.maxBufferSize = Math.min(adapter.limits.maxBufferSize, 512 * 1024 * 1024);
  const reqFeatures = adapter.features?.has?.('timestamp-query') ? ['timestamp-query'] : [];
  const devDesc = {};
  if (Object.keys(reqLimits).length) devDesc.requiredLimits = reqLimits;
  if (reqFeatures.length) devDesc.requiredFeatures = reqFeatures;
  const device = await adapter.requestDevice(Object.keys(devDesc).length ? devDesc : undefined);
  const tsProf = createWebGpuTimestampProfiler(device);
  let deviceLost = false;
  device.lost?.then?.((info) => { deviceLost = true; onDeviceLost?.(info); });
  device.addEventListener?.('uncapturederror', (ev) => { console.error('[WebGpuVirtualMesh]', ev?.error?.message || ev); });
  const ctx = canvas.getContext('webgpu');
  if (!ctx) return { supported: false, reason: 'no_webgpu_canvas_context' };

  const format = navigatorObj.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format, alphaMode: 'opaque' });

  // 1. 解析多资产元数据并建立固定显存 Demand-Paged GPU Page Pool（根页永驻 0 破洞）
  const pagedMeta = buildPagedAssetMetadata(ftvmBuffers);
  const pagePool = createWebGpuVirtualMeshPagePool({
    device, meta: pagedMeta, vramBudgetBytes: vramPagePoolBytes, streamingMode, fetchImpl,
  });

  const makeBuf = (typedOrBytes, usage) => {
    const raw = typedOrBytes instanceof Uint8Array ? typedOrBytes : new Uint8Array(typedOrBytes.buffer, typedOrBytes.byteOffset, typedOrBytes.byteLength);
    const buf = device.createBuffer({ size: Math.max(16, (raw.byteLength + 3) & ~3), usage: usage | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(buf, 0, raw);
    return buf;
  };

  const meshMetaGpu = makeBuf(pagedMeta.meshMetaBytes, GPUBufferUsage.STORAGE);
  const clusterMetaGpu = makeBuf(pagedMeta.clusterMetaBytes, GPUBufferUsage.STORAGE);
  const materialGpu = makeBuf(packMaterialsToFloat32(materials), GPUBufferUsage.STORAGE);

  const instCount = Math.max(1, instances.length);
  const instData = new ArrayBuffer(instCount * 32);
  const instF32 = new Float32Array(instData);
  let totalPairs = 0, sourceSceneLod0Tris = 0;
  const mrLen = pagedMeta.meshRanges.length;
  for (let i = 0; i < instances.length; i += 1) {
    const it = instances[i];
    const safeIdx = ((Math.trunc(Number(it.assetIndex) || 0) % mrLen) + mrLen) % mrLen;
    const mr = pagedMeta.meshRanges[safeIdx];
    totalPairs += mr.clusterCount; sourceSceneLod0Tris += mr.lod0Tris;
    const o = i * 8, ry = Number(it.rotY) || 0;
    instF32[o] = it.x || 0; instF32[o + 1] = it.y || 0; instF32[o + 2] = it.z || 0; instF32[o + 3] = it.scale || 1;
    instF32[o + 4] = ry === 0 ? 1 : Math.cos(ry); instF32[o + 5] = ry === 0 ? 0 : Math.sin(ry);
    instF32[o + 6] = mr.assetIndex;
    instF32[o + 7] = it.materialId != null ? it.materialId : (mr.assetIndex % DEFAULT_FT_PBR_MATERIALS.length);
  }

  const maxTaskTiles = 65535;
  const maxVisDraws = Math.min(Math.max(256, totalPairs), Math.max(1024, Math.trunc(maxVisibleClusters)));
  const instanceGpu = makeBuf(new Uint8Array(instData), GPUBufferUsage.STORAGE);
  const taskTilesGpu = device.createBuffer({ size: maxTaskTiles * 16, usage: GPUBufferUsage.STORAGE });
  const tileDispatchGpu = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
  // 单一统一 visibleDrawsGpu（前半段 Phase1 [0..maxVisDraws)，后半段 Phase2 [maxVisDraws..2*maxVisDraws)），让 Resolve 严格 <= 7 Storage Buffers！
  const visibleDrawsGpu = device.createBuffer({ size: maxVisDraws * 2 * 8, usage: GPUBufferUsage.STORAGE });
  const occludedCandGpu = device.createBuffer({ size: maxVisDraws * 8, usage: GPUBufferUsage.STORAGE });
  const indirectArgsBGpu = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
  const readbackGpu = device.createBuffer({ size: 64, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const cullUniformGpu = device.createBuffer({ size: 272, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const camUniformAGpu = device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const camUniformBGpu = device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const resolveUniformGpu = device.createBuffer({ size: 480, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const pbrTexArrays = createWebGpuVirtualMeshPbrTextureArrays(device, { size: pbrTextureSize, customTextures: customPbrTextures });

  const instanceCullPipeline = device.createComputePipeline({
    layout: 'auto', compute: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_INSTANCE_CULL_COMPUTE }), entryPoint: 'main' },
  });
  const cullPipeline = device.createComputePipeline({
    layout: 'auto', compute: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE }), entryPoint: 'main' },
  });
  const phase2Pipeline = device.createComputePipeline({
    layout: 'auto', compute: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_HIZ_PHASE2_COMPUTE }), entryPoint: 'main' },
  });
  const visPipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_VISBUFFER_VERT }), entryPoint: 'main' },
    fragment: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_VISBUFFER_FRAG }), entryPoint: 'main', targets: [{ format: 'r32uint' }] },
    primitive: { topology: 'triangle-list', cullMode: 'back' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
  });
  const resolvePipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_RESOLVE_VERT }), entryPoint: 'main' },
    fragment: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_FT_PBR_RESOLVE_FRAG }), entryPoint: 'main', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  });

  const hiZ = typeof createHiZPyramid === 'function' ? createHiZPyramid({ device }) : null;
  const dummyHiZTex = device.createTexture({ size: [1, 1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: dummyHiZTex }, new Float32Array([1.0]), { bytesPerRow: 4 }, [1, 1, 1]);
  const dummyHiZView = dummyHiZTex.createView();

  const csm = createWebGpuVirtualMeshCsm({
    device, instanceCullPipeline, meshesGpu: meshMetaGpu, instancesGpu: instanceGpu,
    clustersGpu: clusterMetaGpu, verticesGpu: pagePool.vertexPoolGpu, indicesGpu: pagePool.indexPoolGpu,
    pageTableGpu: pagePool.pageTableGpu, dummyHiZView,
    maxTaskTiles, maxShadowDraws: Math.min(maxVisDraws, 262144),
    shadowMapSize: csmShadowMapSize, splits: csmSplits, enableTimeSlicing: csmTimeSlicing,
  });

  const visBindGroupA = device.createBindGroup({
    layout: visPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: camUniformAGpu } }, { binding: 1, resource: { buffer: clusterMetaGpu } },
      { binding: 2, resource: { buffer: instanceGpu } }, { binding: 3, resource: { buffer: visibleDrawsGpu } },
      { binding: 4, resource: { buffer: pagePool.vertexPoolGpu } }, { binding: 5, resource: { buffer: pagePool.indexPoolGpu } },
      { binding: 6, resource: { buffer: pagePool.pageTableGpu } },
    ],
  });
  const visBindGroupB = device.createBindGroup({
    layout: visPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: camUniformBGpu } }, { binding: 1, resource: { buffer: clusterMetaGpu } },
      { binding: 2, resource: { buffer: instanceGpu } }, { binding: 3, resource: { buffer: visibleDrawsGpu } },
      { binding: 4, resource: { buffer: pagePool.vertexPoolGpu } }, { binding: 5, resource: { buffer: pagePool.indexPoolGpu } },
      { binding: 6, resource: { buffer: pagePool.pageTableGpu } },
    ],
  });

  let rtW = 0, rtH = 0;
  let visTex = null, depthTex = null, depthView = null;
  let resolveBindGroup = null, instCullBindGroup = null, cullBindGroup = null, phase2BindGroup = null, boundHiZView = null;

  function rebuildHiZBindGroups(hiZView) {
    if (boundHiZView === hiZView && cullBindGroup) return;
    boundHiZView = hiZView;
    instCullBindGroup = device.createBindGroup({
      layout: instanceCullPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: cullUniformGpu } }, { binding: 1, resource: { buffer: meshMetaGpu } },
        { binding: 2, resource: { buffer: instanceGpu } }, { binding: 3, resource: { buffer: taskTilesGpu } },
        { binding: 4, resource: { buffer: tileDispatchGpu } }, { binding: 5, resource: hiZView },
        { binding: 6, resource: { buffer: occludedCandGpu } }, { binding: 7, resource: { buffer: pagePool.cullFeedbackGpu } },
      ],
    });
    cullBindGroup = device.createBindGroup({
      layout: cullPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: cullUniformGpu } }, { binding: 1, resource: { buffer: clusterMetaGpu } },
        { binding: 2, resource: { buffer: instanceGpu } }, { binding: 3, resource: { buffer: taskTilesGpu } },
        { binding: 4, resource: { buffer: visibleDrawsGpu } }, { binding: 5, resource: { buffer: pagePool.cullFeedbackGpu } },
        { binding: 6, resource: hiZView }, { binding: 7, resource: { buffer: occludedCandGpu } },
        { binding: 8, resource: { buffer: pagePool.pageTableGpu } },
      ],
    });
    phase2BindGroup = device.createBindGroup({
      layout: phase2Pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: cullUniformGpu } }, { binding: 1, resource: { buffer: clusterMetaGpu } },
        { binding: 2, resource: { buffer: instanceGpu } }, { binding: 3, resource: { buffer: occludedCandGpu } },
        { binding: 4, resource: { buffer: pagePool.cullFeedbackGpu } }, { binding: 5, resource: hiZView },
        { binding: 6, resource: { buffer: visibleDrawsGpu } }, { binding: 7, resource: { buffer: indirectArgsBGpu } },
        { binding: 8, resource: { buffer: meshMetaGpu } }, { binding: 9, resource: { buffer: pagePool.pageTableGpu } },
      ],
    });
  }

  function ensureTargets(w, h) {
    const nw = Math.max(1, Math.trunc(w)), nh = Math.max(1, Math.trunc(h));
    if (nw === rtW && nh === rtH && visTex) return;
    visTex?.destroy(); depthTex?.destroy();
    rtW = nw; rtH = nh;
    visTex = device.createTexture({ size: [nw, nh], format: 'r32uint', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    depthTex = device.createTexture({ size: [nw, nh], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    depthView = depthTex.createView();
    if (hiZ) hiZ.ensureSize(nw, nh);
    rebuildHiZBindGroups(hiZ?.getTextureView() || dummyHiZView);
    resolveBindGroup = device.createBindGroup({
      layout: resolvePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: resolveUniformGpu } },
        { binding: 1, resource: { buffer: clusterMetaGpu } }, { binding: 2, resource: { buffer: instanceGpu } },
        { binding: 3, resource: { buffer: visibleDrawsGpu } }, { binding: 4, resource: { buffer: pagePool.vertexPoolGpu } },
        { binding: 5, resource: { buffer: pagePool.indexPoolGpu } }, { binding: 6, resource: { buffer: pagePool.pageTableGpu } },
        { binding: 7, resource: { buffer: materialGpu } }, { binding: 8, resource: visTex.createView() },
        { binding: 9, resource: csm.csmArrayView }, { binding: 10, resource: csm.shadowCmpSampler },
        { binding: 11, resource: pbrTexArrays.albedoArrayView }, { binding: 12, resource: pbrTexArrays.ormArrayView },
        { binding: 13, resource: pbrTexArrays.normalArrayView }, { binding: 14, resource: pbrTexArrays.pbrSampler },
      ],
    });
  }

  const cullUniformCpu = new Float32Array(68), prevVpCpu = new Float32Array(16), frustumScratch = new Float32Array(24), camFwdScratch = new Float32Array(3);
  let hasPrevVp = false;
  const camUniformABuf = new ArrayBuffer(80), camUniformAF32 = new Float32Array(camUniformABuf), camUniformAU32 = new Uint32Array(camUniformABuf);
  const camUniformBBuf = new ArrayBuffer(80), camUniformBF32 = new Float32Array(camUniformBBuf), camUniformBU32 = new Uint32Array(camUniformBBuf);
  camUniformAU32[16] = 0; camUniformBU32[16] = maxVisDraws;
  const resetIndirectCpu = new Uint32Array([MAX_VERTS_PER_INDIRECT_CLUSTER, 0, 0, 0]);
  const resetCullFbHeadCpu = new Uint32Array([MAX_VERTS_PER_INDIRECT_CLUSTER, 0, 0, 0, 0, 1, 1, 0]);
  const resetDispCpu = new Uint32Array([0, 1, 1, 0]);
  const resolveBuf = new ArrayBuffer(480);
  const resolveF32 = new Float32Array(resolveBuf), resolveU32 = new Uint32Array(resolveBuf);
  resolveF32.set(DEFAULT_DAYLIGHT_SH9, 84);

  let curErrorPx = Math.max(0.25, Number(errorThresholdPx) || 1.0);
  let curViewMode = 0, hiZEnabled = Boolean(enableHiZ && hiZ), csmEnabled = Boolean(enableCsm);
  let curShadowFilter = SHADOW_FILTER_MAP[shadowFilterMode] ?? 2; // 默认 Power 3-Tap
  let curSunDir = [sunDirection[0], sunDirection[1], sunDirection[2]];
  let curSunInt = Number(sunIntensity) || 3.1, curFog = Number(fogDensity) || 0.0022, curPcfRad = Number(pcfRadiusTexels) || 1.15;
  let lastPhase1Visible = 0, lastPhase1Occluded = 0, lastPhase2Recovered = 0, lastTaskTiles = 0;
  let readbackInFlight = false, frameCounter = 0, disposed = false;
  const maxInFlight = Math.max(1, Math.min(4, Math.trunc(Number(maxFramesInFlight) || 2)));
  let inFlightFrames = 0, completedGpuFrames = 0, backpressureSkips = 0, lastGpuLatencyMs = 0;
  const instWorkgroups = Math.ceil(instances.length / 64);

  function renderFrame({ vp16, camPos3, camForward3 = null, projScale, nearPlane = 0.5, width = canvas.width, height = canvas.height }) {
    if (disposed || deviceLost) return { submitted: false, reason: 'disposed', inFlightFrames };
    if (inFlightFrames >= maxInFlight) { backpressureSkips += 1; return { submitted: false, reason: 'gpu_backpressure', inFlightFrames }; }
    ensureTargets(width, height);
    frameCounter += 1;

    if (camForward3) { camFwdScratch[0] = camForward3[0]; camFwdScratch[1] = camForward3[1]; camFwdScratch[2] = camForward3[2]; }
    else { const fl = Math.hypot(vp16[3], vp16[7], vp16[11]) || 1; camFwdScratch[0] = vp16[3] / fl; camFwdScratch[1] = vp16[7] / fl; camFwdScratch[2] = vp16[11] / fl; }

    const hiZDims = hiZ?.getDims();
    const useHiZThisFrame = Boolean(hiZEnabled && hiZ && hiZDims?.hasValidDepth && hasPrevVp);
    cullUniformCpu.set(vp16, 0);
    cullUniformCpu.set(hasPrevVp ? prevVpCpu : vp16, 16);
    cullUniformCpu[32] = camPos3[0]; cullUniformCpu[33] = camPos3[1]; cullUniformCpu[34] = camPos3[2]; cullUniformCpu[35] = projScale;
    cullUniformCpu[36] = curErrorPx; cullUniformCpu[37] = nearPlane; cullUniformCpu[38] = instances.length; cullUniformCpu[39] = maxVisDraws;
    extractFrustumPlanes6Into(vp16, frustumScratch);
    cullUniformCpu.set(frustumScratch, 40);
    cullUniformCpu[64] = useHiZThisFrame ? hiZDims.width : 0;
    cullUniformCpu[65] = useHiZThisFrame ? hiZDims.height : 0;
    cullUniformCpu[66] = useHiZThisFrame ? Math.max(0, hiZDims.mipCount - 1) : 0;
    cullUniformCpu[67] = maxTaskTiles;
    prevVpCpu.set(vp16, 0); hasPrevVp = true;

    device.queue.writeBuffer(cullUniformGpu, 0, cullUniformCpu);
    camUniformAF32.set(vp16, 0); camUniformBF32.set(vp16, 0);
    device.queue.writeBuffer(camUniformAGpu, 0, camUniformABuf);
    device.queue.writeBuffer(camUniformBGpu, 0, camUniformBBuf);
    device.queue.writeBuffer(tileDispatchGpu, 0, resetDispCpu);
    device.queue.writeBuffer(pagePool.cullFeedbackGpu, 0, resetCullFbHeadCpu);
    device.queue.writeBuffer(indirectArgsBGpu, 0, resetIndirectCpu);

    const enc = device.createCommandEncoder();
    const tsFrame = tsProf.beginFrame(frameCounter);

    if (instWorkgroups > 0) {
      const pInst = enc.beginComputePass(tsFrame ? { timestampWrites: tsFrame.passWrites('cull') } : undefined);
      pInst.setPipeline(instanceCullPipeline); pInst.setBindGroup(0, instCullBindGroup); pInst.dispatchWorkgroups(instWorkgroups, 1, 1); pInst.end();
    }
    const cPass1 = enc.beginComputePass(tsFrame ? { timestampWrites: tsFrame.passWrites('cull') } : undefined);
    cPass1.setPipeline(cullPipeline); cPass1.setBindGroup(0, cullBindGroup); cPass1.dispatchWorkgroupsIndirect(tileDispatchGpu, 0); cPass1.end();

    const vPass1 = enc.beginRenderPass({
      ...(tsFrame ? { timestampWrites: tsFrame.passWrites('vis') } : {}),
      colorAttachments: [{ view: visTex.createView(), clearValue: { r: 0xffffffff, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }],
      depthStencilAttachment: { view: depthView, depthClearValue: 1.0, depthLoadOp: 'clear', depthStoreOp: 'store' },
    });
    vPass1.setPipeline(visPipeline); vPass1.setBindGroup(0, visBindGroupA); vPass1.drawIndirect(pagePool.cullFeedbackGpu, 0); vPass1.end();

    if (hiZEnabled && hiZ) {
      hiZ.buildFromDepth(enc, depthView, rtW, rtH);
      if (useHiZThisFrame) {
        const cPass2 = enc.beginComputePass();
        cPass2.setPipeline(phase2Pipeline);
        cPass2.setBindGroup(0, phase2BindGroup);
        cPass2.dispatchWorkgroupsIndirect(pagePool.cullFeedbackGpu, 16);
        cPass2.end();

        const vPass2 = enc.beginRenderPass({
          colorAttachments: [{ view: visTex.createView(), loadOp: 'load', storeOp: 'store' }],
          depthStencilAttachment: { view: depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
        });
        vPass2.setPipeline(visPipeline);
        vPass2.setBindGroup(0, visBindGroupB);
        vPass2.drawIndirect(indirectArgsBGpu, 0);
        vPass2.end();

        hiZ.buildFromDepth(enc, depthView, rtW, rtH);
      }
    }

    let csmMats = null;
    if (csmEnabled) {
      csmMats = csm.renderCascades(enc, { camPos3, camForward3: camFwdScratch, sunDir3: curSunDir, projScale, nearPlane, instanceCount: instances.length });
    }

    resolveF32.set(vp16, 0);
    if (csmMats) { resolveF32.set(csmMats[0], 16); resolveF32.set(csmMats[1], 32); resolveF32.set(csmMats[2], 48); }
    resolveU32[64] = rtW; resolveU32[65] = rtH; resolveU32[66] = curViewMode; resolveU32[67] = csmEnabled ? curShadowFilter : 0;
    resolveF32[68] = camPos3[0]; resolveF32[69] = camPos3[1]; resolveF32[70] = camPos3[2]; resolveF32[71] = curFog;
    resolveF32[72] = curSunDir[0]; resolveF32[73] = curSunDir[1]; resolveF32[74] = curSunDir[2]; resolveF32[75] = curSunInt;
    resolveF32[76] = sunColor[0]; resolveF32[77] = sunColor[1]; resolveF32[78] = sunColor[2]; resolveF32[79] = curPcfRad;
    resolveF32[80] = csm.splits[0]; resolveF32[81] = csm.splits[1]; resolveF32[82] = csm.splits[2]; resolveF32[83] = csm.shadowMapSize;
    device.queue.writeBuffer(resolveUniformGpu, 0, resolveBuf);

    const didFeedbackCopy = pagePool.recordFeedbackCopy(enc, frameCounter);
    const doReadback = !readbackInFlight && (frameCounter % 20 === 2);
    if (doReadback) {
      enc.copyBufferToBuffer(pagePool.cullFeedbackGpu, 0, readbackGpu, 0, 32);
      enc.copyBufferToBuffer(indirectArgsBGpu, 0, readbackGpu, 32, 16);
      enc.copyBufferToBuffer(tileDispatchGpu, 0, readbackGpu, 48, 16);
    }
    const rPass = enc.beginRenderPass({
      ...(tsFrame ? { timestampWrites: tsFrame.passWrites('resolve') } : {}),
      colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0.14, g: 0.24, b: 0.38, a: 1 } }],
    });
    rPass.setPipeline(resolvePipeline); rPass.setBindGroup(0, resolveBindGroup); rPass.draw(3, 1, 0, 0); rPass.end();
    const didTsResolve = tsFrame ? tsFrame.resolve(enc) : false;
    device.queue.submit([enc.finish()]);
    tsFrame?.pollAfterSubmit(didTsResolve);
    inFlightFrames += 1;
    const submitTs = typeof performance !== 'undefined' ? performance.now() : 0;
    device.queue.onSubmittedWorkDone?.().then(() => {
      inFlightFrames = Math.max(0, inFlightFrames - 1); completedGpuFrames += 1;
      if (submitTs > 0) lastGpuLatencyMs = Math.max(0, performance.now() - submitTs);
    }, () => { inFlightFrames = Math.max(0, inFlightFrames - 1); });
    pagePool.pollFeedbackAfterSubmit(didFeedbackCopy);
    if (doReadback) {
      readbackInFlight = true;
      readbackGpu.mapAsync(GPUMapMode.READ).then(() => {
        if (!disposed) {
          const u = new Uint32Array(readbackGpu.getMappedRange());
          lastPhase1Visible = u[1]; lastPhase1Occluded = u[7]; lastPhase2Recovered = u[9]; lastTaskTiles = u[12];
          readbackGpu.unmap();
        }
        readbackInFlight = false;
      }).catch(() => { readbackInFlight = false; });
    }
    return { submitted: true, inFlightFrames, completedGpuFrames };
  }

  function applyOriginShift(dx, dy, dz) {
    if (disposed || deviceLost) return;
    const sx = Number(dx) || 0, sy = Number(dy) || 0, sz = Number(dz) || 0;
    for (let i = 0; i < instances.length; i += 1) { const o = i * 8; instF32[o] += sx; instF32[o + 1] += sy; instF32[o + 2] += sz; }
    device.queue.writeBuffer(instanceGpu, 0, new Uint8Array(instData));
  }

  function setErrorThresholdPx(px) { curErrorPx = Math.max(0.25, Math.min(16, Number(px) || 1.0)); }
  function setHiZEnabled(flag) { hiZEnabled = Boolean(flag && hiZ); }
  function setCsmEnabled(flag) { csmEnabled = Boolean(flag); }
  function setCsmTimeSlicing(flag) { csm.setTimeSlicingEnabled(Boolean(flag)); }
  function setShadowFilterMode(name) { curShadowFilter = typeof name === 'number' ? name : (SHADOW_FILTER_MAP[name] ?? 2); }
  function setSunDirection(x, y, z) { const l = Math.hypot(x, y, z) || 1; curSunDir = [x / l, y / l, z / l]; }
  function setPcfRadius(px) { curPcfRad = Math.max(0.5, Math.min(6, Number(px) || 1.15)); }
  function setShCoeffs9(f32) { if (f32 && f32.length >= 36) resolveF32.set(f32.subarray(0, 36), 84); }
  function resetHiZ() { if (!hiZ || disposed || deviceLost) return; const enc = device.createCommandEncoder(); hiZ.clearToFar(enc); device.queue.submit([enc.finish()]); }
  function setViewMode(modeName) { const map = { lit: 0, meshlet: 1, lod: 2, normals: 3, csm: 4, uv: 5 }; curViewMode = typeof modeName === 'number' ? modeName : (map[modeName] ?? 0); }

  function getStats() {
    const totalRendered = lastPhase1Visible + lastPhase2Recovered;
    const shadowDc = csmEnabled ? csm.lastRenderedCascades : 0;
    const mainDc = (hiZEnabled && hiZ) ? 3 : 2;
    return {
      backend: 'webgpu_4b_visbuffer_texarray_ftpbr_csm_paged',
      visBufferBytesPerPixel: 4,
      pbrTextureArray: { size: pbrTexArrays.size, layers: pbrTexArrays.layerCount, mipLevels: pbrTexArrays.mipLevels },
      uniqueAssetCount: pagedMeta.meshRanges.length,
      instanceCount: instances.length,
      totalWorkPairs: totalPairs,
      emittedTaskTiles: lastTaskTiles,
      gpuVisibleClusters: totalRendered,
      phase1VisibleClusters: lastPhase1Visible,
      phase1OccludedClusters: lastPhase1Occluded,
      phase2RecoveredClusters: lastPhase2Recovered,
      hiZEnabled, hiZSupported: Boolean(hiZ),
      csmEnabled, csmTimeSlicing: csm.isTimeSlicingEnabled, shadowFilterMode: curShadowFilter,
      shadowDrawCalls: shadowDc, drawCalls: mainDc + shadowDc,
      sourceSceneLod0Tris, errorThresholdPx: curErrorPx,
      inFlightFrames, maxFramesInFlight: maxInFlight, completedGpuFrames,
      gpuLatencyMs: Number(lastGpuLatencyMs.toFixed(2)), backpressureSkips,
      gpuTiming: tsProf.getStats(), streaming: pagePool.getStats(), deviceLost,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    hiZ?.dispose(); csm?.dispose(); pagePool?.dispose(); pbrTexArrays?.dispose(); tsProf?.dispose();
    visTex?.destroy(); depthTex?.destroy(); dummyHiZTex?.destroy();
    [meshMetaGpu, clusterMetaGpu, materialGpu, instanceGpu, taskTilesGpu, tileDispatchGpu, visibleDrawsGpu, occludedCandGpu, indirectArgsBGpu, readbackGpu, cullUniformGpu, camUniformAGpu, camUniformBGpu, resolveUniformGpu].forEach((b) => b?.destroy());
    device?.destroy?.();
  }
  return {
    supported: true, renderFrame, applyOriginShift, setErrorThresholdPx, setHiZEnabled, setCsmEnabled, setCsmTimeSlicing,
    setShadowFilterMode, setSunDirection, setPcfRadius, setShCoeffs9, resetHiZ, setViewMode,
    getStreamingStats: () => pagePool.getStats(), getStats, dispose,
    get isDisposed() { return disposed; }, get isDeviceLost() { return deviceLost; },
  };
}
