// VirtualMeshQemSimplifier.js — 边界锁定 + 拓扑 Link Condition 护栏 QEM 简化器（FTCommonTools v0.2.0.0 · <=250L）。
export function mergeBoundingSpheres(a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
  const dist = Math.hypot(dx, dy, dz);
  if (dist + b[3] <= a[3]) return [a[0], a[1], a[2], a[3]];
  if (dist + a[3] <= b[3]) return [b[0], b[1], b[2], b[3]];
  const newR = 0.5 * (a[3] + b[3] + dist) + 1e-4;
  const t = dist > 1e-7 ? (newR - a[3]) / dist : 0;
  return [a[0] + dx * t, a[1] + dy * t, a[2] + dz * t, newR];
}

export function computeMeshBounds(positions) {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    if (positions[i] < mn[0]) mn[0] = positions[i]; if (positions[i] > mx[0]) mx[0] = positions[i];
    if (positions[i + 1] < mn[1]) mn[1] = positions[i + 1]; if (positions[i + 1] > mx[1]) mx[1] = positions[i + 1];
    if (positions[i + 2] < mn[2]) mn[2] = positions[i + 2]; if (positions[i + 2] > mx[2]) mx[2] = positions[i + 2];
  }
  const cx = (mn[0] + mx[0]) * 0.5, cy = (mn[1] + mx[1]) * 0.5, cz = (mn[2] + mx[2]) * 0.5;
  let r2 = 0;
  for (let i = 0; i < positions.length; i += 3) { const d2 = (positions[i] - cx) ** 2 + (positions[i + 1] - cy) ** 2 + (positions[i + 2] - cz) ** 2; if (d2 > r2) r2 = d2; }
  return { aabbMin: mn, aabbMax: mx, sphere: [cx, cy, cz, Math.max(1e-4, Math.sqrt(r2))] };
}
export function recomputeVertexNormals(positions, indices) {
  const n = new Float32Array(positions.length);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3, b = indices[t + 1] * 3, c = indices[t + 2] * 3;
    const e1x = positions[b] - positions[a], e1y = positions[b + 1] - positions[a + 1], e1z = positions[b + 2] - positions[a + 2];
    const e2x = positions[c] - positions[a], e2y = positions[c + 1] - positions[a + 1], e2z = positions[c + 2] - positions[a + 2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    n[a] += nx; n[a + 1] += ny; n[a + 2] += nz; n[b] += nx; n[b + 1] += ny; n[b + 2] += nz; n[c] += nx; n[c + 1] += ny; n[c + 2] += nz;
  }
  for (let i = 0; i < n.length; i += 3) { const l = Math.hypot(n[i], n[i + 1], n[i + 2]); if (l > 1e-8) { n[i] /= l; n[i + 1] /= l; n[i + 2] /= l; } else { n[i] = 0; n[i + 1] = 1; n[i + 2] = 0; } }
  return n;
}
class MinHeap {
  constructor() { this.a = []; }
  push(it) { const a = this.a; let i = a.length; a.push(it); while (i > 0) { const p = (i - 1) >> 1; if (a[p].cost <= a[i].cost) break; const t = a[p]; a[p] = a[i]; a[i] = t; i = p; } }
  pop() {
    const a = this.a; if (!a.length) return null;
    const top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last; let i = 0; const n = a.length;
      while (true) {
        let s = i, l = i * 2 + 1, r = l + 1;
        if (l < n && a[l].cost < a[s].cost) s = l; if (r < n && a[r].cost < a[s].cost) s = r;
        if (s === i) break; const t = a[i]; a[i] = a[s]; a[s] = t; i = s;
      }
    }
    return top;
  }
}
function evalQuadric(q, off, x, y, z) {
  const v = q[off] * x * x + 2 * q[off + 1] * x * y + 2 * q[off + 2] * x * z + 2 * q[off + 3] * x + q[off + 4] * y * y + 2 * q[off + 5] * y * z + 2 * q[off + 6] * y + q[off + 7] * z * z + 2 * q[off + 8] * z + q[off + 9];
  return v > 0 ? v : 0;
}
function solveEdgeCollapse(q, px1, py1, pz1, px2, py2, pz2, lockU, lockV) {
  if (lockU) return { x: px1, y: py1, z: pz1, cost: evalQuadric(q, 0, px1, py1, pz1) };
  if (lockV) return { x: px2, y: py2, z: pz2, cost: evalQuadric(q, 0, px2, py2, pz2) };
  const mx = 0.5 * (px1 + px2), my = 0.5 * (py1 + py2), mz = 0.5 * (pz1 + pz2);
  let bx = mx, by = my, bz = mz, be = evalQuadric(q, 0, mx, my, mz);
  const e1 = evalQuadric(q, 0, px1, py1, pz1); if (e1 < be) { bx = px1; by = py1; bz = pz1; be = e1; }
  const e2 = evalQuadric(q, 0, px2, py2, pz2); if (e2 < be) { bx = px2; by = py2; bz = pz2; be = e2; }
  const det = q[0] * (q[4] * q[7] - q[5] * q[5]) - q[1] * (q[1] * q[7] - q[5] * q[2]) + q[2] * (q[1] * q[5] - q[4] * q[2]);
  if (Math.abs(det) > 1e-10) {
    const inv = 1 / det, r0 = -q[3], r1 = -q[6], r2 = -q[8];
    const c00 = q[4] * q[7] - q[5] * q[5], c01 = q[2] * q[5] - q[1] * q[7], c02 = q[1] * q[5] - q[2] * q[4];
    const c11 = q[0] * q[7] - q[2] * q[2], c12 = q[2] * q[1] - q[0] * q[5], c22 = q[0] * q[4] - q[1] * q[1];
    const ox = (c00 * r0 + c01 * r1 + c02 * r2) * inv, oy = (c01 * r0 + c11 * r1 + c12 * r2) * inv, oz = (c02 * r0 + c12 * r1 + c22 * r2) * inv;
    if ((ox - mx) ** 2 + (oy - my) ** 2 + (oz - mz) ** 2 <= ((px1 - px2) ** 2 + (py1 - py2) ** 2 + (pz1 - pz2) ** 2) * 4) {
      const eo = evalQuadric(q, 0, ox, oy, oz); if (eo < be) { bx = ox; by = oy; bz = oz; be = eo; }
    }
  }
  return { x: bx, y: by, z: bz, cost: be };
}

