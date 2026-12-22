// WebGpuVirtualMeshRenderer.js — 真原生 WebGPU VirtualMesh 渲染管线（2D Dispatch + 注入式 @ft/common/gpu-hiz Two-Phase 零闪帧 GPU Hi-Z + drawIndirect 硬件 r32uint VisBuffer + 全屏延迟 Resolve，FTCommonTools v0.2.1.0 · <=440L）。
// 零 Three.js/DOM 静态依赖、零跨模块 import（通过 createHiZPyramid 依赖注入消费 @ft/common/gpu-hiz）：
//   Phase 1 Compute (prevHiZ) → Phase 1 drawIndirect(A) → Build Cur Hi-Z → Phase 2 Compute (curHiZ 仅重测被挡候选) → Phase 2 drawIndirect(B 补画零闪帧) → Refresh Hi-Z → Fullscreen Resolve！

import {
  parseFtvgHeaderAndTables,
  decodeClusterFromPageBytes,
  FTVM_CLUSTER_META_BYTES,
  FTVM_CLUSTER_META_STRIDE,
} from './FtvmBinaryFormat.js';
import { extractFrustumPlanes6Into } from './VirtualMeshDagSelector.js';
import {
  WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_HIZ_PHASE2_COMPUTE,
  WGSL_VIRTUAL_MESH_VISBUFFER_VERT,
  WGSL_VIRTUAL_MESH_VISBUFFER_FRAG,
  WGSL_VIRTUAL_MESH_RESOLVE_VERT,
  WGSL_VIRTUAL_MESH_RESOLVE_FRAG,
} from './VirtualMeshWgslShaders.js';

const MAX_VERTS_PER_INDIRECT_CLUSTER = 128 * 3;
const MAX_WG_X = 32768; // 2D Dispatch: 32768 × 64 = 2,097,152 per row, 轻松突破 419 万对上限！

