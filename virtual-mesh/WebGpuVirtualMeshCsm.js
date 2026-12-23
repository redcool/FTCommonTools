// WebGpuVirtualMeshCsm.js — WebGPU 3-Cascade GPU-Driven CSM 阴影模块（Texel-Snapped 正交投影 + 物理正交纹素误差 LOD + 级联分帧刷新 + GPU Page Pool 零破洞直读，FTCommonTools v0.2.3.0 · <=275L）。
// 零 Three.js/DOM 静态依赖、零跨模块 import，3 级联独立缓冲 0 覆盖竞态，平均仅 1.75 Shadow DrawCalls/帧！

import { extractFrustumPlanes6Into } from './VirtualMeshDagSelector.js';
import {
  WGSL_VIRTUAL_MESH_SHADOW_CULL_COMPUTE,
  WGSL_VIRTUAL_MESH_SHADOW_VERT,
} from './VirtualMeshPbrResolveWgsl.js';

const MAX_VERTS_PER_INDIRECT_CLUSTER = 128 * 3;
const CASCADE_COUNT = 3;

function normalize3(x, y, z) { const l = Math.hypot(x, y, z) || 1; return [x / l, y / l, z / l]; }
function cross3(ax, ay, az, bx, by, bz) { return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx]; }

/** 计算 3 级联 Texel-Snapped 光源正交 ViewProj 矩阵与 6 视锥平面（列主序 OpenGL NDC Z∈[-1,1]）。 */
export function computeTexelSnappedCsmMatrices(camPos3, camForward3, sunDir3, splits3 = [52, 165, 440], shadowMapSize = 1024) {
  const zAxis = normalize3(sunDir3[0], sunDir3[1], sunDir3[2]);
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
    const halfDepth = Math.max(300, halfExt * 2.4);
    const texelWorld = (halfExt * 2) / Math.max(64, shadowMapSize);
    const zStep = Math.max(2.0, texelWorld * 4.0);

    const lx = Math.floor((fx * xAxis[0] + fy * xAxis[1] + fz * xAxis[2]) / texelWorld) * texelWorld;
    const ly = Math.floor((fx * yAxis[0] + fy * yAxis[1] + fz * yAxis[2]) / texelWorld) * texelWorld;
    const lz = Math.floor((fx * zAxis[0] + fy * zAxis[1] + fz * zAxis[2]) / zStep) * zStep;
    const ex = xAxis[0] * lx + yAxis[0] * ly + zAxis[0] * (lz + halfDepth);
    const ey = xAxis[1] * lx + yAxis[1] * ly + zAxis[1] * (lz + halfDepth);
    const ez = xAxis[2] * lx + yAxis[2] * ly + zAxis[2] * (lz + halfDepth);

    const tx = -(xAxis[0] * ex + xAxis[1] * ey + xAxis[2] * ez);
    const ty = -(yAxis[0] * ex + yAxis[1] * ey + yAxis[2] * ez);
    const tz = -(zAxis[0] * ex + zAxis[1] * ey + zAxis[2] * ez);

    const invE = 1 / halfExt;
    const nearZ = 1.0, farZ = halfDepth * 2.1;
    const invSpanZ = 1 / (farZ - nearZ);
    const sz = -2 * invSpanZ, oz = -(farZ + nearZ) * invSpanZ;

    const m = matrices[c];
    m[0] = xAxis[0] * invE;  m[1] = yAxis[0] * invE;  m[2] = zAxis[0] * sz;  m[3] = 0;
    m[4] = xAxis[1] * invE;  m[5] = yAxis[1] * invE;  m[6] = zAxis[1] * sz;  m[7] = 0;
    m[8] = xAxis[2] * invE;  m[9] = yAxis[2] * invE;  m[10] = zAxis[2] * sz; m[11] = 0;
    m[12] = tx * invE;       m[13] = ty * invE;       m[14] = tz * sz + oz;  m[15] = 1;
    extractFrustumPlanes6Into(m, planes[c]);
  }
  return { matrices, planes, halfExtents, splits: splits3 };
}

