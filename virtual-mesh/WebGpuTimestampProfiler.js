// WebGpuTimestampProfiler.js — 零依赖 WebGPU 硬件 timestamp-query 纳秒级硅片计时器（FTCommonTools v0.2.6.1 · <=85L）。
// 彻底区分「Windows DWM 交换链上屏 FPS」与「GPU 硅片真实计算+渲染耗时（ms / 理论 GPU FPS）」，异步读回零阻塞、dispose 零泄漏。

export function createWebGpuTimestampProfiler(device, { sampleIntervalFrames = 10, maxSlots = 16 } = {}) {
  const supported = Boolean(device?.features?.has?.('timestamp-query') && typeof device.createQuerySet === 'function');
  if (!supported) {
    return {
      supported: false,
      beginFrame: () => null,
      getStats: () => ({ supported: false, totalGpuMs: 0, theoreticalGpuFps: 0, cullMs: 0, visPassMs: 0, resolveMs: 0 }),
      dispose: () => {},
    };
  }

  const querySet = device.createQuerySet({ type: 'timestamp', count: maxSlots });
  const resolveBuf = device.createBuffer({ size: maxSlots * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  const readBuf = device.createBuffer({ size: maxSlots * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });

  let mapping = false, disposed = false;
  let totalGpuMs = 0, cullMs = 0, visPassMs = 0, resolveMs = 0;

  function beginFrame(frameCounter) {
    if (disposed || mapping || (frameCounter % sampleIntervalFrames !== 3)) return null;
    let cursor = 0;
    const ranges = [];
    return {
      passWrites(bucket) {
        if (cursor + 2 > maxSlots) return undefined;
        const b = cursor, e = cursor + 1;
        cursor += 2;
        ranges.push([bucket, b, e]);
        return { querySet, beginningOfPassWriteIndex: b, endOfPassWriteIndex: e };
      },
      resolve(encoder) {
        if (cursor === 0 || disposed) return false;
        encoder.resolveQuerySet(querySet, 0, cursor, resolveBuf, 0);
        encoder.copyBufferToBuffer(resolveBuf, 0, readBuf, 0, cursor * 8);
        return true;
      },
      pollAfterSubmit(didResolve) {
        if (!didResolve || disposed || mapping) return;
        mapping = true;
        const snapRanges = ranges;
        const byteLen = cursor * 8;
        readBuf.mapAsync(GPUMapMode.READ).then(() => {
          if (!disposed) {
            const u64 = new BigUint64Array(readBuf.getMappedRange(0, byteLen));
            let cSum = 0, vSum = 0, rSum = 0, minT = u64[0], maxT = u64[0];
            for (let i = 0; i < snapRanges.length; i += 1) {
              const [bk, s0, s1] = snapRanges[i];
              const t0 = u64[s0], t1 = u64[s1];
              if (t0 < minT) minT = t0;
              if (t1 > maxT) maxT = t1;
              const dt = t1 >= t0 ? Number(t1 - t0) / 1e6 : 0;
              if (bk === 'cull') cSum += dt;
              else if (bk === 'vis') vSum += dt;
              else if (bk === 'resolve') rSum += dt;
            }
            const spanMs = maxT >= minT ? Number(maxT - minT) / 1e6 : (cSum + vSum + rSum);
            // 平滑 0.35 EWMA，杜绝单帧偶发抖动但迅速响应拉近/推远真实耗时变化
            const alpha = totalGpuMs > 0 ? 0.35 : 1.0;
            totalGpuMs = totalGpuMs * (1 - alpha) + spanMs * alpha;
            cullMs = cullMs * (1 - alpha) + cSum * alpha;
            visPassMs = visPassMs * (1 - alpha) + vSum * alpha;
            resolveMs = resolveMs * (1 - alpha) + rSum * alpha;
            readBuf.unmap();
          }
          mapping = false;
        }, () => { mapping = false; });
      },
    };
  }

  return {
    supported: true,
    beginFrame,
    getStats: () => ({
      supported: true,
      totalGpuMs: Number(totalGpuMs.toFixed(3)),
      theoreticalGpuFps: totalGpuMs > 0.005 ? Math.round(1000 / totalGpuMs) : 0,
      cullMs: Number(cullMs.toFixed(3)),
      visPassMs: Number(visPassMs.toFixed(3)),
      resolveMs: Number(resolveMs.toFixed(3)),
    }),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      querySet.destroy(); resolveBuf.destroy(); readBuf.destroy();
    },
  };
}