/** 将多份独特 .ftvm v2 二进制打包成单张统一 GPU Megabuffer（96B ClusterMeta 含 selfLodSphere/parentLodSphere）。 */
export function packFtvmAssetsToGpuMegabuffer(ftvmBuffers) {
  const meshRanges = [], allClusters = [];
  let totalVerts = 0, totalIndices = 0, totalLod0Tris = 0;

  for (let a = 0; a < ftvmBuffers.length; a += 1) {
    const raw = ftvmBuffers[a] instanceof Uint8Array ? ftvmBuffers[a] : new Uint8Array(ftvmBuffers[a]);
    const { header, pageTable, clusterMetaF32, clusterMetaU32 } = parseFtvgHeaderAndTables(raw);
    const clusterStart = allClusters.length;
    totalLod0Tris += header.totalLod0Tris;

    for (let c = 0; c < header.clusterCount; c += 1) {
      const o = c * FTVM_CLUSTER_META_STRIDE;
      const pEntry = pageTable[clusterMetaU32[o + 12]];
      const dec = decodeClusterFromPageBytes(
        raw.subarray(pEntry.byteOffset, pEntry.byteOffset + pEntry.byteLength),
        clusterMetaU32[o + 13], clusterMetaU32[o + 14], clusterMetaU32[o + 15]
      );
      allClusters.push({
        sphere: [clusterMetaF32[o], clusterMetaF32[o + 1], clusterMetaF32[o + 2], clusterMetaF32[o + 3]],
        cone: [clusterMetaF32[o + 4], clusterMetaF32[o + 5], clusterMetaF32[o + 6], clusterMetaF32[o + 7]],
        selfErr: clusterMetaF32[o + 8], parentErr: clusterMetaF32[o + 9],
        lod: Math.round(clusterMetaF32[o + 10]), groupId: Math.round(clusterMetaF32[o + 11]),
        selfLodSphere: [clusterMetaF32[o + 16], clusterMetaF32[o + 17], clusterMetaF32[o + 18], clusterMetaF32[o + 19]],
        parentLodSphere: [clusterMetaF32[o + 20], clusterMetaF32[o + 21], clusterMetaF32[o + 22], clusterMetaF32[o + 23]],
        firstIndex: totalIndices, indexCount: dec.indices.length, baseVertex: totalVerts, dec,
      });
      totalVerts += clusterMetaU32[o + 14];
      totalIndices += dec.indices.length;
    }
    meshRanges.push({ assetIndex: a, clusterStart, clusterCount: header.clusterCount, lod0Tris: header.totalLod0Tris });
  }

  const clusterMetaBuf = new ArrayBuffer(Math.max(1, allClusters.length) * FTVM_CLUSTER_META_BYTES);
  const cmF32 = new Float32Array(clusterMetaBuf);
  const cmU32 = new Uint32Array(clusterMetaBuf);
  const vertexData = new Float32Array(Math.max(1, totalVerts) * 8);
  const indexData = new Uint32Array(Math.max(1, totalIndices));

  for (let c = 0; c < allClusters.length; c += 1) {
    const clu = allClusters[c], o = c * FTVM_CLUSTER_META_STRIDE;
    cmF32[o] = clu.sphere[0]; cmF32[o + 1] = clu.sphere[1]; cmF32[o + 2] = clu.sphere[2]; cmF32[o + 3] = clu.sphere[3];
    cmF32[o + 4] = clu.cone[0]; cmF32[o + 5] = clu.cone[1]; cmF32[o + 6] = clu.cone[2]; cmF32[o + 7] = clu.cone[3];
    cmF32[o + 8] = clu.selfErr; cmF32[o + 9] = clu.parentErr; cmF32[o + 10] = clu.lod; cmF32[o + 11] = clu.groupId;
    cmU32[o + 12] = clu.firstIndex; cmU32[o + 13] = clu.indexCount; cmU32[o + 14] = clu.baseVertex; cmU32[o + 15] = clu.lod;
    cmF32[o + 16] = clu.selfLodSphere[0]; cmF32[o + 17] = clu.selfLodSphere[1]; cmF32[o + 18] = clu.selfLodSphere[2]; cmF32[o + 19] = clu.selfLodSphere[3];
    cmF32[o + 20] = clu.parentLodSphere[0]; cmF32[o + 21] = clu.parentLodSphere[1]; cmF32[o + 22] = clu.parentLodSphere[2]; cmF32[o + 23] = clu.parentLodSphere[3];
    const vCnt = clu.dec.positions.length / 3;
    for (let i = 0; i < vCnt; i += 1) {
      const vo = (clu.baseVertex + i) * 8;
      vertexData[vo] = clu.dec.positions[i * 3]; vertexData[vo + 1] = clu.dec.positions[i * 3 + 1]; vertexData[vo + 2] = clu.dec.positions[i * 3 + 2]; vertexData[vo + 3] = c;
      vertexData[vo + 4] = clu.dec.normals[i * 3]; vertexData[vo + 5] = clu.dec.normals[i * 3 + 1]; vertexData[vo + 6] = clu.dec.normals[i * 3 + 2]; vertexData[vo + 7] = clu.lod;
    }
    for (let k = 0; k < clu.dec.indices.length; k += 1) indexData[clu.firstIndex + k] = clu.dec.indices[k];
  }
  return { meshRanges, clusterCount: allClusters.length, totalVerts, totalIndices, totalLod0Tris, clusterMetaBytes: new Uint8Array(clusterMetaBuf), vertexData, indexData };
}

