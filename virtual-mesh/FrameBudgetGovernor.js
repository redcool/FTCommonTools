// FrameBudgetGovernor.js — 零耦合闭环质量/防溢出调速器（纯函数状态机 · 严格按新鲜回读序号步进 · 宽死区阻尼 0 振荡，FTCommonTools v0.3.1.0 · <=110L）。
// 彻底从主渲染器剥离，零 GPU/DOM 依赖，可直接进行单元测试证明 0 振荡单调收敛！

/**
 * 创建防溢出/误差自适应闭环调速器（IFrameBudgetGovernor 标准契约）。
 * 严格约束：只在 readbackSeq 单调递增时更新一次，永远免疫“每帧拿旧回读连乘导致 1Hz 闪跳”的结构性缺陷！
 */
export function createFrameBudgetGovernor({
  triggerPressure = 0.96,
  relaxPressure = 0.65,
  rampUpFactor = 1.08,
  relaxDownFactor = 0.96,
  maxMultiplier = 3.0,
  minMultiplier = 1.0,
} = {}) {
  const hi = Math.max(0.5, Math.min(1.0, Number(triggerPressure) || 0.96));
  const lo = Math.max(0.1, Math.min(hi - 0.05, Number(relaxPressure) || 0.65));
  const up = Math.max(1.01, Math.min(1.5, Number(rampUpFactor) || 1.08));
  const down = Math.max(0.75, Math.min(0.995, Number(relaxDownFactor) || 0.96));
  const maxM = Math.max(1.0, Number(maxMultiplier) || 3.0);
  const minM = Math.max(0.25, Math.min(maxM, Number(minMultiplier) || 1.0));

  let multiplier = minM;
  let lastSeq = -1;
  let lastPressure = 0;
  let updates = 0;

  /** 仅在收到新一轮新鲜 GPU 回读包时调用；重复/过期的 seq 会被严格忽略！ */
  function onReadback({
    overflowFlags = 0,
    taskTiles = 0, maxTaskTiles = 1,
    swClusters = 0, maxSwDraws = 1,
    hwClusters = 0, maxVisDraws = 1,
  } = {}, readbackSeq = lastSeq + 1) {
    if (readbackSeq <= lastSeq) return multiplier;
    lastSeq = readbackSeq;
    updates += 1;

    const pTask = taskTiles / Math.max(1, maxTaskTiles);
    const pSw = swClusters / Math.max(1, maxSwDraws);
    const pHw = hwClusters / Math.max(1, maxVisDraws);
    lastPressure = Math.max(pTask, pSw, pHw);

    if (overflowFlags !== 0 || lastPressure > hi) {
      multiplier = Math.min(maxM, multiplier * up);
    } else if (lastPressure < lo && multiplier > minM) {
      multiplier = Math.max(minM, multiplier * down);
    }
    return multiplier;
  }

  function reset() {
    multiplier = minM;
    lastPressure = 0;
  }

  return {
    name: 'deadband_overflow_governor',
    onReadback,
    reset,
    getMultiplier: () => multiplier,
    getEffectiveErrorPx: (baseErrorPx) => Math.max(0.1, Number(baseErrorPx) || 1.0) * multiplier,
    getState: () => ({
      multiplier: Number(multiplier.toFixed(4)),
      lastPressure: Number(lastPressure.toFixed(4)),
      lastSeq,
      updates,
      deadband: [lo, hi],
    }),
  };
}
