// CollisionShapes.js — L1/L2 纯数学碰撞形体、15 轴 SAT OBB、精确最近点、射线求交与真连续 SphereCast / CapsuleCast。
// 严守 FTCommonTools 铁律：零 DOM、零 Three.js、零跨模块 import、零外部依赖。

export const SHAPE_TYPES = Object.freeze({
  AABB: 'aabb',
  OBB: 'obb',
  CAPSULE: 'capsule',
  SPHERE: 'sphere',
  RAY: 'ray',
});

const EPSILON = 1e-6;

function sanitizeFinite(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function clamp(value, minValue, maxValue) {
  return value < minValue ? minValue : value > maxValue ? maxValue : value;
}

export function vec3(x = 0, y = 0, z = 0) {
  return { x: sanitizeFinite(x, 0), y: sanitizeFinite(y, 0), z: sanitizeFinite(z, 0) };
}

export function dot3(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

export function sub3(a, b) {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export function add3(a, b) {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

export function scale3(v, s) {
  return { x: v.x * s, y: v.y * s, z: v.z * s };
}

export function cross3(a, b) {
  return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x };
}

export function length3(v) {
  return Math.hypot(v.x, v.y, v.z);
}

export function normalize3(v, fallback = { x: 0, y: 1, z: 0 }) {
  const len = Math.hypot(v.x, v.y, v.z);
  if (len <= EPSILON) return { x: fallback.x, y: fallback.y, z: fallback.z };
  const inv = 1 / len;
  return { x: v.x * inv, y: v.y * inv, z: v.z * inv };
}

// =============================================================================
// 形体构造器与世界包围盒
// =============================================================================

function readStrictVec3(point, label) {
  const isArr = Array.isArray(point) || (ArrayBuffer.isView(point) && !(point instanceof DataView));
  if (!point || typeof point !== 'object' || (isArr && point.length < 3)) {
    throw new TypeError(`createAabbShape: ${label} must be {x,y,z} or [x,y,z]`);
  }
  const x = isArr ? point[0] : point.x, y = isArr ? point[1] : point.y, z = isArr ? point[2] : point.z;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number') {
    throw new TypeError(`createAabbShape: ${label} coordinates must be numbers`);
  }
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new RangeError(`createAabbShape: ${label} coordinates must be finite`);
  }
  return { x, y, z };
}

export function createAabbShape(minPos, maxPos) {
  const a = readStrictVec3(minPos, 'minPos'), b = readStrictVec3(maxPos, 'maxPos');
  return {
    type: SHAPE_TYPES.AABB,
    min: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: Math.min(a.z, b.z) },
    max: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: Math.max(a.z, b.z) },
  };
}

export function createAabbFromCenterHalfExtents(center, halfExtents) {
  const cx = sanitizeFinite(center?.x, 0), cy = sanitizeFinite(center?.y, 0), cz = sanitizeFinite(center?.z, 0);
  const hx = Math.max(EPSILON, Math.abs(sanitizeFinite(halfExtents?.x, 0.5)));
  const hy = Math.max(EPSILON, Math.abs(sanitizeFinite(halfExtents?.y, 0.5)));
  const hz = Math.max(EPSILON, Math.abs(sanitizeFinite(halfExtents?.z, 0.5)));
  return {
    type: SHAPE_TYPES.AABB,
    min: { x: cx - hx, y: cy - hy, z: cz - hz },
    max: { x: cx + hx, y: cy + hy, z: cz + hz },
  };
}

export function createObbShape({ center, halfExtents, rotationY = 0, axes = null } = {}) {
  const c = vec3(center?.x, center?.y, center?.z);
  const he = {
    x: Math.max(EPSILON, Math.abs(sanitizeFinite(halfExtents?.x, 0.5))),
    y: Math.max(EPSILON, Math.abs(sanitizeFinite(halfExtents?.y, 0.5))),
    z: Math.max(EPSILON, Math.abs(sanitizeFinite(halfExtents?.z, 0.5))),
  };
  let obbAxes;
  if (Array.isArray(axes) && axes.length === 3) {
    const ax0 = normalize3(axes[0], { x: 1, y: 0, z: 0 });
    const raw1 = sub3(axes[1], scale3(ax0, dot3(axes[1], ax0)));
    const ax1 = normalize3(raw1, { x: 0, y: 1, z: 0 });
    const ax2 = normalize3(cross3(ax0, ax1), { x: 0, y: 0, z: 1 });
    obbAxes = [ax0, ax1, ax2];
  } else {
    const yaw = sanitizeFinite(rotationY, 0);
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    obbAxes = [
      { x: cosY, y: 0, z: -sinY },
      { x: 0, y: 1, z: 0 },
      { x: sinY, y: 0, z: cosY },
    ];
  }
  return {
    type: SHAPE_TYPES.OBB,
    center: c,
    halfExtents: he,
    axes: obbAxes,
  };
}

export function createCapsuleShape({ start, end, radius = 0.42 } = {}) {
  return {
    type: SHAPE_TYPES.CAPSULE,
    start: vec3(start?.x, start?.y, start?.z),
    end: vec3(end?.x, end?.y, end?.z),
    radius: Math.max(EPSILON, Math.abs(sanitizeFinite(radius, 0.42))),
  };
}

export function createVerticalCapsule({ x = 0, baseY = 0, z = 0, radius = 0.42, totalHeight = 1.75 } = {}) {
  const r = Math.max(EPSILON, Math.abs(sanitizeFinite(radius, 0.42)));
  const h = Math.max(r * 2 + EPSILON, Math.abs(sanitizeFinite(totalHeight, 1.75)));
  return createCapsuleShape({
    start: { x, y: baseY + r, z },
    end: { x, y: baseY + h - r, z },
    radius: r,
  });
}

export function createSphereShape({ center, radius = 0.3 } = {}) {
  return {
    type: SHAPE_TYPES.SPHERE,
    center: vec3(center?.x, center?.y, center?.z),
    radius: Math.max(EPSILON, Math.abs(sanitizeFinite(radius, 0.3))),
  };
}

export function createRay({ origin, direction, maxDistance = 1000 } = {}) {
  return {
    type: SHAPE_TYPES.RAY,
    origin: vec3(origin?.x, origin?.y, origin?.z),
    direction: normalize3(vec3(direction?.x, direction?.y, direction?.z), { x: 0, y: 0, z: -1 }),
    maxDistance: Math.max(EPSILON, sanitizeFinite(maxDistance, 1000)),
  };
}