/** 创建真原生 WebGPU VirtualMesh 渲染器（支持注入 @ft/common/gpu-hiz 实现 Two-Phase 零闪帧 GPU Hi-Z 遮挡）。 */
export async function createWebGpuVirtualMeshRenderer({
  canvas,
  ftvmBuffers,
  instances = [],
  errorThresholdPx = 1.0,
  maxVisibleClusters = 1024 * 1024, // 1M 可见簇槽封顶（8MB/缓冲，5 亿面场景立省 >330MB 显存！）
  createHiZPyramid = null, // 注入 @ft/common/gpu-hiz 的 createWebGpuHiZPyramid，保持零跨模块 import！
  enableHiZ = true,
  onDeviceLost = null,
  navigatorObj = globalThis.navigator,
} = {}) {
  if (!navigatorObj?.gpu || !canvas) return { supported: false, reason: 'webgpu_unavailable' };
  const adapter = await navigatorObj.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) return { supported: false, reason: 'no_webgpu_adapter' };
  const reqLimits = {};
  if (adapter.limits?.maxStorageBufferBindingSize) {
    reqLimits.maxStorageBufferBindingSize = Math.min(adapter.limits.maxStorageBufferBindingSize, 512 * 1024 * 1024);
  }
  if (adapter.limits?.maxBufferSize) {
    reqLimits.maxBufferSize = Math.min(adapter.limits.maxBufferSize, 512 * 1024 * 1024);
  }
  const device = await adapter.requestDevice(Object.keys(reqLimits).length ? { requiredLimits: reqLimits } : undefined);
  let deviceLost = false;
  device.lost?.then?.((info) => { deviceLost = true; onDeviceLost?.(info); });
  device.addEventListener?.('uncapturederror', (ev) => { console.error('[WebGpuVirtualMesh]', ev?.error?.message || ev); });
  const ctx = canvas.getContext('webgpu');
  if (!ctx) return { supported: false, reason: 'no_webgpu_canvas_context' };

  const format = navigatorObj.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format, alphaMode: 'opaque' });
  const mega = packFtvmAssetsToGpuMegabuffer(ftvmBuffers);

  const makeBuf = (typedOrBytes, usage) => {
    const raw = typedOrBytes instanceof Uint8Array ? typedOrBytes : new Uint8Array(typedOrBytes.buffer, typedOrBytes.byteOffset, typedOrBytes.byteLength);
    const buf = device.createBuffer({ size: Math.max(16, (raw.byteLength + 3) & ~3), usage: usage | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(buf, 0, raw);
    return buf;
  };

  const clusterMetaGpu = makeBuf(mega.clusterMetaBytes, GPUBufferUsage.STORAGE);
  const vertexGpu = makeBuf(mega.vertexData, GPUBufferUsage.STORAGE);
  const indexGpu = makeBuf(mega.indexData, GPUBufferUsage.STORAGE);

  const instCount = Math.max(1, instances.length);
  const instData = new ArrayBuffer(instCount * 32);
  const instF32 = new Float32Array(instData);
  let totalPairs = 0, sourceSceneLod0Tris = 0;
  for (let i = 0; i < instances.length; i += 1) {
    const it = instances[i], mr = mega.meshRanges[(it.assetIndex || 0) % mega.meshRanges.length];
    totalPairs += mr.clusterCount; sourceSceneLod0Tris += mr.lod0Tris;
    const o = i * 8, ry = Number(it.rotY) || 0;
    instF32[o] = it.x || 0; instF32[o + 1] = it.y || 0; instF32[o + 2] = it.z || 0; instF32[o + 3] = it.scale || 1;
    instF32[o + 4] = ry === 0 ? 1 : Math.cos(ry); instF32[o + 5] = ry === 0 ? 0 : Math.sin(ry);
    instF32[o + 6] = mr.assetIndex; instF32[o + 7] = it.chunkId || 0;
  }
  const pairData = new Uint32Array(Math.max(1, totalPairs) * 2);
  let pCursor = 0;
  for (let i = 0; i < instances.length; i += 1) {
    const mr = mega.meshRanges[(instances[i].assetIndex || 0) % mega.meshRanges.length];
    for (let c = 0; c < mr.clusterCount; c += 1) { pairData[pCursor++] = i; pairData[pCursor++] = mr.clusterStart + c; }
  }

  const maxVisDraws = Math.min(Math.max(256, totalPairs), Math.max(1024, Math.trunc(maxVisibleClusters)));
  const instanceGpu = makeBuf(new Uint8Array(instData), GPUBufferUsage.STORAGE);
  const workPairsGpu = makeBuf(pairData, GPUBufferUsage.STORAGE);
  const visibleDrawsAGpu = device.createBuffer({ size: maxVisDraws * 8, usage: GPUBufferUsage.STORAGE });
  const visibleDrawsBGpu = device.createBuffer({ size: maxVisDraws * 8, usage: GPUBufferUsage.STORAGE });
  const occludedCandGpu = device.createBuffer({ size: maxVisDraws * 8, usage: GPUBufferUsage.STORAGE });
  const indirectArgsAGpu = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
  const indirectArgsBGpu = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
  const occludedDispatchGpu = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
  const readbackGpu = device.createBuffer({ size: 48, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const cullUniformGpu = device.createBuffer({ size: 208, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const camUniformGpu = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const resolveUniformGpu = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

  const cullPipeline = device.createComputePipeline({
    layout: 'auto', compute: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE }), entryPoint: 'main' },
  });
  const phase2Pipeline = device.createComputePipeline({
    layout: 'auto', compute: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_HIZ_PHASE2_COMPUTE }), entryPoint: 'main' },
  });
  const visPipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_VISBUFFER_VERT }), entryPoint: 'main' },
    fragment: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_VISBUFFER_FRAG }), entryPoint: 'main', targets: [{ format: 'r32uint' }, { format: 'rg16float' }] },
    primitive: { topology: 'triangle-list', cullMode: 'back' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
  });
  const resolvePipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_RESOLVE_VERT }), entryPoint: 'main' },
    fragment: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_RESOLVE_FRAG }), entryPoint: 'main', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  });

  const hiZ = typeof createHiZPyramid === 'function' ? createHiZPyramid({ device }) : null;
  const dummyHiZTex = device.createTexture({ size: [1, 1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: dummyHiZTex }, new Float32Array([1.0]), { bytesPerRow: 4 }, [1, 1, 1]);
  const dummyHiZView = dummyHiZTex.createView();

  const visBindGroupA = device.createBindGroup({
    layout: visPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: camUniformGpu } }, { binding: 1, resource: { buffer: clusterMetaGpu } },
      { binding: 2, resource: { buffer: instanceGpu } }, { binding: 3, resource: { buffer: visibleDrawsAGpu } },
      { binding: 4, resource: { buffer: vertexGpu } }, { binding: 5, resource: { buffer: indexGpu } },
    ],
  });
  const visBindGroupB = device.createBindGroup({
    layout: visPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: camUniformGpu } }, { binding: 1, resource: { buffer: clusterMetaGpu } },
      { binding: 2, resource: { buffer: instanceGpu } }, { binding: 3, resource: { buffer: visibleDrawsBGpu } },
      { binding: 4, resource: { buffer: vertexGpu } }, { binding: 5, resource: { buffer: indexGpu } },
    ],
  });

  let rtW = 0, rtH = 0;
  let visTex = null, normTex = null, depthTex = null, depthView = null;
  let resolveBindGroup = null, cullBindGroup = null, phase2BindGroup = null, boundHiZView = null;

  function rebuildHiZBindGroups(hiZView) {
    if (boundHiZView === hiZView && cullBindGroup) return;
    boundHiZView = hiZView;
    cullBindGroup = device.createBindGroup({
      layout: cullPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: cullUniformGpu } }, { binding: 1, resource: { buffer: clusterMetaGpu } },
        { binding: 2, resource: { buffer: instanceGpu } }, { binding: 3, resource: { buffer: workPairsGpu } },
        { binding: 4, resource: { buffer: visibleDrawsAGpu } }, { binding: 5, resource: { buffer: indirectArgsAGpu } },
        { binding: 6, resource: hiZView }, { binding: 7, resource: { buffer: occludedCandGpu } },
        { binding: 8, resource: { buffer: occludedDispatchGpu } },
      ],
    });
    phase2BindGroup = device.createBindGroup({
      layout: phase2Pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: cullUniformGpu } }, { binding: 1, resource: { buffer: clusterMetaGpu } },
        { binding: 2, resource: { buffer: instanceGpu } }, { binding: 3, resource: { buffer: occludedCandGpu } },
        { binding: 4, resource: { buffer: occludedDispatchGpu } }, { binding: 5, resource: hiZView },
        { binding: 6, resource: { buffer: visibleDrawsBGpu } }, { binding: 7, resource: { buffer: indirectArgsBGpu } },
      ],
    });
  }

  function ensureTargets(w, h) {
    const nw = Math.max(1, Math.trunc(w)), nh = Math.max(1, Math.trunc(h));
    if (nw === rtW && nh === rtH && visTex) return;
    visTex?.destroy(); normTex?.destroy(); depthTex?.destroy();
    rtW = nw; rtH = nh;
    visTex = device.createTexture({ size: [nw, nh], format: 'r32uint', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    normTex = device.createTexture({ size: [nw, nh], format: 'rg16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    depthTex = device.createTexture({ size: [nw, nh], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    depthView = depthTex.createView();
    if (hiZ) hiZ.ensureSize(nw, nh);
    rebuildHiZBindGroups(hiZ?.getTextureView() || dummyHiZView);
    resolveBindGroup = device.createBindGroup({
      layout: resolvePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: resolveUniformGpu } },
        { binding: 1, resource: visTex.createView() },
        { binding: 2, resource: normTex.createView() },
      ],
    });
  }

  const cullUniformCpu = new Float32Array(52);
  const frustumScratch = new Float32Array(24);
  const resetIndirectCpu = new Uint32Array([MAX_VERTS_PER_INDIRECT_CLUSTER, 0, 0, 0]);
  const resetOcclCpu = new Uint32Array([0, 1, 1, 0]);
  const resolveUniformBuf = new ArrayBuffer(32);
  const resolveU32 = new Uint32Array(resolveUniformBuf);
  const resolveF32 = new Float32Array(resolveUniformBuf);
  resolveF32[4] = 0.45; resolveF32[5] = 0.82; resolveF32[6] = 0.35; resolveF32[7] = 1.05;

  let curErrorPx = Math.max(0.25, Number(errorThresholdPx) || 1.0);
  let curViewMode = 0;
  let hiZEnabled = Boolean(enableHiZ && hiZ);
  let lastPhase1Visible = 0, lastPhase1Occluded = 0, lastPhase2Recovered = 0;
  let readbackInFlight = false, frameCounter = 0, disposed = false;

  // 2D Dispatch 维数（突破 65,535 × 64 = 419 万对上限）
  const totalGroups = Math.ceil(totalPairs / 64);
  const dispatchX = Math.min(MAX_WG_X, Math.max(1, totalGroups));
  const dispatchY = Math.ceil(totalGroups / dispatchX);
  const dispatchStrideX = dispatchX * 64;

  function renderFrame({ vp16, camPos3, projScale, nearPlane = 0.5, width = canvas.width, height = canvas.height }) {
    if (disposed || deviceLost) return;
    ensureTargets(width, height);
    frameCounter += 1;

    const hiZDims = hiZ?.getDims();
    const useHiZThisFrame = Boolean(hiZEnabled && hiZ && hiZDims?.hasValidDepth);
    cullUniformCpu.set(vp16, 0);
    cullUniformCpu[16] = camPos3[0]; cullUniformCpu[17] = camPos3[1]; cullUniformCpu[18] = camPos3[2]; cullUniformCpu[19] = projScale;
    cullUniformCpu[20] = curErrorPx; cullUniformCpu[21] = nearPlane; cullUniformCpu[22] = totalPairs; cullUniformCpu[23] = maxVisDraws;
    extractFrustumPlanes6Into(vp16, frustumScratch);
    cullUniformCpu.set(frustumScratch, 24);
    cullUniformCpu[48] = useHiZThisFrame ? hiZDims.width : 0;
    cullUniformCpu[49] = useHiZThisFrame ? hiZDims.height : 0;
    cullUniformCpu[50] = useHiZThisFrame ? Math.max(0, hiZDims.mipCount - 1) : 0;
    cullUniformCpu[51] = dispatchStrideX;
    resolveU32[0] = rtW; resolveU32[1] = rtH; resolveU32[2] = curViewMode; resolveU32[3] = 0;

    device.queue.writeBuffer(cullUniformGpu, 0, cullUniformCpu);
    device.queue.writeBuffer(camUniformGpu, 0, cullUniformCpu.subarray(0, 16));
    device.queue.writeBuffer(resolveUniformGpu, 0, resolveUniformBuf);
    device.queue.writeBuffer(indirectArgsAGpu, 0, resetIndirectCpu);
    device.queue.writeBuffer(indirectArgsBGpu, 0, resetIndirectCpu);
    device.queue.writeBuffer(occludedDispatchGpu, 0, resetOcclCpu);

    const enc = device.createCommandEncoder();

    // Pass 1: Phase 1 Compute（2D Dispatch + DAG + 视锥 + 背面锥 + 上帧 Hi-Z 分流）
    const cPass1 = enc.beginComputePass();
    cPass1.setPipeline(cullPipeline);
    cPass1.setBindGroup(0, cullBindGroup);
    cPass1.dispatchWorkgroups(dispatchX, dispatchY, 1);
    cPass1.end();

    // Pass 2: Phase 1 硬件 Visibility Buffer 主绘
    const vPass1 = enc.beginRenderPass({
      colorAttachments: [
        { view: visTex.createView(), clearValue: { r: 0xffffffff, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: normTex.createView(), clearValue: { r: 0.5, g: 0.5, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
      ],
      depthStencilAttachment: { view: depthView, depthClearValue: 1.0, depthLoadOp: 'clear', depthStoreOp: 'store' },
    });
    vPass1.setPipeline(visPipeline);
    vPass1.setBindGroup(0, visBindGroupA);
    vPass1.drawIndirect(indirectArgsAGpu, 0);
    vPass1.end();

    // Pass 3~5: 若开启 GPU Hi-Z，立刻用当前帧 Depth 重建 Hi-Z → Phase 2 仅重测被挡候选 → 零闪帧补画！
    if (hiZEnabled && hiZ) {
      hiZ.buildFromDepth(enc, depthView, rtW, rtH);
      if (useHiZThisFrame) {
        const cPass2 = enc.beginComputePass();
        cPass2.setPipeline(phase2Pipeline);
        cPass2.setBindGroup(0, phase2BindGroup);
        cPass2.dispatchWorkgroupsIndirect(occludedDispatchGpu, 0);
        cPass2.end();

        const vPass2 = enc.beginRenderPass({
          colorAttachments: [
            { view: visTex.createView(), loadOp: 'load', storeOp: 'store' },
            { view: normTex.createView(), loadOp: 'load', storeOp: 'store' },
          ],
          depthStencilAttachment: { view: depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
        });
        vPass2.setPipeline(visPipeline);
        vPass2.setBindGroup(0, visBindGroupB);
        vPass2.drawIndirect(indirectArgsBGpu, 0);
        vPass2.end();

        // 刷新最终 Hi-Z 供下一帧 Phase 1 使用
        hiZ.buildFromDepth(enc, depthView, rtW, rtH);
      }
    }

    const doReadback = !readbackInFlight && (frameCounter % 20 === 2);
    if (doReadback) {
      enc.copyBufferToBuffer(indirectArgsAGpu, 0, readbackGpu, 0, 16);
      enc.copyBufferToBuffer(occludedDispatchGpu, 0, readbackGpu, 16, 16);
      enc.copyBufferToBuffer(indirectArgsBGpu, 0, readbackGpu, 32, 16);
    }

    // Pass 6: 全屏延迟 Resolve 直出 Swapchain
    const rPass = enc.beginRenderPass({
      colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0.04, g: 0.07, b: 0.13, a: 1 } }],
    });
    rPass.setPipeline(resolvePipeline);
    rPass.setBindGroup(0, resolveBindGroup);
    rPass.draw(3, 1, 0, 0);
    rPass.end();

    device.queue.submit([enc.finish()]);

    if (doReadback) {
      readbackInFlight = true;
      readbackGpu.mapAsync(GPUMapMode.READ).then(() => {
        if (!disposed) {
          const u = new Uint32Array(readbackGpu.getMappedRange());
          lastPhase1Visible = u[1];
          lastPhase1Occluded = u[7];
          lastPhase2Recovered = u[9];
          readbackGpu.unmap();
        }
        readbackInFlight = false;
      }).catch(() => { readbackInFlight = false; });
    }
  }

  function applyOriginShift(dx, dy, dz) {
    if (disposed || deviceLost) return;
    const sx = Number(dx) || 0, sy = Number(dy) || 0, sz = Number(dz) || 0;
    for (let i = 0; i < instances.length; i += 1) {
      const o = i * 8;
      instF32[o] += sx; instF32[o + 1] += sy; instF32[o + 2] += sz;
    }
    device.queue.writeBuffer(instanceGpu, 0, new Uint8Array(instData));
  }

  function setErrorThresholdPx(px) { curErrorPx = Math.max(0.25, Math.min(16, Number(px) || 1.0)); }
  function setHiZEnabled(flag) { hiZEnabled = Boolean(flag && hiZ); }
  function resetHiZ() {
    if (!hiZ || disposed || deviceLost) return;
    const enc = device.createCommandEncoder();
    hiZ.clearToFar(enc);
    device.queue.submit([enc.finish()]);
  }
  function setViewMode(modeName) {
    const map = { lit: 0, meshlet: 1, lod: 2, normals: 3 };
    curViewMode = typeof modeName === 'number' ? modeName : (map[modeName] ?? 0);
  }

  function getStats() {
    const totalRendered = lastPhase1Visible + lastPhase2Recovered;
    return {
      backend: 'webgpu_visbuffer',
      uniqueAssetCount: mega.meshRanges.length,
      instanceCount: instances.length,
      totalWorkPairs: totalPairs,
      gpuVisibleClusters: totalRendered,
      phase1VisibleClusters: lastPhase1Visible,
      phase1OccludedClusters: lastPhase1Occluded,
      phase2RecoveredClusters: lastPhase2Recovered,
      hiZEnabled,
      hiZSupported: Boolean(hiZ),
      drawCalls: (hiZEnabled && hiZ) ? 3 : 2, // Phase1 Indirect + Phase2 Indirect + Fullscreen Resolve
      sourceSceneLod0Tris,
      errorThresholdPx: curErrorPx,
      deviceLost,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    hiZ?.dispose();
    visTex?.destroy(); normTex?.destroy(); depthTex?.destroy(); dummyHiZTex?.destroy();
    [clusterMetaGpu, vertexGpu, indexGpu, instanceGpu, workPairsGpu, visibleDrawsAGpu, visibleDrawsBGpu, occludedCandGpu, indirectArgsAGpu, indirectArgsBGpu, occludedDispatchGpu, readbackGpu, cullUniformGpu, camUniformGpu, resolveUniformGpu].forEach((b) => b?.destroy());
  }

  return {
    supported: true,
    renderFrame, applyOriginShift, setErrorThresholdPx, setHiZEnabled, resetHiZ, setViewMode, getStats, dispose,
    get isDisposed() { return disposed; },
    get isDeviceLost() { return deviceLost; },
  };
}
