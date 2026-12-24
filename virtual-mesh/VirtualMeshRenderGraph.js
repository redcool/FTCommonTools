// VirtualMeshRenderGraph.js — 轻量显式数据流编排器与统一 IVirtualMeshPass 契约（架构串联层，FTCommonTools v0.3.2.0 · <=145L）。
// 践行「架构 + 独立零件 + 接口串联成流」铁律：
//   - 严格按 L3(Cull) → L4(Raster/Shadow) → L5(Resolve/Composite) → L6(Post/Present) 单向流执行；
//   - 支持运行期按 Pass 名一键开关做 A/B 性能归因（Profile GPU），且 dispose() 自动按逆序零泄漏释放！

export const VM_GRAPH_STAGES = Object.freeze({
  L3_CULL: 30,
  L4_RASTER: 40,
  L4_SHADOW: 45,
  L5_RESOLVE: 50,
  L5_COMPOSITE: 55,
  L6_POST: 60,
  L6_PRESENT: 65,
});

/** 校验任意 Pass 零件是否符合 IVirtualMeshPass 最小契约。 */
export function assertValidVirtualMeshPass(pass) {
  if (!pass || typeof pass !== 'object') throw new TypeError('IVirtualMeshPass: must be an object');
  if (!pass.name || typeof pass.name !== 'string') throw new TypeError('IVirtualMeshPass: missing string "name"');
  if (typeof pass.encode !== 'function') throw new TypeError(`IVirtualMeshPass(${pass.name}): missing encode(encoder, frameCtx)`);
  return pass;
}

/**
 * 创建轻量声明式 VirtualMesh 数据流渲染图（零 GPU/DOM 静态依赖，100% 可独立单测）。
 */
export function createVirtualMeshRenderGraph() {
  const passes = []; // { name, stage, order, enabled, encode, isActive?, dispose? }
  const byName = new Map();
  let insertOrder = 0;
  let sorted = true;
  let executedCount = 0;
  let disposed = false;

  function addPass(passSpec) {
    assertValidVirtualMeshPass(passSpec);
    if (byName.has(passSpec.name)) {
      throw new Error(`VirtualMeshRenderGraph: duplicate pass name "${passSpec.name}"`);
    }
    const node = {
      name: passSpec.name,
      stage: Number.isFinite(passSpec.stage) ? passSpec.stage : VM_GRAPH_STAGES.L5_RESOLVE,
      order: insertOrder++,
      enabled: passSpec.enabled !== false,
      isActive: typeof passSpec.isActive === 'function' ? passSpec.isActive : null,
      encode: passSpec.encode,
      dispose: typeof passSpec.dispose === 'function' ? passSpec.dispose : null,
      runCount: 0,
    };
    passes.push(node);
    byName.set(node.name, node);
    sorted = false;
    return node;
  }

  function ensureSorted() {
    if (sorted) return;
    passes.sort((a, b) => (a.stage - b.stage) || (a.order - b.order));
    sorted = true;
  }

  function setPassEnabled(name, flag) {
    const node = byName.get(String(name));
    if (!node) return false;
    node.enabled = Boolean(flag);
    return true;
  }

  function isPassEnabled(name) {
    return Boolean(byName.get(String(name))?.enabled);
  }

  /** 按 L3→L4→L5→L6 单向数据流依次执行所有激活 Pass。 */
  function execute(encoder, frameCtx) {
    if (disposed) return 0;
    ensureSorted();
    let ran = 0;
    for (let i = 0; i < passes.length; i += 1) {
      const p = passes[i];
      if (!p.enabled) continue;
      if (p.isActive && !p.isActive(frameCtx)) continue;
      p.encode(encoder, frameCtx);
      p.runCount += 1;
      ran += 1;
    }
    executedCount += 1;
    return ran;
  }

  function getPassSummary() {
    ensureSorted();
    return passes.map((p) => ({ name: p.name, stage: p.stage, enabled: p.enabled, runCount: p.runCount }));
  }

  /** 严格按执行逆序释放所有挂接的 Pass 资源，防残留依赖。 */
  function dispose() {
    if (disposed) return;
    disposed = true;
    ensureSorted();
    for (let i = passes.length - 1; i >= 0; i -= 1) {
      passes[i].dispose?.();
    }
    passes.length = 0;
    byName.clear();
  }

  return {
    addPass,
    setPassEnabled,
    isPassEnabled,
    execute,
    getPassSummary,
    get frameExecutions() { return executedCount; },
    get passCount() { return passes.length; },
    dispose,
  };
}

