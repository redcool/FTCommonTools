// GeometryIntersection.js — 零依赖基础几何相交与最近点计算（AABB、圆、球、胶囊、射线）。
// 面向纯逻辑战斗判定、相机防穿墙检测与轻量碰撞求解，确保 Node 端可跑完整确定性测试。

import { clampScalar } from './InterpolationAndSpring.js';

const PARALLEL_EPSILON = 1e-8;

/**
 * 求三维空间中任意一点到线段 [segmentStart, segmentEnd] 的最近点。
 * @param {{ x: number, y: number, z: number }} point - 查询点。
 * @param {{ x: number, y: number, z: number }} segmentStart - 线段起点。
 * @param {{ x: number, y: number, z: number }} segmentEnd - 线段终点。
 * @param {{ x: number, y: number, z: number }} [outputPoint] - 可选复用输出对象。
 * @returns {{ x: number, y: number, z: number }} 线段上的最近点。
 */
export function closestPointOnSegment3D(
  point,
  segmentStart,
  segmentEnd,
  outputPoint = { x: 0, y: 0, z: 0 }
) {
  const segmentDeltaX = segmentEnd.x - segmentStart.x;
  const segmentDeltaY = segmentEnd.y - segmentStart.y;
  const segmentDeltaZ = segmentEnd.z - segmentStart.z;
  const segmentLengthSquared =
    segmentDeltaX * segmentDeltaX +
    segmentDeltaY * segmentDeltaY +
    segmentDeltaZ * segmentDeltaZ;

  if (segmentLengthSquared <= PARALLEL_EPSILON) {
    outputPoint.x = segmentStart.x;
    outputPoint.y = segmentStart.y;
    outputPoint.z = segmentStart.z;
    return outputPoint;
  }

  const projectionRatio =
    ((point.x - segmentStart.x) * segmentDeltaX +
      (point.y - segmentStart.y) * segmentDeltaY +
      (point.z - segmentStart.z) * segmentDeltaZ) /
    segmentLengthSquared;
  const clampedRatio = clampScalar(projectionRatio, 0, 1);

  outputPoint.x = segmentStart.x + segmentDeltaX * clampedRatio;
  outputPoint.y = segmentStart.y + segmentDeltaY * clampedRatio;
  outputPoint.z = segmentStart.z + segmentDeltaZ * clampedRatio;
  return outputPoint;
}

/**
 * 计算两条三维线段之间的最近点对与平方距离（参考 Ericson《Real-Time Collision Detection》算法）。
 * @param {{ x: number, y: number, z: number }} firstStart - 第一条线段起点。
 * @param {{ x: number, y: number, z: number }} firstEnd - 第一条线段终点。
 * @param {{ x: number, y: number, z: number }} secondStart - 第二条线段起点。
 * @param {{ x: number, y: number, z: number }} secondEnd - 第二条线段终点。
 * @returns {{ squaredDistance: number, closestPointOnFirst: { x: number, y: number, z: number }, closestPointOnSecond: { x: number, y: number, z: number } }} 最近点对与平方距离。
 */
