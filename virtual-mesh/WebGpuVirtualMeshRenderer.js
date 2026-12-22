// WebGpuVirtualMeshRenderer.js — 真原生 WebGPU VirtualMesh 渲染管线（Compute DAG 选簇 + 1-DC drawIndirect 硬件 r32uint Visibility Buffer + 全屏延迟 Resolve，FTCommonTools v0.1.9.0 · <=360L）。
// 零 Three.js/DOM 静态依赖、零每帧 CPU 实例循环：
//   - 将数百个互不相同的独特 .ftvm 资产全部打进同一张 GPU Megabuffer；
//   - 每帧仅写 160B 相机 Uniform -> 1 次 GPU Compute 剔除 -> 1 次 drawIndirect 写 r32uint VisBuffer -> 1 次全屏 Resolve 直出 Swapchain（整景仅 2 DrawCalls！）。

import {
  parseFtvgHeaderAndTables,
  decodeClusterFromPageBytes,
  FTVM_CLUSTER_META_BYTES,
  FTVM_CLUSTER_META_STRIDE,
} from './FtvmBinaryFormat.js';
import { extractFrustumPlanes6Into } from './VirtualMeshDagSelector.js';
import {
  WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_VISBUFFER_VERT,
  WGSL_VIRTUAL_MESH_VISBUFFER_FRAG,
  WGSL_VIRTUAL_MESH_RESOLVE_VERT,
  WGSL_VIRTUAL_MESH_RESOLVE_FRAG,
} from './VirtualMeshWgslShaders.js';

const MAX_VERTS_PER_INDIRECT_CLUSTER = 128 * 3; // 384 vertices per cluster draw

