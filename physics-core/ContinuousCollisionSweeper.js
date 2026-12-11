// ContinuousCollisionSweeper.js — 高速子步连续碰撞检测（CCD）+ 完整场景查询套件（SphereCast / CapsuleCast / Overlap / ClosestPoint / 弹道跳弹）。
// 严守 FTCommonTools 铁律：零 DOM、零 Three.js、零跨模块 import、零外部依赖。

import {
  SHAPE_TYPES,
  add3,
  closestPointOnShape,
  createRay,
  createSphereShape,
  dot3,
  intersectRayShape,
  length3,
  normalize3,
  scale3,
  sphereCastShape,
  sub3,
  testShapeOverlapMtv,
  translateShape,
} from './CollisionShapes.js';

const EPSILON = 1e-6;

function estimateMinimalCrossSectionMeters(shape) {
  if (shape.type === SHAPE_TYPES.CAPSULE || shape.type === SHAPE_TYPES.SPHERE) {
    return shape.radius * 2;
  }
  if (shape.type === SHAPE_TYPES.OBB) {
    return Math.min(shape.halfExtents.x, shape.halfExtents.y, shape.halfExtents.z) * 2;
  }
  if (shape.type === SHAPE_TYPES.AABB) {
    return Math.min(shape.max.x - shape.min.x, shape.max.y - shape.min.y, shape.max.z - shape.min.z);
  }
  return 0.5;
}

function estimateMinObstacleThickness(obstacles) {
  let minThickness = Infinity;
  for (let i = 0; i < obstacles.length; i += 1) {
    const sh = obstacles[i]?.shape || obstacles[i];
    if (!sh) continue;
    const size = estimateMinimalCrossSectionMeters(sh);
    if (size < minThickness) minThickness = size;
  }
  return Number.isFinite(minThickness) ? minThickness : 0.25;
}

function findDeepestOverlap(movingShape, obstacles) {
  let deepest = null;
  for (let i = 0; i < obstacles.length; i += 1) {
    const obs = obstacles[i];
    const sh = obs?.shape || obs;
    if (!sh) continue;
    const hit = testShapeOverlapMtv(movingShape, sh);
    if (hit && hit.collided && (!deepest || hit.depth > deepest.depth)) {
      deepest = { ...hit, obstacle: obs, obstacleId: obs?.id ?? `obs_${i}` };
    }
  }
  return deepest;
}

export function sweepShapeSingleSegment(movingShape, deltaMove, obstacles, options = {}) {
  const moveLen = length3(deltaMove);
  const skinWidth = Math.max(0.0005, Number(options.skinWidthMeters ?? 0.002));
  const binaryIterations = Math.max(6, Math.min(20, Math.floor(options.binaryIterations ?? 14)));

  if (moveLen <= EPSILON || !Array.isArray(obstacles) || obstacles.length === 0) {
    return {
      hit: false,
      toi: 1,
      movedDelta: deltaMove,
      finalShape: translateShape(movingShape, deltaMove.x, deltaMove.y, deltaMove.z),
      normal: null,
      obstacleId: null,
      substepsUsed: 1,
    };
  }

  const initialOverlap = findDeepestOverlap(movingShape, obstacles);
  if (initialOverlap) {
    const push = scale3(initialOverlap.normal, initialOverlap.depth + skinWidth);
    return {
      hit: true,
      toi: 0,
      movedDelta: push,
      finalShape: translateShape(movingShape, push.x, push.y, push.z),
      normal: initialOverlap.normal,
      obstacleId: initialOverlap.obstacleId,
      substepsUsed: 1,
      startedOverlapping: true,
    };
  }

  const minCharDim = estimateMinimalCrossSectionMeters(movingShape);
  const minObsDim = estimateMinObstacleThickness(obstacles);
  const safeSubstepMax = Math.max(0.04, Math.min(minCharDim, minObsDim) * 0.45);
  const substeps = Math.max(1, Math.min(128, Math.ceil(moveLen / safeSubstepMax)));

  let prevT = 0;
  for (let step = 1; step <= substeps; step += 1) {
    const currT = step / substeps;
    const candidateShape = translateShape(
      movingShape,
      deltaMove.x * currT,
      deltaMove.y * currT,
      deltaMove.z * currT
    );
    const hit = findDeepestOverlap(candidateShape, obstacles);
    if (!hit) {
      prevT = currT;
      continue;
    }

    let lo = prevT;
    let hi = currT;
    let lastHit = hit;
    for (let iter = 0; iter < binaryIterations; iter += 1) {
      const mid = (lo + hi) * 0.5;
      const midShape = translateShape(
        movingShape,
        deltaMove.x * mid,
        deltaMove.y * mid,
        deltaMove.z * mid
      );
      const midHit = findDeepestOverlap(midShape, obstacles);
      if (midHit) {
        hi = mid;
        lastHit = midHit;
      } else {
        lo = mid;
      }
    }

    const backoff = Math.min(lo, skinWidth / Math.max(moveLen, EPSILON));
    const safeT = Math.max(0, lo - backoff);
    const movedDelta = scale3(deltaMove, safeT);
    return {
      hit: true,
      toi: safeT,
      movedDelta,
      finalShape: translateShape(movingShape, movedDelta.x, movedDelta.y, movedDelta.z),
      normal: lastHit.normal,
      obstacleId: lastHit.obstacleId,
      substepsUsed: step,
    };
  }

  return {
    hit: false,
    toi: 1,
    movedDelta: deltaMove,
    finalShape: translateShape(movingShape, deltaMove.x, deltaMove.y, deltaMove.z),
    normal: null,
    obstacleId: null,
    substepsUsed: substeps,
  };
}