export function closestPointsBetweenSegments3D(firstStart, firstEnd, secondStart, secondEnd) {
  const firstDirectionX = firstEnd.x - firstStart.x;
  const firstDirectionY = firstEnd.y - firstStart.y;
  const firstDirectionZ = firstEnd.z - firstStart.z;

  const secondDirectionX = secondEnd.x - secondStart.x;
  const secondDirectionY = secondEnd.y - secondStart.y;
  const secondDirectionZ = secondEnd.z - secondStart.z;

  const startOffsetX = firstStart.x - secondStart.x;
  const startOffsetY = firstStart.y - secondStart.y;
  const startOffsetZ = firstStart.z - secondStart.z;

  const firstLengthSquared =
    firstDirectionX * firstDirectionX +
    firstDirectionY * firstDirectionY +
    firstDirectionZ * firstDirectionZ;
  const secondLengthSquared =
    secondDirectionX * secondDirectionX +
    secondDirectionY * secondDirectionY +
    secondDirectionZ * secondDirectionZ;
  const secondDotOffset =
    secondDirectionX * startOffsetX +
    secondDirectionY * startOffsetY +
    secondDirectionZ * startOffsetZ;

  let firstParameter = 0;
  let secondParameter = 0;

  if (firstLengthSquared <= PARALLEL_EPSILON && secondLengthSquared <= PARALLEL_EPSILON) {
    firstParameter = 0;
    secondParameter = 0;
  } else if (firstLengthSquared <= PARALLEL_EPSILON) {
    firstParameter = 0;
    secondParameter = clampScalar(secondDotOffset / secondLengthSquared, 0, 1);
  } else {
    const firstDotOffset =
      firstDirectionX * startOffsetX +
      firstDirectionY * startOffsetY +
      firstDirectionZ * startOffsetZ;
    if (secondLengthSquared <= PARALLEL_EPSILON) {
      secondParameter = 0;
      firstParameter = clampScalar(-firstDotOffset / firstLengthSquared, 0, 1);
    } else {
      const directionsDot =
        firstDirectionX * secondDirectionX +
        firstDirectionY * secondDirectionY +
        firstDirectionZ * secondDirectionZ;
      const determinant = firstLengthSquared * secondLengthSquared - directionsDot * directionsDot;

      if (determinant > PARALLEL_EPSILON) {
        firstParameter = clampScalar(
          (directionsDot * secondDotOffset - firstDotOffset * secondLengthSquared) / determinant,
          0,
          1
        );
      } else {
        firstParameter = 0;
      }

      secondParameter = (directionsDot * firstParameter + secondDotOffset) / secondLengthSquared;

      if (secondParameter < 0) {
        secondParameter = 0;
        firstParameter = clampScalar(-firstDotOffset / firstLengthSquared, 0, 1);
      } else if (secondParameter > 1) {
        secondParameter = 1;
        firstParameter = clampScalar((directionsDot - firstDotOffset) / firstLengthSquared, 0, 1);
      }
    }
  }

  const closestPointOnFirst = {
    x: firstStart.x + firstDirectionX * firstParameter,
    y: firstStart.y + firstDirectionY * firstParameter,
    z: firstStart.z + firstDirectionZ * firstParameter,
  };
  const closestPointOnSecond = {
    x: secondStart.x + secondDirectionX * secondParameter,
    y: secondStart.y + secondDirectionY * secondParameter,
    z: secondStart.z + secondDirectionZ * secondParameter,
  };

  const separationX = closestPointOnFirst.x - closestPointOnSecond.x;
  const separationY = closestPointOnFirst.y - closestPointOnSecond.y;
  const separationZ = closestPointOnFirst.z - closestPointOnSecond.z;

  return {
    squaredDistance:
      separationX * separationX + separationY * separationY + separationZ * separationZ,
    closestPointOnFirst,
    closestPointOnSecond,
  };
}

/**
 * 判定两个三维轴对齐包围盒（AABB）是否相交（包含边界接触）。
 * @param {{ minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number }} firstBox - 第一个包围盒。
 * @param {{ minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number }} secondBox - 第二个包围盒。
 * @returns {boolean} 相交返回 true。
 */
export function intersectsAabb3D(firstBox, secondBox) {
  return (
    firstBox.minX <= secondBox.maxX &&
    firstBox.maxX >= secondBox.minX &&
    firstBox.minY <= secondBox.maxY &&
    firstBox.maxY >= secondBox.minY &&
    firstBox.minZ <= secondBox.maxZ &&
    firstBox.maxZ >= secondBox.minZ
  );
}

/**
 * 判定三维点是否落在轴对齐包围盒内（包含边界）。
 * @param {{ minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number }} box - 包围盒。
 * @param {{ x: number, y: number, z: number }} point - 查询点。
 * @returns {boolean} 落在内部返回 true。
 */
export function containsPointInAabb3D(box, point) {
  return (
    point.x >= box.minX &&
    point.x <= box.maxX &&
    point.y >= box.minY &&
    point.y <= box.maxY &&
    point.z >= box.minZ &&
    point.z <= box.maxZ
  );
}

/**
 * 判定球体与三维轴对齐包围盒是否相交。
 * @param {{ x: number, y: number, z: number }} sphereCenter - 球心。
 * @param {number} sphereRadius - 球半径。
 * @param {{ minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number }} box - 包围盒。
 * @returns {boolean} 相交返回 true。
 */