/** 将多份独特 .ftvm 二进制打包成单张统一 GPU Megabuffer（支持 100+ 独特资产 1 次 drawIndirect 画完）。 */
export function packFtvmAssetsToGpuMegabuffer(ftvmBuffers) {
  const meshRanges = [];
  const allClusters = [];
  let totalVerts = 0;
  let totalIndices = 0;
  let totalLod0Tris = 0;

  // 第一遍统计总大小
  const decodedPerAsset = [];
  for (let a = 0; a < ftvmBuffers.length; a += 1) {
    const raw = ftvmBuffers[a] instanceof Uint8Array ? ftvmBuffers[a] : new Uint8Array(ftvmBuffers[a]);
    const parsed = parseFtvgHeaderAndTables(raw);
    const { header, pageTable, clusterMetaF32, clusterMetaU32 } = parsed;
    const clusterStart = allClusters.length;
    totalLod0Tris += header.totalLod0Tris;

    for (let c = 0; c < header.clusterCount; c += 1) {
      const o = c * FTVM_CLUSTER_META_STRIDE;
      const pid = clusterMetaU32[o + 12];
      const offInPage = clusterMetaU32[o + 13];
      const vCnt = clusterMetaU32[o + 14];
      const tCnt = clusterMetaU32[o + 15];
      const pEntry = pageTable[pid];
      const pageSlice = raw.subarray(pEntry.byteOffset, pEntry.byteOffset + pEntry.byteLength);
      const dec = decodeClusterFromPageBytes(pageSlice, offInPage, vCnt, tCnt);
      allClusters.push({
        sphere: [clusterMetaF32[o], clusterMetaF32[o + 1], clusterMetaF32[o + 2], clusterMetaF32[o + 3]],
        cone: [clusterMetaF32[o + 4], clusterMetaF32[o + 5], clusterMetaF32[o + 6], clusterMetaF32[o + 7]],
        selfErr: clusterMetaF32[o + 8],
        parentErr: clusterMetaF32[o + 9],
        lod: Math.round(clusterMetaF32[o + 10]),
        groupId: Math.round(clusterMetaF32[o + 11]),
        selfLodSphere: [clusterMetaF32[o + 16], clusterMetaF32[o + 17], clusterMetaF32[o + 18], clusterMetaF32[o + 19]],
        parentLodSphere: [clusterMetaF32[o + 20], clusterMetaF32[o + 21], clusterMetaF32[o + 22], clusterMetaF32[o + 23]],
        firstIndex: totalIndices,
        indexCount: dec.indices.length,
        baseVertex: totalVerts,
        dec,
      });
      totalVerts += vCnt;
      totalIndices += dec.indices.length;
    }
    meshRanges.push({ assetIndex: a, clusterStart, clusterCount: header.clusterCount, lod0Tris: header.totalLod0Tris });
    decodedPerAsset.push(parsed.header);
  }

  // 打包成 96B (6×vec4) 16B 对齐 GPU 缓冲（严格含 selfLodSphere 与 parentLodSphere）
  const clusterMetaBuf = new ArrayBuffer(Math.max(1, allClusters.length) * FTVM_CLUSTER_META_BYTES);
  const cmF32 = new Float32Array(clusterMetaBuf);
  const cmU32 = new Uint32Array(clusterMetaBuf);
  const vertexData = new Float32Array(Math.max(1, totalVerts) * 8); // pos.xyz, cid, norm.xyz, lod
  const indexData = new Uint32Array(Math.max(1, totalIndices));

  for (let c = 0; c < allClusters.length; c += 1) {
    const clu = allClusters[c];
    const o = c * FTVM_CLUSTER_META_STRIDE;
    cmF32[o] = clu.sphere[0]; cmF32[o + 1] = clu.sphere[1]; cmF32[o + 2] = clu.sphere[2]; cmF32[o + 3] = clu.sphere[3];
    cmF32[o + 4] = clu.cone[0]; cmF32[o + 5] = clu.cone[1]; cmF32[o + 6] = clu.cone[2]; cmF32[o + 7] = clu.cone[3];
    cmF32[o + 8] = clu.selfErr; cmF32[o + 9] = clu.parentErr; cmF32[o + 10] = clu.lod; cmF32[o + 11] = clu.groupId;
    cmU32[o + 12] = clu.firstIndex; cmU32[o + 13] = clu.indexCount; cmU32[o + 14] = clu.baseVertex; cmU32[o + 15] = clu.lod;
    cmF32[o + 16] = clu.selfLodSphere[0]; cmF32[o + 17] = clu.selfLodSphere[1]; cmF32[o + 18] = clu.selfLodSphere[2]; cmF32[o + 19] = clu.selfLodSphere[3];
    cmF32[o + 20] = clu.parentLodSphere[0]; cmF32[o + 21] = clu.parentLodSphere[1]; cmF32[o + 22] = clu.parentLodSphere[2]; cmF32[o + 23] = clu.parentLodSphere[3];

    const vCnt = clu.dec.positions.length / 3;
    for (let i = 0; i < vCnt; i += 1) {
      const vo = (clu.baseVertex + i) * 8;
      vertexData[vo] = clu.dec.positions[i * 3];
      vertexData[vo + 1] = clu.dec.positions[i * 3 + 1];
      vertexData[vo + 2] = clu.dec.positions[i * 3 + 2];
      vertexData[vo + 3] = c;
      vertexData[vo + 4] = clu.dec.normals[i * 3];
      vertexData[vo + 5] = clu.dec.normals[i * 3 + 1];
      vertexData[vo + 6] = clu.dec.normals[i * 3 + 2];
      vertexData[vo + 7] = clu.lod;
    }
    for (let k = 0; k < clu.dec.indices.length; k += 1) {
      indexData[clu.firstIndex + k] = clu.dec.indices[k];
    }
  }

  return {
    meshRanges,
    clusterCount: allClusters.length,
    totalVerts,
    totalIndices,
    totalLod0Tris,
    clusterMetaBytes: new Uint8Array(clusterMetaBuf),
    vertexData,
    indexData,
  };
}

