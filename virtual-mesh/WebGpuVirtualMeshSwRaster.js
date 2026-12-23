// WebGpuVirtualMeshSwRaster.js — 亚像素微三角 GPU Compute 软光栅子系统（100% 核心 WebGPU 32-bit atomicMin，无需 atomic_u64 扩展，FTCommonTools v0.2.7.0 · <=265L）。
// 架构：
//   - Pass 1 视锥/DAG 裁剪按簇屏幕像素直径自动分流：大簇→硬件光栅(HW VisBuffer)，微簇(<=swThresholdPx)→本模块 Compute 软光栅(SW VisBuffer)；
//   - 簇内逐三角形裁剪（近面/2D 背面面积/视口外/0像素亚像素漏筛）+ 两阶段无竞态 32-bit atomicMin 深度/VisID 写入（先与硬件 depth24plus Early-Z 拒绝！）；
//   - 与 8×8 Tile Compute Resolve 零拷贝合流：逐像素取 min(hwDepth, swDepth)，彻底消除远景微三角硬件 2×2 Quad 75% 算力浪费！

const WGSL_SW_COMMON = /* wgsl */ `
struct SwCamUniforms {
  viewProj : mat4x4<f32>,
  screenAndParams : vec4<u32>,         // x=width, y=height, z=swDrawOffset(maxVisDraws*2), w=maxSwDraws
};
struct VmClusterMeta {
  boundSphere : vec4<f32>, coneAndCutoff : vec4<f32>, lodErrors : vec4<f32>,
  geomRange : vec4<u32>, selfLodSphere : vec4<f32>, parentLodSphere : vec4<f32>,
};
struct VmGpuPageEntry { slotBaseVertex : u32, slotFirstIndex : u32, activeMinLod : u32, missingChildPage : u32, };
struct VmInstanceTrs { posAndScale : vec4<f32>, rotAndMeta : vec4<f32>, };
struct VmPairItem { instanceId : u32, clusterId : u32, };
struct VmPackedVertex { posAndU : vec4<f32>, normAndV : vec4<f32>, };
struct SwDispatchRead { wgX : u32, wgY : u32, wgZ : u32, swCount : u32, };

fn swRotY(v : vec3<f32>, c : f32, s : f32) -> vec3<f32> {
  return vec3<f32>(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}
fn swEdge(a : vec2<f32>, b : vec2<f32>, p : vec2<f32>) -> f32 {
  return (p.x - a.x) * (b.y - a.y) - (p.y - a.y) * (b.x - a.x);
}
fn swTopLeft(a : vec2<f32>, b : vec2<f32>) -> bool {
  return (b.y > a.y) || (b.y == a.y && b.x < a.x);
}
`;

/** 0. 清除 SW Depth(0u=Reversed-Z远面) 与 SW Vis(0xffffffffu) 缓冲（2D 8×8 派发，原生支持 4K/8K/16K 绝不触及 65535 维度上限！）。 */
export const WGSL_SW_RASTER_CLEAR_COMPUTE = /* wgsl */ `
struct ClearParams { width : u32, height : u32, _p1 : u32, _p2 : u32, };
@group(0) @binding(0) var<uniform> uClr : ClearParams;
@group(0) @binding(1) var<storage, read_write> swDepthBuf : array<u32>;
@group(0) @binding(2) var<storage, read_write> swVisBuf : array<u32>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= uClr.width || gid.y >= uClr.height) { return; }
  let idx = gid.y * uClr.width + gid.x;
  swDepthBuf[idx] = 0u;
  swVisBuf[idx] = 0xffffffffu;
}
`;