export function computeWorldAabbForShape(shape) {
  if (!shape) throw new Error('computeWorldAabbForShape 收到空形体');
  if (shape.type === SHAPE_TYPES.AABB) {
    return createAabbShape(shape.min, shape.max);
  }
  if (shape.type === SHAPE_TYPES.SPHERE) {
    const r = shape.radius;
    const c = shape.center;
    return createAabbShape(
      { x: c.x - r, y: c.y - r, z: c.z - r },
      { x: c.x + r, y: c.y + r, z: c.z + r }
    );
  }
  if (shape.type === SHAPE_TYPES.CAPSULE) {
    const r = shape.radius;
    return createAabbShape(
      {
        x: Math.min(shape.start.x, shape.end.x) - r,
        y: Math.min(shape.start.y, shape.end.y) - r,
        z: Math.min(shape.start.z, shape.end.z) - r,
      },
      {
        x: Math.max(shape.start.x, shape.end.x) + r,
        y: Math.max(shape.start.y, shape.end.y) + r,
        z: Math.max(shape.start.z, shape.end.z) + r,
      }
    );
  }
  if (shape.type === SHAPE_TYPES.OBB) {
    const [ax, ay, az] = shape.axes;
    const he = shape.halfExtents;
    const ex = Math.abs(ax.x) * he.x + Math.abs(ay.x) * he.y + Math.abs(az.x) * he.z;
    const ey = Math.abs(ax.y) * he.x + Math.abs(ay.y) * he.y + Math.abs(az.y) * he.z;
    const ez = Math.abs(ax.z) * he.x + Math.abs(ay.z) * he.y + Math.abs(az.z) * he.z;
    return createAabbFromCenterHalfExtents(shape.center, { x: ex, y: ey, z: ez });
  }
  throw new Error(`不支持的碰撞形体类型: ${String(shape.type)}`);
}

export function translateShape(shape, dx, dy, dz) {
  const ox = sanitizeFinite(dx, 0);
  const oy = sanitizeFinite(dy, 0);
  const oz = sanitizeFinite(dz, 0);
  if (shape.type === SHAPE_TYPES.AABB) {
    return createAabbShape(
      { x: shape.min.x + ox, y: shape.min.y + oy, z: shape.min.z + oz },
      { x: shape.max.x + ox, y: shape.max.y + oy, z: shape.max.z + oz }
    );
  }
  if (shape.type === SHAPE_TYPES.SPHERE) {
    return createSphereShape({
      center: { x: shape.center.x + ox, y: shape.center.y + oy, z: shape.center.z + oz },
      radius: shape.radius,
    });
  }
  if (shape.type === SHAPE_TYPES.CAPSULE) {
    return createCapsuleShape({
      start: { x: shape.start.x + ox, y: shape.start.y + oy, z: shape.start.z + oz },
      end: { x: shape.end.x + ox, y: shape.end.y + oy, z: shape.end.z + oz },
      radius: shape.radius,
    });
  }
  if (shape.type === SHAPE_TYPES.OBB) {
    return createObbShape({
      center: { x: shape.center.x + ox, y: shape.center.y + oy, z: shape.center.z + oz },
      halfExtents: shape.halfExtents,
      axes: shape.axes,
    });
  }
  throw new Error(`translateShape 不支持的形体类型: ${String(shape?.type)}`);
}

// =============================================================================
// 精确最近点查询（Segment / AABB / OBB / Triangle / Shape）
// =============================================================================

export function closestPointOnSegment(point, a, b) {
  const ab = sub3(b, a);
  const abLenSq = dot3(ab, ab);
  if (abLenSq <= 1e-12) {
    return { x: a.x, y: a.y, z: a.z, t: 0 };
  }
  const t = clamp(dot3(sub3(point, a), ab) / abLenSq, 0, 1);
  return { x: a.x + ab.x * t, y: a.y + ab.y * t, z: a.z + ab.z * t, t };
}

export function closestPointOnAabb(point, aabb) {
  return {
    x: clamp(point.x, aabb.min.x, aabb.max.x),
    y: clamp(point.y, aabb.min.y, aabb.max.y),
    z: clamp(point.z, aabb.min.z, aabb.max.z),
  };
}

export function closestPointOnObb(point, obb) {
  const d = sub3(point, obb.center);
  const qx = clamp(dot3(d, obb.axes[0]), -obb.halfExtents.x, obb.halfExtents.x);
  const qy = clamp(dot3(d, obb.axes[1]), -obb.halfExtents.y, obb.halfExtents.y);
  const qz = clamp(dot3(d, obb.axes[2]), -obb.halfExtents.z, obb.halfExtents.z);
  return {
    x: obb.center.x + obb.axes[0].x * qx + obb.axes[1].x * qy + obb.axes[2].x * qz,
    y: obb.center.y + obb.axes[0].y * qx + obb.axes[1].y * qy + obb.axes[2].y * qz,
    z: obb.center.z + obb.axes[0].z * qx + obb.axes[1].z * qy + obb.axes[2].z * qz,
  };
}

/**
 * Ericson Real-Time Collision Detection 标准点到三角形精确最近点算法（零 GC 分支清晰）。
 */
export function closestPointOnTriangle(p, a, b, c) {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const abz = b.z - a.z;
  const acx = c.x - a.x;
  const acy = c.y - a.y;
  const acz = c.z - a.z;
  const apx = p.x - a.x;
  const apy = p.y - a.y;
  const apz = p.z - a.z;

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return { x: a.x, y: a.y, z: a.z };

  const bpx = p.x - b.x;
  const bpy = p.y - b.y;
  const bpz = p.z - b.z;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return { x: b.x, y: b.y, z: b.z };

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    return { x: a.x + v * abx, y: a.y + v * aby, z: a.z + v * abz };
  }

  const cpx = p.x - c.x;
  const cpy = p.y - c.y;
  const cpz = p.z - c.z;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return { x: c.x, y: c.y, z: c.z };

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    return { x: a.x + w * acx, y: a.y + w * acy, z: a.z + w * acz };
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return { x: b.x + w * (c.x - b.x), y: b.y + w * (c.y - b.y), z: b.z + w * (c.z - b.z) };
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  return {
    x: a.x + abx * v + acx * w,
    y: a.y + aby * v + acy * w,
    z: a.z + abz * v + acz * w,
  };
}

export function closestPointOnShape(point, shape) {
  if (shape.type === SHAPE_TYPES.AABB) return closestPointOnAabb(point, shape);
  if (shape.type === SHAPE_TYPES.OBB) return closestPointOnObb(point, shape);
  if (shape.type === SHAPE_TYPES.SPHERE) {
    const d = sub3(point, shape.center);
    const len = length3(d);
    if (len <= shape.radius) return { x: point.x, y: point.y, z: point.z };
    const s = shape.radius / len;
    return { x: shape.center.x + d.x * s, y: shape.center.y + d.y * s, z: shape.center.z + d.z * s };
  }
  if (shape.type === SHAPE_TYPES.CAPSULE) {
    const segPt = closestPointOnSegment(point, shape.start, shape.end);
    const d = sub3(point, segPt);
    const len = length3(d);
    if (len <= shape.radius) return { x: point.x, y: point.y, z: point.z };
    const s = shape.radius / len;
    return { x: segPt.x + d.x * s, y: segPt.y + d.y * s, z: segPt.z + d.z * s };
  }
  throw new Error(`closestPointOnShape 不支持的形体: ${String(shape?.type)}`);
}

