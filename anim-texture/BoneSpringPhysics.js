// BoneSpringPhysics.js — 面向披风、背包挂件、机甲天线与尾巴的骨骼物理弹簧插值纯逻辑计算器。
// 零 DOM / 零 WebGL / 零跨模块 import 依赖：
//   - 内部按最大子步 1/120s 拆解半隐式欧拉积分，卡顿大步长下依然数值稳定。
//   - 支持骨骼长度刚性保长、最大摆动锥角约束、球体防穿身投影与大世界整格原点漂移无冲击平移。
//   - 直接输出列主序 16-float 世界矩阵（16 字节对齐），可零拷贝上传 WebGL2 / WebGPU 渲染。

const MAXIMUM_SUBSTEP_SECONDS = 1 / 120;
const MINIMUM_VECTOR_LENGTH = 1e-6;

/**
 * 归一化三维向量；若接近零长度则返回预设安全兜底轴。
 * @param {number} x - X 分量。
 * @param {number} y - Y 分量。
 * @param {number} z - Z 分量。
 * @param {number} fallbackX - 零长度兜底 X。
 * @param {number} fallbackY - 零长度兜底 Y。
 * @param {number} fallbackZ - 零长度兜底 Z。
 * @returns {{ x: number, y: number, z: number }} 单位向量。
 */
function normalizeDirectionOrFallback(x, y, z, fallbackX = 0, fallbackY = -1, fallbackZ = 0) {
  const magnitude = Math.hypot(x, y, z);
  if (magnitude <= MINIMUM_VECTOR_LENGTH) {
    return { x: fallbackX, y: fallbackY, z: fallbackZ };
  }
  const inverseMagnitude = 1 / magnitude;
  return {
    x: x * inverseMagnitude,
    y: y * inverseMagnitude,
    z: z * inverseMagnitude,
  };
}

/**
 * 用列主序 4x4 矩阵的左上 3x3 旋转基变换三维方向向量（自动忽略平移并保留父骨骼朝向）。
 * @param {Float32Array | number[]} matrixElements - 列主序 4x4 矩阵。
 * @param {{ x: number, y: number, z: number }} vector - 局部三维向量。
 * @returns {{ x: number, y: number, z: number }} 变换后的世界空间向量。
 */
function transformDirectionByMatrix4(matrixElements, vector) {
  return {
    x:
      matrixElements[0] * vector.x +
      matrixElements[4] * vector.y +
      matrixElements[8] * vector.z,
    y:
      matrixElements[1] * vector.x +
      matrixElements[5] * vector.y +
      matrixElements[9] * vector.z,
    z:
      matrixElements[2] * vector.x +
      matrixElements[6] * vector.y +
      matrixElements[10] * vector.z,
  };
}

/**
 * 依据骨骼起点、朝向方向向量与参考侧轴构造正交列主序 4x4 世界矩阵（+Y 轴严格沿骨骼方向指向尖端）。
 * @param {{ x: number, y: number, z: number }} rootPosition - 骨骼根部世界位置。
 * @param {{ x: number, y: number, z: number }} boneDirection - 骨骼单位方向向量。
 * @param {{ x: number, y: number, z: number }} referenceRight - 来自锚点矩阵的参考右轴（防万向锁翻转）。
 * @param {Float32Array} outputMatrixElements - 目标 16-float 列主序矩阵。
 */