/** 创建真原生 WebGPU VirtualMesh 渲染器（Compute 选簇 + 1-DC drawIndirect VisBuffer + 全屏 Resolve）。 */
export async function createWebGpuVirtualMeshRenderer({
  canvas,
  ftvmBuffers,
  instances = [],
  errorThresholdPx = 1.5,
  onDeviceLost = null,
  navigatorObj = globalThis.navigator,
} = {}) {
  if (!navigatorObj?.gpu || !canvas) {
    return { supported: false, reason: 'webgpu_unavailable' };
  }
  const adapter = await navigatorObj.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) return { supported: false, reason: 'no_webgpu_adapter' };
  const device = await adapter.requestDevice();
  let deviceLost = false;
  device.lost?.then?.((info) => {
    deviceLost = true;
    onDeviceLost?.(info);
  });
  const ctx = canvas.getContext('webgpu');
  if (!ctx) return { supported: false, reason: 'no_webgpu_canvas_context' };

  const format = navigatorObj.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format, alphaMode: 'opaque' });

  const mega = packFtvmAssetsToGpuMegabuffer(ftvmBuffers);

  const makeBuf = (typedOrBytes, usage) => {
    const raw = typedOrBytes instanceof Uint8Array
      ? typedOrBytes
      : new Uint8Array(typedOrBytes.buffer, typedOrBytes.byteOffset, typedOrBytes.byteLength);
    const alignedSize = Math.max(16, (raw.byteLength + 3) & ~3);
    const buf = device.createBuffer({ size: alignedSize, usage: usage | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(buf, 0, raw);
    return buf;
  };

  const clusterMetaGpu = makeBuf(mega.clusterMetaBytes, GPUBufferUsage.STORAGE);
  const vertexGpu = makeBuf(mega.vertexData, GPUBufferUsage.STORAGE);
  const indexGpu = makeBuf(mega.indexData, GPUBufferUsage.STORAGE);

  // 构建实例缓冲与 (instanceId, clusterId) 并行 Compute 工作列表
  const instCount = Math.max(1, instances.length);
  const instData = new ArrayBuffer(instCount * 32);
  const instF32 = new Float32Array(instData);
  const instU32 = new Uint32Array(instData);
  let totalPairs = 0;
  let sourceSceneLod0Tris = 0;
  for (let i = 0; i < instances.length; i += 1) {
    const it = instances[i];
    const mr = mega.meshRanges[(it.assetIndex || 0) % mega.meshRanges.length];
    totalPairs += mr.clusterCount;
    sourceSceneLod0Tris += mr.lod0Tris;
    const o = i * 8;
    const ry = Number(it.rotY) || 0;
    instF32[o] = it.x || 0; instF32[o + 1] = it.y || 0; instF32[o + 2] = it.z || 0; instF32[o + 3] = it.scale || 1;
    instF32[o + 4] = ry === 0 ? 1 : Math.cos(ry);
    instF32[o + 5] = ry === 0 ? 0 : Math.sin(ry);
    instF32[o + 6] = mr.assetIndex;
    instF32[o + 7] = it.chunkId || 0;
  }
  const pairData = new Uint32Array(Math.max(1, totalPairs) * 2);
  let pCursor = 0;
  for (let i = 0; i < instances.length; i += 1) {
    const mr = mega.meshRanges[(instances[i].assetIndex || 0) % mega.meshRanges.length];
    for (let c = 0; c < mr.clusterCount; c += 1) {
      pairData[pCursor++] = i;
      pairData[pCursor++] = mr.clusterStart + c;
    }
  }

  const maxVisDraws = Math.max(256, totalPairs);
  const instanceGpu = makeBuf(new Uint8Array(instData), GPUBufferUsage.STORAGE);
  const workPairsGpu = makeBuf(pairData, GPUBufferUsage.STORAGE);
  const visibleDrawsGpu = device.createBuffer({ size: maxVisDraws * 8, usage: GPUBufferUsage.STORAGE });
  const indirectArgsGpu = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  });
  const readbackGpu = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const cullUniformGpu = device.createBuffer({ size: 192, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const camUniformGpu = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const resolveUniformGpu = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

  // 编译全部 5 套原生 WGSL 并创建 3 条管线
  const cullPipeline = device.createComputePipeline({
    layout: 'auto',
    compute: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_DAG_CULL_COMPUTE }), entryPoint: 'main' },
  });
  const visPipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_VISBUFFER_VERT }), entryPoint: 'main' },
    fragment: {
      module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_VISBUFFER_FRAG }),
      entryPoint: 'main',
      targets: [{ format: 'r32uint' }, { format: 'rg16float' }],
    },
    primitive: { topology: 'triangle-list', cullMode: 'back' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
  });
  const resolvePipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_RESOLVE_VERT }), entryPoint: 'main' },
    fragment: {
      module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_RESOLVE_FRAG }),
      entryPoint: 'main',
      targets: [{ format }],
    },
    primitive: { topology: 'triangle-list' },
  });

  const cullBindGroup = device.createBindGroup({
    layout: cullPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: cullUniformGpu } },
      { binding: 1, resource: { buffer: clusterMetaGpu } },
      { binding: 2, resource: { buffer: instanceGpu } },
      { binding: 3, resource: { buffer: workPairsGpu } },
      { binding: 4, resource: { buffer: visibleDrawsGpu } },
      { binding: 5, resource: { buffer: indirectArgsGpu } },
    ],
  });
  const visBindGroup = device.createBindGroup({
    layout: visPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: camUniformGpu } },
      { binding: 1, resource: { buffer: clusterMetaGpu } },
      { binding: 2, resource: { buffer: instanceGpu } },
      { binding: 3, resource: { buffer: visibleDrawsGpu } },
      { binding: 4, resource: { buffer: vertexGpu } },
      { binding: 5, resource: { buffer: indexGpu } },
    ],
  });

  let rtW = 0, rtH = 0;
  let visTex = null, normTex = null, depthTex = null, resolveBindGroup = null;
  function ensureTargets(w, h) {
    const nw = Math.max(1, Math.trunc(w)), nh = Math.max(1, Math.trunc(h));
    if (nw === rtW && nh === rtH && visTex) return;
    visTex?.destroy(); normTex?.destroy(); depthTex?.destroy();
    rtW = nw; rtH = nh;
    visTex = device.createTexture({ size: [nw, nh], format: 'r32uint', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    normTex = device.createTexture({ size: [nw, nh], format: 'rg16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    depthTex = device.createTexture({ size: [nw, nh], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT });
    resolveBindGroup = device.createBindGroup({
      layout: resolvePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: resolveUniformGpu } },
        { binding: 1, resource: visTex.createView() },
        { binding: 2, resource: normTex.createView() },
      ],
    });
  }

  const cullUniformCpu = new Float32Array(48);
  const frustumScratch = new Float32Array(24);
  const resetIndirectCpu = new Uint32Array([MAX_VERTS_PER_INDIRECT_CLUSTER, 0, 0, 0]);
  const resolveUniformBuf = new ArrayBuffer(32);
  const resolveU32 = new Uint32Array(resolveUniformBuf);
  const resolveF32 = new Float32Array(resolveUniformBuf);
  resolveF32[4] = 0.45; resolveF32[5] = 0.82; resolveF32[6] = 0.35; resolveF32[7] = 1.05;

  let curErrorPx = Math.max(0.25, Number(errorThresholdPx) || 1.5);
  let curViewMode = 0; // 0=lit, 1=meshlet, 2=lod, 3=normals
  let lastGpuVisibleClusters = 0;
  let readbackInFlight = false;
  let frameCounter = 0;
  let disposed = false;

  function renderFrame({ vp16, camPos3, projScale, nearPlane = 0.5, width = canvas.width, height = canvas.height }) {
    if (disposed || deviceLost) return;
    ensureTargets(width, height);
    frameCounter += 1;

    // 写 160B Cull Uniform + 64B Cam Uniform + 32B Resolve Uniform + 16B Indirect 重置（每帧总计 272 字节！）
    cullUniformCpu.set(vp16, 0);
    cullUniformCpu[16] = camPos3[0]; cullUniformCpu[17] = camPos3[1]; cullUniformCpu[18] = camPos3[2]; cullUniformCpu[19] = projScale;
    cullUniformCpu[20] = curErrorPx; cullUniformCpu[21] = nearPlane; cullUniformCpu[22] = totalPairs; cullUniformCpu[23] = maxVisDraws;
    extractFrustumPlanes6Into(vp16, frustumScratch);
    cullUniformCpu.set(frustumScratch, 24);

    resolveU32[0] = rtW; resolveU32[1] = rtH; resolveU32[2] = curViewMode; resolveU32[3] = 0;

    device.queue.writeBuffer(cullUniformGpu, 0, cullUniformCpu);
    device.queue.writeBuffer(camUniformGpu, 0, cullUniformCpu.subarray(0, 16));
    device.queue.writeBuffer(resolveUniformGpu, 0, resolveUniformBuf);
    device.queue.writeBuffer(indirectArgsGpu, 0, resetIndirectCpu);

    const enc = device.createCommandEncoder();

    // Pass 1: GPU Compute 视锥 + 屏幕误差 DAG + 背面锥剔除
    const cPass = enc.beginComputePass();
    cPass.setPipeline(cullPipeline);
    cPass.setBindGroup(0, cullBindGroup);
    cPass.dispatchWorkgroups(Math.ceil(totalPairs / 64));
    cPass.end();

    // 每 24 帧异步回读一次 GPU 实际剔除后的可见簇数（绝不阻塞主线程！）
    const doReadback = !readbackInFlight && (frameCounter % 24 === 1);
    if (doReadback) enc.copyBufferToBuffer(indirectArgsGpu, 0, readbackGpu, 0, 16);

    // Pass 2: 单次 drawIndirect 写硬件 r32uint Visibility Buffer（100+ 独特资产合为 1 DC！）
    const vPass = enc.beginRenderPass({
      colorAttachments: [
        { view: visTex.createView(), clearValue: { r: 0xffffffff, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: normTex.createView(), clearValue: { r: 0.5, g: 0.5, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
      ],
      depthStencilAttachment: { view: depthTex.createView(), depthClearValue: 1.0, depthLoadOp: 'clear', depthStoreOp: 'store' },
    });
    vPass.setPipeline(visPipeline);
    vPass.setBindGroup(0, visBindGroup);
    vPass.drawIndirect(indirectArgsGpu, 0);
    vPass.end();

    // Pass 3: 全屏延迟 Resolve 直出 Swapchain
    const rPass = enc.beginRenderPass({
      colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0.04, g: 0.07, b: 0.13, a: 1 } }],
    });
    rPass.setPipeline(resolvePipeline);
    rPass.setBindGroup(0, resolveBindGroup);
    rPass.draw(3);
    rPass.end();

    device.queue.submit([enc.finish()]);

    if (doReadback) {
      readbackInFlight = true;
      readbackGpu.mapAsync(GPUMapMode.READ).then(() => {
        if (!disposed) {
          const view = new Uint32Array(readbackGpu.getMappedRange());
          lastGpuVisibleClusters = view[1];
        }
        readbackGpu.unmap();
        readbackInFlight = false;
      }).catch(() => { readbackInFlight = false; });
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    visTex?.destroy(); normTex?.destroy(); depthTex?.destroy();
    [clusterMetaGpu, vertexGpu, indexGpu, instanceGpu, workPairsGpu, visibleDrawsGpu, indirectArgsGpu, readbackGpu, cullUniformGpu, camUniformGpu, resolveUniformGpu]
      .forEach((b) => b?.destroy?.());
    device.destroy?.();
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

  return {
    supported: true,
    get isDeviceLost() { return deviceLost; },
    applyOriginShift,
    setErrorThresholdPx(px) { curErrorPx = Math.max(0.25, Math.min(16, Number(px) || 1.5)); },
    setViewMode(modeName) {
      const m = String(modeName || 'lit').toLowerCase();
      curViewMode = m === 'meshlet' ? 1 : m === 'lod' ? 2 : m === 'normals' ? 3 : 0;
    },
    renderFrame,
    getStats: () => ({
      backend: 'webgpu_visbuffer',
      uniqueAssetCount: mega.meshRanges.length,
      instanceCount: instances.length,
      totalWorkPairs: totalPairs,
      gpuVisibleClusters: lastGpuVisibleClusters,
      drawCalls: 2, // 1 drawIndirect VisBuffer + 1 fullscreen Resolve
      sourceSceneLod0Tris,
      errorThresholdPx: curErrorPx,
    }),
    dispose,
  };
}