/** 强制边界锁定 Garland-Heckbert QEM 简化器（开放边与外部组边界无条件永久锁死，绝不提供解锁开关防破面）。 */
export function simplifyGroupBoundaryLocked(inPos, inIdx, targetTris, inUvs = null, externalLocks = null) {
  const vCount = inPos.length / 3, tCount = inIdx.length / 3;
  const hasUv = Boolean(inUvs && inUvs.length >= vCount * 2);
  if (tCount <= targetTris || vCount < 4) {
    return { positions: new Float32Array(inPos), normals: recomputeVertexNormals(inPos, inIdx), uvs: hasUv ? new Float32Array(inUvs) : null, indices: new Uint32Array(inIdx), geometricError: 0 };
  }
  const pos = new Float64Array(inPos), tris = new Int32Array(inIdx), triAlive = new Uint8Array(tCount).fill(1);
  const uv = hasUv ? new Float64Array(inUvs) : null;
  const edgeCnt = new Map();
  for (let t = 0; t < tCount; t += 1) {
    const o = t * 3;
    for (let k = 0; k < 3; k += 1) {
      const a = tris[o + k], b = tris[o + ((k + 1) % 3)];
      const key = a < b ? a * 65536 + b : b * 65536 + a;
      edgeCnt.set(key, (edgeCnt.get(key) || 0) + 1);
    }
  }
  // 强制铁律：所有开放边界边(edgeCnt===1)与外部组共享顶点无条件锁死，绝不允许任何塌陷撕裂边缘！
  const locked = new Uint8Array(vCount);
  for (const [key, cnt] of edgeCnt.entries()) if (cnt === 1) { locked[Math.floor(key / 65536)] = 1; locked[key % 65536] = 1; }
  if (externalLocks) for (let i = 0; i < vCount; i += 1) if (externalLocks[i]) locked[i] = 1;
  const quadrics = new Float64Array(vCount * 10);
  const vertTris = Array.from({ length: vCount }, () => []);
  const faceNormals = new Float32Array(tCount * 3);
  for (let t = 0; t < tCount; t += 1) {
    const i0 = tris[t * 3], i1 = tris[t * 3 + 1], i2 = tris[t * 3 + 2];
    const p0x = pos[i0 * 3], p0y = pos[i0 * 3 + 1], p0z = pos[i0 * 3 + 2];
    const e1x = pos[i1 * 3] - p0x, e1y = pos[i1 * 3 + 1] - p0y, e1z = pos[i1 * 3 + 2] - p0z;
    const e2x = pos[i2 * 3] - p0x, e2y = pos[i2 * 3 + 1] - p0y, e2z = pos[i2 * 3 + 2] - p0z;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const l = Math.hypot(nx, ny, nz);
    if (l > 1e-12) {
      const a = nx / l, b = ny / l, c = nz / l, d = -(a * p0x + b * p0y + c * p0z);
      faceNormals[t * 3] = a; faceNormals[t * 3 + 1] = b; faceNormals[t * 3 + 2] = c;
      for (const vi of [i0, i1, i2]) {
        const qo = vi * 10;
        quadrics[qo] += a * a; quadrics[qo + 1] += a * b; quadrics[qo + 2] += a * c; quadrics[qo + 3] += a * d;
        quadrics[qo + 4] += b * b; quadrics[qo + 5] += b * c; quadrics[qo + 6] += b * d;
        quadrics[qo + 7] += c * c; quadrics[qo + 8] += c * d; quadrics[qo + 9] += d * d;
      }
    }
    vertTris[i0].push(t); vertTris[i1].push(t); vertTris[i2].push(t);
  }
  const isCrease = new Uint8Array(vCount);
  for (const [key, cnt] of edgeCnt.entries()) if (cnt === 1) { isCrease[Math.floor(key / 65536)] = 1; isCrease[key % 65536] = 1; }
  for (let vi = 0; vi < vCount; vi += 1) {
    if (isCrease[vi] || vertTris[vi].length < 2) continue;
    const vt = vertTris[vi], f0 = vt[0] * 3, n0x = faceNormals[f0], n0y = faceNormals[f0 + 1], n0z = faceNormals[f0 + 2];
    for (let k = 1; k < vt.length; k += 1) { const fk = vt[k] * 3; if (n0x * faceNormals[fk] + n0y * faceNormals[fk + 1] + n0z * faceNormals[fk + 2] < 0.5) { isCrease[vi] = 1; break; } }
  }
  const initQuadrics = new Float64Array(quadrics), initTriCnt = vertTris.map((vt) => Math.max(1, vt.length));
  const parent = new Int32Array(vCount), stamps = new Uint32Array(vCount);
  for (let i = 0; i < vCount; i += 1) parent[i] = i;
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };

  const qTmp = new Float64Array(10), heap = new MinHeap();
  const pushEdge = (u, v) => {
    if (locked[u] && locked[v]) return;
    const ou = u * 10, ov = v * 10;
    for (let k = 0; k < 10; k += 1) qTmp[k] = quadrics[ou + k] + quadrics[ov + k];
    const r = solveEdgeCollapse(qTmp, pos[u * 3], pos[u * 3 + 1], pos[u * 3 + 2], pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2], locked[u], locked[v]);
    heap.push({ cost: r.cost, u, v, x: r.x, y: r.y, z: r.z, su: stamps[u], sv: stamps[v] });
  };
  for (const key of edgeCnt.keys()) pushEdge(Math.floor(key / 65536), key % 65536);

  const wouldFlipOrFold = (u, v, nx, ny, nz, nu, nv) => {
    const nbU = new Set(), common = new Set(); let sharedTris = 0;
    for (let k = 0; k < vertTris[u].length; k += 1) {
      const ti = vertTris[u][k]; if (!triAlive[ti]) continue;
      const o = ti * 3, a = find(tris[o]), b = find(tris[o + 1]), d = find(tris[o + 2]);
      if (a === v || b === v || d === v) sharedTris += 1;
      if (a !== u && a !== v) nbU.add(a); if (b !== u && b !== v) nbU.add(b); if (d !== u && d !== v) nbU.add(d);
    }
    for (let k = 0; k < vertTris[v].length; k += 1) {
      const ti = vertTris[v][k]; if (!triAlive[ti]) continue;
      const o = ti * 3, a = find(tris[o]), b = find(tris[o + 1]), d = find(tris[o + 2]);
      if (a !== u && a !== v && nbU.has(a)) common.add(a); if (b !== u && b !== v && nbU.has(b)) common.add(b); if (d !== u && d !== v && nbU.has(d)) common.add(d);
    }
    if (sharedTris === 0 || common.size !== sharedTris) return true;
    for (const list of [vertTris[u], vertTris[v]]) for (let k = 0; k < list.length; k += 1) {
      const ti = list[k]; if (!triAlive[ti]) continue;
      const o = ti * 3, a = find(tris[o]), b = find(tris[o + 1]), d = find(tris[o + 2]);
      if ((a === u || b === u || d === u) && (a === v || b === v || d === v)) continue;
      const ax = a === u || a === v ? nx : pos[a * 3], ay = a === u || a === v ? ny : pos[a * 3 + 1], az = a === u || a === v ? nz : pos[a * 3 + 2];
      const bx = b === u || b === v ? nx : pos[b * 3], by = b === u || b === v ? ny : pos[b * 3 + 1], bz = b === u || b === v ? nz : pos[b * 3 + 2];
      const dx = d === u || d === v ? nx : pos[d * 3], dy = d === u || d === v ? ny : pos[d * 3 + 1], dz = d === u || d === v ? nz : pos[d * 3 + 2];
      const e1x = bx - ax, e1y = by - ay, e1z = bz - az, e2x = dx - ax, e2y = dy - ay, e2z = dz - az;
      const cnx = e1y * e2z - e1z * e2y, cny = e1z * e2x - e1x * e2z, cnz = e1x * e2y - e1y * e2x, nl = Math.hypot(cnx, cny, cnz);
      if (nl < 1e-6 || (cnx * faceNormals[o] + cny * faceNormals[o + 1] + cnz * faceNormals[o + 2]) / nl < 0.45) return true;
      if (uv) {
        const ua = a === u || a === v ? nu : uv[a * 2], va = a === u || a === v ? nv : uv[a * 2 + 1];
        const ub = b === u || b === v ? nu : uv[b * 2], vb = b === u || b === v ? nv : uv[b * 2 + 1];
        const ud = d === u || d === v ? nu : uv[d * 2], vd = d === u || d === v ? nv : uv[d * 2 + 1];
        const oldA = (uv[b * 2] - uv[a * 2]) * (uv[d * 2 + 1] - uv[a * 2 + 1]) - (uv[d * 2] - uv[a * 2]) * (uv[b * 2 + 1] - uv[a * 2 + 1]);
        const newA = (ub - ua) * (vd - va) - (ud - ua) * (vb - va);
        if (Math.abs(oldA) > 1e-6 && oldA * newA <= 0) return true;
      }
    }
    return false;
  };
  let aliveTris = tCount, maxErrSq = 0;
  while (aliveTris > targetTris) {
    const c = heap.pop(); if (!c) break;
    const u = find(c.u), v = find(c.v);
    if (u === v || stamps[u] !== c.su || stamps[v] !== c.sv || (locked[u] && locked[v])) continue;
    const oldUx = pos[u * 3], oldUy = pos[u * 3 + 1], oldUz = pos[u * 3 + 2];
    const oldVx = pos[v * 3], oldVy = pos[v * 3 + 1], oldVz = pos[v * 3 + 2];
    const nx = locked[u] ? oldUx : (locked[v] ? oldVx : c.x);
    const ny = locked[u] ? oldUy : (locked[v] ? oldVy : c.y);
    const nz = locked[u] ? oldUz : (locked[v] ? oldVz : c.z);
    let nu = 0, nv = 0;
    if (uv) {
      if (locked[v] && !locked[u]) { nu = uv[v * 2]; nv = uv[v * 2 + 1]; }
      else if (locked[u]) { nu = uv[u * 2]; nv = uv[u * 2 + 1]; }
      else {
        const ex = oldVx - oldUx, ey = oldVy - oldUy, ez = oldVz - oldUz, el2 = ex * ex + ey * ey + ez * ez;
        const t = el2 > 1e-12 ? Math.max(0, Math.min(1, ((nx - oldUx) * ex + (ny - oldUy) * ey + (nz - oldUz) * ez) / el2)) : 0.5;
        nu = uv[u * 2] + (uv[v * 2] - uv[u * 2]) * t; nv = uv[u * 2 + 1] + (uv[v * 2 + 1] - uv[u * 2 + 1]) * t;
      }
    }
    if (wouldFlipOrFold(u, v, nx, ny, nz, nu, nv)) continue;
    pos[u * 3] = nx; pos[u * 3 + 1] = ny; pos[u * 3 + 2] = nz;
    if (uv) { uv[u * 2] = nu; uv[u * 2 + 1] = nv; }
    locked[u] = locked[u] || locked[v];
    for (let k = 0; k < 10; k += 1) quadrics[u * 10 + k] += quadrics[v * 10 + k];
    parent[v] = u; stamps[u] += 1; stamps[v] += 1;
    if (c.cost > maxErrSq) maxErrSq = c.cost;

    for (const ti of vertTris[v]) {
      if (!triAlive[ti]) continue;
      const o = ti * 3, a = find(tris[o]), b = find(tris[o + 1]), d = find(tris[o + 2]);
      tris[o] = a; tris[o + 1] = b; tris[o + 2] = d;
      if (a === b || b === d || d === a) { triAlive[ti] = 0; aliveTris -= 1; } else vertTris[u].push(ti);
    }
    vertTris[v].length = 0;
    const nbs = new Set(), keep = [];
    for (const ti of vertTris[u]) {
      if (!triAlive[ti]) continue;
      const o = ti * 3, a = find(tris[o]), b = find(tris[o + 1]), d = find(tris[o + 2]);
      tris[o] = a; tris[o + 1] = b; tris[o + 2] = d;
      if (a === b || b === d || d === a) { triAlive[ti] = 0; aliveTris -= 1; } else { keep.push(ti); if (a !== u) nbs.add(a); if (b !== u) nbs.add(b); if (d !== u) nbs.add(d); }
    }
    vertTris[u] = keep; for (const nv of nbs) pushEdge(u, nv);
  }
  let maxWorldErr = 0;
  for (let vi = 0; vi < vCount; vi += 1) {
    const sv = find(vi); if (sv === vi) continue;
    const sx = pos[sv * 3], sy = pos[sv * 3 + 1], sz = pos[sv * 3 + 2];
    let vErr = Math.sqrt(evalQuadric(initQuadrics, vi * 10, sx, sy, sz) / initTriCnt[vi]);
    if (isCrease[vi]) vErr = Math.max(vErr, Math.hypot(sx - inPos[vi * 3], sy - inPos[vi * 3 + 1], sz - inPos[vi * 3 + 2]) * 0.15);
    if (vErr > maxWorldErr) maxWorldErr = vErr;
  }
  if (maxWorldErr <= 1e-6) maxWorldErr = Math.sqrt(maxErrSq / 6);

  const remap = new Map(), seenTri = new Set(), outPos = [], outUv = uv ? [] : null, outIdx = [];
      for (let t = 0; t < tCount; t += 1) {
    if (!triAlive[t]) continue;
    const a = find(tris[t * 3]), b = find(tris[t * 3 + 1]), d = find(tris[t * 3 + 2]);
    if (a === b || b === d || d === a) continue;
    const tKey = a < b ? (b < d ? `${a}_${b}_${d}` : (a < d ? `${a}_${d}_${b}` : `${d}_${a}_${b}`)) : (a < d ? `${b}_${a}_${d}` : (b < d ? `${b}_${d}_${a}` : `${d}_${b}_${a}`));
    if (seenTri.has(tKey)) continue;
    const e1x = pos[b * 3] - pos[a * 3], e1y = pos[b * 3 + 1] - pos[a * 3 + 1], e1z = pos[b * 3 + 2] - pos[a * 3 + 2];
    const e2x = pos[d * 3] - pos[a * 3], e2y = pos[d * 3 + 1] - pos[a * 3 + 1], e2z = pos[d * 3 + 2] - pos[a * 3 + 2];
    if (Math.hypot(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x) < 1e-6) continue;
    seenTri.add(tKey);
    for (const vi of [a, b, d]) { let ni = remap.get(vi); if (ni === undefined) { ni = outPos.length / 3; remap.set(vi, ni); outPos.push(pos[vi * 3], pos[vi * 3 + 1], pos[vi * 3 + 2]); if (outUv) outUv.push(uv[vi * 2], uv[vi * 2 + 1]); } outIdx.push(ni); }
  }
  const fPos = new Float32Array(outPos), uIdx = new Uint32Array(outIdx);
  return { positions: fPos, normals: recomputeVertexNormals(fPos, uIdx), uvs: outUv ? new Float32Array(outUv) : null, indices: uIdx, geometricError: maxWorldErr };
}
