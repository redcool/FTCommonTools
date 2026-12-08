// SnapshotInterpolator.js — 实体状态快照环形缓冲与确定性插值器（支持位置/四元数 slerp/角度最短路、有界外推与 100m 整格漂移）。
// 严守 FTCommonTools 零跨模块 import 与零运行期依赖红线。

function sanitizeFiniteNumber(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function lerpScalar(a, b, alpha) {
  return a + (b - a) * alpha;
}

/**
 * 弧度角最短路径插值（自动跨越 ±PI 接缝防 360° 鬼畜旋转）。
 */
export function interpolateAngleRadians(angleA, angleB, alpha) {
  const a = sanitizeFiniteNumber(angleA, 0);
  const b = sanitizeFiniteNumber(angleB, 0);
  let delta = (b - a) % (Math.PI * 2);
  if (delta > Math.PI) delta -= Math.PI * 2;
  if (delta < -Math.PI) delta += Math.PI * 2;
  return a + delta * alpha;
}

/**
 * 单位四元数球面线性插值（自动处理双倍覆盖符号翻转确保最短弧）。
 */
export function slerpQuaternion(quatA, quatB, alpha) {
  const ax = sanitizeFiniteNumber(quatA?.[0], 0);
  const ay = sanitizeFiniteNumber(quatA?.[1], 0);
  const az = sanitizeFiniteNumber(quatA?.[2], 0);
  const aw = sanitizeFiniteNumber(quatA?.[3], 1);

  let bx = sanitizeFiniteNumber(quatB?.[0], 0);
  let by = sanitizeFiniteNumber(quatB?.[1], 0);
  let bz = sanitizeFiniteNumber(quatB?.[2], 0);
  let bw = sanitizeFiniteNumber(quatB?.[3], 1);

  let dot = ax * bx + ay * by + az * bz + aw * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }

  let rx;
  let ry;
  let rz;
  let rw;
  if (dot > 0.9995) {
    rx = lerpScalar(ax, bx, alpha);
    ry = lerpScalar(ay, by, alpha);
    rz = lerpScalar(az, bz, alpha);
    rw = lerpScalar(aw, bw, alpha);
  } else {
    const theta0 = Math.acos(Math.min(1, Math.max(-1, dot)));
    const sinTheta0 = Math.sin(theta0);
    const s0 = Math.sin((1 - alpha) * theta0) / sinTheta0;
    const s1 = Math.sin(alpha * theta0) / sinTheta0;
    rx = ax * s0 + bx * s1;
    ry = ay * s0 + by * s1;
    rz = az * s0 + bz * s1;
    rw = aw * s0 + bw * s1;
  }

  const norm = Math.hypot(rx, ry, rz, rw) || 1;
  return [rx / norm, ry / norm, rz / norm, rw / norm];
}

function cloneEntityState(raw) {
  return {
    id: String(raw.id),
    x: sanitizeFiniteNumber(raw.x, 0),
    y: sanitizeFiniteNumber(raw.y, 0),
    z: sanitizeFiniteNumber(raw.z, 0),
    vx: sanitizeFiniteNumber(raw.vx, 0),
    vy: sanitizeFiniteNumber(raw.vy, 0),
    vz: sanitizeFiniteNumber(raw.vz, 0),
    yawRadians: sanitizeFiniteNumber(raw.yawRadians, 0),
    quaternion: Array.isArray(raw.quaternion) && raw.quaternion.length === 4
      ? [
          sanitizeFiniteNumber(raw.quaternion[0], 0),
          sanitizeFiniteNumber(raw.quaternion[1], 0),
          sanitizeFiniteNumber(raw.quaternion[2], 0),
          sanitizeFiniteNumber(raw.quaternion[3], 1),
        ]
      : null,
    health: raw.health !== undefined ? sanitizeFiniteNumber(raw.health, 100) : undefined,
    actionBits: raw.actionBits !== undefined ? Math.trunc(sanitizeFiniteNumber(raw.actionBits, 0)) : 0,
  };
}

/**
 * 创建确定性网络状态快照插值器。
 */
