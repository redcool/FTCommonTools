// WebGpuVirtualMeshRenderer.js — 真原生 WebGPU 两级 GPU-Driven VirtualMesh 渲染管线（纯 4B/px r32uint VisBuffer + 解析 ddx/ddy + 3×Texture2DArray FT_PBR + Demand-Paged GPU 页池 + Power 3/5/9-Tap CSM + 整栋 Hi-Z，FTCommonTools v0.2.5.0 · <=440L）。
// 零 Three.js/DOM 静态依赖、零跨模块 import；同时兼容内存 .ftvm[] 与 HTTP/2 Range 206 流式资产清单！

import { extractFrustumPlanes6Into } from './VirtualMeshDagSelector.js';
import { DEFAULT_FT_PBR_MATERIALS, DEFAULT_DAYLIGHT_SH9, packMaterialsToFloat32, packFtvmAssetsToGpuMegabuffer } from './VirtualMeshMegabufferPacker.js';
import { WGSL_VIRTUAL_MESH_INSTANCE_CULL_COMPUTE, WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE, WGSL_VIRTUAL_MESH_HIZ_PHASE2_COMPUTE, WGSL_VIRTUAL_MESH_VISBUFFER_VERT, WGSL_VIRTUAL_MESH_VISBUFFER_FRAG } from './VirtualMeshWgslShaders.js';
import { buildPagedAssetMetadata, createWebGpuVirtualMeshPagePool } from './WebGpuVirtualMeshPagePool.js';
import { createWebGpuVirtualMeshCsm } from './WebGpuVirtualMeshCsm.js';
import { createWebGpuVirtualMeshPbrTextureArrays } from './VirtualMeshPbrTextureArrayBuilder.js';
import { createWebGpuTimestampProfiler } from './WebGpuTimestampProfiler.js';
import { createWebGpuHdrGammaBlitPass } from './WebGpuHdrGammaBlitPass.js';
import { buildSpatialChunksFromInstances, buildHybridMegaContinentChunks, createWebGpuChunkCullSubsystem } from './WebGpuVirtualMeshChunkCull.js';
import { createWebGpuVirtualMeshSwRaster } from './WebGpuVirtualMeshSwRaster.js';
import { createWebGpuVirtualMeshImpostorPass } from './WebGpuVirtualMeshImpostorPass.js';
import { createWebGpuTileMaterialResolve } from './WebGpuTileMaterialResolve.js';
import { FT_TSR_PRESETS, getHaltonJitterPx, applyClipJitterToVp, invertMat4, mulMat4, createWebGpuFtTsrPass } from './WebGpuFtTsrPass.js';
import { createWebGpuFtFrameGenPass } from './WebGpuFtFrameGenPass.js';
import { createWebGpuClusterBvhSubsystem } from './VirtualMeshClusterBvh.js';
import { VM_FB_OFFSET } from './VmWgslCommon.js';
import { createFrameBudgetGovernor } from './FrameBudgetGovernor.js';
import { createRenderTargetGenerationPool } from './RenderTargetGenerationPool.js';

export { DEFAULT_FT_PBR_MATERIALS, packFtvmAssetsToGpuMegabuffer };

const MAX_VERTS_PER_INDIRECT_CLUSTER = 128 * 3;
const SHADOW_FILTER_MAP = Object.freeze({ off: 0, hard: 1, power3: 2, power5: 3, pcf9: 4 });