// =============================================================================
// 精确射线求交（AABB / OBB / Capsule / Sphere）
// =============================================================================

export function intersectRayAabb(ray, aabb) {
  let tMin = 0;
  let tMax = ray.maxDistance;
  let hitNormal = { x: 0, y: 1, z: 0 };

  const axes = ['x', 'y', 'z'];
  for (let i = 0; i < 3; i += 1) {
    const axis = axes[i];
    const originVal = ray.origin[axis];
    const dirVal = ray.direction[axis];
    const minVal = aabb.min[axis];
    const maxVal = aabb.max[axis];

    if (Math.abs(dirVal) < 1e-8) {
      if (originVal < minVal || originVal > maxVal) return null;
      continue;
    }

    const invD = 1 / dirVal;
    let t1 = (minVal - originVal) * invD;
    let t2 = (maxVal - originVal) * invD;
    let normalSign = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      normalSign = 1;
    }
    if (t1 > tMin) {
      tMin = t1;
      hitNormal = {
        x: axis === 'x' ? normalSign : 0,
        y: axis === 'y' ? normalSign : 0,
        z: axis === 'z' ? normalSign : 0,
      };
    }
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return null;
  }

  if (tMin < 0 || tMin > ray.maxDistance) return null;
  const hitPoint = add3(ray.origin, scale3(ray.direction, tMin));
  return {
    hit: true,
    distance: tMin,
    fraction: tMin / ray.maxDistance,
    point: hitPoint,
    normal: hitNormal,
  };
}

export function intersectRayObb(ray, obb) {
  const relOrigin = sub3(ray.origin, obb.center);
  const localOrigin = {
    x: dot3(relOrigin, obb.axes[0]),
    y: dot3(relOrigin, obb.axes[1]),
    z: dot3(relOrigin, obb.axes[2]),
  };
  const localDir = {
    x: dot3(ray.direction, obb.axes[0]),
    y: dot3(ray.direction, obb.axes[1]),
    z: dot3(ray.direction, obb.axes[2]),
  };
  const localRay = {
    type: SHAPE_TYPES.RAY,
    origin: localOrigin,
    direction: localDir,
    maxDistance: ray.maxDistance,
  };
  const localAabb = createAabbFromCenterHalfExtents({ x: 0, y: 0, z: 0 }, obb.halfExtents);
  const localHit = intersectRayAabb(localRay, localAabb);
  if (!localHit) return null;

  const worldNormal = normalize3(
    add3(
      add3(scale3(obb.axes[0], localHit.normal.x), scale3(obb.axes[1], localHit.normal.y)),
      scale3(obb.axes[2], localHit.normal.z)
    )
  );
  return {
    hit: true,
    distance: localHit.distance,
    fraction: localHit.fraction,
    point: add3(ray.origin, scale3(ray.direction, localHit.distance)),
    normal: worldNormal,
  };
}

export function intersectRaySphere(ray, sphere) {
  const m = sub3(ray.origin, sphere.center);
  const b = dot3(m, ray.direction);
  const c = dot3(m, m) - sphere.radius * sphere.radius;
  if (c > 0 && b > 0) return null;
  const discr = b * b - c;
  if (discr < 0) return null;
  let t = -b - Math.sqrt(discr);
  if (t < 0) t = 0;
  if (t > ray.maxDistance) return null;
  const point = add3(ray.origin, scale3(ray.direction, t));
  const normal = normalize3(sub3(point, sphere.center), scale3(ray.direction, -1));
  return {
    hit: true,
    distance: t,
    fraction: t / ray.maxDistance,
    point,
    normal,
  };
}

export function intersectRayCapsule(ray, capsule) {
  const ba = sub3(capsule.end, capsule.start);
  const oa = sub3(ray.origin, capsule.start);
  const baba = dot3(ba, ba);
  const bard = dot3(ba, ray.direction);
  const baoa = dot3(ba, oa);
  const rdoa = dot3(ray.direction, oa);
  const oaoa = dot3(oa, oa);
  const r = capsule.radius;

  let bestT = Infinity;
  let bestAxisPoint = null;

  if (baba > EPSILON) {
    const a = baba - bard * bard;
    const b = baba * rdoa - baoa * bard;
    const c = baba * oaoa - baoa * baoa - r * r * baba;
    const disc = b * b - a * c;
    if (disc >= 0 && Math.abs(a) > 1e-10) {
      const t = (-b - Math.sqrt(disc)) / a;
      if (t >= 0 && t <= ray.maxDistance) {
        const y = baoa + t * bard;
        if (y >= 0 && y <= baba) {
          bestT = t;
          bestAxisPoint = add3(capsule.start, scale3(ba, y / baba));
        }
      }
    }
  }

  for (const capCenter of [capsule.start, capsule.end]) {
    const oc = sub3(ray.origin, capCenter);
    const b = dot3(oc, ray.direction);
    const c = dot3(oc, oc) - r * r;
    const disc = b * b - c;
    if (disc >= 0) {
      const t = -b - Math.sqrt(disc);
      if (t >= 0 && t <= ray.maxDistance && t < bestT) {
        bestT = t;
        bestAxisPoint = capCenter;
      }
    }
  }

  if (!Number.isFinite(bestT)) return null;
  const hitPoint = add3(ray.origin, scale3(ray.direction, bestT));
  const normal = normalize3(sub3(hitPoint, bestAxisPoint), { x: 0, y: 1, z: 0 });
  return {
    hit: true,
    distance: bestT,
    fraction: bestT / ray.maxDistance,
    point: hitPoint,
    normal,
  };
}

export function intersectRayShape(ray, shape) {
  if (shape.type === SHAPE_TYPES.AABB) return intersectRayAabb(ray, shape);
  if (shape.type === SHAPE_TYPES.OBB) return intersectRayObb(ray, shape);
  if (shape.type === SHAPE_TYPES.CAPSULE) return intersectRayCapsule(ray, shape);
  if (shape.type === SHAPE_TYPES.SPHERE) return intersectRaySphere(ray, shape);
  return null;
}

// =============================================================================
// 精确重叠检测与 MTV 分离（AABB / 15 轴 SAT OBB / Capsule / Sphere）
// =============================================================================

const NO_COLLISION = Object.freeze({
  collided: false,
  hit: false,
  penetration: 0,
  depth: 0,
  normal: null,
  mtv: null,
});

