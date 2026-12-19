// SdfMarchingCubesAndSquares.js — 零依赖纯数学 2D Marching Squares 等高线提取器 +
// 3D 稀疏 SDF 布尔求值（union / subtract / smoothUnion / smoothSubtract）与 Dual Surface Nets 等值面网格提取器。
// 专攻有机断崖、山谷地形与联通地下洞穴/鼠巢坑道，直接输出 Float32Array positions/normals 与 Uint32Array indices。

function clampScalar(value, minValue, maxValue) {
  return value < minValue ? minValue : (value > maxValue ? maxValue : value);
}

/**
 * 确定性 3D 哈希晶格值噪声（范围 [-1, 1]，供有机崖壁/洞壁自然起伏扰动，无外部随机源依赖）。
 * @param {number} x - X 坐标。
 * @param {number} y - Y 坐标。
 * @param {number} z - Z 坐标。
 * @returns {number} 平滑噪声值 [-1, 1]。
 */
export function evaluateDeterministicNoise3D(x, y, z) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = x - ix, fy = y - iy, fz = z - iz;
  const ux = fx * fx * (3.0 - 2.0 * fx);
  const uy = fy * fy * (3.0 - 2.0 * fy);
  const uz = fz * fz * (3.0 - 2.0 * fz);
  const hash3 = (ax, ay, az) => {
    let h = Math.imul(ax, 374761393) ^ Math.imul(ay, 668265263) ^ Math.imul(az, 2147483647);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 2147483647.5 - 1.0;
  };
  const lerp = (a, b, t) => a + (b - a) * t;
  const c00 = lerp(hash3(ix, iy, iz), hash3(ix + 1, iy, iz), ux);
  const c10 = lerp(hash3(ix, iy + 1, iz), hash3(ix + 1, iy + 1, iz), ux);
  const c01 = lerp(hash3(ix, iy, iz + 1), hash3(ix + 1, iy, iz + 1), ux);
  const c11 = lerp(hash3(ix, iy + 1, iz + 1), hash3(ix + 1, iy + 1, iz + 1), ux);
  return lerp(lerp(c00, c10, uy), lerp(c01, c11, uy), uz);
}

/**
 * 多项式平滑并集 smin(a, b, k)（k <= 0 自动退化为硬并集 min）。
 * @param {number} distA - 距离 A。
 * @param {number} distB - 距离 B。
 * @param {number} [smoothK=0.4] - 平滑过渡半径（米）。
 * @returns {number} 平滑并集有向距离。
 */
export function sdfSmoothUnion(distA, distB, smoothK = 0.4) {
  if (smoothK <= 1e-6) return Math.min(distA, distB);
  const h = clampScalar(0.5 + 0.5 * (distB - distA) / smoothK, 0.0, 1.0);
  return distB * (1.0 - h) + distA * h - smoothK * h * (1.0 - h);
}

/**
 * 多项式平滑差集（从 A 中有机挖空 B，用于联通洞室与鼠巢通道）。
 * @param {number} distA - 实心基体距离 A。
 * @param {number} distB - 待挖空体距离 B。
 * @param {number} [smoothK=0.4] - 倒角平滑半径（米）。
 * @returns {number} 平滑差集有向距离。
 */
export function sdfSmoothSubtract(distA, distB, smoothK = 0.4) {
  return -sdfSmoothUnion(-distA, distB, smoothK);
}

/**
 * 计算单个声明式 SDF 几何基元的精确有向距离（负=内部实体，正=外部空气）。
 * @param {Object} primitive - SDF 基元描述（sphere / box / capsule / cylinder / planeY / ellipsoid）。
 * @param {number} x - 世界 X。
 * @param {number} y - 世界 Y。
 * @param {number} z - 世界 Z。
 * @returns {number} 有向距离（米）。
 */