/** 1. SW 软光栅 Pass A：Reversed-Z 32-bit float 深度 + Top-Left 严格填充规则 + Early-Z 拒绝 + atomicMax。 */
export const WGSL_SW_RASTER_DEPTH_COMPUTE = /* wgsl */ `${WGSL_SW_COMMON}
@group(0) @binding(0) var<uniform> uSw : SwCamUniforms;
@group(0) @binding(1) var<storage, read> clusters : array<VmClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> swDraws : array<VmPairItem>;
@group(0) @binding(4) var<storage, read> vertices : array<VmPackedVertex>;
@group(0) @binding(5) var<storage, read> indices : array<u32>;
@group(0) @binding(6) var<storage, read> pageTable : array<VmGpuPageEntry>;
@group(0) @binding(7) var<storage, read_write> swDepthBuf : array<atomic<u32>>;
@group(0) @binding(8) var hwDepthTex : texture_depth_2d;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(workgroup_id) wgId : vec3<u32>, @builtin(local_invocation_id) lid : vec3<u32>) {
  let wF = f32(uSw.screenAndParams.x); let hF = f32(uSw.screenAndParams.y);
  let wU = uSw.screenAndParams.x; let hU = uSw.screenAndParams.y;
  for (var sub : u32 = 0u; sub < 16u; sub = sub + 1u) {
    let swIdx = wgId.x * 16u + sub;
    if (swIdx >= uSw.screenAndParams.w) { break; }
    let drawIdx = uSw.screenAndParams.z + swIdx;
    if (drawIdx >= arrayLength(&swDraws)) { break; }
    let draw = swDraws[drawIdx];
    if (draw.clusterId == 0u) { continue; }
    let clu = clusters[draw.clusterId - 1u];
    let pEntry = pageTable[min(u32(max(0.0, round(clu.lodErrors.z))), arrayLength(&pageTable) - 1u)];
    if (pEntry.slotBaseVertex == 0xffffffffu) { continue; }
    let inst = instances[draw.instanceId];
    let s = inst.posAndScale.w; let cr = inst.rotAndMeta.x; let sr = inst.rotAndMeta.y;
    let triCount = clu.geomRange.y / 3u;
    let vBase = pEntry.slotBaseVertex + clu.geomRange.z;
    let iBase = pEntry.slotFirstIndex + clu.geomRange.x;

    for (var passT : u32 = 0u; passT < 2u; passT = passT + 1u) {
      let tid = lid.x + passT * 64u;
      if (tid >= triCount) { break; }
      let v0 = vertices[vBase + indices[iBase + tid * 3u]];
      let v1 = vertices[vBase + indices[iBase + tid * 3u + 1u]];
      let v2 = vertices[vBase + indices[iBase + tid * 3u + 2u]];
      let wp0 = inst.posAndScale.xyz + swRotY(v0.posAndU.xyz, cr, sr) * s;
      let wp1 = inst.posAndScale.xyz + swRotY(v1.posAndU.xyz, cr, sr) * s;
      let wp2 = inst.posAndScale.xyz + swRotY(v2.posAndU.xyz, cr, sr) * s;
      let c0 = uSw.viewProj * vec4<f32>(wp0, 1.0);
      let c1 = uSw.viewProj * vec4<f32>(wp1, 1.0);
      let c2 = uSw.viewProj * vec4<f32>(wp2, 1.0);
      if (c0.w <= 0.05 || c1.w <= 0.05 || c2.w <= 0.05) { continue; }
      let p0 = vec3<f32>((c0.x / c0.w * 0.5 + 0.5) * wF, (0.5 - c0.y / c0.w * 0.5) * hF, clamp((c0.w - c0.z) * 0.5 / c0.w, 0.0, 1.0));
      let p1 = vec3<f32>((c1.x / c1.w * 0.5 + 0.5) * wF, (0.5 - c1.y / c1.w * 0.5) * hF, clamp((c1.w - c1.z) * 0.5 / c1.w, 0.0, 1.0));
      let p2 = vec3<f32>((c2.x / c2.w * 0.5 + 0.5) * wF, (0.5 - c2.y / c2.w * 0.5) * hF, clamp((c2.w - c2.z) * 0.5 / c2.w, 0.0, 1.0));
      let area = swEdge(p0.xy, p1.xy, p2.xy);
      if (area <= 0.0001) { continue; }
      let minX = max(0, i32(floor(min(p0.x, min(p1.x, p2.x)))));
      let maxX = min(i32(wU) - 1, i32(ceil(max(p0.x, max(p1.x, p2.x)))));
      let minY = max(0, i32(floor(min(p0.y, min(p1.y, p2.y)))));
      let maxY = min(i32(hU) - 1, i32(ceil(max(p0.y, max(p1.y, p2.y)))));
      if (minX > maxX || minY > maxY || (maxX - minX) > 96 || (maxY - minY) > 96) { continue; }
      let invA = 1.0 / area;
      let tl0 = swTopLeft(p1.xy, p2.xy); let tl1 = swTopLeft(p2.xy, p0.xy); let tl2 = swTopLeft(p0.xy, p1.xy);
      for (var py : i32 = minY; py <= maxY; py = py + 1) {
        for (var px : i32 = minX; px <= maxX; px = px + 1) {
          let pt = vec2<f32>(f32(px) + 0.5, f32(py) + 0.5);
          let w0 = swEdge(p1.xy, p2.xy, pt); let w1 = swEdge(p2.xy, p0.xy, pt); let w2 = swEdge(p0.xy, p1.xy, pt);
          if ((w0 > 0.0 || (w0 == 0.0 && tl0)) && (w1 > 0.0 || (w1 == 0.0 && tl1)) && (w2 > 0.0 || (w2 == 0.0 && tl2))) {
            let z = (w0 * p0.z + w1 * p1.z + w2 * p2.z) * invA;
            let hwD = textureLoad(hwDepthTex, vec2<i32>(px, py), 0);
            if (z > hwD) {
              let dU = bitcast<u32>(clamp(z, 0.0, 1.0));
              atomicMax(&swDepthBuf[u32(py) * wU + u32(px)], dU);
            }
          }
        }
      }
    }
  }
}
`;