export function testAabbOverlapMtv(a, b) {
  const overlapX = Math.min(a.max.x, b.max.x) - Math.max(a.min.x, b.min.x);
  if (overlapX <= 0) return NO_COLLISION;
  const overlapY = Math.min(a.max.y, b.max.y) - Math.max(a.min.y, b.min.y);
  if (overlapY <= 0) return NO_COLLISION;
  const overlapZ = Math.min(a.max.z, b.max.z) - Math.max(a.min.z, b.min.z);
  if (overlapZ <= 0) return NO_COLLISION;

  const centerAx = (a.min.x + a.max.x) * 0.5;
  const centerAy = (a.min.y + a.max.y) * 0.5;
  const centerAz = (a.min.z + a.max.z) * 0.5;
  const centerBx = (b.min.x + b.max.x) * 0.5;
  const centerBy = (b.min.y + b.max.y) * 0.5;
  const centerBz = (b.min.z + b.max.z) * 0.5;

  if (overlapX <= overlapY && overlapX <= overlapZ) {
    const sign = centerAx >= centerBx ? 1 : -1;
    const normal = { x: sign, y: 0, z: 0 };
    return { collided: true, hit: true, penetration: overlapX, depth: overlapX, normal, mtv: scale3(normal, overlapX) };
  }
  if (overlapY <= overlapZ) {
    const sign = centerAy >= centerBy ? 1 : -1;
    const normal = { x: 0, y: sign, z: 0 };
    return { collided: true, hit: true, penetration: overlapY, depth: overlapY, normal, mtv: scale3(normal, overlapY) };
  }
  const sign = centerAz >= centerBz ? 1 : -1;
  const normal = { x: 0, y: 0, z: sign };
  return { collided: true, hit: true, penetration: overlapZ, depth: overlapZ, normal, mtv: scale3(normal, overlapZ) };
}

function obbRadiusOnAxis(obb, axis) {
  return (
    Math.abs(dot3(obb.axes[0], axis)) * obb.halfExtents.x +
    Math.abs(dot3(obb.axes[1], axis)) * obb.halfExtents.y +
    Math.abs(dot3(obb.axes[2], axis)) * obb.halfExtents.z
  );
}

export function testObbOverlapMtv(obbA, obbB) {
  const deltaCenter = sub3(obbA.center, obbB.center);
  let minOverlap = Infinity;
  let bestAxis = null;

  const candidateAxes = [
    obbA.axes[0],
    obbA.axes[1],
    obbA.axes[2],
    obbB.axes[0],
    obbB.axes[1],
    obbB.axes[2],
  ];
  for (let i = 0; i < 3; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      const c = cross3(obbA.axes[i], obbB.axes[j]);
      const cLen = length3(c);
      if (cLen > 1e-5) {
        candidateAxes.push(scale3(c, 1 / cLen));
      }
    }
  }

  for (let i = 0; i < candidateAxes.length; i += 1) {
    const axis = candidateAxes[i];
    const rA = obbRadiusOnAxis(obbA, axis);
    const rB = obbRadiusOnAxis(obbB, axis);
    const centerProj = dot3(deltaCenter, axis);
    const overlap = rA + rB - Math.abs(centerProj);
    if (overlap <= 0) return NO_COLLISION;
    if (overlap < minOverlap) {
      minOverlap = overlap;
      bestAxis = centerProj >= 0 ? axis : scale3(axis, -1);
    }
  }

  if (!bestAxis || !Number.isFinite(minOverlap)) return NO_COLLISION;
  return {
    collided: true,
    hit: true,
    penetration: minOverlap,
    depth: minOverlap,
    normal: bestAxis,
    mtv: scale3(bestAxis, minOverlap),
  };
}

export function testSphereVsSphereMtv(sA, sB) {
  const diff = sub3(sA.center, sB.center);
  const dist = length3(diff);
  const sumR = sA.radius + sB.radius;
  if (dist >= sumR) return NO_COLLISION;
  const normal = dist > EPSILON ? scale3(diff, 1 / dist) : { x: 0, y: 1, z: 0 };
  const depth = sumR - dist;
  return { collided: true, hit: true, penetration: depth, depth, normal, mtv: scale3(normal, depth) };
}

export function testSphereVsAabbMtv(sphere, aabb) {
  const closest = closestPointOnAabb(sphere.center, aabb);
  const diff = sub3(sphere.center, closest);
  const distSq = dot3(diff, diff);
  if (distSq >= sphere.radius * sphere.radius) return NO_COLLISION;
  if (distSq > 1e-12) {
    const dist = Math.sqrt(distSq);
    const normal = scale3(diff, 1 / dist);
    const depth = sphere.radius - dist;
    return { collided: true, hit: true, penetration: depth, depth, normal, mtv: scale3(normal, depth), contactPoint: closest };
  }
  const dxMin = sphere.center.x - aabb.min.x;
  const dxMax = aabb.max.x - sphere.center.x;
  const dyMin = sphere.center.y - aabb.min.y;
  const dyMax = aabb.max.y - sphere.center.y;
  const dzMin = sphere.center.z - aabb.min.z;
  const dzMax = aabb.max.z - sphere.center.z;
  const candidates = [
    { d: dxMin, n: { x: -1, y: 0, z: 0 } },
    { d: dxMax, n: { x: 1, y: 0, z: 0 } },
    { d: dyMin, n: { x: 0, y: -1, z: 0 } },
    { d: dyMax, n: { x: 0, y: 1, z: 0 } },
    { d: dzMin, n: { x: 0, y: 0, z: -1 } },
    { d: dzMax, n: { x: 0, y: 0, z: 1 } },
  ];
  candidates.sort((a, b) => a.d - b.d);
  const depth = candidates[0].d + sphere.radius;
  return { collided: true, hit: true, penetration: depth, depth, normal: candidates[0].n, mtv: scale3(candidates[0].n, depth), contactPoint: closest };
}

export function testSphereVsObbMtv(sphere, obb) {
  const rel = sub3(sphere.center, obb.center);
  const localSphere = createSphereShape({
    center: { x: dot3(rel, obb.axes[0]), y: dot3(rel, obb.axes[1]), z: dot3(rel, obb.axes[2]) },
    radius: sphere.radius,
  });
  const localAabb = createAabbFromCenterHalfExtents({ x: 0, y: 0, z: 0 }, obb.halfExtents);
  const localHit = testSphereVsAabbMtv(localSphere, localAabb);
  if (!localHit.collided) return NO_COLLISION;
  const worldNormal = normalize3(
    add3(
      add3(scale3(obb.axes[0], localHit.normal.x), scale3(obb.axes[1], localHit.normal.y)),
      scale3(obb.axes[2], localHit.normal.z)
    )
  );
  return {
    collided: true,
    hit: true,
    penetration: localHit.depth,
    depth: localHit.depth,
    normal: worldNormal,
    mtv: scale3(worldNormal, localHit.depth),
    contactPoint: closestPointOnObb(sphere.center, obb),
  };
}

export function testSphereVsCapsuleMtv(sphere, capsule) {
  const segPt = closestPointOnSegment(sphere.center, capsule.start, capsule.end);
  const diff = sub3(sphere.center, segPt);
  const dist = length3(diff);
  const sumR = sphere.radius + capsule.radius;
  if (dist >= sumR) return NO_COLLISION;
  const normal = dist > EPSILON ? scale3(diff, 1 / dist) : { x: 0, y: 1, z: 0 };
  const depth = sumR - dist;
  return { collided: true, hit: true, penetration: depth, depth, normal, mtv: scale3(normal, depth), contactPoint: add3(segPt, scale3(normal, capsule.radius)) };
}