export function evaluateSdfPrimitive(primitive, x, y, z) {
  const c = primitive.center || [0, 0, 0];
  const px = x - c[0], py = y - c[1], pz = z - c[2];
  let dist = 1e6;
  if (primitive.type === 'sphere') {
    dist = Math.hypot(px, py, pz) - Number(primitive.radius || 1.0);
  } else if (primitive.type === 'box') {
    const h = primitive.halfExtents || [1, 1, 1];
    const qx = Math.abs(px) - h[0], qy = Math.abs(py) - h[1], qz = Math.abs(pz) - h[2];
    dist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0);
  } else if (primitive.type === 'capsule') {
    const a = primitive.start || [0, 0, 0], b = primitive.end || [0, 1, 0];
    const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
    const apx = x - a[0], apy = y - a[1], apz = z - a[2];
    const lenSq = abx * abx + aby * aby + abz * abz;
    const t = lenSq > 1e-8 ? clampScalar((apx * abx + apy * aby + apz * abz) / lenSq, 0.0, 1.0) : 0.0;
    dist = Math.hypot(apx - abx * t, apy - aby * t, apz - abz * t) - Number(primitive.radius || 1.0);
  } else if (primitive.type === 'cylinder') {
    const dx = Math.hypot(px, pz) - Number(primitive.radius || 1.0);
    const dy = Math.abs(py) - Number(primitive.halfHeight || 1.0);
    dist = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0);
  } else if (primitive.type === 'ellipsoid') {
    const r = primitive.radii || [1, 1, 1];
    const k0 = Math.hypot(px / r[0], py / r[1], pz / r[2]);
    const k1 = Math.hypot(px / (r[0] * r[0]), py / (r[1] * r[1]), pz / (r[2] * r[2]));
    dist = k1 > 1e-8 ? (k0 * (k0 - 1.0)) / k1 : -Math.min(r[0], r[1], r[2]);
  } else if (primitive.type === 'planeY') {
    dist = y - Number(primitive.heightMeters ?? 0.0);
  } else {
    throw new Error(`不支持的 SDF 基元类型: ${primitive.type}`);
  }
  if (primitive.noiseAmp && primitive.noiseFreq) {
    dist += evaluateDeterministicNoise3D(x * primitive.noiseFreq, y * primitive.noiseFreq, z * primitive.noiseFreq) * primitive.noiseAmp;
  }
  return dist;
}

/**
 * 顺序组合多个声明式 SDF 操作列表（支持 union / subtract / intersect / smoothUnion / smoothSubtract）。
 * @param {Array<Object>} operations - SDF 操作列表。
 * @param {number} x - 世界 X。
 * @param {number} y - 世界 Y。
 * @param {number} z - 世界 Z。
 * @returns {number} 组合后的有向距离（负=实体，正=空气）。
 */
export function evaluateSdfOperations(operations, x, y, z) {
  if (!Array.isArray(operations) || operations.length === 0) return 1e6;
  let acc = evaluateSdfPrimitive(operations[0], x, y, z);
  for (let i = 1; i < operations.length; i++) {
    const op = operations[i];
    const d = evaluateSdfPrimitive(op, x, y, z);
    const mode = op.op || 'union';
    if (mode === 'union') acc = Math.min(acc, d);
    else if (mode === 'subtract') acc = Math.max(acc, -d);
    else if (mode === 'intersect') acc = Math.max(acc, d);
    else if (mode === 'smoothUnion') acc = sdfSmoothUnion(acc, d, Number(op.smoothK ?? 0.4));
    else if (mode === 'smoothSubtract') acc = sdfSmoothSubtract(acc, d, Number(op.smoothK ?? 0.4));
    else throw new Error(`不支持的 SDF 布尔操作: ${mode}`);
  }
  return acc;
}

// Marching Squares 16 态查表（边索引：0=底(0-1), 1=右(1-2), 2=顶(2-3), 3=左(3-0)）
const MS_EDGE_TABLE = Object.freeze([
  [], [[3, 0]], [[0, 1]], [[3, 1]], [[1, 2]], [[3, 2], [0, 1]], [[0, 2]], [[3, 2]],
  [[2, 3]], [[2, 0]], [[2, 3], [0, 1]], [[2, 1]], [[1, 3]], [[1, 0]], [[0, 3]], [],
]);