export function intersectsSphereAndAabb3D(sphereCenter, sphereRadius, box) {
  const closestX = clampScalar(sphereCenter.x, box.minX, box.maxX);
  const closestY = clampScalar(sphereCenter.y, box.minY, box.maxY);
  const closestZ = clampScalar(sphereCenter.z, box.minZ, box.maxZ);

  const deltaX = sphereCenter.x - closestX;
  const deltaY = sphereCenter.y - closestY;
  const deltaZ = sphereCenter.z - closestZ;

  return deltaX * deltaX + deltaY * deltaY + deltaZ * deltaZ <= sphereRadius * sphereRadius;
}

/**
 * 检测二维圆与圆相交，并返回穿透深度及从第二个圆指向第一个圆的分离单位法线。
 * @param {{ x: number, y: number }} firstCenter - 第一个圆心。
 * @param {number} firstRadius - 第一个圆半径。
 * @param {{ x: number, y: number }} secondCenter - 第二个圆心。
 * @param {number} secondRadius - 第二个圆半径。
 * @returns {{ intersected: boolean, penetrationDepth: number, normal: { x: number, y: number } }} 相交检测结果。
 */
export function intersectsCircle2D(firstCenter, firstRadius, secondCenter, secondRadius) {
  const deltaX = firstCenter.x - secondCenter.x;
  const deltaY = firstCenter.y - secondCenter.y;
  const combinedRadius = firstRadius + secondRadius;
  const squaredDistance = deltaX * deltaX + deltaY * deltaY;

  if (squaredDistance > combinedRadius * combinedRadius) {
    return {
      intersected: false,
      penetrationDepth: 0,
      normal: { x: 0, y: 0 },
    };
  }

  const distance = Math.sqrt(squaredDistance);
  if (distance <= PARALLEL_EPSILON) {
    // 圆心完全重合时返回确定性的默认分离方向 (+X)，避免产生 NaN
    return {
      intersected: true,
      penetrationDepth: combinedRadius,
      normal: { x: 1, y: 0 },
    };
  }

  return {
    intersected: true,
    penetrationDepth: combinedRadius - distance,
    normal: {
      x: deltaX / distance,
      y: deltaY / distance,
    },
  };
}

/**
 * 检测两个三维胶囊体相交，并返回穿透深度与分离法线（从第二个胶囊指向第一个胶囊）。
 * @param {{ start: { x: number, y: number, z: number }, end: { x: number, y: number, z: number }, radius: number }} firstCapsule - 第一个胶囊体。
 * @param {{ start: { x: number, y: number, z: number }, end: { x: number, y: number, z: number }, radius: number }} secondCapsule - 第二个胶囊体。
 * @returns {{ intersected: boolean, penetrationDepth: number, normal: { x: number, y: number, z: number }, closestPointOnFirst: { x: number, y: number, z: number }, closestPointOnSecond: { x: number, y: number, z: number } }} 相交结果。
 */
export function intersectsCapsule3D(firstCapsule, secondCapsule) {
  const segmentResult = closestPointsBetweenSegments3D(
    firstCapsule.start,
    firstCapsule.end,
    secondCapsule.start,
    secondCapsule.end
  );
  const combinedRadius = firstCapsule.radius + secondCapsule.radius;

  if (segmentResult.squaredDistance > combinedRadius * combinedRadius) {
    return {
      intersected: false,
      penetrationDepth: 0,
      normal: { x: 0, y: 0, z: 0 },
      closestPointOnFirst: segmentResult.closestPointOnFirst,
      closestPointOnSecond: segmentResult.closestPointOnSecond,
    };
  }

  const distance = Math.sqrt(segmentResult.squaredDistance);
  if (distance <= PARALLEL_EPSILON) {
    return {
      intersected: true,
      penetrationDepth: combinedRadius,
      normal: { x: 0, y: 1, z: 0 },
      closestPointOnFirst: segmentResult.closestPointOnFirst,
      closestPointOnSecond: segmentResult.closestPointOnSecond,
    };
  }

  return {
    intersected: true,
    penetrationDepth: combinedRadius - distance,
    normal: {
      x: (segmentResult.closestPointOnFirst.x - segmentResult.closestPointOnSecond.x) / distance,
      y: (segmentResult.closestPointOnFirst.y - segmentResult.closestPointOnSecond.y) / distance,
      z: (segmentResult.closestPointOnFirst.z - segmentResult.closestPointOnSecond.z) / distance,
    },
    closestPointOnFirst: segmentResult.closestPointOnFirst,
    closestPointOnSecond: segmentResult.closestPointOnSecond,
  };
}