function closestPointsBetweenSegments(p1, q1, p2, q2) {
  const d1 = sub3(q1, p1);
  const d2 = sub3(q2, p2);
  const r = sub3(p1, p2);
  const a = dot3(d1, d1);
  const e = dot3(d2, d2);
  const f = dot3(d2, r);
  let s = 0;
  let t = 0;

  if (a <= 1e-10 && e <= 1e-10) {
    return { c1: p1, c2: p2 };
  }
  if (a <= 1e-10) {
    t = clamp(f / e, 0, 1);
  } else {
    const c = dot3(d1, r);
    if (e <= 1e-10) {
      s = clamp(-c / a, 0, 1);
    } else {
      const b = dot3(d1, d2);
      const denom = a * e - b * b;
      s = denom !== 0 ? clamp((b * f - c * e) / denom, 0, 1) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = clamp(-c / a, 0, 1);
      } else if (t > 1) {
        t = 1;
        s = clamp((b - c) / a, 0, 1);
      }
    }
  }
  return { c1: add3(p1, scale3(d1, s)), c2: add3(p2, scale3(d2, t)) };
}

function closestPointOnSegmentToAabb(a, b, aabb) {
  let bestT = 0.5;
  let bestDistSq = Infinity;
  const sampleCount = 8;
  for (let i = 0; i <= sampleCount; i += 1) {
    const t = i / sampleCount;
    const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t };
    const q = closestPointOnAabb(p, aabb);
    const d = sub3(p, q);
    const dSq = dot3(d, d);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestT = t;
    }
  }
  let left = Math.max(0, bestT - 1 / sampleCount);
  let right = Math.min(1, bestT + 1 / sampleCount);
  for (let iter = 0; iter < 12; iter += 1) {
    const m1 = left + (right - left) / 3;
    const m2 = right - (right - left) / 3;
    const p1 = { x: a.x + (b.x - a.x) * m1, y: a.y + (b.y - a.y) * m1, z: a.z + (b.z - a.z) * m1 };
    const p2 = { x: a.x + (b.x - a.x) * m2, y: a.y + (b.y - a.y) * m2, z: a.z + (b.z - a.z) * m2 };
    const q1 = closestPointOnAabb(p1, aabb);
    const q2 = closestPointOnAabb(p2, aabb);
    const d1 = sub3(p1, q1);
    const d2 = sub3(p2, q2);
    if (dot3(d1, d1) < dot3(d2, d2)) {
      right = m2;
    } else {
      left = m1;
    }
  }
  const finalT = (left + right) * 0.5;
  const segPt = {
    x: a.x + (b.x - a.x) * finalT,
    y: a.y + (b.y - a.y) * finalT,
    z: a.z + (b.z - a.z) * finalT,
  };
  return { segPt, boxPt: closestPointOnAabb(segPt, aabb) };
}

export function testCapsuleVsAabbMtv(capsule, aabb) {
  const { segPt, boxPt } = closestPointOnSegmentToAabb(capsule.start, capsule.end, aabb);
  const diff = sub3(segPt, boxPt);
  const distSq = dot3(diff, diff);
  if (distSq >= capsule.radius * capsule.radius) return NO_COLLISION;

  if (distSq > 1e-10) {
    const dist = Math.sqrt(distSq);
    const normal = scale3(diff, 1 / dist);
    const depth = capsule.radius - dist;
    return { collided: true, hit: true, penetration: depth, depth, normal, mtv: scale3(normal, depth), contactPoint: boxPt };
  }

  const dxMin = segPt.x - aabb.min.x;
  const dxMax = aabb.max.x - segPt.x;
  const dyMin = segPt.y - aabb.min.y;
  const dyMax = aabb.max.y - segPt.y;
  const dzMin = segPt.z - aabb.min.z;
  const dzMax = aabb.max.z - segPt.z;
  const candidates = [
    { d: dxMin, n: { x: -1, y: 0, z: 0 } },
    { d: dxMax, n: { x: 1, y: 0, z: 0 } },
    { d: dyMin, n: { x: 0, y: -1, z: 0 } },
    { d: dyMax, n: { x: 0, y: 1, z: 0 } },
    { d: dzMin, n: { x: 0, y: 0, z: -1 } },
    { d: dzMax, n: { x: 0, y: 0, z: 1 } },
  ];
  candidates.sort((a, b) => a.d - b.d);
  const best = candidates[0];
  const depth = best.d + capsule.radius;
  return { collided: true, hit: true, penetration: depth, depth, normal: best.n, mtv: scale3(best.n, depth), contactPoint: boxPt };
}

export function testCapsuleVsObbMtv(capsule, obb) {
  const relStart = sub3(capsule.start, obb.center);
  const relEnd = sub3(capsule.end, obb.center);
  const localCapsule = createCapsuleShape({
    start: {
      x: dot3(relStart, obb.axes[0]),
      y: dot3(relStart, obb.axes[1]),
      z: dot3(relStart, obb.axes[2]),
    },
    end: {
      x: dot3(relEnd, obb.axes[0]),
      y: dot3(relEnd, obb.axes[1]),
      z: dot3(relEnd, obb.axes[2]),
    },
    radius: capsule.radius,
  });
  const localAabb = createAabbFromCenterHalfExtents({ x: 0, y: 0, z: 0 }, obb.halfExtents);
  const localHit = testCapsuleVsAabbMtv(localCapsule, localAabb);
  if (!localHit.collided) return NO_COLLISION;

  const worldNormal = normalize3(
    add3(
      add3(scale3(obb.axes[0], localHit.normal.x), scale3(obb.axes[1], localHit.normal.y)),
      scale3(obb.axes[2], localHit.normal.z)
    )
  );
  return {
    collided: true,
    hit: true,
    penetration: localHit.depth,
    depth: localHit.depth,
    normal: worldNormal,
    mtv: scale3(worldNormal, localHit.depth),
  };
}

export function testCapsuleVsCapsuleMtv(capA, capB) {
  const { c1, c2 } = closestPointsBetweenSegments(capA.start, capA.end, capB.start, capB.end);
  const diff = sub3(c1, c2);
  const dist = length3(diff);
  const sumR = capA.radius + capB.radius;
  if (dist >= sumR) return NO_COLLISION;
  const normal = dist > EPSILON ? scale3(diff, 1 / dist) : { x: 0, y: 1, z: 0 };
  const depth = sumR - dist;
  return { collided: true, hit: true, penetration: depth, depth, normal, mtv: scale3(normal, depth) };
}