/**
 * 2D Marching Squares 等高线提取器（用于分层平地轮廓、河沟道路边界与崖台等高线）。
 * @param {(x: number, z: number) => number} sampleFn - 2D 标量场采样函数。
 * @param {{ minX: number, minZ: number, stepMeters: number, cols: number, rows: number, isoLevel?: number }} grid - 采样网格定义。
 * @returns {{ segments: Array<[[number, number], [number, number]]>, polylines: Array<Array<[number, number]>>, segmentCount: number, contourCount: number }}
 */
export function extractMarchingSquaresContours(sampleFn, grid) {
  const { minX, minZ, stepMeters, cols, rows } = grid;
  const iso = Number(grid.isoLevel ?? 0.0);
  const vx = cols + 1, vz = rows + 1;
  const values = new Float32Array(vx * vz);
  for (let iz = 0; iz < vz; iz++) {
    for (let ix = 0; ix < vx; ix++) values[iz * vx + ix] = sampleFn(minX + ix * stepMeters, minZ + iz * stepMeters);
  }
  const interpEdge = (edgeId, ix, iz, v0, v1, v2, v3) => {
    const x0 = minX + ix * stepMeters, z0 = minZ + iz * stepMeters;
    const ratio = (a, b) => (Math.abs(b - a) > 1e-7 ? clampScalar((iso - a) / (b - a), 0.0, 1.0) : 0.5);
    if (edgeId === 0) return [Number((x0 + ratio(v0, v1) * stepMeters).toFixed(4)), Number(z0.toFixed(4))];
    if (edgeId === 1) return [Number((x0 + stepMeters).toFixed(4)), Number((z0 + ratio(v1, v2) * stepMeters).toFixed(4))];
    if (edgeId === 2) return [Number((x0 + (1.0 - ratio(v2, v3)) * stepMeters).toFixed(4)), Number((z0 + stepMeters).toFixed(4))];
    return [Number(x0.toFixed(4)), Number((z0 + (1.0 - ratio(v3, v0)) * stepMeters).toFixed(4))];
  };

  const segments = [];
  for (let iz = 0; iz < rows; iz++) {
    for (let ix = 0; ix < cols; ix++) {
      const v0 = values[iz * vx + ix], v1 = values[iz * vx + ix + 1];
      const v2 = values[(iz + 1) * vx + ix + 1], v3 = values[(iz + 1) * vx + ix];
      const mask = (v0 < iso ? 1 : 0) | (v1 < iso ? 2 : 0) | (v2 < iso ? 4 : 0) | (v3 < iso ? 8 : 0);
      for (const [eA, eB] of MS_EDGE_TABLE[mask]) {
        segments.push([interpEdge(eA, ix, iz, v0, v1, v2, v3), interpEdge(eB, ix, iz, v0, v1, v2, v3)]);
      }
    }
  }
  const keyOf = (pt) => `${Math.round(pt[0] * 1000)},${Math.round(pt[1] * 1000)}`;
  const adj = new Map();
  segments.forEach((seg, idx) => {
    const ka = keyOf(seg[0]), kb = keyOf(seg[1]);
    if (!adj.has(ka)) adj.set(ka, []);
    if (!adj.has(kb)) adj.set(kb, []);
    adj.get(ka).push({ idx, pt: seg[1], nextKey: kb });
    adj.get(kb).push({ idx, pt: seg[0], nextKey: ka });
  });
  const used = new Uint8Array(segments.length);
  const polylines = [];
  for (let i = 0; i < segments.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const chain = [segments[i][0], segments[i][1]];
    let curKey = keyOf(chain[1]);
    for (let g = 0; g < segments.length; g++) {
      const next = (adj.get(curKey) || []).find((e) => !used[e.idx]);
      if (!next) break;
      used[next.idx] = 1;
      chain.push(next.pt);
      curKey = next.nextKey;
    }
    polylines.push(chain);
  }
  return { segments, polylines, segmentCount: segments.length, contourCount: polylines.length };
}