export function createSnapshotInterpolator({
  bufferCapacity = 32,
  interpolationDelayMs = 100,
  maxExtrapolationMs = 150,
} = {}) {
  const capacity = Math.max(4, Math.floor(sanitizeFiniteNumber(bufferCapacity, 32)));
  const delayMs = Math.max(0, sanitizeFiniteNumber(interpolationDelayMs, 100));
  const maxExtrapMs = Math.max(0, sanitizeFiniteNumber(maxExtrapolationMs, 150));

  const snapshots = [];
  const seenSeqs = new Set();
  let highestSeq = -1;
  let droppedDuplicates = 0;
  let outOfOrderCount = 0;
  let extrapolationClampCount = 0;

  /**
   * 推入一帧服务端权威快照（自动去重、按时间戳排序插入并受容量上限裁剪）。
   */
  function pushSnapshot({ seq, serverTimeMs, entities = [] }) {
    const cleanSeq = Math.trunc(sanitizeFiniteNumber(seq, -1));
    const cleanTime = sanitizeFiniteNumber(serverTimeMs, 0);

    if (cleanSeq >= 0 && seenSeqs.has(cleanSeq)) {
      droppedDuplicates += 1;
      return { accepted: false, reason: 'duplicate_seq' };
    }
    if (cleanSeq >= 0 && cleanSeq < highestSeq) {
      outOfOrderCount += 1;
    }
    if (cleanSeq > highestSeq) {
      highestSeq = cleanSeq;
    }

    const entityMap = new Map();
    if (Array.isArray(entities)) {
      for (let i = 0; i < entities.length; i += 1) {
        const item = entities[i];
        if (!item || item.id === undefined) continue;
        const cloned = cloneEntityState(item);
        entityMap.set(cloned.id, cloned);
      }
    } else if (entities && typeof entities === 'object') {
      for (const [key, item] of Object.entries(entities)) {
        if (!item) continue;
        const cloned = cloneEntityState({ ...item, id: item.id ?? key });
        entityMap.set(cloned.id, cloned);
      }
    }

    const entry = {
      seq: cleanSeq,
      serverTimeMs: cleanTime,
      entityMap,
    };

    // 按 serverTimeMs 升序插入（通常追加在尾部，乱序包自动归位）
    let insertIdx = snapshots.length;
    while (insertIdx > 0 && snapshots[insertIdx - 1].serverTimeMs > cleanTime) {
      insertIdx -= 1;
    }
    snapshots.splice(insertIdx, 0, entry);
    if (cleanSeq >= 0) seenSeqs.add(cleanSeq);

    while (snapshots.length > capacity) {
      const removed = snapshots.shift();
      if (removed && removed.seq >= 0) {
        seenSeqs.delete(removed.seq);
      }
    }

    return { accepted: true, bufferedSnapshots: snapshots.length };
  }

  /**
   * 同步 100m 整格世界原点漂移：原位平移全部缓冲快照实体坐标，确保插值连续且误差严格为 0。
   */
  function applyOriginShift(deltaX, deltaY = 0, deltaZ = 0) {
    const dx = sanitizeFiniteNumber(deltaX, 0);
    const dy = sanitizeFiniteNumber(deltaY, 0);
    const dz = sanitizeFiniteNumber(deltaZ, 0);
    for (let i = 0; i < snapshots.length; i += 1) {
      for (const entity of snapshots[i].entityMap.values()) {
        entity.x += dx;
        entity.y += dy;
        entity.z += dz;
      }
    }
  }

  /**
   * 按渲染时刻采样插值/有界外推后的全部实体状态。
   */
  function sample(renderTimeMs) {
    const sampleTime = sanitizeFiniteNumber(renderTimeMs, 0) - delayMs;
    if (snapshots.length === 0) {
      return {
        mode: 'empty',
        sampleTimeMs: sampleTime,
        extrapolatedMs: 0,
        entities: {},
      };
    }

    // 1. 采样时刻早于最早缓冲快照 -> 钳制至最早快照
    if (sampleTime <= snapshots[0].serverTimeMs) {
      const out = {};
      for (const [id, ent] of snapshots[0].entityMap.entries()) {
        out[id] = { ...ent, quaternion: ent.quaternion ? [...ent.quaternion] : null };
      }
      return { mode: 'clamped_earliest', sampleTimeMs: sampleTime, extrapolatedMs: 0, entities: out };
    }

    // 2. 采样时刻晚于最新快照 -> 受 maxExtrapolationMs 钳制的有界外推
    const newest = snapshots[snapshots.length - 1];
    if (sampleTime >= newest.serverTimeMs) {
      const rawOverMs = sampleTime - newest.serverTimeMs;
      const clampedMs = Math.min(rawOverMs, maxExtrapMs);
      if (rawOverMs > maxExtrapMs) {
        extrapolationClampCount += 1;
      }
      const extrapSec = clampedMs / 1000;
      const prevSnap = snapshots.length >= 2 ? snapshots[snapshots.length - 2] : null;
      const dtPrevSec =
        prevSnap && newest.serverTimeMs > prevSnap.serverTimeMs
          ? (newest.serverTimeMs - prevSnap.serverTimeMs) / 1000
          : 0;

      const out = {};
      for (const [id, ent] of newest.entityMap.entries()) {
        let vx = ent.vx;
        let vy = ent.vy;
        let vz = ent.vz;
        if (vx === 0 && vy === 0 && vz === 0 && prevSnap && dtPrevSec > 1e-4) {
          const prevEnt = prevSnap.entityMap.get(id);
          if (prevEnt) {
            vx = (ent.x - prevEnt.x) / dtPrevSec;
            vy = (ent.y - prevEnt.y) / dtPrevSec;
            vz = (ent.z - prevEnt.z) / dtPrevSec;
          }
        }
        out[id] = {
          ...ent,
          x: ent.x + vx * extrapSec,
          y: ent.y + vy * extrapSec,
          z: ent.z + vz * extrapSec,
          quaternion: ent.quaternion ? [...ent.quaternion] : null,
        };
      }
      return {
        mode: rawOverMs > maxExtrapMs ? 'extrapolated_clamped' : 'extrapolated',
        sampleTimeMs: sampleTime,
        extrapolatedMs: Number(clampedMs.toFixed(3)),
        entities: out,
      };
    }

    // 3. 标准双快照区间精确插值
    let leftIdx = 0;
    for (let i = 0; i < snapshots.length - 1; i += 1) {
      if (snapshots[i].serverTimeMs <= sampleTime && snapshots[i + 1].serverTimeMs >= sampleTime) {
        leftIdx = i;
        break;
      }
    }

    const snapA = snapshots[leftIdx];
    const snapB = snapshots[leftIdx + 1];
    const spanMs = Math.max(1e-5, snapB.serverTimeMs - snapA.serverTimeMs);
    const alpha = Math.min(1, Math.max(0, (sampleTime - snapA.serverTimeMs) / spanMs));

    const out = {};
    for (const [id, entB] of snapB.entityMap.entries()) {
      const entA = snapA.entityMap.get(id);
      if (!entA) {
        out[id] = { ...entB, quaternion: entB.quaternion ? [...entB.quaternion] : null };
        continue;
      }
      out[id] = {
        id,
        x: lerpScalar(entA.x, entB.x, alpha),
        y: lerpScalar(entA.y, entB.y, alpha),
        z: lerpScalar(entA.z, entB.z, alpha),
        vx: lerpScalar(entA.vx, entB.vx, alpha),
        vy: lerpScalar(entA.vy, entB.vy, alpha),
        vz: lerpScalar(entA.vz, entB.vz, alpha),
        yawRadians: interpolateAngleRadians(entA.yawRadians, entB.yawRadians, alpha),
        quaternion:
          entA.quaternion && entB.quaternion
            ? slerpQuaternion(entA.quaternion, entB.quaternion, alpha)
            : entB.quaternion
              ? [...entB.quaternion]
              : null,
        health:
          entA.health !== undefined && entB.health !== undefined
            ? lerpScalar(entA.health, entB.health, alpha)
            : entB.health,
        actionBits: alpha < 0.5 ? entA.actionBits : entB.actionBits,
      };
    }

    return {
      mode: 'interpolated',
      sampleTimeMs: sampleTime,
      alpha: Number(alpha.toFixed(6)),
      extrapolatedMs: 0,
      entities: out,
    };
  }

  return {
    pushSnapshot,
    sample,
    applyOriginShift,
    clear: () => {
      snapshots.length = 0;
      seenSeqs.clear();
      highestSeq = -1;
    },
    getStats: () => ({
      bufferedSnapshots: snapshots.length,
      highestSeq,
      droppedDuplicates,
      outOfOrderCount,
      extrapolationClampCount,
    }),
  };
}
