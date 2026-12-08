// ClientPredictionRollback.js — 客户端确定性本地预测与权威状态对账回滚缓冲。
// 职责：
//   1. 记录本地未确认输入帧环形历史（inputSeq -> { inputCommand, deltaSeconds, predictedState }）。
//   2. 收到服务端权威 ackSeq + authoritativeState 时对比预测误差，仅在超出阈值时回滚并按序重放未确认输入。
//   3. 输出平滑指数衰减的视觉纠偏偏移量（visualCorrectionOffset），避免高延迟回滚导致画面硬跳，并支持 100m 整格漂移。

function sanitizeFiniteNumber(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function cloneSpatialState(state) {
  return {
    ...state,
    x: sanitizeFiniteNumber(state?.x, 0),
    y: sanitizeFiniteNumber(state?.y, 0),
    z: sanitizeFiniteNumber(state?.z, 0),
    vx: sanitizeFiniteNumber(state?.vx, 0),
    vy: sanitizeFiniteNumber(state?.vy, 0),
    vz: sanitizeFiniteNumber(state?.vz, 0),
  };
}

/**
 * 默认轻量运动学步进器（可由游戏业务注入带物理/碰撞的自定义确定性 simulateStep）。
 */
export function defaultKinematicSimulateStep(state, inputCommand, deltaSeconds) {
  const dt = Math.max(0, sanitizeFiniteNumber(deltaSeconds, 1 / 60));
  const speed = sanitizeFiniteNumber(inputCommand?.speedMetersPerSec, 6.0);
  const mx = sanitizeFiniteNumber(inputCommand?.moveX, 0);
  const mz = sanitizeFiniteNumber(inputCommand?.moveZ, 0);
  const len = Math.hypot(mx, mz);
  const nx = len > 1 ? mx / len : mx;
  const nz = len > 1 ? mz / len : mz;
  const vx = nx * speed;
  const vz = nz * speed;
  return {
    ...state,
    x: state.x + vx * dt,
    y: state.y + sanitizeFiniteNumber(state.vy, 0) * dt,
    z: state.z + vz * dt,
    vx,
    vz,
    yawRadians: inputCommand?.aimYawRadians ?? state.yawRadians ?? 0,
  };
}

/**
 * 创建客户端预测与回滚对账器。
 */
export function createClientPredictionRollback({
  initialState = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, yawRadians: 0 },
  simulateStep = defaultKinematicSimulateStep,
  historyCapacity = 128,
  positionErrorThreshold = 0.05,
  visualErrorDecayRate = 14.0,
} = {}) {
  if (typeof simulateStep !== 'function') {
    throw new Error('createClientPredictionRollback 需要有效的 simulateStep 函数');
  }

  const maxHistory = Math.max(8, Math.floor(sanitizeFiniteNumber(historyCapacity, 128)));
  const errThreshold = Math.max(0, sanitizeFiniteNumber(positionErrorThreshold, 0.05));
  const decayRate = Math.max(0.1, sanitizeFiniteNumber(visualErrorDecayRate, 14.0));

  let predictedState = cloneSpatialState(initialState);
  let lastInputSeq = 0;
  let lastAckSeq = 0;
  const pendingHistory = [];
  const visualCorrectionOffset = { x: 0, y: 0, z: 0 };

  let rollbackCount = 0;
  let confirmedWithoutRollbackCount = 0;
  let totalReplayedInputs = 0;
  let maxObservedErrorMeters = 0;

  /**
   * 消费一帧本地玩家输入并立即前推客户端预测状态（零延迟操控手感）。
   */
  function predictLocalInput(inputCommand, deltaSeconds) {
    const dt = Math.max(0, sanitizeFiniteNumber(deltaSeconds, 1 / 60));
    lastInputSeq += 1;
    const stampedInput = {
      ...inputCommand,
      seq: lastInputSeq,
    };

    predictedState = cloneSpatialState(simulateStep(predictedState, stampedInput, dt));
    pendingHistory.push({
      inputSeq: lastInputSeq,
      inputCommand: stampedInput,
      deltaSeconds: dt,
      predictedState: cloneSpatialState(predictedState),
    });

    while (pendingHistory.length > maxHistory) {
      pendingHistory.shift();
    }

    return {
      inputSeq: lastInputSeq,
      predictedState: cloneSpatialState(predictedState),
    };
  }

  /**
   * 收到服务端权威确认帧（ackSeq + authoritativeState）时执行误差对比与必要回滚重放。
   */
  function reconcileAuthoritativeState({ ackSeq, authoritativeState }) {
    const cleanAckSeq = Math.max(0, Math.trunc(sanitizeFiniteNumber(ackSeq, 0)));
    if (cleanAckSeq < lastAckSeq) {
      return {
        ignored: true,
        rolledBack: false,
        positionErrorMeters: 0,
        replayedCount: 0,
      };
    }

    const authState = cloneSpatialState(authoritativeState);
    lastAckSeq = cleanAckSeq;

    // 定位 ackSeq 当时对应的本地预测快照
    let ackEntry = null;
    let firstUnackedIdx = 0;
    while (firstUnackedIdx < pendingHistory.length && pendingHistory[firstUnackedIdx].inputSeq <= cleanAckSeq) {
      if (pendingHistory[firstUnackedIdx].inputSeq === cleanAckSeq) {
        ackEntry = pendingHistory[firstUnackedIdx];
      }
      firstUnackedIdx += 1;
    }

    // 丢弃已确认的历史帧，仅保留未确认输入供必要时重放
    if (firstUnackedIdx > 0) {
      pendingHistory.splice(0, firstUnackedIdx);
    }

    const compareTarget = ackEntry ? ackEntry.predictedState : predictedState;
    const positionErrorMeters = Math.hypot(
      compareTarget.x - authState.x,
      compareTarget.y - authState.y,
      compareTarget.z - authState.z
    );
    if (positionErrorMeters > maxObservedErrorMeters) {
      maxObservedErrorMeters = positionErrorMeters;
    }

    if (ackEntry && positionErrorMeters <= errThreshold) {
      confirmedWithoutRollbackCount += 1;
      return {
        ignored: false,
        rolledBack: false,
        positionErrorMeters: Number(positionErrorMeters.toFixed(6)),
        replayedCount: 0,
        predictedState: cloneSpatialState(predictedState),
      };
    }

    // 超出容差或历史丢失 -> 以权威状态为基准回滚并按序重放全部未确认输入
    const prevRenderX = predictedState.x + visualCorrectionOffset.x;
    const prevRenderY = predictedState.y + visualCorrectionOffset.y;
    const prevRenderZ = predictedState.z + visualCorrectionOffset.z;

    let replayedState = authState;
    for (let i = 0; i < pendingHistory.length; i += 1) {
      const item = pendingHistory[i];
      replayedState = cloneSpatialState(simulateStep(replayedState, item.inputCommand, item.deltaSeconds));
      item.predictedState = cloneSpatialState(replayedState);
    }

    predictedState = replayedState;
    // 将硬跳差值转入视觉纠偏偏移量，交由渲染帧指数平滑归零
    visualCorrectionOffset.x = prevRenderX - predictedState.x;
    visualCorrectionOffset.y = prevRenderY - predictedState.y;
    visualCorrectionOffset.z = prevRenderZ - predictedState.z;

    rollbackCount += 1;
    totalReplayedInputs += pendingHistory.length;

    return {
      ignored: false,
      rolledBack: true,
      positionErrorMeters: Number(positionErrorMeters.toFixed(6)),
      replayedCount: pendingHistory.length,
      predictedState: cloneSpatialState(predictedState),
    };
  }

  /**
   * 帧率无关指数衰减平滑消除视觉纠偏偏移量。
   */
  function stepVisualCorrection(deltaSeconds) {
    const dt = Math.max(0, sanitizeFiniteNumber(deltaSeconds, 1 / 60));
    const factor = Math.exp(-decayRate * dt);
    visualCorrectionOffset.x *= factor;
    visualCorrectionOffset.y *= factor;
    visualCorrectionOffset.z *= factor;
    if (Math.hypot(visualCorrectionOffset.x, visualCorrectionOffset.y, visualCorrectionOffset.z) < 1e-4) {
      visualCorrectionOffset.x = 0;
      visualCorrectionOffset.y = 0;
      visualCorrectionOffset.z = 0;
    }
    return { ...visualCorrectionOffset };
  }

  /**
   * 100m 整格世界原点漂移同步：平移预测态与全部未确认历史快照（视觉纠偏相对差值保持不变）。
   */
  function applyOriginShift(deltaX, deltaY = 0, deltaZ = 0) {
    const dx = sanitizeFiniteNumber(deltaX, 0);
    const dy = sanitizeFiniteNumber(deltaY, 0);
    const dz = sanitizeFiniteNumber(deltaZ, 0);
    predictedState.x += dx;
    predictedState.y += dy;
    predictedState.z += dz;
    for (let i = 0; i < pendingHistory.length; i += 1) {
      pendingHistory[i].predictedState.x += dx;
      pendingHistory[i].predictedState.y += dy;
      pendingHistory[i].predictedState.z += dz;
    }
  }

  function getRenderState() {
    return {
      ...predictedState,
      x: predictedState.x + visualCorrectionOffset.x,
      y: predictedState.y + visualCorrectionOffset.y,
      z: predictedState.z + visualCorrectionOffset.z,
    };
  }

  return {
    predictLocalInput,
    reconcileAuthoritativeState,
    stepVisualCorrection,
    applyOriginShift,
    getState: () => cloneSpatialState(predictedState),
    getRenderState,
    getVisualCorrectionOffset: () => ({ ...visualCorrectionOffset }),
    getPendingInputCount: () => pendingHistory.length,
    getStats: () => ({
      lastInputSeq,
      lastAckSeq,
      pendingInputs: pendingHistory.length,
      rollbackCount,
      confirmedWithoutRollbackCount,
      totalReplayedInputs,
      maxObservedErrorMeters: Number(maxObservedErrorMeters.toFixed(6)),
    }),
  };
}