const CUBE_CORNERS = Object.freeze([
  [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1],
]);
const CUBE_EDGES = Object.freeze([
  [0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7],
]);

/**
 * 3D 稀疏 SDF Dual Surface Nets 网格提取器（无裂纹流形等值面，专攻联通地下洞穴与有机崖壁）。
 * 直接输出可上传 GPU BufferGeometry 的 Float32Array positions/normals 与 Uint32Array indices。
 * @param {(x: number, y: number, z: number) => number} sdfFn - 3D 有向距离函数（负=内部实体，正=空气）。
 * @param {{ min: [number, number, number], max: [number, number, number], voxelSize: number, isoLevel?: number }} volume - 体素包围范围。
 * @returns {{ positions: Float32Array, normals: Float32Array, indices: Uint32Array, vertexCount: number, triangleCount: number, activeCellCount: number, bounds: { min: number[], max: number[], size: number[] } }}
 */
export function extractSparseSdfSurfaceMesh(sdfFn, volume) {
  const step = Number(volume.voxelSize || 0.5), iso = Number(volume.isoLevel ?? 0.0);
  const [minX, minY, minZ] = volume.min, [maxX, maxY, maxZ] = volume.max;
  const nx = Math.max(2, Math.ceil((maxX - minX) / step));
  const ny = Math.max(2, Math.ceil((maxY - minY) / step));
  const nz = Math.max(2, Math.ceil((maxZ - minZ) / step));
  const gx = nx + 1, gy = ny + 1, gz = nz + 1;
  const field = new Float32Array(gx * gy * gz);
  const fIdx = (ix, iy, iz) => (iz * gy + iy) * gx + ix;

  for (let iz = 0; iz < gz; iz++) {
    for (let iy = 0; iy < gy; iy++) {
      for (let ix = 0; ix < gx; ix++) {
        field[fIdx(ix, iy, iz)] = sdfFn(minX + ix * step, minY + iy * step, minZ + iz * step) - iso;
      }
    }
  }

  const cellVertexMap = new Map();
  const posList = [], normList = [];
  const cellKey = (ix, iy, iz) => (iz * ny + iy) * nx + ix;
  const eps = step * 0.5;
  const cVals = new Float32Array(8);

  for (let iz = 0; iz < nz; iz++) {
    for (let iy = 0; iy < ny; iy++) {
      for (let ix = 0; ix < nx; ix++) {
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          const [ox, oy, oz] = CUBE_CORNERS[c];
          const val = field[fIdx(ix + ox, iy + oy, iz + oz)];
          cVals[c] = val;
          if (val < 0.0) mask |= (1 << c);
        }
        if (mask === 0 || mask === 255) continue;
        let sx = 0, sy = 0, sz = 0, hits = 0;
        for (let e = 0; e < 12; e++) {
          const [a, b] = CUBE_EDGES[e];
          const va = cVals[a], vb = cVals[b];
          if ((va < 0.0) === (vb < 0.0)) continue;
          const t = Math.abs(vb - va) > 1e-7 ? clampScalar(-va / (vb - va), 0.0, 1.0) : 0.5;
          sx += CUBE_CORNERS[a][0] + (CUBE_CORNERS[b][0] - CUBE_CORNERS[a][0]) * t;
          sy += CUBE_CORNERS[a][1] + (CUBE_CORNERS[b][1] - CUBE_CORNERS[a][1]) * t;
          sz += CUBE_CORNERS[a][2] + (CUBE_CORNERS[b][2] - CUBE_CORNERS[a][2]) * t;
          hits++;
        }
        const vx = minX + (ix + sx / hits) * step, vy = minY + (iy + sy / hits) * step, vz = minZ + (iz + sz / hits) * step;
        const dx = sdfFn(vx + eps, vy, vz) - sdfFn(vx - eps, vy, vz);
        const dy = sdfFn(vx, vy + eps, vz) - sdfFn(vx, vy - eps, vz);
        const dz = sdfFn(vx, vy, vz + eps) - sdfFn(vx, vy, vz - eps);
        const len = Math.hypot(dx, dy, dz);
        cellVertexMap.set(cellKey(ix, iy, iz), posList.length / 3);
        posList.push(vx, vy, vz);
        normList.push(len > 1e-7 ? dx / len : 0, len > 1e-7 ? dy / len : 1, len > 1e-7 ? dz / len : 0);
      }
    }
  }

  const idxList = [];
  const emitQuad = (v0, v1, v2, v3, flip) => {
    if (v0 === undefined || v1 === undefined || v2 === undefined || v3 === undefined) return;
    if (flip) idxList.push(v0, v2, v1, v0, v3, v2);
    else idxList.push(v0, v1, v2, v0, v2, v3);
  };
  for (let iz = 1; iz < nz; iz++) {
    for (let iy = 1; iy < ny; iy++) {
      for (let ix = 0; ix < nx; ix++) {
        const a = field[fIdx(ix, iy, iz)] < 0.0, b = field[fIdx(ix + 1, iy, iz)] < 0.0;
        if (a !== b) emitQuad(cellVertexMap.get(cellKey(ix, iy - 1, iz - 1)), cellVertexMap.get(cellKey(ix, iy, iz - 1)), cellVertexMap.get(cellKey(ix, iy, iz)), cellVertexMap.get(cellKey(ix, iy - 1, iz)), !a);
      }
    }
  }
  for (let iz = 1; iz < nz; iz++) {
    for (let iy = 0; iy < ny; iy++) {
      for (let ix = 1; ix < nx; ix++) {
        const a = field[fIdx(ix, iy, iz)] < 0.0, b = field[fIdx(ix, iy + 1, iz)] < 0.0;
        if (a !== b) emitQuad(cellVertexMap.get(cellKey(ix - 1, iy, iz - 1)), cellVertexMap.get(cellKey(ix - 1, iy, iz)), cellVertexMap.get(cellKey(ix, iy, iz)), cellVertexMap.get(cellKey(ix, iy, iz - 1)), !a);
      }
    }
  }
  for (let iz = 0; iz < nz; iz++) {
    for (let iy = 1; iy < ny; iy++) {
      for (let ix = 1; ix < nx; ix++) {
        const a = field[fIdx(ix, iy, iz)] < 0.0, b = field[fIdx(ix, iy, iz + 1)] < 0.0;
        if (a !== b) emitQuad(cellVertexMap.get(cellKey(ix - 1, iy - 1, iz)), cellVertexMap.get(cellKey(ix, iy - 1, iz)), cellVertexMap.get(cellKey(ix, iy, iz)), cellVertexMap.get(cellKey(ix - 1, iy, iz)), !a);
      }
    }
  }

  const bMin = [Infinity, Infinity, Infinity], bMax = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < posList.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (posList[i + k] < bMin[k]) bMin[k] = posList[i + k];
      if (posList[i + k] > bMax[k]) bMax[k] = posList[i + k];
    }
  }
  const hasV = posList.length > 0;
  const outMin = hasV ? bMin.map((v) => Number(v.toFixed(4))) : [0, 0, 0];
  const outMax = hasV ? bMax.map((v) => Number(v.toFixed(4))) : [0, 0, 0];
  return {
    positions: new Float32Array(posList), normals: new Float32Array(normList), indices: new Uint32Array(idxList),
    vertexCount: posList.length / 3, triangleCount: idxList.length / 3, activeCellCount: cellVertexMap.size,
    bounds: { min: outMin, max: outMax, size: [0, 1, 2].map((k) => Number((outMax[k] - outMin[k]).toFixed(4))) },
  };
}