function writeOrientedBoneMatrix4(
  rootPosition,
  boneDirection,
  referenceRight,
  outputMatrixElements
) {
  // 通过参考右轴与骨骼方向叉积得到稳定前轴，再二次叉积构造右手正交基 (right, boneDirection, forward)
  let forwardX = referenceRight.y * boneDirection.z - referenceRight.z * boneDirection.y;
  let forwardY = referenceRight.z * boneDirection.x - referenceRight.x * boneDirection.z;
  let forwardZ = referenceRight.x * boneDirection.y - referenceRight.y * boneDirection.x;

  if (Math.hypot(forwardX, forwardY, forwardZ) <= MINIMUM_VECTOR_LENGTH) {
    // 当骨骼方向几乎平行于参考右轴时改用世界 +Z 或 +X 构造正交前轴
    const altX = Math.abs(boneDirection.z) < 0.9 ? 0 : 1;
    const altY = 0;
    const altZ = Math.abs(boneDirection.z) < 0.9 ? 1 : 0;
    forwardX = altY * boneDirection.z - altZ * boneDirection.y;
    forwardY = altZ * boneDirection.x - altX * boneDirection.z;
    forwardZ = altX * boneDirection.y - altY * boneDirection.x;
  }

  const forward = normalizeDirectionOrFallback(forwardX, forwardY, forwardZ, 0, 0, 1);
  const rightX = boneDirection.y * forward.z - boneDirection.z * forward.y;
  const rightY = boneDirection.z * forward.x - boneDirection.x * forward.z;
  const rightZ = boneDirection.x * forward.y - boneDirection.y * forward.x;
  const right = normalizeDirectionOrFallback(rightX, rightY, rightZ, 1, 0, 0);

  outputMatrixElements[0] = right.x;
  outputMatrixElements[1] = right.y;
  outputMatrixElements[2] = right.z;
  outputMatrixElements[3] = 0;

  outputMatrixElements[4] = boneDirection.x;
  outputMatrixElements[5] = boneDirection.y;
  outputMatrixElements[6] = boneDirection.z;
  outputMatrixElements[7] = 0;

  outputMatrixElements[8] = forward.x;
  outputMatrixElements[9] = forward.y;
  outputMatrixElements[10] = forward.z;
  outputMatrixElements[11] = 0;

  outputMatrixElements[12] = rootPosition.x;
  outputMatrixElements[13] = rootPosition.y;
  outputMatrixElements[14] = rootPosition.z;
  outputMatrixElements[15] = 1;
}

/**
 * 校验并标准化骨骼物理弹簧链配置。
 * @param {object} options - 链条参数与节点列表。
 * @returns {object} 冻结的标准链条配置。
 */
export function createBoneSpringChainConfig(options = {}) {
  const rawSegments = Array.isArray(options.segments) ? options.segments : [];
  if (rawSegments.length === 0) {
    throw new Error('createBoneSpringChainConfig 至少需要定义 1 节弹簧骨骼（segments）');
  }

  const defaultStiffness = Number(options.stiffness ?? 110);
  const defaultDampingRatio = Number(options.dampingRatio ?? 0.55);
  const defaultGravityFactor = Number(options.gravityFactor ?? 1.0);
  const defaultWindResponse = Number(options.windResponse ?? 1.0);
  const defaultMaxSwingAngleRadians = Number(options.maxSwingAngleRadians ?? Math.PI * 0.42);
  const defaultDragCoefficient = Number(options.dragCoefficient ?? 0.8);

  const normalizedSegments = rawSegments.map((segment, index) => {
    const restOffset = segment?.restLocalOffset;
    if (
      !restOffset ||
      !Number.isFinite(restOffset.x) ||
      !Number.isFinite(restOffset.y) ||
      !Number.isFinite(restOffset.z)
    ) {
      throw new Error(`第 ${index} 节弹簧骨骼缺少合法的 restLocalOffset { x, y, z }`);
    }
    const boneLength = Math.hypot(restOffset.x, restOffset.y, restOffset.z);
    if (boneLength <= MINIMUM_VECTOR_LENGTH) {
      throw new Error(`第 ${index} 节弹簧骨骼长度必须大于 0`);
    }

    const stiffness = Math.max(1, Number(segment.stiffness ?? defaultStiffness));
    const dampingRatio = Math.max(0.05, Number(segment.dampingRatio ?? defaultDampingRatio));
    const gravityFactor = Number(segment.gravityFactor ?? defaultGravityFactor);
    const windResponse = Number(segment.windResponse ?? defaultWindResponse);
    const maxSwingAngleRadians = Math.max(
      0.05,
      Math.min(Math.PI * 0.95, Number(segment.maxSwingAngleRadians ?? defaultMaxSwingAngleRadians))
    );
    const dragCoefficient = Math.max(0, Number(segment.dragCoefficient ?? defaultDragCoefficient));
    const tipRadius = Math.max(0, Number(segment.tipRadius ?? 0.04));

    return Object.freeze({
      segmentId: String(segment.segmentId || `spring_segment_${index}`),
      boneLength,
      restLocalOffset: Object.freeze({
        x: Number(restOffset.x),
        y: Number(restOffset.y),
        z: Number(restOffset.z),
      }),
      stiffness,
      dampingRatio,
      gravityFactor,
      windResponse,
      maxSwingAngleRadians,
      dragCoefficient,
      tipRadius,
    });
  });

  const gravity = options.gravity || { x: 0, y: -9.81, z: 0 };

  return Object.freeze({
    chainId: String(options.chainId || 'bone_spring_chain'),
    gravity: Object.freeze({
      x: Number(gravity.x ?? 0),
      y: Number(gravity.y ?? -9.81),
      z: Number(gravity.z ?? 0),
    }),
    segments: Object.freeze(normalizedSegments),
  });
}