export function testShapeOverlapMtv(shapeA, shapeB) {
  const flip = (h) => (h && h.collided ? { ...h, normal: scale3(h.normal, -1), mtv: scale3(h.mtv, -1) } : NO_COLLISION);
  if (shapeA.type === SHAPE_TYPES.AABB && shapeB.type === SHAPE_TYPES.AABB) {
    return testAabbOverlapMtv(shapeA, shapeB);
  }
  if (shapeA.type === SHAPE_TYPES.SPHERE && shapeB.type === SHAPE_TYPES.SPHERE) {
    return testSphereVsSphereMtv(shapeA, shapeB);
  }
  if (shapeA.type === SHAPE_TYPES.SPHERE && shapeB.type === SHAPE_TYPES.AABB) {
    return testSphereVsAabbMtv(shapeA, shapeB);
  }
  if (shapeA.type === SHAPE_TYPES.AABB && shapeB.type === SHAPE_TYPES.SPHERE) {
    return flip(testSphereVsAabbMtv(shapeB, shapeA));
  }
  if (shapeA.type === SHAPE_TYPES.SPHERE && shapeB.type === SHAPE_TYPES.OBB) {
    return testSphereVsObbMtv(shapeA, shapeB);
  }
  if (shapeA.type === SHAPE_TYPES.OBB && shapeB.type === SHAPE_TYPES.SPHERE) {
    return flip(testSphereVsObbMtv(shapeB, shapeA));
  }
  if (shapeA.type === SHAPE_TYPES.SPHERE && shapeB.type === SHAPE_TYPES.CAPSULE) {
    return testSphereVsCapsuleMtv(shapeA, shapeB);
  }
  if (shapeA.type === SHAPE_TYPES.CAPSULE && shapeB.type === SHAPE_TYPES.SPHERE) {
    return flip(testSphereVsCapsuleMtv(shapeB, shapeA));
  }
  if (shapeA.type === SHAPE_TYPES.OBB && shapeB.type === SHAPE_TYPES.OBB) {
    return testObbOverlapMtv(shapeA, shapeB);
  }
  if (shapeA.type === SHAPE_TYPES.OBB && shapeB.type === SHAPE_TYPES.AABB) {
    const obbB = createObbShape({
      center: scale3(add3(shapeB.min, shapeB.max), 0.5),
      halfExtents: scale3(sub3(shapeB.max, shapeB.min), 0.5),
    });
    return testObbOverlapMtv(shapeA, obbB);
  }
  if (shapeA.type === SHAPE_TYPES.AABB && shapeB.type === SHAPE_TYPES.OBB) {
    const obbA = createObbShape({
      center: scale3(add3(shapeA.min, shapeA.max), 0.5),
      halfExtents: scale3(sub3(shapeA.max, shapeA.min), 0.5),
    });
    return testObbOverlapMtv(obbA, shapeB);
  }
  if (shapeA.type === SHAPE_TYPES.CAPSULE && shapeB.type === SHAPE_TYPES.AABB) {
    return testCapsuleVsAabbMtv(shapeA, shapeB);
  }
  if (shapeA.type === SHAPE_TYPES.AABB && shapeB.type === SHAPE_TYPES.CAPSULE) {
    return flip(testCapsuleVsAabbMtv(shapeB, shapeA));
  }
  if (shapeA.type === SHAPE_TYPES.CAPSULE && shapeB.type === SHAPE_TYPES.OBB) {
    return testCapsuleVsObbMtv(shapeA, shapeB);
  }
  if (shapeA.type === SHAPE_TYPES.OBB && shapeB.type === SHAPE_TYPES.CAPSULE) {
    return flip(testCapsuleVsObbMtv(shapeB, shapeA));
  }
  if (shapeA.type === SHAPE_TYPES.CAPSULE && shapeB.type === SHAPE_TYPES.CAPSULE) {
    return testCapsuleVsCapsuleMtv(shapeA, shapeB);
  }
  return NO_COLLISION;
}

// =============================================================================
// 真连续球体扫掠（SphereCast：精确解 Triangle / AABB / OBB / Capsule / Sphere）
// =============================================================================

function pointInTriangle(p, a, b, c) {
  const v0 = sub3(c, a);
  const v1 = sub3(b, a);
  const v2 = sub3(p, a);
  const dot00 = dot3(v0, v0);
  const dot01 = dot3(v0, v1);
  const dot02 = dot3(v0, v2);
  const dot11 = dot3(v1, v1);
  const dot12 = dot3(v1, v2);
  const denom = dot00 * dot11 - dot01 * dot01;
  if (Math.abs(denom) <= 1e-12) return false;
  const inv = 1 / denom;
  const u = (dot11 * dot02 - dot01 * dot12) * inv;
  const v = (dot00 * dot12 - dot01 * dot02) * inv;
  return u >= -1e-5 && v >= -1e-5 && u + v <= 1 + 1e-5;
}

function sweepRayVsSegmentCylinder(origin, dir, radius, maxDist, e0, e1) {
  const edge = sub3(e1, e0);
  const edgeLenSq = dot3(edge, edge);
  if (edgeLenSq <= 1e-12) return null;
  const m = sub3(origin, e0);
  const md = dot3(m, edge);
  const nd = dot3(dir, edge);
  const mm = dot3(m, m);
  const mn = dot3(m, dir);

  const a = edgeLenSq - nd * nd;
  const b = edgeLenSq * mn - md * nd;
  const c = edgeLenSq * (mm - radius * radius) - md * md;

  if (Math.abs(a) <= 1e-10) return null;
  const disc = b * b - a * c;
  if (disc < 0) return null;

  const t = (-b - Math.sqrt(disc)) / a;
  if (t < 0 || t > maxDist) return null;
  const s = (md + t * nd) / edgeLenSq;
  if (s < 0 || s > 1) return null;

  const sphereCenterAtT = add3(origin, scale3(dir, t));
  const edgePoint = add3(e0, scale3(edge, s));
  const normal = normalize3(sub3(sphereCenterAtT, edgePoint), scale3(dir, -1));
  return { distance: t, point: edgePoint, normal };
}

function sweepRayVsVertexSphere(origin, dir, radius, maxDist, v) {
  const m = sub3(origin, v);
  const b = dot3(m, dir);
  const c = dot3(m, m) - radius * radius;
  if (c > 0 && b > 0) return null;
  const disc = b * b - c;
  if (disc < 0) return null;
  const t = -b - Math.sqrt(disc);
  if (t < 0 || t > maxDist) return null;
  const sphereCenterAtT = add3(origin, scale3(dir, t));
  const normal = normalize3(sub3(sphereCenterAtT, v), scale3(dir, -1));
  return { distance: t, point: v, normal };
}

/**
 * 球体连续扫掠 vs 任意 3D 三角形（双面解析精确求解：初始重叠 + 三角形内面 + 3 条棱边 + 3 个顶点）。
 * 彻底杜绝 5 射线缝隙导致墙角、门框棱线、45° 斜屋顶与薄隔板穿面。
 */