export function moveAndSlideContinuous(movingShape, velocityVec, deltaSeconds, obstacles, options = {}) {
  const dt = Math.max(0, Number(deltaSeconds) || 0);
  const maxSlideIterations = Math.max(1, Math.min(6, Math.floor(options.maxSlideIterations ?? 3)));
  let currentShape = movingShape;
  let currentVelocity = { x: velocityVec.x, y: velocityVec.y, z: velocityVec.z };
  let remainingMove = scale3(velocityVec, dt);
  let totalMoved = { x: 0, y: 0, z: 0 };
  const contacts = [];
  let totalSubsteps = 0;

  for (let iter = 0; iter < maxSlideIterations; iter += 1) {
    if (length3(remainingMove) <= 1e-5) break;
    const sweep = sweepShapeSingleSegment(currentShape, remainingMove, obstacles, options);
    totalSubsteps += sweep.substepsUsed;
    currentShape = sweep.finalShape;
    totalMoved = add3(totalMoved, sweep.movedDelta);

    if (!sweep.hit) {
      remainingMove = { x: 0, y: 0, z: 0 };
      break;
    }

    contacts.push({
      obstacleId: sweep.obstacleId,
      normal: sweep.normal,
      toi: sweep.toi,
    });

    const vn = dot3(currentVelocity, sweep.normal);
    if (vn < 0) {
      currentVelocity = sub3(currentVelocity, scale3(sweep.normal, vn));
    }

    const leftover = scale3(remainingMove, Math.max(0, 1 - sweep.toi));
    const intoNormal = dot3(leftover, sweep.normal);
    if (intoNormal < 0) {
      remainingMove = sub3(leftover, scale3(sweep.normal, intoNormal));
    } else {
      remainingMove = leftover;
    }
  }

  return {
    collided: contacts.length > 0,
    shape: currentShape,
    finalShape: currentShape,
    velocity: currentVelocity,
    totalMoved,
    hitCount: contacts.length,
    contacts,
    totalSubsteps,
  };
}