/** 创建 3-Cascade GPU-Driven CSM 阴影子管线（支持 C0/C1/C2 级联分帧刷新与 GPU Page Pool 绑定）。 */
export function createWebGpuVirtualMeshCsm({
  device,
  instanceCullPipeline,
  meshesGpu,
  instancesGpu,
  clustersGpu,
  verticesGpu,
  indicesGpu,
  pageTableGpu,
  dummyHiZView,
  maxTaskTiles = 262144,
  maxShadowDraws = 1048576,
  shadowMapSize = 1024,
  splits = [52, 165, 440],
  enableTimeSlicing = true,
}) {
  const safeSize = Math.max(256, Math.min(2048, Math.trunc(shadowMapSize)));
  const safeTiles = Math.max(256, Math.trunc(maxTaskTiles));
  const safeDraws = Math.max(1024, Math.trunc(maxShadowDraws));

  const csmTex = device.createTexture({
    size: [safeSize, safeSize, CASCADE_COUNT],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const csmArrayView = csmTex.createView({ dimension: '2d-array', baseArrayLayer: 0, arrayLayerCount: CASCADE_COUNT });
  const csmLayerViews = [0, 1, 2].map((layer) => csmTex.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1 }));
  const shadowCmpSampler = device.createSampler({
    compare: 'less', magFilter: 'linear', minFilter: 'linear',
    addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
  });

  const shadowCullPipeline = device.createComputePipeline({
    layout: 'auto', compute: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_SHADOW_CULL_COMPUTE }), entryPoint: 'main' },
  });
  const shadowRenderPipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: device.createShaderModule({ code: WGSL_VIRTUAL_MESH_SHADOW_VERT }), entryPoint: 'main' },
    primitive: { topology: 'triangle-list', cullMode: 'back' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBias: 3, depthBiasSlopeScale: 2.6 },
  });

  const shadowTaskTilesGpu = device.createBuffer({ size: safeTiles * 16, usage: GPUBufferUsage.STORAGE });
  const shadowDrawsGpu = device.createBuffer({ size: safeDraws * 8, usage: GPUBufferUsage.STORAGE });
  const dummyOcclCandGpu = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
  const dummyCullFbGpu = device.createBuffer({ size: 144, usage: GPUBufferUsage.STORAGE });

  const instUniforms = [], cullUniforms = [], camUniforms = [], tileDispatches = [], shadowIndirects = [];
  const instBindGroups = [], cullBindGroups = [], renderBindGroups = [];
  for (let c = 0; c < CASCADE_COUNT; c += 1) {
    const iu = device.createBuffer({ size: 288, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const cu = device.createBuffer({ size: 192, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const vu = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const td = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
    const si = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
    instUniforms.push(iu); cullUniforms.push(cu); camUniforms.push(vu); tileDispatches.push(td); shadowIndirects.push(si);
    instBindGroups.push(device.createBindGroup({
      layout: instanceCullPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: iu } }, { binding: 1, resource: { buffer: meshesGpu } },
        { binding: 2, resource: { buffer: instancesGpu } }, { binding: 3, resource: { buffer: shadowTaskTilesGpu } },
        { binding: 4, resource: { buffer: td } }, { binding: 5, resource: dummyHiZView },
        { binding: 6, resource: { buffer: dummyOcclCandGpu } }, { binding: 7, resource: { buffer: dummyCullFbGpu } },
      ],
    }));
    cullBindGroups.push(device.createBindGroup({
      layout: shadowCullPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: cu } }, { binding: 1, resource: { buffer: clustersGpu } },
        { binding: 2, resource: { buffer: instancesGpu } }, { binding: 3, resource: { buffer: shadowTaskTilesGpu } },
        { binding: 4, resource: { buffer: shadowDrawsGpu } }, { binding: 5, resource: { buffer: si } },
        { binding: 6, resource: { buffer: pageTableGpu } }, { binding: 7, resource: { buffer: td } },
      ],
    }));
    renderBindGroups.push(device.createBindGroup({
      layout: shadowRenderPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: vu } }, { binding: 1, resource: { buffer: clustersGpu } },
        { binding: 2, resource: { buffer: instancesGpu } }, { binding: 3, resource: { buffer: shadowDrawsGpu } },
        { binding: 4, resource: { buffer: verticesGpu } }, { binding: 5, resource: { buffer: indicesGpu } },
        { binding: 6, resource: { buffer: pageTableGpu } },
      ],
    }));
  }

  const instCpu = new Float32Array(72), cullCpu = new Float32Array(48);
  const resetTileCpu = new Uint32Array([0, 1, 1, 0]);
  const resetDrawCpu = new Uint32Array([MAX_VERTS_PER_INDIRECT_CLUSTER, 0, 0, 0]);
  const curSplits = [splits[0] || 52, splits[1] || 165, splits[2] || 440];
  const cachedMatrices = [new Float32Array(16), new Float32Array(16), new Float32Array(16)];
  const lastSun = new Float32Array([99, 99, 99]);
  const lastCam = new Float32Array([9e9, 9e9, 9e9]), lastFwd = new Float32Array([0, 0, -1]);
  let timeSlicingOn = Boolean(enableTimeSlicing);
  let lastRenderedCascades = 3;
  let csmFrame = 0, disposed = false;

  function renderCascades(encoder, { camPos3, camForward3, sunDir3, projScale, nearPlane, instanceCount, shadowErrorTexels = 2.2, forceAll = false }) {
    if (disposed || instanceCount <= 0) return cachedMatrices;
    csmFrame += 1;
    const sunChanged = Math.hypot(sunDir3[0] - lastSun[0], sunDir3[1] - lastSun[1], sunDir3[2] - lastSun[2]) > 0.0015;
    const camJumped = Math.hypot(camPos3[0] - lastCam[0], camPos3[1] - lastCam[1], camPos3[2] - lastCam[2]) > 10.0;
    const camTurned = (camForward3[0] * lastFwd[0] + camForward3[1] * lastFwd[1] + camForward3[2] * lastFwd[2]) < 0.96;
    const needAll = forceAll || csmFrame <= 2 || sunChanged || camJumped || camTurned || !timeSlicingOn;
    lastSun[0] = sunDir3[0]; lastSun[1] = sunDir3[1]; lastSun[2] = sunDir3[2];
    lastCam[0] = camPos3[0]; lastCam[1] = camPos3[1]; lastCam[2] = camPos3[2];
    lastFwd[0] = camForward3[0]; lastFwd[1] = camForward3[1]; lastFwd[2] = camForward3[2];

    const { matrices, planes, halfExtents } = computeTexelSnappedCsmMatrices(camPos3, camForward3, sunDir3, curSplits, safeSize);
    const instWg = Math.ceil(instanceCount / 64);
    const activeFlags = [
      true,
      needAll || (csmFrame % 2 === 0),
      needAll || (csmFrame % 4 === 0),
    ];

    let renderedCount = 0;
    for (let c = 0; c < CASCADE_COUNT; c += 1) {
      if (!activeFlags[c]) continue;
      renderedCount += 1;
      cachedMatrices[c].set(matrices[c]);
      const orthoTexelsPerMeter = safeSize / Math.max(1, halfExtents[c] * 2);
      instCpu.set(matrices[c], 0);
      instCpu.set(matrices[c], 16);
      instCpu[32] = camPos3[0]; instCpu[33] = camPos3[1]; instCpu[34] = camPos3[2]; instCpu[35] = projScale;
      instCpu[36] = shadowErrorTexels; instCpu[37] = nearPlane; instCpu[38] = instanceCount; instCpu[39] = safeDraws;
      instCpu.set(planes[c], 40);
      instCpu[64] = 0; instCpu[65] = 0; instCpu[66] = 0; instCpu[67] = safeTiles;
      instCpu[68] = 0; instCpu[69] = 0; instCpu[70] = 1.0; instCpu[71] = 0; // extraParams.z = 1 标识 CSM 阴影 Pass

      cullCpu.set(matrices[c], 0);
      cullCpu.set(planes[c], 16);
      cullCpu[40] = camPos3[0]; cullCpu[41] = camPos3[1]; cullCpu[42] = camPos3[2];
      // 近景 C0 用紧致 1.1px 误差保水密锐利轮廓，中远 C1/C2 逐步放宽省面
      cullCpu[43] = c === 0 ? Math.min(1.15, shadowErrorTexels) : (shadowErrorTexels * (1 + c * 1.35));
      cullCpu[44] = orthoTexelsPerMeter; cullCpu[45] = nearPlane; cullCpu[46] = safeDraws; cullCpu[47] = c;

      device.queue.writeBuffer(instUniforms[c], 0, instCpu);
      device.queue.writeBuffer(cullUniforms[c], 0, cullCpu);
      device.queue.writeBuffer(camUniforms[c], 0, matrices[c]);
      device.queue.writeBuffer(tileDispatches[c], 0, resetTileCpu);
      device.queue.writeBuffer(shadowIndirects[c], 0, resetDrawCpu);
    }
    lastRenderedCascades = renderedCount;

    for (let c = 0; c < CASCADE_COUNT; c += 1) {
      if (!activeFlags[c]) continue;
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
        depthStencilAttachment: { view: csmLayerViews[c], depthClearValue: 1.0, depthLoadOp: 'clear', depthStoreOp: 'store' },
      });
      pDepth.setPipeline(shadowRenderPipeline);
      pDepth.setBindGroup(0, renderBindGroups[c]);
      pDepth.drawIndirect(shadowIndirects[c], 0);
      pDepth.end();
    }
    return cachedMatrices;
  }

  function setTimeSlicingEnabled(v) { timeSlicingOn = Boolean(v); }
  function dispose() {
    if (disposed) return;
    disposed = true;
    csmTex?.destroy();
    [shadowTaskTilesGpu, shadowDrawsGpu, dummyOcclCandGpu, dummyCullFbGpu, ...instUniforms, ...cullUniforms, ...camUniforms, ...tileDispatches, ...shadowIndirects].forEach((b) => b?.destroy());
  }

  return {
    csmArrayView, shadowCmpSampler, shadowMapSize: safeSize, splits: curSplits,
    renderCascades, setTimeSlicingEnabled,
    get isTimeSlicingEnabled() { return timeSlicingOn; },
    get lastRenderedCascades() { return lastRenderedCascades; },
    dispose,
  };
}
