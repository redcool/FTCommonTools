// WebGpuVirtualMeshCsm.js — WebGPU 3-Cascade GPU-Driven CSM 阴影模块（Texel-Snapped 正交投影 + 零回读 GPU 实例/簇双级剔除 + 仅 3 次 drawIndirect 覆盖亿级面阴影，FTCommonTools v0.2.2.0 · <=255L）。
// 严格遵循 WebGPU 单编码器多级联隔离规范：3 份独立 Uniform/Indirect 缓冲避免 queue.writeBuffer 互相覆盖，
// 零 Three.js/DOM 静态依赖、零跨模块 import，预留 PCSS blocker-search 采样器接口位。

import { extractFrustumPlanes6Into } from './VirtualMeshDagSelector.js';
import {
  WGSL_VIRTUAL_MESH_SHADOW_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_SHADOW_VERT,
} from './VirtualMeshPbrResolveWgsl.js';

const MAX_VERTS_PER_INDIRECT_CLUSTER = 128 * 3;
const CASCADE_COUNT = 3;

function normalize3(x, y, z) {
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function cross3(ax, ay, az, bx, by, bz) {
  return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
}

/**
 * 计算 3 级联 Texel-Snapped 光源正交 ViewProj 矩阵与 6 视锥平面（列主序 OpenGL NDC Z∈[-1,1]，防阴影抖动闪烁）。
 * @param {number[]|Float32Array} camPos3 主相机世界坐标
 * @param {number[]|Float32Array} camForward3 主相机前向单位向量
 * @param {number[]|Float32Array} sunDir3 指向太阳的单位向量
 * @param {number[]} splits3 3 级联最远距离，例如 [48, 155, 420]
 * @param {number} shadowMapSize 单级联阴影图分辨率（默认 1024）
 */
export function computeTexelSnappedCsmMatrices(
  camPos3,
  camForward3,
  sunDir3,
  splits3 = [52, 165, 440],
  shadowMapSize = 1024
) {
  const zAxis = normalize3(sunDir3[0], sunDir3[1], sunDir3[2]); // +Z 指向光源
  const upRef = Math.abs(zAxis[1]) > 0.97 ? [0, 0, 1] : [0, 1, 0];
  const xRaw = cross3(upRef[0], upRef[1], upRef[2], zAxis[0], zAxis[1], zAxis[2]);
  const xAxis = normalize3(xRaw[0], xRaw[1], xRaw[2]);
  const yAxis = cross3(zAxis[0], zAxis[1], zAxis[2], xAxis[0], xAxis[1], xAxis[2]);
  const fwd = normalize3(camForward3[0], camForward3[1], camForward3[2]);

  const matrices = [new Float32Array(16), new Float32Array(16), new Float32Array(16)];
  const planes = [new Float32Array(24), new Float32Array(24), new Float32Array(24)];
  const halfExtents = [0, 0, 0];

  for (let c = 0; c < CASCADE_COUNT; c += 1) {
    const prev = c === 0 ? 0 : splits3[c - 1] * 0.55;
    const curr = splits3[c];
    const focusDist = prev + (curr - prev) * 0.44;
    const fx = camPos3[0] + fwd[0] * focusDist;
    const fy = camPos3[1] + fwd[1] * focusDist;
    const fz = camPos3[2] + fwd[2] * focusDist;

    const halfExt = Math.max(18, curr * 0.62);
    halfExtents[c] = halfExt;
    const halfDepth = Math.max(220, halfExt * 2.2);
    const texelWorld = (halfExt * 2) / Math.max(64, shadowMapSize);

    // Texel Snapping：在光源正交平面把中心对齐到整数纹素网格，根治相机平移时阴影边缘锯齿爬行
    const lx = Math.floor((fx * xAxis[0] + fy * xAxis[1] + fz * xAxis[2]) / texelWorld) * texelWorld;
    const ly = Math.floor((fx * yAxis[0] + fy * yAxis[1] + fz * yAxis[2]) / texelWorld) * texelWorld;
    const lz = fx * zAxis[0] + fy * zAxis[1] + fz * zAxis[2];
    const ex = xAxis[0] * lx + yAxis[0] * ly + zAxis[0] * (lz + halfDepth);
    const ey = xAxis[1] * lx + yAxis[1] * ly + zAxis[1] * (lz + halfDepth);
    const ez = xAxis[2] * lx + yAxis[2] * ly + zAxis[2] * (lz + halfDepth);

    const tx = -(xAxis[0] * ex + xAxis[1] * ey + xAxis[2] * ez);
    const ty = -(yAxis[0] * ex + yAxis[1] * ey + yAxis[2] * ez);
    const tz = -(zAxis[0] * ex + zAxis[1] * ey + zAxis[2] * ez);

    const invE = 1 / halfExt;
    const nearZ = 1.0;
    const farZ = halfDepth * 2.1;
    const invSpanZ = 1 / (farZ - nearZ);
    const sz = -2 * invSpanZ;
    const oz = -(farZ + nearZ) * invSpanZ;

    // 列主序 P_ortho * V_light（直接匹配 WGSL clip.z = clip.z * 0.5 + clip.w * 0.5 与 compare:'less'）
    const m = matrices[c];
    m[0] = xAxis[0] * invE;  m[1] = yAxis[0] * invE;  m[2] = zAxis[0] * sz;  m[3] = 0;
    m[4] = xAxis[1] * invE;  m[5] = yAxis[1] * invE;  m[6] = zAxis[1] * sz;  m[7] = 0;
    m[8] = xAxis[2] * invE;  m[9] = yAxis[2] * invE;  m[10] = zAxis[2] * sz; m[11] = 0;
    m[12] = tx * invE;       m[13] = ty * invE;       m[14] = tz * sz + oz;  m[15] = 1;
    extractFrustumPlanes6Into(m, planes[c]);
  }
  return { matrices, planes, halfExtents, splits: splits3 };
}

/** 创建 3-Cascade GPU-Driven CSM 阴影子管线（共享 Megabuffer，零 CPU 物体循环，仅 3 次 drawIndirect）。 */
export function createWebGpuVirtualMeshCsm({
  device,
  instanceCullPipeline,
  meshesGpu,
  instancesGpu,
  clustersGpu,
  verticesGpu,
  indicesGpu,
  maxTaskTiles = 65535,
  maxShadowDraws = 262144,
  shadowMapSize = 1024,
  splits = [52, 165, 440],
}) {
  const safeSize = Math.max(256, Math.min(2048, Math.trunc(shadowMapSize)));
  const safeTiles = Math.max(256, Math.min(65535, Math.trunc(maxTaskTiles)));
  const safeDraws = Math.max(1024, Math.trunc(maxShadowDraws));

  const csmTex = device.createTexture({
    size: [safeSize, safeSize, CASCADE_COUNT],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const csmArrayView = csmTex.createView({ dimension: '2d-array', baseArrayLayer: 0, arrayLayerCount: CASCADE_COUNT });
  const csmLayerViews = [0, 1, 2].map((layer) =>
    csmTex.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1 })
  );
  const shadowCmpSampler = device.createSampler({
    compare: 'less',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });

  const shadowCullPipeline = device.createComputePipeline({
    layout: 'auto',
    compute: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_SHADOW_CULL_COMPUTE }), entryPoint: 'main' },
  });
  const shadowRenderPipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_SHADOW_VERT }), entryPoint: 'main' },
    primitive: { topology: 'triangle-list', cullMode: 'back' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 1.8 },
  });

  const shadowTaskTilesGpu = device.createBuffer({ size: safeTiles * 16, usage: GPUBufferUsage.STORAGE });
  const shadowDrawsGpu = device.createBuffer({ size: safeDraws * 8, usage: GPUBufferUsage.STORAGE });

  // 3 份独立级联 Uniform / Indirect 缓冲，确保单 CommandEncoder 内 3 级联零覆盖竞态
  const instUniforms = [], cullUniforms = [], camUniforms = [];
  const tileDispatches = [], shadowIndirects = [];
  const instBindGroups = [], cullBindGroups = [], renderBindGroups = [];
  for (let c = 0; c < CASCADE_COUNT; c += 1) {
    const iu = device.createBuffer({ size: 208, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const cu = device.createBuffer({ size: 192, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const vu = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const td = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
    const si = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
    instUniforms.push(iu); cullUniforms.push(cu); camUniforms.push(vu);
    tileDispatches.push(td); shadowIndirects.push(si);
    instBindGroups.push(device.createBindGroup({
      layout: instanceCullPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: iu } }, { binding: 1, resource: { buffer: meshesGpu } },
        { binding: 2, resource: { buffer: instancesGpu } }, { binding: 3, resource: { buffer: shadowTaskTilesGpu } },
        { binding: 4, resource: { buffer: td } },
      ],
    }));
    cullBindGroups.push(device.createBindGroup({
      layout: shadowCullPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: cu } }, { binding: 1, resource: { buffer: clustersGpu } },
        { binding: 2, resource: { buffer: instancesGpu } }, { binding: 3, resource: { buffer: shadowTaskTilesGpu } },
        { binding: 4, resource: { buffer: shadowDrawsGpu } }, { binding: 5, resource: { buffer: si } },
      ],
    }));
    renderBindGroups.push(device.createBindGroup({
      layout: shadowRenderPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: vu } }, { binding: 1, resource: { buffer: clustersGpu } },
        { binding: 2, resource: { buffer: instancesGpu } }, { binding: 3, resource: { buffer: shadowDrawsGpu } },
        { binding: 4, resource: { buffer: verticesGpu } }, { binding: 5, resource: { buffer: indicesGpu } },
      ],
    }));
  }

  const instCpu = new Float32Array(52);
  const cullCpu = new Float32Array(48);
  const resetTileCpu = new Uint32Array([0, 1, 1, 0]);
  const resetDrawCpu = new Uint32Array([MAX_VERTS_PER_INDIRECT_CLUSTER, 0, 0, 0]);
  const curSplits = [splits[0] || 52, splits[1] || 165, splits[2] || 440];
  let lastMatrices = [new Float32Array(16), new Float32Array(16), new Float32Array(16)];
  let disposed = false;

  /** 准备 3 级联矩阵并写入全部 GPU Uniform（必须在 encoder 提交前调用），然后录制 3 级联 GPU 剔除 + 深度光栅。 */
  function renderCascades(encoder, { camPos3, camForward3, sunDir3, projScale, nearPlane, instanceCount, shadowErrorTexels = 1.6 }) {
    if (disposed || instanceCount <= 0) return lastMatrices;
    const { matrices, planes, halfExtents } = computeTexelSnappedCsmMatrices(camPos3, camForward3, sunDir3, curSplits, safeSize);
    lastMatrices = matrices;
    const instWg = Math.ceil(instanceCount / 64);

    for (let c = 0; c < CASCADE_COUNT; c += 1) {
      const orthoTexelsPerMeter = safeSize / Math.max(1, halfExtents[c] * 2);
      instCpu.set(matrices[c], 0);
      instCpu[16] = camPos3[0]; instCpu[17] = camPos3[1]; instCpu[18] = camPos3[2]; instCpu[19] = projScale;
      instCpu[20] = shadowErrorTexels; instCpu[21] = nearPlane; instCpu[22] = instanceCount; instCpu[23] = safeDraws;
      instCpu.set(planes[c], 24);
      instCpu[48] = 0; instCpu[49] = 0; instCpu[50] = 0; instCpu[51] = safeTiles;

      cullCpu.set(matrices[c], 0);
      cullCpu.set(planes[c], 16);
      cullCpu[40] = camPos3[0]; cullCpu[41] = camPos3[1]; cullCpu[42] = camPos3[2];
      cullCpu[43] = shadowErrorTexels * (1 + c * 0.45); // 物理正交阴影纹素误差（自动剔除全部亚纹素高模面）
      cullCpu[44] = orthoTexelsPerMeter; cullCpu[45] = nearPlane; cullCpu[46] = safeDraws; cullCpu[47] = c;

      device.queue.writeBuffer(instUniforms[c], 0, instCpu);
      device.queue.writeBuffer(cullUniforms[c], 0, cullCpu);
      device.queue.writeBuffer(camUniforms[c], 0, matrices[c]);
      device.queue.writeBuffer(tileDispatches[c], 0, resetTileCpu);
      device.queue.writeBuffer(shadowIndirects[c], 0, resetDrawCpu);
    }

    for (let c = 0; c < CASCADE_COUNT; c += 1) {
      const pInst = encoder.beginComputePass();
      pInst.setPipeline(instanceCullPipeline);
      pInst.setBindGroup(0, instBindGroups[c]);
      pInst.dispatchWorkgroups(instWg, 1, 1);
      pInst.end();

      const pClu = encoder.beginComputePass();
      pClu.setPipeline(shadowCullPipeline);
      pClu.setBindGroup(0, cullBindGroups[c]);
      pClu.dispatchWorkgroupsIndirect(tileDispatches[c], 0);
      pClu.end();

      const pDepth = encoder.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: csmLayerViews[c],
          depthClearValue: 1.0,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      });
      pDepth.setPipeline(shadowRenderPipeline);
      pDepth.setBindGroup(0, renderBindGroups[c]);
      pDepth.drawIndirect(shadowIndirects[c], 0);
      pDepth.end();
    }
    return matrices;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    csmTex?.destroy();
    shadowTaskTilesGpu?.destroy();
    shadowDrawsGpu?.destroy();
    [...instUniforms, ...cullUniforms, ...camUniforms, ...tileDispatches, ...shadowIndirects].forEach((b) => b?.destroy());
  }

  return {
    csmArrayView,
    shadowCmpSampler,
    shadowMapSize: safeSize,
    splits: curSplits,
    renderCascades,
    dispose,
  };
}