/** 串联工具：按 L3→L4→L5→L6 标准顺序将 VirtualMesh 六大独立零件注册入 RenderGraph。 */
export function registerDefaultVirtualMeshPasses(renderGraph, d) {
  renderGraph.addPass({
    name: 'l3_chunk_bvh_dag_cull', stage: VM_GRAPH_STAGES.L3_CULL,
    encode(enc, f) {
      if (d.dynSlotCount > 0) enc.clearBuffer(d.instanceGpu, d.explicitInstCount * 32, 65536 * 32);
      enc.clearBuffer(d.visibleDrawsGpu, d.maxVisDraws * 2 * 8, d.maxSwDraws * 8);
      d.clusterBvh.encodeResetRootQueue(enc);
      d.chunkCull.encodePasses(enc, f.boundHiZView, f.tsFrame);
      d.clusterBvh.encodeTraverse(enc, f.tsFrame);
      const cp = enc.beginComputePass(f.tsFrame ? { timestampWrites: f.tsFrame.passWrites('cull') } : undefined);
      cp.setPipeline(d.cullPipeline); cp.setBindGroup(0, f.cullBindGroup); cp.dispatchWorkgroupsIndirect(d.tileDispatchGpu, 0); cp.end();
    },
  });
  renderGraph.addPass({
    name: 'l4_hw_sw_hiz_raster', stage: VM_GRAPH_STAGES.L4_RASTER,
    encode(enc, f) {
      const vp1 = enc.beginRenderPass({
        ...(f.tsFrame ? { timestampWrites: f.tsFrame.passWrites('vis') } : {}),
        colorAttachments: [{ view: f.visView, clearValue: { r: 0xffffffff, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }],
        depthStencilAttachment: { view: f.depthView, depthClearValue: 0.0, depthLoadOp: 'clear', depthStoreOp: 'store' },
      });
      vp1.setPipeline(d.visPipeline); vp1.setBindGroup(0, d.visBindGroupA); vp1.drawIndirect(d.pagePool.cullFeedbackGpu, d.offsets.PHASE1_DRAW); vp1.end();
      d.swRaster.encodeDepth(enc, f.effVp, d.pagePool.cullFeedbackGpu, d.offsets.SW_DISPATCH, f.tsFrame);
      if (f.hiZEnabled && d.hiZ) {
        d.hiZ.buildFromDepth(enc, f.depthView, f.rtW, f.rtH, d.swRaster.getSwDepthBuffer());
        if (f.useHiZThisFrame) {
          const cp2 = enc.beginComputePass(); cp2.setPipeline(d.phase2Pipeline); cp2.setBindGroup(0, f.phase2BindGroup); cp2.dispatchWorkgroupsIndirect(d.pagePool.cullFeedbackGpu, d.offsets.PHASE2_DISPATCH); cp2.end();
          const vp2 = enc.beginRenderPass({ colorAttachments: [{ view: f.visView, loadOp: 'load', storeOp: 'store' }], depthStencilAttachment: { view: f.depthView, depthLoadOp: 'load', depthStoreOp: 'store' } });
          vp2.setPipeline(d.visPipeline); vp2.setBindGroup(0, d.visBindGroupB); vp2.drawIndirect(d.indirectArgsBGpu, 0); vp2.end();
          if (f.camMovedFast) d.hiZ.buildFromDepth(enc, f.depthView, f.rtW, f.rtH, d.swRaster.getSwDepthBuffer());
        }
      }
      d.swRaster.encodeVis(enc, d.pagePool.cullFeedbackGpu, d.offsets.SW_DISPATCH, f.tsFrame);
    },
  });
  renderGraph.addPass({
    name: 'l4_csm_shadow', stage: VM_GRAPH_STAGES.L4_SHADOW, isActive: (f) => f.csmEnabled,
    encode(enc, f) {
      f.csmMats = d.csm.renderCascades(enc, { camPos3: f.camPos3, camForward3: f.camFwdScratch, sunDir3: f.curSunDir, projScale: f.effProjScale, nearPlane: f.nearPlane, instanceCount: d.explicitInstCount + (d.dynSlotCount > 0 ? 65536 : 0) });
    },
  });
  renderGraph.addPass({
    name: 'l5_tile_pbr_resolve', stage: VM_GRAPH_STAGES.L5_RESOLVE,
    encode(enc, f) {
      f.uploadResolveUniforms(f.csmMats);
      f.didFeedbackCopy = d.pagePool.recordFeedbackCopy(enc, f.frameCounter);
      if (f.doReadback) {
        enc.copyBufferToBuffer(d.pagePool.cullFeedbackGpu, 0, d.readbackGpu, 0, d.offsets.HEADER_BYTES);
        enc.copyBufferToBuffer(d.indirectArgsBGpu, 0, d.readbackGpu, d.offsets.HEADER_BYTES, 16);
        enc.copyBufferToBuffer(d.tileDispatchGpu, 0, d.readbackGpu, d.offsets.HEADER_BYTES + 16, 16);
      }
      d.tileResolve.encode(enc, f.rtW, f.rtH, { hwVisView: f.visView, swVisBuf: d.swRaster.getSwVisBuffer(), hdrStorageView: d.hdrGammaBlit.getHdrView() }, f.tsFrame);
    },
  });
  renderGraph.addPass({
    name: 'l5_far_impostor', stage: VM_GRAPH_STAGES.L5_COMPOSITE,
    encode(enc, f) {
      d.impostorPass.encode(enc, d.hdrGammaBlit.getHdrView(), f.depthView, d.pagePool.cullFeedbackGpu, d.offsets.IMPOSTOR_DRAW, f.impostorParams);
    },
  });
  renderGraph.addPass({
    name: 'l6_tsr_framegen_blit', stage: VM_GRAPH_STAGES.L6_POST,
    encode(enc, f) {
      let finalHdrView = d.hdrGammaBlit.getHdrView(), finalHdrTex = d.hdrGammaBlit.getHdrTexture();
      if (f.tsrOn) {
        const tsrOut = d.tsrPass.encode(enc, { renderW: f.rtW, renderH: f.rtH, currHdrView: finalHdrView, hwDepthView: f.depthView, swDepthBuf: d.swRaster.getSwDepthBuffer(), currToPrevMat: f.currToPrevScratch, jitterPx: f.jitterPx, tsFrame: f.tsFrame });
        if (tsrOut) { finalHdrView = tsrOut.outputView; finalHdrTex = tsrOut.outputTexture; }
      }
      f.onFinalHdr(finalHdrView, finalHdrTex, enc);
      d.hdrGammaBlit.encodeHdrToGamma(enc, f.onGammaOverlay, undefined, finalHdrView);
      if (f.presentToBackbuffer) d.hdrGammaBlit.encodeBlitToBackbuffer(enc, d.ctx.getCurrentTexture().createView());
    },
  });
}