/**
 * 创建骨骼物理弹簧链求解器（支持披风、背包挂件、机甲天线与尾巴惯性模拟）。
 * @param {object} options - 弹簧链配置（或由 createBoneSpringChainConfig 产出的配置）。
 * @returns {object} BoneSpringChainSolver 实例。
 */
export function createBoneSpringChainSolver(options = {}) {
  const config =
    options && options.segments && Object.isFrozen(options)
      ? options
      : createBoneSpringChainConfig(options);

  const segmentCount = config.segments.length;
  const identityBasis = new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);

  const runtimeSegments = config.segments.map((segmentSpec) => ({
    spec: segmentSpec,
    rootWorldPosition: { x: 0, y: 0, z: 0 },
    tipWorldPosition: { x: 0, y: 0, z: 0 },
    tipVelocity: { x: 0, y: 0, z: 0 },
    currentDirection: normalizeDirectionOrFallback(
      segmentSpec.restLocalOffset.x,
      segmentSpec.restLocalOffset.y,
      segmentSpec.restLocalOffset.z
    ),
    swingAngleRadians: 0,
    worldMatrixElements: new Float32Array(16),
  }));

  let isInitialized = false;

  /**
   * 立即将整条弹簧链复位至锚点的静止姿态并清零速度（适合重生/远距传送，消除瞬移拖尾）。
   * @param {{ x: number, y: number, z: number }} anchorPosition - 锚点世界位置。
   * @param {Float32Array | number[]} [anchorMatrixElements] - 锚点列主序 4x4 世界矩阵（取旋转基）。
   */
  function resetToAnchor(anchorPosition, anchorMatrixElements = identityBasis) {
    const basis = anchorMatrixElements || identityBasis;
    const referenceRight = normalizeDirectionOrFallback(basis[0], basis[1], basis[2], 1, 0, 0);

    let parentPositionX = Number(anchorPosition.x);
    let parentPositionY = Number(anchorPosition.y);
    let parentPositionZ = Number(anchorPosition.z);

    for (let index = 0; index < segmentCount; index += 1) {
      const runtime = runtimeSegments[index];
      const worldOffset = transformDirectionByMatrix4(basis, runtime.spec.restLocalOffset);
      const restDirection = normalizeDirectionOrFallback(
        worldOffset.x,
        worldOffset.y,
        worldOffset.z
      );

      runtime.rootWorldPosition.x = parentPositionX;
      runtime.rootWorldPosition.y = parentPositionY;
      runtime.rootWorldPosition.z = parentPositionZ;

      runtime.tipWorldPosition.x = parentPositionX + restDirection.x * runtime.spec.boneLength;
      runtime.tipWorldPosition.y = parentPositionY + restDirection.y * runtime.spec.boneLength;
      runtime.tipWorldPosition.z = parentPositionZ + restDirection.z * runtime.spec.boneLength;

      runtime.tipVelocity.x = 0;
      runtime.tipVelocity.y = 0;
      runtime.tipVelocity.z = 0;
      runtime.currentDirection = restDirection;
      runtime.swingAngleRadians = 0;

      writeOrientedBoneMatrix4(
        runtime.rootWorldPosition,
        restDirection,
        referenceRight,
        runtime.worldMatrixElements
      );

      parentPositionX = runtime.tipWorldPosition.x;
      parentPositionY = runtime.tipWorldPosition.y;
      parentPositionZ = runtime.tipWorldPosition.z;
    }

    isInitialized = true;
  }

  /**
   * 配合大世界整格原点漂移，整体平移弹簧链所有历史世界坐标，确保原点漂移不会引发虚假甩动。
   * @param {number} offsetX - X 平移量。
   * @param {number} offsetY - Y 平移量。
   * @param {number} offsetZ - Z 平移量。
   */
  function applyOriginShift(offsetX, offsetY, offsetZ) {
    if (!isInitialized) {
      return;
    }
    for (let index = 0; index < segmentCount; index += 1) {
      const runtime = runtimeSegments[index];
      runtime.rootWorldPosition.x += offsetX;
      runtime.rootWorldPosition.y += offsetY;
      runtime.rootWorldPosition.z += offsetZ;
      runtime.tipWorldPosition.x += offsetX;
      runtime.tipWorldPosition.y += offsetY;
      runtime.tipWorldPosition.z += offsetZ;
      runtime.worldMatrixElements[12] += offsetX;
      runtime.worldMatrixElements[13] += offsetY;
      runtime.worldMatrixElements[14] += offsetZ;
    }
  }

  /**
   * 推进一帧骨骼物理弹簧求解（支持外力风场与球体防穿身碰撞体）。
   * @param {{ x: number, y: number, z: number }} anchorPosition - 本帧锚点世界位置（通常取自 Socket 世界矩阵平移列）。
   * @param {Float32Array | number[]} [anchorMatrixElements] - 本帧锚点列主序 4x4 世界矩阵。
   * @param {number} deltaSeconds - 本帧时间步长（秒）。
   * @param {{ windForce?: { x: number, y: number, z: number }, sphereColliders?: Array<{ center: { x: number, y: number, z: number }, radius: number }> }} [environment] - 可选外部风场与防穿身球体碰撞列表。
   * @returns {Array<object>} 每节弹簧骨骼的最新求解结果。
   */
  function step(
    anchorPosition,
    anchorMatrixElements = identityBasis,
    deltaSeconds = 1 / 60,
    environment = {}
  ) {
    const basis = anchorMatrixElements || identityBasis;
    if (!isInitialized) {
      resetToAnchor(anchorPosition, basis);
      return getSegmentOutputs();
    }

    const clampedDeltaSeconds = Math.max(0, Math.min(0.25, Number(deltaSeconds || 0)));
    if (clampedDeltaSeconds <= MINIMUM_VECTOR_LENGTH) {
      return getSegmentOutputs();
    }

    const windForce = environment?.windForce || { x: 0, y: 0, z: 0 };
    const sphereColliders = Array.isArray(environment?.sphereColliders)
      ? environment.sphereColliders
      : [];
    const referenceRight = normalizeDirectionOrFallback(basis[0], basis[1], basis[2], 1, 0, 0);

    // 拆解为稳定子步，防止低帧率卡顿时弹簧刚度导致显式积分发散
    const substepCount = Math.max(1, Math.ceil(clampedDeltaSeconds / MAXIMUM_SUBSTEP_SECONDS));
    const substepDeltaSeconds = clampedDeltaSeconds / substepCount;

    for (let substepIndex = 0; substepIndex < substepCount; substepIndex += 1) {
      let parentPositionX = Number(anchorPosition.x);
      let parentPositionY = Number(anchorPosition.y);
      let parentPositionZ = Number(anchorPosition.z);

      for (let segmentIndex = 0; segmentIndex < segmentCount; segmentIndex += 1) {
        const runtime = runtimeSegments[segmentIndex];
        const spec = runtime.spec;

        runtime.rootWorldPosition.x = parentPositionX;
        runtime.rootWorldPosition.y = parentPositionY;
        runtime.rootWorldPosition.z = parentPositionZ;

        const restWorldOffset = transformDirectionByMatrix4(basis, spec.restLocalOffset);
        const restDirection = normalizeDirectionOrFallback(
          restWorldOffset.x,
          restWorldOffset.y,
          restWorldOffset.z
        );
        const restTipX = parentPositionX + restDirection.x * spec.boneLength;
        const restTipY = parentPositionY + restDirection.y * spec.boneLength;
        const restTipZ = parentPositionZ + restDirection.z * spec.boneLength;

        // c = 2 * zeta * sqrt(k)，保证 dampingRatio = 1 对应临界阻尼
        const dampingCoefficient = 2 * spec.dampingRatio * Math.sqrt(spec.stiffness);
        const totalDamping = dampingCoefficient + spec.dragCoefficient;

        const accelerationX =
          (restTipX - runtime.tipWorldPosition.x) * spec.stiffness +
          config.gravity.x * spec.gravityFactor +
          Number(windForce.x ?? 0) * spec.windResponse -
          runtime.tipVelocity.x * totalDamping;
        const accelerationY =
          (restTipY - runtime.tipWorldPosition.y) * spec.stiffness +
          config.gravity.y * spec.gravityFactor +
          Number(windForce.y ?? 0) * spec.windResponse -
          runtime.tipVelocity.y * totalDamping;
        const accelerationZ =
          (restTipZ - runtime.tipWorldPosition.z) * spec.stiffness +
          config.gravity.z * spec.gravityFactor +
          Number(windForce.z ?? 0) * spec.windResponse -
          runtime.tipVelocity.z * totalDamping;

        const previousTipX = runtime.tipWorldPosition.x;
        const previousTipY = runtime.tipWorldPosition.y;
        const previousTipZ = runtime.tipWorldPosition.z;

        runtime.tipVelocity.x += accelerationX * substepDeltaSeconds;
        runtime.tipVelocity.y += accelerationY * substepDeltaSeconds;
        runtime.tipVelocity.z += accelerationZ * substepDeltaSeconds;

        let candidateTipX = previousTipX + runtime.tipVelocity.x * substepDeltaSeconds;
        let candidateTipY = previousTipY + runtime.tipVelocity.y * substepDeltaSeconds;
        let candidateTipZ = previousTipZ + runtime.tipVelocity.z * substepDeltaSeconds;

        // 1. 球体防穿模投影（例如角色胸背/肩部碰撞球，避免披风和挂件穿进身体）
        for (const collider of sphereColliders) {
          if (!collider || !collider.center) continue;
          const minimumClearance = Number(collider.radius || 0) + spec.tipRadius;
          const offsetX = candidateTipX - collider.center.x;
          const offsetY = candidateTipY - collider.center.y;
          const offsetZ = candidateTipZ - collider.center.z;
          const distance = Math.hypot(offsetX, offsetY, offsetZ);
          if (distance < minimumClearance) {
            const pushNormal = normalizeDirectionOrFallback(
              offsetX,
              offsetY,
              offsetZ,
              restDirection.x,
              restDirection.y,
              restDirection.z
            );
            candidateTipX = collider.center.x + pushNormal.x * minimumClearance;
            candidateTipY = collider.center.y + pushNormal.y * minimumClearance;
            candidateTipZ = collider.center.z + pushNormal.z * minimumClearance;
          }
        }

        // 2. 最大摆动锥角约束（防止急转/高速跳跃时披风翻折倒扣）
        let direction = normalizeDirectionOrFallback(
          candidateTipX - parentPositionX,
          candidateTipY - parentPositionY,
          candidateTipZ - parentPositionZ,
          restDirection.x,
          restDirection.y,
          restDirection.z
        );
        const dotWithRest = Math.max(
          -1,
          Math.min(
            1,
            direction.x * restDirection.x +
              direction.y * restDirection.y +
              direction.z * restDirection.z
          )
        );
        let swingAngleRadians = Math.acos(dotWithRest);
        if (swingAngleRadians > spec.maxSwingAngleRadians) {
          // 将超限方向沿垂直于静止轴的切平面投影并按最大锥角重建，保证严格落在摆动圆锥表面
          const tangentX = direction.x - restDirection.x * dotWithRest;
          const tangentY = direction.y - restDirection.y * dotWithRest;
          const tangentZ = direction.z - restDirection.z * dotWithRest;
          const tangent = normalizeDirectionOrFallback(tangentX, tangentY, tangentZ, 1, 0, 0);
          const cosLimit = Math.cos(spec.maxSwingAngleRadians);
          const sinLimit = Math.sin(spec.maxSwingAngleRadians);
          direction = normalizeDirectionOrFallback(
            restDirection.x * cosLimit + tangent.x * sinLimit,
            restDirection.y * cosLimit + tangent.y * sinLimit,
            restDirection.z * cosLimit + tangent.z * sinLimit,
            restDirection.x,
            restDirection.y,
            restDirection.z
          );
          swingAngleRadians = spec.maxSwingAngleRadians;
        }

        // 3. 骨骼长度刚性投影（严格保持 boneLength，杜绝橡皮筋拉伸失真）
        const constrainedTipX = parentPositionX + direction.x * spec.boneLength;
        const constrainedTipY = parentPositionY + direction.y * spec.boneLength;
        const constrainedTipZ = parentPositionZ + direction.z * spec.boneLength;

        // 按约束后的实际位移回写速度，避免碰撞/限角后残留虚假径向能量
        runtime.tipVelocity.x = (constrainedTipX - previousTipX) / substepDeltaSeconds;
        runtime.tipVelocity.y = (constrainedTipY - previousTipY) / substepDeltaSeconds;
        runtime.tipVelocity.z = (constrainedTipZ - previousTipZ) / substepDeltaSeconds;

        runtime.tipWorldPosition.x = constrainedTipX;
        runtime.tipWorldPosition.y = constrainedTipY;
        runtime.tipWorldPosition.z = constrainedTipZ;
        runtime.currentDirection = direction;
        runtime.swingAngleRadians = swingAngleRadians;

        parentPositionX = constrainedTipX;
        parentPositionY = constrainedTipY;
        parentPositionZ = constrainedTipZ;
      }
    }

    for (let segmentIndex = 0; segmentIndex < segmentCount; segmentIndex += 1) {
      const runtime = runtimeSegments[segmentIndex];
      writeOrientedBoneMatrix4(
        runtime.rootWorldPosition,
        runtime.currentDirection,
        referenceRight,
        runtime.worldMatrixElements
      );
    }

    return getSegmentOutputs();
  }

  function getSegmentOutputs() {
    return runtimeSegments.map((runtime) => ({
      segmentId: runtime.spec.segmentId,
      boneLength: runtime.spec.boneLength,
      rootWorldPosition: { ...runtime.rootWorldPosition },
      tipWorldPosition: { ...runtime.tipWorldPosition },
      velocity: { ...runtime.tipVelocity },
      direction: { ...runtime.currentDirection },
      swingAngleRadians: runtime.swingAngleRadians,
      worldMatrixElements: runtime.worldMatrixElements,
    }));
  }

  /**
   * 将整条弹簧链所有骨骼的世界矩阵零拷贝打包进 16 字节对齐 Float32Array（每节 16 float = 64B）。
   * @param {Float32Array} [outputFloatArray] - 可选复用输出缓冲。
   * @param {number} [startFloatOffset=0] - 起始 float 偏移（必须为 16 的倍数）。
   * @returns {Float32Array} 打包后的浮点矩阵缓冲。
   */
  function packChainMatricesToFloat32Array(
    outputFloatArray = new Float32Array(segmentCount * 16),
    startFloatOffset = 0
  ) {
    if (startFloatOffset % 16 !== 0) {
      throw new Error(`startFloatOffset 必须为 16 的整数倍以保持 GPU 对齐，收到: ${startFloatOffset}`);
    }
    for (let segmentIndex = 0; segmentIndex < segmentCount; segmentIndex += 1) {
      outputFloatArray.set(
        runtimeSegments[segmentIndex].worldMatrixElements,
        startFloatOffset + segmentIndex * 16
      );
    }
    return outputFloatArray;
  }

  return {
    config,
    segmentCount,
    resetToAnchor,
    applyOriginShift,
    step,
    packChainMatricesToFloat32Array,
    getStateSnapshot: getSegmentOutputs,
  };
}