export function sweepProjectileRayCcd(origin, velocityVec, deltaSeconds, targets, options = {}) {
  const dt = Math.max(0, Number(deltaSeconds) || 0);
  const speed = length3(velocityVec);
  const travelDist = speed * dt;
  if (travelDist <= EPSILON || !Array.isArray(targets) || targets.length === 0) {
    return {
      hit: false,
      travelDistance: travelDist,
      endPosition: add3(origin, scale3(velocityVec, dt)),
    };
  }

  const dir = scale3(velocityVec, 1 / speed);
  const ray = createRay({ origin, direction: dir, maxDistance: travelDist });
  const ricochetThresholdDeg = Number(
    options.ricochetThresholdDeg ?? (90 - Number(options.ricochetMaxGrazingDegrees ?? 20))
  );
  const baseArmorMm = Number(options.baseArmorThicknessMm ?? 80);

  let closest = null;
  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i];
    const sh = target?.shape || target;
    if (!sh) continue;
    const hit = intersectRayShape(ray, sh);
    if (hit && (!closest || hit.distance < closest.distance)) {
      closest = { ...hit, target, targetId: target?.id ?? `target_${i}` };
    }
  }

  if (!closest) {
    return {
      hit: false,
      travelDistance: travelDist,
      endPosition: add3(origin, scale3(velocityVec, dt)),
    };
  }

  const incomingDotNormal = Math.min(0, dot3(dir, closest.normal));
  const cosIncidence = Math.max(1e-4, Math.min(1, -incomingDotNormal));
  const incidenceAngleDeg = (Math.acos(cosIncidence) * 180) / Math.PI;
  const grazingAngleDeg = 90 - incidenceAngleDeg;
  const effectiveArmorMultiplier = Number((1 / cosIncidence).toFixed(3));
  const effectiveArmorMm = Number((baseArmorMm * effectiveArmorMultiplier).toFixed(2));
  const reflectedDirection = normalize3(sub3(dir, scale3(closest.normal, 2 * dot3(dir, closest.normal))));
  const ricocheted = incidenceAngleDeg >= ricochetThresholdDeg;

  return {
    hit: true,
    targetId: closest.targetId,
    distance: closest.distance,
    hitDistance: closest.distance,
    toi: closest.fraction,
    point: closest.point,
    hitPoint: closest.point,
    normal: closest.normal,
    hitNormal: closest.normal,
    incidenceAngleDeg: Number(incidenceAngleDeg.toFixed(3)),
    incidenceAngleDegrees: Number(incidenceAngleDeg.toFixed(3)),
    grazingAngleDegrees: Number(grazingAngleDeg.toFixed(3)),
    effectiveArmorMultiplier,
    effectiveArmorThicknessMm: effectiveArmorMm,
    isRicochet: ricocheted,
    ricocheted,
    ricochetDirection: reflectedDirection,
    reflectedDirection,
    endPosition: closest.point,
  };
}

/**
 * 场景查询：真连续球体扫掠（支持解析形状与 BLAS TriangleFlatBvh 混合集合）。
 */
export function sphereCastObstacles(origin, direction, radius, maxDistance, obstacles) {
  const dir = normalize3(direction, { x: 0, y: 0, z: -1 });
  const maxD = Math.max(EPSILON, Number(maxDistance) || 0);
  let best = null;

  for (let i = 0; i < (obstacles?.length || 0); i += 1) {
    const obs = obstacles[i];
    if (!obs) continue;
    let hit = null;
    if (obs.blas && typeof obs.blas.sphereCast === 'function') {
      hit = obs.blas.sphereCast(origin, dir, radius, best ? best.distance : maxD);
    } else if (typeof obs.sphereCast === 'function') {
      hit = obs.sphereCast(origin, dir, radius, best ? best.distance : maxD);
    } else {
      const sh = obs.shape || obs;
      hit = sphereCastShape(origin, dir, radius, best ? best.distance : maxD, sh);
    }
    if (hit && (!best || hit.distance < best.distance)) {
      best = {
        ...hit,
        obstacleId: obs.id ?? `obs_${i}`,
        layer: obs.layer ?? obs.layerMask ?? 1,
        materialId: obs.materialId ?? 'default',
        userData: obs.userData ?? null,
      };
    }
  }
  return best;
}

/**
 * 场景查询：胶囊连续扫掠（利用既有高精度子步二分 CCD 求解首个碰撞时间 TOI）。
 */