export function sphereCastTriangle(origin, dir, radius, maxDistance, a, b, c) {
  const r = Math.max(EPSILON, radius);
  // 1. 检查 t=0 初始重叠
  const initClosest = closestPointOnTriangle(origin, a, b, c);
  const initDiff = sub3(origin, initClosest);
  const initDistSq = dot3(initDiff, initDiff);
  if (initDistSq <= r * r) {
    let normal;
    if (initDistSq > 1e-12) {
      normal = scale3(initDiff, 1 / Math.sqrt(initDistSq));
    } else {
      const triN = normalize3(cross3(sub3(b, a), sub3(c, a)), scale3(dir, -1));
      normal = dot3(triN, dir) <= 0 ? triN : scale3(triN, -1);
    }
    return {
      hit: true,
      distance: 0,
      fraction: 0,
      point: initClosest,
      normal,
      startedOverlapping: true,
    };
  }

  let bestDist = maxDistance + 1;
  let bestPoint = null;
  let bestNormal = null;

  // 2. 三角形内面解析求交（双面自动翻转法线，确保薄隔板两面均严防穿透）
  const rawN = cross3(sub3(b, a), sub3(c, a));
  const rawNLen = length3(rawN);
  if (rawNLen > 1e-10) {
    let n = scale3(rawN, 1 / rawNLen);
    let signedDist = dot3(sub3(origin, a), n);
    if (signedDist < 0) {
      n = scale3(n, -1);
      signedDist = -signedDist;
    }
    const vn = dot3(dir, n);
    if (vn < -1e-8) {
      const tPlane = (signedDist - r) / -vn;
      if (tPlane >= 0 && tPlane <= maxDistance && tPlane < bestDist) {
        const hitCenter = add3(origin, scale3(dir, tPlane));
        const contactPt = sub3(hitCenter, scale3(n, r));
        if (pointInTriangle(contactPt, a, b, c)) {
          bestDist = tPlane;
          bestPoint = contactPt;
          bestNormal = n;
        }
      }
    }
  }

  // 3. 三条棱边圆柱解析扫掠
  const edges = [
    [a, b],
    [b, c],
    [c, a],
  ];
  for (let i = 0; i < 3; i += 1) {
    const edgeHit = sweepRayVsSegmentCylinder(origin, dir, r, Math.min(maxDistance, bestDist), edges[i][0], edges[i][1]);
    if (edgeHit && edgeHit.distance < bestDist) {
      bestDist = edgeHit.distance;
      bestPoint = edgeHit.point;
      bestNormal = edgeHit.normal;
    }
  }

  // 4. 三个顶点球体解析扫掠
  const verts = [a, b, c];
  for (let i = 0; i < 3; i += 1) {
    const vertHit = sweepRayVsVertexSphere(origin, dir, r, Math.min(maxDistance, bestDist), verts[i]);
    if (vertHit && vertHit.distance < bestDist) {
      bestDist = vertHit.distance;
      bestPoint = vertHit.point;
      bestNormal = vertHit.normal;
    }
  }

  if (bestDist > maxDistance || !bestPoint) return null;
  return {
    hit: true,
    distance: bestDist,
    fraction: bestDist / maxDistance,
    point: bestPoint,
    normal: bestNormal,
    startedOverlapping: false,
  };
}

/**
 * 球体连续扫掠 vs AABB（精确 Minkowski 膨胀圆角盒求解：6 面 + 12 棱边 + 8 顶点）。
 */
export function sphereCastAabb(origin, direction, radius, maxDistance, aabb) {
  const dir = normalize3(direction, { x: 0, y: 0, z: -1 });
  const r = Math.max(EPSILON, radius);

  // t=0 重叠
  const initMtv = testSphereVsAabbMtv({ type: SHAPE_TYPES.SPHERE, center: origin, radius: r }, aabb);
  if (initMtv && initMtv.collided) {
    return {
      hit: true,
      distance: 0,
      fraction: 0,
      point: initMtv.contactPoint || closestPointOnAabb(origin, aabb),
      normal: initMtv.normal,
      startedOverlapping: true,
    };
  }

  // 先用膨胀 AABB 快速剪枝
  const expanded = createAabbShape(
    { x: aabb.min.x - r, y: aabb.min.y - r, z: aabb.min.z - r },
    { x: aabb.max.x + r, y: aabb.max.y + r, z: aabb.max.z + r }
  );
  const ray = { type: SHAPE_TYPES.RAY, origin, direction: dir, maxDistance };
  const broadHit = intersectRayAabb(ray, expanded);
  if (!broadHit) return null;

  // 若命中点投影落在原始面内部，则膨胀盒交点即为精确解！
  const p = broadHit.point;
  const inX = p.x >= aabb.min.x && p.x <= aabb.max.x;
  const inY = p.y >= aabb.min.y && p.y <= aabb.max.y;
  const inZ = p.z >= aabb.min.z && p.z <= aabb.max.z;
  const insideAxes = (inX ? 1 : 0) + (inY ? 1 : 0) + (inZ ? 1 : 0);
  if (insideAxes >= 2) {
    return {
      hit: true,
      distance: broadHit.distance,
      fraction: broadHit.distance / maxDistance,
      point: closestPointOnAabb(p, aabb),
      normal: broadHit.normal,
      startedOverlapping: false,
    };
  }

  // 否则命中圆角棱边或顶点：精确检查 12 条棱边与 8 个顶点
  const mn = aabb.min;
  const mx = aabb.max;
  const corners = [
    { x: mn.x, y: mn.y, z: mn.z },
    { x: mx.x, y: mn.y, z: mn.z },
    { x: mx.x, y: mx.y, z: mn.z },
    { x: mn.x, y: mx.y, z: mn.z },
    { x: mn.x, y: mn.y, z: mx.z },
    { x: mx.x, y: mn.y, z: mx.z },
    { x: mx.x, y: mx.y, z: mx.z },
    { x: mn.x, y: mx.y, z: mx.z },
  ];
  const edgePairs = [
    [0, 1], [1, 2], [2, 3], [3, 0],
    [4, 5], [5, 6], [6, 7], [7, 4],
    [0, 4], [1, 5], [2, 6], [3, 7],
  ];
  let bestDist = maxDistance + 1;
  let bestPoint = null;
  let bestNormal = null;

  for (let i = 0; i < edgePairs.length; i += 1) {
    const eh = sweepRayVsSegmentCylinder(origin, dir, r, Math.min(maxDistance, bestDist), corners[edgePairs[i][0]], corners[edgePairs[i][1]]);
    if (eh && eh.distance < bestDist) {
      bestDist = eh.distance;
      bestPoint = eh.point;
      bestNormal = eh.normal;
    }
  }
  for (let i = 0; i < corners.length; i += 1) {
    const vh = sweepRayVsVertexSphere(origin, dir, r, Math.min(maxDistance, bestDist), corners[i]);
    if (vh && vh.distance < bestDist) {
      bestDist = vh.distance;
      bestPoint = vh.point;
      bestNormal = vh.normal;
    }
  }

  if (bestDist > maxDistance || !bestPoint) return null;
  return {
    hit: true,
    distance: bestDist,
    fraction: bestDist / maxDistance,
    point: bestPoint,
    normal: bestNormal,
    startedOverlapping: false,
  };
}