/** 2. SW 软光栅 Pass B：严格原子确定性写回胜出三角形（atomicMin 消除同深并发竞态闪烁！）。 */
export const WGSL_SW_RASTER_VIS_COMPUTE = /* wgsl */ `${WGSL_SW_COMMON}
@group(0) @binding(0) var<uniform> uSw : SwCamUniforms;
@group(0) @binding(1) var<storage, read> clusters : array<VmClusterMeta>;
@group(0) @binding(2) var<storage, read> instances : array<VmInstanceTrs>;
@group(0) @binding(3) var<storage, read> swDraws : array<VmPairItem>;
@group(0) @binding(4) var<storage, read> vertices : array<VmPackedVertex>;
@group(0) @binding(5) var<storage, read> indices : array<u32>;
@group(0) @binding(6) var<storage, read> pageTable : array<VmGpuPageEntry>;
@group(0) @binding(7) var<storage, read> swDepthBuf : array<u32>;
@group(0) @binding(8) var<storage, read_write> swVisBuf : array<atomic<u32>>;
@group(0) @binding(9) var hwDepthTex : texture_depth_2d;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(workgroup_id) wgId : vec3<u32>, @builtin(local_invocation_id) lid : vec3<u32>) {
  let wF = f32(uSw.screenAndParams.x); let hF = f32(uSw.screenAndParams.y);
  let wU = uSw.screenAndParams.x; let hU = uSw.screenAndParams.y;
  for (var sub : u32 = 0u; sub < 16u; sub = sub + 1u) {
    let swIdx = wgId.x * 16u + sub;
    if (swIdx >= uSw.screenAndParams.w) { break; }
    let drawIdx = uSw.screenAndParams.z + swIdx;
    if (drawIdx >= arrayLength(&swDraws)) { break; }
    let draw = swDraws[drawIdx];
    if (draw.clusterId == 0u) { continue; }
    let clu = clusters[draw.clusterId - 1u];
    let pEntry = pageTable[min(u32(max(0.0, round(clu.lodErrors.z))), arrayLength(&pageTable) - 1u)];
    if (pEntry.slotBaseVertex == 0xffffffffu) { continue; }
    let inst = instances[draw.instanceId];
    let s = inst.posAndScale.w; let cr = inst.rotAndMeta.x; let sr = inst.rotAndMeta.y;
    let triCount = clu.geomRange.y / 3u;
    let vBase = pEntry.slotBaseVertex + clu.geomRange.z;
    let iBase = pEntry.slotFirstIndex + clu.geomRange.x;

    for (var passT : u32 = 0u; passT < 2u; passT = passT + 1u) {
      let tid = lid.x + passT * 64u;
      if (tid >= triCount) { break; }
      let v0 = vertices[vBase + indices[iBase + tid * 3u]];
      let v1 = vertices[vBase + indices[iBase + tid * 3u + 1u]];
      let v2 = vertices[vBase + indices[iBase + tid * 3u + 2u]];
      let wp0 = inst.posAndScale.xyz + swRotY(v0.posAndU.xyz, cr, sr) * s;
      let wp1 = inst.posAndScale.xyz + swRotY(v1.posAndU.xyz, cr, sr) * s;
      let wp2 = inst.posAndScale.xyz + swRotY(v2.posAndU.xyz, cr, sr) * s;
      let c0 = uSw.viewProj * vec4<f32>(wp0, 1.0);
      let c1 = uSw.viewProj * vec4<f32>(wp1, 1.0);
      let c2 = uSw.viewProj * vec4<f32>(wp2, 1.0);
      if (c0.w <= 0.05 || c1.w <= 0.05 || c2.w <= 0.05) { continue; }
      let p0 = vec3<f32>((c0.x / c0.w * 0.5 + 0.5) * wF, (0.5 - c0.y / c0.w * 0.5) * hF, clamp((c0.w - c0.z) * 0.5 / c0.w, 0.0, 1.0));
      let p1 = vec3<f32>((c1.x / c1.w * 0.5 + 0.5) * wF, (0.5 - c1.y / c1.w * 0.5) * hF, clamp((c1.w - c1.z) * 0.5 / c1.w, 0.0, 1.0));
      let p2 = vec3<f32>((c2.x / c2.w * 0.5 + 0.5) * wF, (0.5 - c2.y / c2.w * 0.5) * hF, clamp((c2.w - c2.z) * 0.5 / c2.w, 0.0, 1.0));
      let area = swEdge(p0.xy, p1.xy, p2.xy);
      if (area <= 0.0001) { continue; }
      let minX = max(0, i32(floor(min(p0.x, min(p1.x, p2.x)))));
      let maxX = min(i32(wU) - 1, i32(ceil(max(p0.x, max(p1.x, p2.x)))));
      let minY = max(0, i32(floor(min(p0.y, min(p1.y, p2.y)))));
      let maxY = min(i32(hU) - 1, i32(ceil(max(p0.y, max(p1.y, p2.y)))));
      if (minX > maxX || minY > maxY || (maxX - minX) > 96 || (maxY - minY) > 96) { continue; }
      let invA = 1.0 / area;
      let tl0 = swTopLeft(p1.xy, p2.xy); let tl1 = swTopLeft(p2.xy, p0.xy); let tl2 = swTopLeft(p0.xy, p1.xy);
      let packedId = ((drawIdx & 0x00ffffffu) << 7u) | (tid & 127u) | 0x80000000u;
      for (var py : i32 = minY; py <= maxY; py = py + 1) {
        for (var px : i32 = minX; px <= maxX; px = px + 1) {
          let pt = vec2<f32>(f32(px) + 0.5, f32(py) + 0.5);
          let w0 = swEdge(p1.xy, p2.xy, pt); let w1 = swEdge(p2.xy, p0.xy, pt); let w2 = swEdge(p0.xy, p1.xy, pt);
          if ((w0 > 0.0 || (w0 == 0.0 && tl0)) && (w1 > 0.0 || (w1 == 0.0 && tl1)) && (w2 > 0.0 || (w2 == 0.0 && tl2))) {
            let z = (w0 * p0.z + w1 * p1.z + w2 * p2.z) * invA;
            let dU = bitcast<u32>(clamp(z, 0.0, 1.0));
            let idx = u32(py) * wU + u32(px);
            if (dU == swDepthBuf[idx] && z > textureLoad(hwDepthTex, vec2<i32>(px, py), 0)) { atomicMin(&swVisBuf[idx], packedId); }
          }
        }
      }
    }
  }
}
`;