export function capsuleCastObstacles(capsuleShape, direction, maxDistance, obstacles, options = {}) {
  const dir = normalize3(direction, { x: 0, y: 0, z: -1 });
  const maxD = Math.max(EPSILON, Number(maxDistance) || 0);
  const delta = scale3(dir, maxD);
  const sweep = sweepShapeSingleSegment(capsuleShape, delta, obstacles, options);
  if (!sweep.hit) return null;
  return {
    hit: true,
    distance: sweep.toi * maxD,
    fraction: sweep.toi,
    normal: sweep.normal,
    obstacleId: sweep.obstacleId,
    finalShape: sweep.finalShape,
    startedOverlapping: Boolean(sweep.startedOverlapping),
  };
}

/**
 * 场景查询：球体重叠集合（爆炸范围 / 拾取 / 相机终点脱困）。
 */
export function overlapSphereObstacles(center, radius, obstacles) {
  const sphere = createSphereShape({ center, radius });
  const hits = [];
  for (let i = 0; i < (obstacles?.length || 0); i += 1) {
    const obs = obstacles[i];
    if (!obs) continue;
    let hit = null;
    if (obs.blas && typeof obs.blas.overlapSphere === 'function') {
      hit = obs.blas.overlapSphere(center, radius);
    } else if (typeof obs.overlapSphere === 'function') {
      hit = obs.overlapSphere(center, radius);
    } else {
      const sh = obs.shape || obs;
      hit = testShapeOverlapMtv(sphere, sh);
    }
    if (hit && (hit.collided || hit.hit)) {
      hits.push({
        ...hit,
        obstacleId: obs.id ?? `obs_${i}`,
        layer: obs.layer ?? obs.layerMask ?? 1,
        materialId: obs.materialId ?? 'default',
        userData: obs.userData ?? null,
      });
    }
  }
  return hits;
}

/**
 * 场景查询：盒体重叠集合（OverlapBox：近战挥砍 / 触发区 / 相机检查）。
 */
export function overlapBoxObstacles(boxShape, obstacles) {
  const hits = [];
  for (let i = 0; i < (obstacles?.length || 0); i += 1) {
    const obs = obstacles[i];
    const sh = obs?.shape || obs;
    if (!sh || !sh.type) continue;
    const hit = testShapeOverlapMtv(boxShape, sh);
    if (hit && hit.collided) {
      hits.push({
        ...hit,
        obstacleId: obs.id ?? `obs_${i}`,
        layer: obs.layer ?? obs.layerMask ?? 1,
        materialId: obs.materialId ?? 'default',
        userData: obs.userData ?? null,
      });
    }
  }
  return hits;
}

/**
 * 场景查询：最近点（ClosestPoint，支持解析形体与 BLAS TriangleFlatBvh）。
 */
export function closestPointOnObstacles(point, maxRadius, obstacles) {
  let best = null;
  let bestDist = Number.isFinite(maxRadius) ? maxRadius : Infinity;
  for (let i = 0; i < (obstacles?.length || 0); i += 1) {
    const obs = obstacles[i];
    if (!obs) continue;
    if (obs.blas && typeof obs.blas.closestPoint === 'function') {
      const hit = obs.blas.closestPoint(point, bestDist);
      if (hit && hit.distance < bestDist) {
        bestDist = hit.distance;
        best = { ...hit, obstacleId: obs.id ?? `obs_${i}`, materialId: obs.materialId ?? 'default' };
      }
    } else {
      const sh = obs.shape || obs;
      if (!sh || !sh.type) continue;
      const pt = closestPointOnShape(point, sh);
      const dist = length3(sub3(point, pt));
      if (dist < bestDist) {
        bestDist = dist;
        best = {
          hit: true,
          obstacleId: obs.id ?? `obs_${i}`,
          materialId: obs.materialId ?? 'default',
          distance: dist,
          point: pt,
          normal: dist > EPSILON ? scale3(sub3(point, pt), 1 / dist) : { x: 0, y: 1, z: 0 },
        };
      }
    }
  }
  return best;
}