/** 创建真原生 WebGPU 三级 GPU-Driven VirtualMesh 渲染器（含 4K 瘦身 Hi-Z + FT-TSR 时域超分 + FT-FrameGen ×2 帧生成）。 */
export async function createWebGpuVirtualMeshRenderer({
  canvas, ftvmBuffers, instances = [], materials = null, errorThresholdPx = 0.75, maxVisibleClusters = 1024 * 1024,
  vramPagePoolBytes = 64 * 1024 * 1024, streamingMode = 'auto', createHiZPyramid = null, enableHiZ = true,
  enableCsm = true, csmTimeSlicing = true, shadowFilterMode = 'power3', csmShadowMapSize = 1024, csmSplits = [52, 165, 440],
  sunDirection = [0.58, 0.72, 0.38], sunIntensity = 3.1, sunColor = [1.0, 0.93, 0.80], fogDensity = 0.0022,
  impostorDist = 3000, swThresholdPx = 18.0, pcfRadiusTexels = 1.15, pbrTextureSize = 256, customPbrTextures = null,
  maxFramesInFlight = 3, onGpuFrameDone = null, targetSourceTris = 0, chunkSize = 128,
  tsrMode = 'native', enableFrameGen = false, fetchImpl = null, onDeviceLost = null, navigatorObj = globalThis.navigator,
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

  // 2. 三级 GPU 空间格子分桶（Pass -1 Chunk → Pass 0 仅展开可见 Chunk 实例 → Pass 1 Cluster DAG）
  const chunkData = Number(targetSourceTris) > 0
    ? buildHybridMegaContinentChunks({ explicitInstances: instances, meshRanges: pagedMeta.meshRanges, targetSourceTris: Number(targetSourceTris), chunkSize: Math.max(128, chunkSize), defaultMaterialCount: DEFAULT_FT_PBR_MATERIALS.length })
    : buildSpatialChunksFromInstances(instances, pagedMeta.meshRanges, { chunkSize, defaultMaterialCount: DEFAULT_FT_PBR_MATERIALS.length });
  const explicitInstCount = chunkData.explicitInstanceCount ?? chunkData.instanceCount;
  const dynSlotCount = chunkData.mode === 'hybrid_continent' ? 1048576 : 0; // 65k近CSM + 393k中3D(3km实模) + 589k远牌
  const totalInstSlots = Math.max(1, explicitInstCount + dynSlotCount);
  const instData = new ArrayBuffer(totalInstSlots * 32);
  new Uint8Array(instData).set(chunkData.instanceBytes, 0);
  const instF32 = new Float32Array(instData);
  const totalPairs = chunkData.totalPairs, sourceSceneLod0Tris = chunkData.sourceSceneLod0Tris;
  const avgInstLod0Tris = chunkData.avgLod0Tris || (sourceSceneLod0Tris / Math.max(1, chunkData.instanceCount));

  const maxTaskTiles = 1048576;
  const maxVisDraws = Math.min(Math.max(256, totalPairs), Math.max(1024, Math.trunc(maxVisibleClusters)));
  const maxSwDraws = 1048560, maxImpostors = 589824;
  const instanceGpu = makeBuf(new Uint8Array(instData), GPUBufferUsage.STORAGE);
  const taskTilesGpu = device.createBuffer({ size: maxTaskTiles * 16, usage: GPUBufferUsage.STORAGE });
  const tileDispatchGpu = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
  const visibleDrawsGpu = device.createBuffer({ size: (maxVisDraws * 2 + maxSwDraws) * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const occludedCandGpu = device.createBuffer({ size: (maxVisDraws + maxImpostors) * 8, usage: GPUBufferUsage.STORAGE });
  const indirectArgsBGpu = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
  const readbackGpu = device.createBuffer({ size: 160, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const cullUniformGpu = device.createBuffer({ size: 288, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const camUniformAGpu = device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const camUniformBGpu = device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const resolveUniformGpu = device.createBuffer({ size: 480, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const pbrTexArrays = createWebGpuVirtualMeshPbrTextureArrays(device, { size: pbrTextureSize, customTextures: customPbrTextures });
  const hdrGammaBlit = createWebGpuHdrGammaBlitPass(device, format);
  const clusterBvh = createWebGpuClusterBvhSubsystem({ device, bvhNodeBytes: pagedMeta.bvhNodeBytes, cullUniformGpu, instanceGpu, pageTableGpu: pagePool.pageTableGpu, leafTaskTilesGpu: taskTilesGpu, leafDispatchGpu: tileDispatchGpu, cullFeedbackGpu: pagePool.cullFeedbackGpu, maxQueueItems: maxTaskTiles, maxLeafTiles: maxTaskTiles, maxPasses: Math.max(5, Math.min(8, pagedMeta.bvhMaxDepth || 5)) });
  const chunkCull = createWebGpuChunkCullSubsystem({ device, chunkData, cullUniformGpu, meshMetaGpu, instanceGpu, taskTilesGpu: clusterBvh.rootQueueGpu, tileDispatchGpu: clusterBvh.rootDispatchGpu, occludedCandGpu, cullFeedbackGpu: pagePool.cullFeedbackGpu });

  const instanceCullPipeline = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_INSTANCE_CULL_COMPUTE }), entryPoint: 'main' } });
  const cullPipeline = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE }), entryPoint: 'main' } });
  const phase2Pipeline = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_HIZ_PHASE2_COMPUTE }), entryPoint: 'main' } });
  const visPipeline = device.createRenderPipeline({
    layout: 'auto', vertex: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_VISBUFFER_VERT }), entryPoint: 'main' },
    fragment: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_VISBUFFER_FRAG }), entryPoint: 'main', targets: [{ format: 'r32uint' }] },
    primitive: { topology: 'triangle-list', cullMode: 'back' }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
  });

  const hiZ = typeof createHiZPyramid === 'function' ? createHiZPyramid({ device, reverseZ: true, maxBaseWidth: 1024, maxBaseHeight: 512 }) : null;
  const dummyHiZTex = device.createTexture({ size: [1, 1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: dummyHiZTex }, new Float32Array([0.0]), { bytesPerRow: 4 }, [1, 1, 1]);
  const dummyHiZView = dummyHiZTex.createView();

  const csm = createWebGpuVirtualMeshCsm({ device, instanceCullPipeline, meshesGpu: meshMetaGpu, instancesGpu: instanceGpu, clustersGpu: clusterMetaGpu, verticesGpu: pagePool.vertexPoolGpu, indicesGpu: pagePool.indexPoolGpu, pageTableGpu: pagePool.pageTableGpu, dummyHiZView, maxTaskTiles, maxShadowDraws: Math.min(maxVisDraws, 1048576), shadowMapSize: csmShadowMapSize, splits: csmSplits, enableTimeSlicing: csmTimeSlicing });
  const swRaster = createWebGpuVirtualMeshSwRaster({ device, clusterMetaGpu, instanceGpu, visibleDrawsGpu, swDrawOffset: maxVisDraws * 2, vertexPoolGpu: pagePool.vertexPoolGpu, indexPoolGpu: pagePool.indexPoolGpu, pageTableGpu: pagePool.pageTableGpu, maxSwDraws });
  const impostorPass = createWebGpuVirtualMeshImpostorPass({ device, hdrFormat: hdrGammaBlit.hdrFormat, meshMetaGpu, instanceGpu, occludedCandGpu, materialGpu, impPairOffset: maxVisDraws, archetypeCount: pagedMeta.meshRanges.length, materials: materials || DEFAULT_FT_PBR_MATERIALS, maxImpostors });
  const tileResolve = createWebGpuTileMaterialResolve({ device, resolveUniformGpu, clusterMetaGpu, instanceGpu, visibleDrawsGpu, vertexPoolGpu: pagePool.vertexPoolGpu, indexPoolGpu: pagePool.indexPoolGpu, pageTableGpu: pagePool.pageTableGpu, materialGpu, csmArrayView: csm.csmArrayView, shadowCmpSampler: csm.shadowCmpSampler, pbrTexArrays });

  const tsrPass = createWebGpuFtTsrPass({ device });
  const frameGenPass = createWebGpuFtFrameGenPass({ device });
  const visBindGroupA = device.createBindGroup({
    layout: visPipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: camUniformAGpu } }, { binding: 1, resource: { buffer: clusterMetaGpu } }, { binding: 2, resource: { buffer: instanceGpu } }, { binding: 3, resource: { buffer: visibleDrawsGpu } }, { binding: 4, resource: { buffer: pagePool.vertexPoolGpu } }, { binding: 5, resource: { buffer: pagePool.indexPoolGpu } }, { binding: 6, resource: { buffer: pagePool.pageTableGpu } }],
  });
  const visBindGroupB = device.createBindGroup({
    layout: visPipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: camUniformBGpu } }, { binding: 1, resource: { buffer: clusterMetaGpu } }, { binding: 2, resource: { buffer: instanceGpu } }, { binding: 3, resource: { buffer: visibleDrawsGpu } }, { binding: 4, resource: { buffer: pagePool.vertexPoolGpu } }, { binding: 5, resource: { buffer: pagePool.indexPoolGpu } }, { binding: 6, resource: { buffer: pagePool.pageTableGpu } }],
  });

  const rtPool = createRenderTargetGenerationPool({ device });
  let cullBindGroup = null, phase2BindGroup = null, boundHiZView = null;

  function rebuildHiZBindGroups(hiZView) {
    if (boundHiZView === hiZView && cullBindGroup) return;
    boundHiZView = hiZView;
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

  function ensureTargets(rw, rh, ow = rw, oh = rh) {
    const { rtChanged, outChanged } = rtPool.ensureSize(rw, rh, ow, oh);
    if (outChanged) { tsrPass.ensureSize(rtPool.outWidth, rtPool.outHeight); frameGenPass.ensureSize(rtPool.outWidth, rtPool.outHeight); }
    if (rtChanged) {
      swRaster.ensureSize(rtPool.rtWidth, rtPool.rtHeight, rtPool.depthView);
      if (hiZ) { hiZ.ensureSize(rtPool.rtWidth, rtPool.rtHeight); const clrEnc = device.createCommandEncoder(); hiZ.clearToFar(clrEnc); device.queue.submit([clrEnc.finish()]); }
      rebuildHiZBindGroups(hiZ?.getTextureView() || dummyHiZView);
      hasPrevVp = false; tsrPass.resetHistory(); frameGenPass.reset();
    }
    hdrGammaBlit.ensureSize(rtPool.rtWidth, rtPool.rtHeight, rtPool.outWidth, rtPool.outHeight);
  }

  const cullUniformCpu = new Float32Array(72), prevVpCpu = new Float32Array(16), prevHiZVpCpu = new Float32Array(16), jitterVpScratch = new Float32Array(16), invVpScratch = new Float32Array(16), currToPrevScratch = new Float32Array(16);
  const frustumScratch = new Float32Array(24), camFwdScratch = new Float32Array(3), camRightScratch = new Float32Array(3), prevCamPos = new Float32Array(3), prevCamFwd = new Float32Array(3);
  let hasPrevVp = false, curTsrMode = FT_TSR_PRESETS[tsrMode] ? tsrMode : 'native', curFrameGen = Boolean(enableFrameGen);
  let generatedGpuFrames = 0, hasPendingInterp = false, lastFinalHdrView = null;
  const camUniformABuf = new ArrayBuffer(80), camUniformAF32 = new Float32Array(camUniformABuf), camUniformAU32 = new Uint32Array(camUniformABuf);
  const camUniformBBuf = new ArrayBuffer(80), camUniformBF32 = new Float32Array(camUniformBBuf), camUniformBU32 = new Uint32Array(camUniformBBuf);
  camUniformAU32[16] = 0; camUniformAU32[17] = maxVisDraws; camUniformBU32[16] = maxVisDraws; camUniformBU32[17] = maxVisDraws;
  const resetIndirectCpu = new Uint32Array([MAX_VERTS_PER_INDIRECT_CLUSTER, 0, 0, 0]);
  const resetCullFbHeadCpu = new Uint32Array([MAX_VERTS_PER_INDIRECT_CLUSTER, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1, 0, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const resetDispCpu = new Uint32Array([0, 1, 1, 0]);
  const resolveBuf = new ArrayBuffer(480);
  const resolveF32 = new Float32Array(resolveBuf), resolveU32 = new Uint32Array(resolveBuf);
  resolveF32.set(DEFAULT_DAYLIGHT_SH9, 84);

  let curErrorPx = Math.max(0.25, Number(errorThresholdPx) || 1.0);
  const budgetGovernor = createFrameBudgetGovernor();
  let readbackSeq = 0;
  let curViewMode = 0, hiZEnabled = Boolean(enableHiZ && hiZ), csmEnabled = Boolean(enableCsm);
  let curShadowFilter = SHADOW_FILTER_MAP[shadowFilterMode] ?? 2; // 默认 Power 3-Tap
  let curSunDir = [sunDirection[0], sunDirection[1], sunDirection[2]];
  let curSunInt = Number(sunIntensity) || 3.1, curFog = Math.max(0, Number(fogDensity ?? 0.0022)), curPcfRad = Number(pcfRadiusTexels) || 1.15;
  let curImpDist = Math.max(200, Number(impostorDist) || 3000), curSwPx = Math.max(4, Number(swThresholdPx) || 18.0);
  let lastPhase1Visible = 0, lastPhase1Occluded = 0, lastPhase2Recovered = 0, lastTaskTiles = 0, lastSwClusters = 0, lastImpostors = 0;
  let lastInFrustumInsts = 0, lastRenderedHwTris = 0, lastRenderedSwTris = 0, lastVisibleChunks = 0, lastChunkHiZCulled = 0;
  let lastInstSurviving = 0, lastInstHiZCulled = 0, lastDagTestedClusters = 0, lastNearDynInsts = 0, lastOverflowFlags = 0;
  let readbackInFlight = false, frameCounter = 0, disposed = false;
  const maxInFlight = Math.max(1, Math.min(4, Math.trunc(Number(maxFramesInFlight) || 2)));
  let inFlightFrames = 0, completedGpuFrames = 0, backpressureSkips = 0, lastGpuLatencyMs = 0;

  function renderFrame({ vp16, camPos3, camForward3 = null, projScale, nearPlane = 0.5, width = canvas.width, height = canvas.height, presentToBackbuffer = true, onGammaOverlay = null }) {
    if (disposed || deviceLost) return { submitted: false, reason: 'disposed', inFlightFrames };
    if (inFlightFrames >= maxInFlight) { backpressureSkips += 1; return { submitted: false, reason: 'gpu_backpressure', inFlightFrames }; }
    const scale = FT_TSR_PRESETS[curTsrMode] ?? 1.0, tsrOn = scale < 0.99;
    const reqOw = Math.max(1, Math.trunc(width)), reqOh = Math.max(1, Math.trunc(height));
    const reqRw = tsrOn ? Math.max(64, Math.round(reqOw * scale)) : reqOw;
    const reqRh = tsrOn ? Math.max(64, Math.round(reqOh * scale)) : reqOh;
    ensureTargets(reqRw, reqRh, reqOw, reqOh);
    const rtW = rtPool.rtWidth, rtH = rtPool.rtHeight, outW = rtPool.outWidth, outH = rtPool.outHeight;
    const visView = rtPool.visView, depthView = rtPool.depthView;
    frameCounter += 1;
    const effProjScale = projScale * (rtH / Math.max(1, outH));
    const jitterPx = tsrOn ? getHaltonJitterPx(frameCounter) : [0, 0];
    const effVp = tsrOn ? applyClipJitterToVp(vp16, (jitterPx[0] * 2) / rtW, (-jitterPx[1] * 2) / rtH, jitterVpScratch) : vp16;
    mulMat4(hasPrevVp ? prevVpCpu : vp16, invertMat4(vp16, invVpScratch), currToPrevScratch);

    if (camForward3) { camFwdScratch[0] = camForward3[0]; camFwdScratch[1] = camForward3[1]; camFwdScratch[2] = camForward3[2]; }
    else { const fl = Math.hypot(vp16[3], vp16[7], vp16[11]) || 1; camFwdScratch[0] = vp16[3] / fl; camFwdScratch[1] = vp16[7] / fl; camFwdScratch[2] = vp16[11] / fl; }
    const rx = -camFwdScratch[2], rz = camFwdScratch[0], rl = Math.hypot(rx, rz);
    if (rl > 1e-4) { camRightScratch[0] = rx / rl; camRightScratch[1] = 0; camRightScratch[2] = rz / rl; }
    else { const vx = vp16[0], vy = vp16[4], vz = vp16[8], vl = Math.hypot(vx, vy, vz); if (vl > 1e-4) { camRightScratch[0] = vx / vl; camRightScratch[1] = vy / vl; camRightScratch[2] = vz / vl; } else { camRightScratch[0] = 1; camRightScratch[1] = 0; camRightScratch[2] = 0; } }
    const camMovedFast = !hasPrevVp || Math.hypot(camPos3[0] - prevCamPos[0], camPos3[1] - prevCamPos[1], camPos3[2] - prevCamPos[2]) > 1.2 || (camFwdScratch[0] * prevCamFwd[0] + camFwdScratch[1] * prevCamFwd[1] + camFwdScratch[2] * prevCamFwd[2]) < 0.996;
    prevCamPos[0] = camPos3[0]; prevCamPos[1] = camPos3[1]; prevCamPos[2] = camPos3[2];
    prevCamFwd[0] = camFwdScratch[0]; prevCamFwd[1] = camFwdScratch[1]; prevCamFwd[2] = camFwdScratch[2];

    const hiZDims = hiZ?.getDims();
    const useHiZThisFrame = Boolean(hiZEnabled && hiZ && hiZDims?.hasValidDepth && hasPrevVp);
    const effErrorPx = budgetGovernor.getEffectiveErrorPx(curErrorPx);
    const effSwPx = rtH >= 1800 ? Math.min(curSwPx, 12.0) : curSwPx;
    cullUniformCpu.set(effVp, 0);
    cullUniformCpu.set(hasPrevVp ? prevHiZVpCpu : effVp, 16);
    cullUniformCpu[32] = camPos3[0]; cullUniformCpu[33] = camPos3[1]; cullUniformCpu[34] = camPos3[2]; cullUniformCpu[35] = effProjScale;
    cullUniformCpu[36] = effErrorPx; cullUniformCpu[37] = nearPlane; cullUniformCpu[38] = explicitInstCount; cullUniformCpu[39] = maxVisDraws;
    extractFrustumPlanes6Into(effVp, frustumScratch);
    cullUniformCpu.set(frustumScratch, 40);
    cullUniformCpu[64] = useHiZThisFrame ? hiZDims.width : 0; cullUniformCpu[65] = useHiZThisFrame ? hiZDims.height : 0;
    cullUniformCpu[66] = useHiZThisFrame ? Math.max(0, hiZDims.mipCount - 1) : 0; cullUniformCpu[67] = maxTaskTiles;
    cullUniformCpu[68] = curImpDist; cullUniformCpu[69] = effSwPx; cullUniformCpu[70] = 0; cullUniformCpu[71] = 0;
    prevVpCpu.set(vp16, 0); prevHiZVpCpu.set(effVp, 0); hasPrevVp = true;

    device.queue.writeBuffer(cullUniformGpu, 0, cullUniformCpu);
    camUniformAF32.set(effVp, 0); camUniformBF32.set(effVp, 0);
    device.queue.writeBuffer(camUniformAGpu, 0, camUniformABuf);
    device.queue.writeBuffer(camUniformBGpu, 0, camUniformBBuf);
    device.queue.writeBuffer(tileDispatchGpu, 0, resetDispCpu);
    device.queue.writeBuffer(pagePool.cullFeedbackGpu, 0, resetCullFbHeadCpu);
    device.queue.writeBuffer(indirectArgsBGpu, 0, resetIndirectCpu);

    const enc = device.createCommandEncoder();
    const tsFrame = tsProf.beginFrame(frameCounter);

    // 清零 2MB 近景阴影槽 + 2MB SW 软光栅哨兵槽（0.004ms）杜绝旧帧幽灵阴影与尾槽越界，再执行三级 GPU 剔除！
    if (dynSlotCount > 0) enc.clearBuffer(instanceGpu, explicitInstCount * 32, 65536 * 32);
    enc.clearBuffer(visibleDrawsGpu, maxVisDraws * 2 * 8, maxSwDraws * 8);
    clusterBvh.encodeResetRootQueue(enc);
    chunkCull.encodePasses(enc, boundHiZView || dummyHiZView, tsFrame);
    clusterBvh.encodeTraverse(enc, tsFrame);
    const cPass1 = enc.beginComputePass(tsFrame ? { timestampWrites: tsFrame.passWrites('cull') } : undefined);
    cPass1.setPipeline(cullPipeline); cPass1.setBindGroup(0, cullBindGroup); cPass1.dispatchWorkgroupsIndirect(tileDispatchGpu, 0); cPass1.end();

    const vPass1 = enc.beginRenderPass({
      ...(tsFrame ? { timestampWrites: tsFrame.passWrites('vis') } : {}),
      colorAttachments: [{ view: visView, clearValue: { r: 0xffffffff, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }],
      depthStencilAttachment: { view: depthView, depthClearValue: 0.0, depthLoadOp: 'clear', depthStoreOp: 'store' },
    });
    vPass1.setPipeline(visPipeline); vPass1.setBindGroup(0, visBindGroupA); vPass1.drawIndirect(pagePool.cullFeedbackGpu, VM_FB_OFFSET.PHASE1_DRAW); vPass1.end();

    // 两阶段严密合流：SW Pass A 先写深度 → 合流 HW+SW 建完整 curHiZ → Phase 2 零冗余补画 → SW Pass B 复验最新 hwDepth 写 Vis！
    swRaster.encodeDepth(enc, effVp, pagePool.cullFeedbackGpu, VM_FB_OFFSET.SW_DISPATCH, tsFrame);
    if (hiZEnabled && hiZ) {
      hiZ.buildFromDepth(enc, depthView, rtW, rtH, swRaster.getSwDepthBuffer());
      if (useHiZThisFrame) {
        const cPass2 = enc.beginComputePass(); cPass2.setPipeline(phase2Pipeline); cPass2.setBindGroup(0, phase2BindGroup); cPass2.dispatchWorkgroupsIndirect(pagePool.cullFeedbackGpu, VM_FB_OFFSET.PHASE2_DISPATCH); cPass2.end();
        const vPass2 = enc.beginRenderPass({ colorAttachments: [{ view: visView, loadOp: 'load', storeOp: 'store' }], depthStencilAttachment: { view: depthView, depthLoadOp: 'load', depthStoreOp: 'store' } });
        vPass2.setPipeline(visPipeline); vPass2.setBindGroup(0, visBindGroupB); vPass2.drawIndirect(indirectArgsBGpu, 0); vPass2.end();
        // 4K 瘦身：仅相机位移/转向时重建第 2 遍 Hi-Z，静态与 TSR Halton 亚像素抖动复用首遍 Hi-Z 直接省半！
        if (camMovedFast) hiZ.buildFromDepth(enc, depthView, rtW, rtH, swRaster.getSwDepthBuffer());
      }
    }
    swRaster.encodeVis(enc, pagePool.cullFeedbackGpu, VM_FB_OFFSET.SW_DISPATCH, tsFrame);

    let csmMats = null;
    if (csmEnabled) {
      const csmInstCount = explicitInstCount + (dynSlotCount > 0 ? 65536 : 0);
      csmMats = csm.renderCascades(enc, { camPos3, camForward3: camFwdScratch, sunDir3: curSunDir, projScale: effProjScale, nearPlane, instanceCount: csmInstCount });
    }

    resolveF32.set(effVp, 0);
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
      enc.copyBufferToBuffer(pagePool.cullFeedbackGpu, 0, readbackGpu, 0, VM_FB_OFFSET.HEADER_BYTES);
      enc.copyBufferToBuffer(indirectArgsBGpu, 0, readbackGpu, VM_FB_OFFSET.HEADER_BYTES, 16);
      enc.copyBufferToBuffer(tileDispatchGpu, 0, readbackGpu, VM_FB_OFFSET.HEADER_BYTES + 16, 16);
    }
    // Wave C：8×8 Tile Compute 材质分拣延迟着色（合流 HW+SW VisBuffer → Linear HDR）+ 极远距 Impostor → Gamma/UI → Backbuffer Blit！
    tileResolve.encode(enc, rtW, rtH, { hwVisView: visView, swVisBuf: swRaster.getSwVisBuffer(), hdrStorageView: hdrGammaBlit.getHdrView() }, tsFrame);
    impostorPass.encode(enc, hdrGammaBlit.getHdrView(), depthView, pagePool.cullFeedbackGpu, VM_FB_OFFSET.IMPOSTOR_DRAW, {
      vp16: effVp, camPos3, camRight3: camRightScratch, sunDir3: curSunDir, sunColor3: sunColor, sunIntensity: curSunInt, fogDensity: curFog, impostorDist: curImpDist, viewMode: curViewMode, swVisBuf: swRaster.getSwVisBuffer(), width: rtW,
    });
    let finalHdrView = hdrGammaBlit.getHdrView(), finalHdrTex = hdrGammaBlit.getHdrTexture();
    if (tsrOn) {
      const tsrOut = tsrPass.encode(enc, { renderW: rtW, renderH: rtH, currHdrView: finalHdrView, hwDepthView: depthView, swDepthBuf: swRaster.getSwDepthBuffer(), currToPrevMat: currToPrevScratch, jitterPx, tsFrame });
      if (tsrOut) { finalHdrView = tsrOut.outputView; finalHdrTex = tsrOut.outputTexture; }
    }
    lastFinalHdrView = finalHdrView;
    if (curFrameGen) {
      if (frameGenPass.hasPrevFrame) {
        const fgView = frameGenPass.encodeInterpolate(enc, { renderW: rtW, renderH: rtH, currHdrView: finalHdrView, hwDepthView: depthView, swDepthBuf: swRaster.getSwDepthBuffer(), currToPrevMat: currToPrevScratch, t: 0.5 });
        if (fgView) { generatedGpuFrames += 1; hasPendingInterp = true; }
      }
      frameGenPass.captureCurrentAsPrev(enc, finalHdrTex);
    }
    hdrGammaBlit.encodeHdrToGamma(enc, onGammaOverlay, undefined, finalHdrView);
    if (presentToBackbuffer) hdrGammaBlit.encodeBlitToBackbuffer(enc, ctx.getCurrentTexture().createView());
    const didTsResolve = tsFrame ? tsFrame.resolve(enc) : false;
    device.queue.submit([enc.finish()]);
    tsFrame?.pollAfterSubmit(didTsResolve);
    inFlightFrames += 1;
    const submitTs = typeof performance !== 'undefined' ? performance.now() : 0;
    device.queue.onSubmittedWorkDone?.().then(() => {
      inFlightFrames = Math.max(0, inFlightFrames - 1); completedGpuFrames += 1;
      if (submitTs > 0) lastGpuLatencyMs = Math.max(0, performance.now() - submitTs);
      onGpuFrameDone?.();
    }, () => { inFlightFrames = Math.max(0, inFlightFrames - 1); onGpuFrameDone?.(); });
    pagePool.pollFeedbackAfterSubmit(didFeedbackCopy);
    if (doReadback) {
      readbackInFlight = true;
      readbackGpu.mapAsync(GPUMapMode.READ).then(() => {
        if (!disposed) {
          const u = new Uint32Array(readbackGpu.getMappedRange());
          lastPhase1Visible = u[1]; lastPhase1Occluded = u[7]; lastSwClusters = Math.min(u[11], maxSwDraws); lastImpostors = Math.min(u[13], maxImpostors);
          lastInFrustumInsts = u[16]; lastRenderedHwTris = u[17]; lastRenderedSwTris = u[18];
          lastVisibleChunks = u[19] & 0xffff; lastChunkHiZCulled = u[19] >>> 16;
          lastNearDynInsts = Math.min(65536, u[20]); lastInstSurviving = u[22]; lastInstHiZCulled = u[23];
          lastDagTestedClusters = u[24]; lastOverflowFlags = u[25]; lastPhase2Recovered = u[33]; lastTaskTiles = u[39];
          readbackSeq += 1;
          budgetGovernor.onReadback({
            overflowFlags: lastOverflowFlags,
            taskTiles: lastTaskTiles, maxTaskTiles,
            swClusters: lastSwClusters, maxSwDraws,
            hwClusters: lastPhase1Visible + lastPhase2Recovered, maxVisDraws,
          }, readbackSeq);
          readbackGpu.unmap();
        }
        readbackInFlight = false;
      }).catch(() => { readbackInFlight = false; });
    }
    return { submitted: true, inFlightFrames, completedGpuFrames };
  }

  function presentLastFrameToBackbuffer() {
    if (disposed || deviceLost || !hdrGammaBlit.getGammaView()) return false;
    const enc = device.createCommandEncoder();
    if (curFrameGen && hasPendingInterp && frameGenPass.getInterpView()) {
      hasPendingInterp = false;
      hdrGammaBlit.encodeHdrToGamma(enc, null, undefined, frameGenPass.getInterpView());
    } else if (curFrameGen && lastFinalHdrView) {
      hdrGammaBlit.encodeHdrToGamma(enc, null, undefined, lastFinalHdrView);
    }
    hdrGammaBlit.encodeBlitToBackbuffer(enc, ctx.getCurrentTexture().createView());
    device.queue.submit([enc.finish()]);
    return true;
  }

  function applyOriginShift(dx, dy, dz) {
    if (disposed || deviceLost) return;
    const sx = Number(dx) || 0, sy = Number(dy) || 0, sz = Number(dz) || 0;
    for (let i = 0; i < explicitInstCount; i += 1) { const o = i * 8; instF32[o] += sx; instF32[o + 1] += sy; instF32[o + 2] += sz; }
    device.queue.writeBuffer(instanceGpu, 0, new Uint8Array(instData, 0, explicitInstCount * 32));
    chunkCull.applyOriginShift(sx, sy, sz);
    hasPrevVp = false; tsrPass.resetHistory(); frameGenPass.reset();
  }

  function setTsrMode(mode) { const m = FT_TSR_PRESETS[mode] ? mode : 'native'; if (m !== curTsrMode) { curTsrMode = m; tsrPass.resetHistory(); frameGenPass.reset(); } }
  function setFrameGenEnabled(flag) { curFrameGen = Boolean(flag); hasPendingInterp = false; frameGenPass.reset(); }

  function setErrorThresholdPx(px) { curErrorPx = Math.max(0.25, Math.min(16, Number(px) || 1.0)); budgetGovernor.reset(); }
  function setHiZEnabled(flag) { hiZEnabled = Boolean(flag && hiZ); }
  function setCsmEnabled(flag) { csmEnabled = Boolean(flag); }
  function setCsmTimeSlicing(flag) { csm.setTimeSlicingEnabled(Boolean(flag)); }
  function setShadowFilterMode(name) { curShadowFilter = typeof name === 'number' ? name : (SHADOW_FILTER_MAP[name] ?? 2); }
  function setSunDirection(x, y, z) { const l = Math.hypot(x, y, z) || 1; curSunDir = [x / l, y / l, z / l]; }
  function setFogDensity(d) { curFog = Math.max(0, Math.min(0.05, Number(d) || 0)); }
  function setImpostorDistance(m) { curImpDist = Math.max(200, Math.min(10000, Number(m) || 3000)); }
  function setSwThresholdPx(px) { curSwPx = Math.max(4, Math.min(40, Number(px) || 18)); }
  function setPcfRadius(px) { curPcfRad = Math.max(0.5, Math.min(6, Number(px) || 1.15)); }
  function setShCoeffs9(f32) { if (f32 && f32.length >= 36) resolveF32.set(f32.subarray(0, 36), 84); }
  function resetHiZ() { if (!hiZ || disposed || deviceLost) return; const enc = device.createCommandEncoder(); hiZ.clearToFar(enc); device.queue.submit([enc.finish()]); }
  function setViewMode(modeName) { const map = { lit: 0, meshlet: 1, lod: 2, normals: 3, csm: 4, uv: 5, hybrid: 6, material: 7 }; curViewMode = typeof modeName === 'number' ? modeName : (map[modeName] ?? 0); }

  function getStats() {
    const totalRendered = lastPhase1Visible + lastPhase2Recovered + lastSwClusters;
    const shadowDc = csmEnabled ? csm.lastRenderedCascades : 0;
    const mainDc = (hiZEnabled && hiZ) ? 3 : 2;
    return {
      backend: 'webgpu_3level_chunk_hw_sw_tile_impostor_hdr_gamma', visBufferBytesPerPixel: 4,
      pbrTextureArray: { size: pbrTexArrays.size, layers: pbrTexArrays.layerCount, mipLevels: pbrTexArrays.mipLevels },
      uniqueAssetCount: pagedMeta.meshRanges.length, chunkCount: chunkData.chunkCount, chunkMode: chunkData.mode,
      instanceCount: chunkData.instanceCount, totalWorkPairs: totalPairs, emittedTaskTiles: lastTaskTiles,
      gpuVisibleClusters: totalRendered, hwVisibleClusters: lastPhase1Visible + lastPhase2Recovered,
      swRasterClusters: lastSwClusters, impostorCount: lastImpostors,
      phase1VisibleClusters: lastPhase1Visible, phase1OccludedClusters: lastPhase1Occluded, phase2RecoveredClusters: lastPhase2Recovered,
      visibleChunks: lastVisibleChunks, chunkHiZCulled: lastChunkHiZCulled,
      frustumInstances: lastInFrustumInsts, instSurviving: lastInstSurviving, instHiZCulled: lastInstHiZCulled,
      dagTestedClusters: lastDagTestedClusters, overflowFlags: lastOverflowFlags, frustumSourceTris: Math.round(lastInFrustumInsts * avgInstLod0Tris),
      renderedHwTris: lastRenderedHwTris, renderedSwTris: lastRenderedSwTris,
      renderedImpostorTris: lastImpostors * 2, renderedTotalTris: lastRenderedHwTris + lastRenderedSwTris + lastImpostors * 2,
      hiZEnabled, hiZSupported: Boolean(hiZ), csmEnabled, csmTimeSlicing: csm.isTimeSlicingEnabled,
      shadowFilterMode: curShadowFilter, shadowDrawCalls: shadowDc, drawCalls: mainDc + shadowDc,
      sourceSceneLod0Tris, errorThresholdPx: curErrorPx, autoTauMul: Number(budgetGovernor.getMultiplier().toFixed(3)), inFlightFrames, maxFramesInFlight: maxInFlight,
      completedGpuFrames, generatedGpuFrames, tsrMode: curTsrMode, renderScale: FT_TSR_PRESETS[curTsrMode] ?? 1.0,
      frameGenEnabled: curFrameGen, renderWidth: rtPool.rtWidth, renderHeight: rtPool.rtHeight, outputWidth: rtPool.outWidth, outputHeight: rtPool.outHeight, rtGeneration: rtPool.rtGeneration,
      gpuLatencyMs: Number(lastGpuLatencyMs.toFixed(2)), backpressureSkips,
      gpuTiming: tsProf.getStats(), streaming: pagePool.getStats(), deviceLost,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    hiZ?.dispose(); csm?.dispose(); pagePool?.dispose(); pbrTexArrays?.dispose(); tsProf?.dispose(); hdrGammaBlit?.dispose(); chunkCull?.dispose(); clusterBvh?.dispose(); swRaster?.dispose(); impostorPass?.dispose(); tileResolve?.dispose(); tsrPass?.dispose(); frameGenPass?.dispose(); rtPool?.dispose();
    dummyHiZTex?.destroy();
    [meshMetaGpu, clusterMetaGpu, materialGpu, instanceGpu, taskTilesGpu, tileDispatchGpu, visibleDrawsGpu, occludedCandGpu, indirectArgsBGpu, readbackGpu, cullUniformGpu, camUniformAGpu, camUniformBGpu, resolveUniformGpu].forEach((b) => b?.destroy());
    device?.destroy?.();
  }
  return {
    supported: true, renderFrame, presentLastFrameToBackbuffer, applyOriginShift, setErrorThresholdPx, setHiZEnabled, setCsmEnabled, setCsmTimeSlicing,
    setShadowFilterMode, setSunDirection, setFogDensity, setImpostorDistance, setSwThresholdPx, setPcfRadius, setShCoeffs9, resetHiZ, setViewMode,
    setTsrMode, setFrameGenEnabled, getStreamingStats: () => pagePool.getStats(), getStats, dispose,
    get isDisposed() { return disposed; }, get isDeviceLost() { return deviceLost; },
  };
}