export function sphereCastObb(origin, direction, radius, maxDistance, obb) {
  const dir = normalize3(direction, { x: 0, y: 0, z: -1 });
  const rel = sub3(origin, obb.center);
  const localOrigin = {
    x: dot3(rel, obb.axes[0]),
    y: dot3(rel, obb.axes[1]),
    z: dot3(rel, obb.axes[2]),
  };
  const localDir = {
    x: dot3(dir, obb.axes[0]),
    y: dot3(dir, obb.axes[1]),
    z: dot3(dir, obb.axes[2]),
  };
  const localAabb = createAabbFromCenterHalfExtents({ x: 0, y: 0, z: 0 }, obb.halfExtents);
  const localHit = sphereCastAabb(localOrigin, localDir, radius, maxDistance, localAabb);
  if (!localHit) return null;

  const worldNormal = normalize3(
    add3(
      add3(scale3(obb.axes[0], localHit.normal.x), scale3(obb.axes[1], localHit.normal.y)),
      scale3(obb.axes[2], localHit.normal.z)
    )
  );
  const worldPoint = add3(
    obb.center,
    add3(
      add3(scale3(obb.axes[0], localHit.point.x), scale3(obb.axes[1], localHit.point.y)),
      scale3(obb.axes[2], localHit.point.z)
    )
  );
  return {
    hit: true,
    distance: localHit.distance,
    fraction: localHit.fraction,
    point: worldPoint,
    normal: worldNormal,
    startedOverlapping: localHit.startedOverlapping,
  };
}

export function sphereCastSphere(origin, direction, radius, maxDistance, targetSphere) {
  const dir = normalize3(direction, { x: 0, y: 0, z: -1 });
  const inflated = createSphereShape({ center: targetSphere.center, radius: targetSphere.radius + radius });
  const ray = { type: SHAPE_TYPES.RAY, origin, direction: dir, maxDistance };
  const hit = intersectRaySphere(ray, inflated);
  if (!hit) return null;
  const contactPt = add3(targetSphere.center, scale3(hit.normal, targetSphere.radius));
  return {
    hit: true,
    distance: hit.distance,
    fraction: hit.fraction,
    point: contactPt,
    normal: hit.normal,
    startedOverlapping: hit.distance === 0,
  };
}

export function sphereCastCapsule(origin, direction, radius, maxDistance, capsule) {
  const dir = normalize3(direction, { x: 0, y: 0, z: -1 });
  const inflated = createCapsuleShape({
    start: capsule.start,
    end: capsule.end,
    radius: capsule.radius + radius,
  });
  const ray = { type: SHAPE_TYPES.RAY, origin, direction: dir, maxDistance };
  const hit = intersectRayCapsule(ray, inflated);
  if (!hit) return null;
  const centerAtT = add3(origin, scale3(dir, hit.distance));
  const segPt = closestPointOnSegment(centerAtT, capsule.start, capsule.end);
  const contactPt = add3(segPt, scale3(hit.normal, capsule.radius));
  return {
    hit: true,
    distance: hit.distance,
    fraction: hit.fraction,
    point: contactPt,
    normal: hit.normal,
    startedOverlapping: hit.distance === 0,
  };
}

export function sphereCastShape(origin, direction, radius, maxDistance, shape) {
  if (shape.type === SHAPE_TYPES.AABB) return sphereCastAabb(origin, direction, radius, maxDistance, shape);
  if (shape.type === SHAPE_TYPES.OBB) return sphereCastObb(origin, direction, radius, maxDistance, shape);
  if (shape.type === SHAPE_TYPES.SPHERE) return sphereCastSphere(origin, direction, radius, maxDistance, shape);
  if (shape.type === SHAPE_TYPES.CAPSULE) return sphereCastCapsule(origin, direction, radius, maxDistance, shape);
  return null;
}

/**
 * 轻量空间哈希宽相（仅保留兼容接口；引擎运行期统一优先使用 scene-spatial 三层网格）。
 */
export function createSpatialHashGrid(cellSizeMeters = 8.0) {
  const cellSize = Math.max(0.5, sanitizeFinite(cellSizeMeters, 8.0));
  const invCellSize = 1 / cellSize;
  const cells = new Map();
  const itemToKeys = new Map();

  function hashKey(cx, cy, cz) {
    return `${cx},${cy},${cz}`;
  }

  function remove(id) {
    const keys = itemToKeys.get(id);
    if (!keys) return;
    for (let i = 0; i < keys.length; i += 1) {
      const bucket = cells.get(keys[i]);
      if (bucket) {
        bucket.delete(id);
        if (bucket.size === 0) cells.delete(keys[i]);
      }
    }
    itemToKeys.delete(id);
  }

  function upsert(id, aabb) {
    remove(id);
    const minCx = Math.floor(aabb.min.x * invCellSize);
    const maxCx = Math.floor(aabb.max.x * invCellSize);
    const minCy = Math.floor(aabb.min.y * invCellSize);
    const maxCy = Math.floor(aabb.max.y * invCellSize);
    const minCz = Math.floor(aabb.min.z * invCellSize);
    const maxCz = Math.floor(aabb.max.z * invCellSize);
    const keys = [];
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cy = minCy; cy <= maxCy; cy += 1) {
        for (let cz = minCz; cz <= maxCz; cz += 1) {
          const key = hashKey(cx, cy, cz);
          keys.push(key);
          let bucket = cells.get(key);
          if (!bucket) {
            bucket = new Set();
            cells.set(key, bucket);
          }
          bucket.add(id);
        }
      }
    }
    itemToKeys.set(id, keys);
  }

  function queryAabb(aabb) {
    const result = new Set();
    const minCx = Math.floor(aabb.min.x * invCellSize);
    const maxCx = Math.floor(aabb.max.x * invCellSize);
    const minCy = Math.floor(aabb.min.y * invCellSize);
    const maxCy = Math.floor(aabb.max.y * invCellSize);
    const minCz = Math.floor(aabb.min.z * invCellSize);
    const maxCz = Math.floor(aabb.max.z * invCellSize);
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cy = minCy; cy <= maxCy; cy += 1) {
        for (let cz = minCz; cz <= maxCz; cz += 1) {
          const bucket = cells.get(hashKey(cx, cy, cz));
          if (!bucket) continue;
          for (const id of bucket) result.add(id);
        }
      }
    }
    return result;
  }

  function clear() {
    cells.clear();
    itemToKeys.clear();
  }

  return {
    cellSize,
    upsert,
    remove,
    queryAabb,
    clear,
    get size() {
      return itemToKeys.size;
    },
  };
}