/** 创建原生 WebGPU 亚像素 Compute 软光栅子管线（与硬件 VisBuffer 无缝合流，dispose 零显存泄漏）。 */
export function createWebGpuVirtualMeshSwRaster({ device, clusterMetaGpu, instanceGpu, visibleDrawsGpu, swDrawOffset = 0, vertexPoolGpu, indexPoolGpu, pageTableGpu, maxSwDraws = 65535 }) {
  const clearPipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: WGSL_SW_RASTER_CLEAR_COMPUTE }), entryPoint: 'main' } });
  const depthPipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: WGSL_SW_RASTER_DEPTH_COMPUTE }), entryPoint: 'main' } });
  const visPipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: WGSL_SW_RASTER_VIS_COMPUTE }), entryPoint: 'main' } });

  const clrUniformGpu = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const swUniformGpu = device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const swUniformBuf = new ArrayBuffer(80), swF32 = new Float32Array(swUniformBuf), swU32 = new Uint32Array(swUniformBuf);

  let curW = 0, curH = 0, swDepthGpu = null, swVisGpu = null;
  let clearBg = null, depthBg = null, visBg = null, lastHwDepthView = null, disposed = false;

  function ensureSize(w, h, hwDepthView) {
    const nw = Math.max(1, Math.trunc(w)), nh = Math.max(1, Math.trunc(h));
    if (nw === curW && nh === curH && swDepthGpu && lastHwDepthView === hwDepthView) return false;
    swDepthGpu?.destroy(); swVisGpu?.destroy();
    curW = nw; curH = nh; lastHwDepthView = hwDepthView;
    const totalPx = nw * nh;
    swDepthGpu = device.createBuffer({ size: totalPx * 4, usage: GPUBufferUsage.STORAGE });
    swVisGpu = device.createBuffer({ size: totalPx * 4, usage: GPUBufferUsage.STORAGE });
    device.queue.writeBuffer(clrUniformGpu, 0, new Uint32Array([nw, nh, 0, 0]));
    clearBg = device.createBindGroup({ layout: clearPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: clrUniformGpu } }, { binding: 1, resource: { buffer: swDepthGpu } }, { binding: 2, resource: { buffer: swVisGpu } }] });
    depthBg = device.createBindGroup({
      layout: depthPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: swUniformGpu } }, { binding: 1, resource: { buffer: clusterMetaGpu } },
        { binding: 2, resource: { buffer: instanceGpu } }, { binding: 3, resource: { buffer: visibleDrawsGpu } },
        { binding: 4, resource: { buffer: vertexPoolGpu } }, { binding: 5, resource: { buffer: indexPoolGpu } },
        { binding: 6, resource: { buffer: pageTableGpu } }, { binding: 7, resource: { buffer: swDepthGpu } },
        { binding: 8, resource: hwDepthView },
      ],
    });
    visBg = device.createBindGroup({
      layout: visPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: swUniformGpu } }, { binding: 1, resource: { buffer: clusterMetaGpu } },
        { binding: 2, resource: { buffer: instanceGpu } }, { binding: 3, resource: { buffer: visibleDrawsGpu } },
        { binding: 4, resource: { buffer: vertexPoolGpu } }, { binding: 5, resource: { buffer: indexPoolGpu } },
        { binding: 6, resource: { buffer: pageTableGpu } }, { binding: 7, resource: { buffer: swDepthGpu } },
        { binding: 8, resource: { buffer: swVisGpu } }, { binding: 9, resource: hwDepthView },
      ],
    });
    return true;
  }

  function encodeDepth(encoder, vp16, swDispatchBuf, swDispatchOffsetBytes, tsFrame = null) {
    if (disposed || !swDepthGpu) return;
    swF32.set(vp16, 0);
    swU32[16] = curW; swU32[17] = curH; swU32[18] = swDrawOffset; swU32[19] = maxSwDraws;
    device.queue.writeBuffer(swUniformGpu, 0, swUniformBuf);
    const pClr = encoder.beginComputePass();
    pClr.setPipeline(clearPipe); pClr.setBindGroup(0, clearBg); pClr.dispatchWorkgroups(Math.ceil(curW / 8), Math.ceil(curH / 8), 1); pClr.end();
    const pD = encoder.beginComputePass(tsFrame ? { timestampWrites: tsFrame.passWrites('vis') } : undefined);
    pD.setPipeline(depthPipe); pD.setBindGroup(0, depthBg); pD.dispatchWorkgroupsIndirect(swDispatchBuf, swDispatchOffsetBytes); pD.end();
  }

  function encodeVis(encoder, swDispatchBuf, swDispatchOffsetBytes, tsFrame = null) {
    if (disposed || !swDepthGpu) return;
    const pV = encoder.beginComputePass(tsFrame ? { timestampWrites: tsFrame.passWrites('vis') } : undefined);
    pV.setPipeline(visPipe); pV.setBindGroup(0, visBg); pV.dispatchWorkgroupsIndirect(swDispatchBuf, swDispatchOffsetBytes); pV.end();
  }

  function encode(encoder, vp16, swDispatchBuf, swDispatchOffsetBytes, tsFrame = null) {
    encodeDepth(encoder, vp16, swDispatchBuf, swDispatchOffsetBytes, tsFrame);
    encodeVis(encoder, swDispatchBuf, swDispatchOffsetBytes, tsFrame);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    swDepthGpu?.destroy(); swVisGpu?.destroy(); clrUniformGpu.destroy(); swUniformGpu.destroy();
  }

  return { ensureSize, encode, encodeDepth, encodeVis, getSwVisBuffer: () => swVisGpu, getSwDepthBuffer: () => swDepthGpu, dispose };
}