/**
 * 使用 Slab 算法检测三维射线与 AABB 相交（rayDirection 应为单位方向向量）。
 * @param {{ x: number, y: number, z: number }} rayOrigin - 射线起点。
 * @param {{ x: number, y: number, z: number }} rayDirection - 单位射线方向。
 * @param {{ minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number }} box - 包围盒。
 * @param {number} [maximumDistance=Infinity] - 最大检测距离。
 * @returns {{ hit: boolean, distance: number, point: { x: number, y: number, z: number } | null }} 命中信息。
 */
export function intersectRayAndAabb3D(rayOrigin, rayDirection, box, maximumDistance = Infinity) {
  let nearDistance = 0;
  let farDistance = maximumDistance;

  const axes = [
    { origin: rayOrigin.x, direction: rayDirection.x, minimum: box.minX, maximum: box.maxX },
    { origin: rayOrigin.y, direction: rayDirection.y, minimum: box.minY, maximum: box.maxY },
    { origin: rayOrigin.z, direction: rayDirection.z, minimum: box.minZ, maximum: box.maxZ },
  ];

  for (const axis of axes) {
    if (Math.abs(axis.direction) <= PARALLEL_EPSILON) {
      if (axis.origin < axis.minimum || axis.origin > axis.maximum) {
        return { hit: false, distance: Infinity, point: null };
      }
      continue;
    }

    const inverseDirection = 1 / axis.direction;
    let entryDistance = (axis.minimum - axis.origin) * inverseDirection;
    let exitDistance = (axis.maximum - axis.origin) * inverseDirection;
    if (entryDistance > exitDistance) {
      const swapped = entryDistance;
      entryDistance = exitDistance;
      exitDistance = swapped;
    }

    if (entryDistance > nearDistance) nearDistance = entryDistance;
    if (exitDistance < farDistance) farDistance = exitDistance;
    if (nearDistance > farDistance) {
      return { hit: false, distance: Infinity, point: null };
    }
  }

  return {
    hit: true,
    distance: nearDistance,
    point: {
      x: rayOrigin.x + rayDirection.x * nearDistance,
      y: rayOrigin.y + rayDirection.y * nearDistance,
      z: rayOrigin.z + rayDirection.z * nearDistance,
    },
  };
}

/**
 * 检测三维射线与球体相交（rayDirection 应为单位方向向量）。
 * @param {{ x: number, y: number, z: number }} rayOrigin - 射线起点。
 * @param {{ x: number, y: number, z: number }} rayDirection - 单位射线方向。
 * @param {{ x: number, y: number, z: number }} sphereCenter - 球心。
 * @param {number} sphereRadius - 球半径。
 * @param {number} [maximumDistance=Infinity] - 最大检测距离。
 * @returns {{ hit: boolean, distance: number, point: { x: number, y: number, z: number } | null }} 命中信息。
 */
export function intersectRayAndSphere3D(
  rayOrigin,
  rayDirection,
  sphereCenter,
  sphereRadius,
  maximumDistance = Infinity
) {
  const offsetX = rayOrigin.x - sphereCenter.x;
  const offsetY = rayOrigin.y - sphereCenter.y;
  const offsetZ = rayOrigin.z - sphereCenter.z;

  const projection =
    offsetX * rayDirection.x + offsetY * rayDirection.y + offsetZ * rayDirection.z;
  const constantTerm =
    offsetX * offsetX + offsetY * offsetY + offsetZ * offsetZ - sphereRadius * sphereRadius;

  // 射线起点在球外且背离球心时直接快速剔除
  if (constantTerm > 0 && projection > 0) {
    return { hit: false, distance: Infinity, point: null };
  }

  const discriminant = projection * projection - constantTerm;
  if (discriminant < 0) {
    return { hit: false, distance: Infinity, point: null };
  }

  let hitDistance = -projection - Math.sqrt(discriminant);
  if (hitDistance < 0) {
    hitDistance = 0;
  }
  if (hitDistance > maximumDistance) {
    return { hit: false, distance: Infinity, point: null };
  }

  return {
    hit: true,
    distance: hitDistance,
    point: {
      x: rayOrigin.x + rayDirection.x * hitDistance,
      y: rayOrigin.y + rayDirection.y * hitDistance,
      z: rayOrigin.z + rayDirection.z * hitDistance,
    },
  };
}
