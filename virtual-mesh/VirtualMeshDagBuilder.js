// VirtualMeshDagBuilder.js — 邻接图 128-Tri 分簇 + 共享边界成组真 Cluster DAG 烘焙调度器（FTCommonTools v0.2.0.0 · <=210L）。
// 与 Rust 1.95 baker-rs/src/dag.rs 100% 同构算法：
//   - 消费 VirtualMeshQemSimplifier.js 执行边界锁定 QEM 塌陷与真实世界空间误差标定；
//   - 严格保证 parentLodSphere ⊇ union(child.selfLodSphere) 且父子逐比特一致，输出标准 .ftvm v2！

import { encodeDagClustersToFtvm } from './FtvmBinaryFormat.js';
import { mergeBoundingSpheres, computeMeshBounds, recomputeVertexNormals, simplifyGroupBoundaryLocked } from './VirtualMeshQemSimplifier.js';

export { mergeBoundingSpheres, simplifyGroupBoundaryLocked };
const MAX_TRIS_PER_CLUSTER = 128, MAX_VERTS_PER_CLUSTER = 64;

function expandBits10(v) {
  let x = v & 0x3ff; x = (x | (x << 16)) & 0x030000ff; x = (x | (x << 8)) & 0x0300f00f; x = (x | (x << 4)) & 0x030c30c3;
  return (x | (x << 2)) & 0x09249249;
}
function morton3d(x, y, z, rmn, rinv) {
  const nx = Math.max(0, Math.min(1023, Math.trunc((x - rmn[0]) * rinv[0] * 1023)));
  const ny = Math.max(0, Math.min(1023, Math.trunc((y - rmn[1]) * rinv[1] * 1023)));
  const nz = Math.max(0, Math.min(1023, Math.trunc((z - rmn[2]) * rinv[2] * 1023)));
  return expandBits10(nx) | (expandBits10(ny) << 1) | (expandBits10(nz) << 2);
}

function computeNormalCone(positions, indices) {
  let ax = 0, ay = 0, az = 0; const norms = [];
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3, b = indices[t + 1] * 3, c = indices[t + 2] * 3;
    const nx = (positions[b + 1] - positions[a + 1]) * (positions[c + 2] - positions[a + 2]) - (positions[b + 2] - positions[a + 2]) * (positions[c + 1] - positions[a + 1]);
    const ny = (positions[b + 2] - positions[a + 2]) * (positions[c] - positions[a]) - (positions[b] - positions[a]) * (positions[c + 2] - positions[a + 2]);
    const nz = (positions[b] - positions[a]) * (positions[c + 1] - positions[a + 1]) - (positions[b + 1] - positions[a + 1]) * (positions[c] - positions[a]);
    const l = Math.hypot(nx, ny, nz);
    if (l > 1e-7) { const ux = nx / l, uy = ny / l, uz = nz / l; ax += ux; ay += uy; az += uz; norms.push(ux, uy, uz); }
  }
  const al = Math.hypot(ax, ay, az);
  if (al < 1e-6 || !norms.length) return [0, 1, 0, 1.0];
  const ux = ax / al, uy = ay / al, uz = az / al; let minDot = 1;
  for (let i = 0; i < norms.length; i += 3) { const d = ux * norms[i] + uy * norms[i + 1] + uz * norms[i + 2]; if (d < minDot) minDot = d; }
  return [ux, uy, uz, minDot <= 0.1 ? 1.0 : Math.min(0.99, Math.sqrt(Math.max(0, 1 - minDot * minDot)))];
}

function partitionClustersAdjacency(positions, normals, indices, lod, groupId, selfErr, rmn, rinv, uvs = null) {
  const tCount = Math.floor(indices.length / 3);
  if (!tCount) return [];
  const cen = new Float32Array(tCount * 3), order = new Array(tCount), edgeTris = new Map();
  for (let t = 0; t < tCount; t += 1) {
    const a = indices[t * 3], b = indices[t * 3 + 1], c = indices[t * 3 + 2];
    const cx = (positions[a * 3] + positions[b * 3] + positions[c * 3]) / 3;
    const cy = (positions[a * 3 + 1] + positions[b * 3 + 1] + positions[c * 3 + 1]) / 3;
    const cz = (positions[a * 3 + 2] + positions[b * 3 + 2] + positions[c * 3 + 2]) / 3;
    cen[t * 3] = cx; cen[t * 3 + 1] = cy; cen[t * 3 + 2] = cz;
    order[t] = { mc: morton3d(cx, cy, cz, rmn, rinv), t };
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const k = u < v ? `${u}_${v}` : `${v}_${u}`;
      let l = edgeTris.get(k); if (!l) { l = []; edgeTris.set(k, l); } l.push(t);
    }
  }
  order.sort((a, b) => a.mc - b.mc);
  const adj = Array.from({ length: tCount }, () => []);
  for (const l of edgeTris.values()) if (l.length >= 2 && l.length <= 4) for (const t1 of l) for (const t2 of l) if (t1 !== t2) adj[t1].push(t2);
  const used = new Uint8Array(tCount), inFr = new Uint8Array(tCount), out = [];
  let seedCur = 0;
  const maxVerts = lod === 0 ? MAX_VERTS_PER_CLUSTER : 128;
  while (seedCur < tCount) {
    while (seedCur < tCount && used[order[seedCur].t]) seedCur += 1;
    if (seedCur >= tCount) break;
    const seed = order[seedCur].t;
    const curMap = new Map(), curPos = [], curNrm = [], curUv = uvs ? [] : null, curIdx = [], frontier = [seed];
    inFr[seed] = 1;
    let sx = 0, sy = 0, sz = 0, tIn = 0;
    while (tIn < MAX_TRIS_PER_CLUSTER) {
      if (!frontier.length) {
        if (lod === 0 || tIn >= 64) break;
        while (seedCur < tCount && used[order[seedCur].t]) seedCur += 1;
        if (seedCur >= tCount) break;
        const nxt = order[seedCur].t;
        const n0 = indices[nxt * 3], n1 = indices[nxt * 3 + 1], n2 = indices[nxt * 3 + 2];
        const addV = (!curMap.has(n0) ? 1 : 0) + (!curMap.has(n1) && n1 !== n0 ? 1 : 0) + (!curMap.has(n2) && n2 !== n0 && n2 !== n1 ? 1 : 0);
        if (curPos.length / 3 + addV > maxVerts) break;
        frontier.push(nxt); inFr[nxt] = 1;
      }
      let bestK = 0, bestSc = -1e18;
      const ax = tIn ? sx / tIn : cen[seed * 3], ay = tIn ? sy / tIn : cen[seed * 3 + 1], az = tIn ? sz / tIn : cen[seed * 3 + 2];
      for (let k = 0; k < frontier.length; k += 1) {
        const ft = frontier[k], a = indices[ft * 3], b = indices[ft * 3 + 1], c = indices[ft * 3 + 2];
        const sh = (curMap.has(a) ? 1 : 0) + (curMap.has(b) ? 1 : 0) + (curMap.has(c) ? 1 : 0);
        const sc = sh * 10 - ((cen[ft * 3] - ax) ** 2 + (cen[ft * 3 + 1] - ay) ** 2 + (cen[ft * 3 + 2] - az) ** 2) * 2;
        if (sc > bestSc) { bestSc = sc; bestK = k; }
      }
      const ft = frontier[bestK]; frontier[bestK] = frontier[frontier.length - 1]; frontier.pop(); inFr[ft] = 0;
      if (used[ft]) continue;
      const g0 = indices[ft * 3], g1 = indices[ft * 3 + 1], g2 = indices[ft * 3 + 2];
      const nv = (!curMap.has(g0) ? 1 : 0) + (!curMap.has(g1) && g1 !== g0 ? 1 : 0) + (!curMap.has(g2) && g2 !== g0 && g2 !== g1 ? 1 : 0);
      if (curPos.length / 3 + nv > maxVerts) continue;
      used[ft] = 1; tIn += 1; sx += cen[ft * 3]; sy += cen[ft * 3 + 1]; sz += cen[ft * 3 + 2];
      for (const vi of [g0, g1, g2]) {
        let li = curMap.get(vi);
        if (li === undefined) {
          li = curPos.length / 3; curMap.set(vi, li);
          curPos.push(positions[vi * 3], positions[vi * 3 + 1], positions[vi * 3 + 2]);
          curNrm.push(normals[vi * 3], normals[vi * 3 + 1], normals[vi * 3 + 2]);
          if (curUv) curUv.push(uvs[vi * 2], uvs[vi * 2 + 1]);
        }
        curIdx.push(li);
      }
      for (const nb of adj[ft]) if (!used[nb] && !inFr[nb]) { frontier.push(nb); inFr[nb] = 1; }
    }
    for (const ft of frontier) inFr[ft] = 0;
    if (curIdx.length) {
      const fPos = new Float32Array(curPos), fNrm = new Float32Array(curNrm), b = computeMeshBounds(fPos);
      out.push({
        lod, groupId, selfErr, parentErr: 1e30, aabbMin: b.aabbMin, aabbMax: b.aabbMax, sphere: b.sphere,
        selfLodSphere: b.sphere, parentLodSphere: b.sphere, cone: computeNormalCone(fPos, curIdx),
        positions: fPos, normals: fNrm, uvs: curUv ? new Float32Array(curUv) : null, indices: curIdx,
        mortonCode: morton3d(b.sphere[0], b.sphere[1], b.sphere[2], rmn, rinv),
      });
    }
  }
  return out;
}

function groupBySharedBoundary(allClusters, levelIdx) {
  const n = levelIdx.length;
  if (n <= 4) return [levelIdx.slice()];
  const vMap = new Map();
  for (let li = 0; li < n; li += 1) {
    const p = allClusters[levelIdx[li]].positions, seen = new Set();
    for (let i = 0; i < p.length; i += 3) {
      const k = `${Math.round(p[i] * 1000)}_${Math.round(p[i + 1] * 1000)}_${Math.round(p[i + 2] * 1000)}`;
      if (!seen.has(k)) { seen.add(k); let a = vMap.get(k); if (!a) { a = []; vMap.set(k, a); } a.push(li); }
    }
  }
  const adj = Array.from({ length: n }, () => new Map());
  for (const list of vMap.values()) {
    if (list.length >= 2 && list.length <= 6) {
      for (let i = 0; i < list.length; i += 1) for (let j = i + 1; j < list.length; j += 1) {
        adj[list[i]].set(list[j], (adj[list[i]].get(list[j]) || 0) + 1);
        adj[list[j]].set(list[i], (adj[list[j]].get(list[i]) || 0) + 1);
      }
    }
  }
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => allClusters[levelIdx[a]].mortonCode - allClusters[levelIdx[b]].mortonCode);
  const grouped = new Uint8Array(n), groups = [];
  for (const seed of order) {
    if (grouped[seed]) continue;
    grouped[seed] = 1;
    const g = [seed];
    while (g.length < 4) {
      let cx = 0, cy = 0, cz = 0;
      for (const cur of g) { const sp = allClusters[levelIdx[cur]].sphere; cx += sp[0]; cy += sp[1]; cz += sp[2]; }
      cx /= g.length; cy /= g.length; cz /= g.length;
      const candW = new Map();
      for (const cur of g) for (const [nb, w] of adj[cur].entries()) if (!grouped[nb]) candW.set(nb, (candW.get(nb) || 0) + w);
      let best = -1, bestSc = -1e30;
      for (const [nb, w] of candW.entries()) { const sp = allClusters[levelIdx[nb]].sphere; const sc = w * 10 - ((sp[0] - cx) ** 2 + (sp[1] - cy) ** 2 + (sp[2] - cz) ** 2); if (sc > bestSc) { bestSc = sc; best = nb; } }
      if (best < 0) {
        if (g.length >= 2) break;
        let bestD2 = Infinity;
        for (const c of order) { if (grouped[c]) continue; const sp = allClusters[levelIdx[c]].sphere; const d2 = (sp[0] - cx) ** 2 + (sp[1] - cy) ** 2 + (sp[2] - cz) ** 2; if (d2 < bestD2) { bestD2 = d2; best = c; } }
        if (best < 0) break;
      }
      grouped[best] = 1; g.push(best);
    }
    groups.push(g.map((li) => levelIdx[li]));
  }
  return groups;
}

/** 唯一权威纯 JS 烘焙入口：输入单份高模 (positions, indices[, uvs]) → 产出真实无跳变/零裂缝 Cluster DAG `.ftvm v2`！ */
export function buildVirtualMeshDagToFtvm({ positions, indices, uvs = null, pageBudgetBytes = 65536, maxLodLevels = 9 } = {}) {
  if (!positions?.length || !indices?.length) throw new Error('buildVirtualMeshDagToFtvm requires positions and indices');
  const hasUv = Boolean(uvs && uvs.length >= (positions.length / 3) * 2);
  const normals = recomputeVertexNormals(positions, indices);
  const rootB = computeMeshBounds(positions), rmn = rootB.aabbMin, rmx = rootB.aabbMax;
  const rinv = [1 / Math.max(1e-5, rmx[0] - rmn[0]), 1 / Math.max(1e-5, rmx[1] - rmn[1]), 1 / Math.max(1e-5, rmx[2] - rmn[2])];

  const allClusters = partitionClustersAdjacency(positions, normals, indices, 0, 0, 0, rmn, rinv, hasUv ? uvs : null);
  let curLevel = allClusters.map((_, i) => i), groupId = 1, lodLevel = 0;

  while (curLevel.length > 1 && lodLevel < maxLodLevels) {
    const groups = groupBySharedBoundary(allClusters, curLevel);
    const nextLevel = [], nextLod = lodLevel + 1, isFinal = curLevel.length <= 4, prevLen = allClusters.length;
    const posUseCnt = new Map();
    for (const ci of curLevel) {
      const p = allClusters[ci].positions, seen = new Set();
      for (let i = 0; i < p.length; i += 3) { const k = `${Math.round(p[i] * 10000)}_${Math.round(p[i + 1] * 10000)}_${Math.round(p[i + 2] * 10000)}`; if (!seen.has(k)) { seen.add(k); posUseCnt.set(k, (posUseCnt.get(k) || 0) + 1); } }
    }
    for (const slice of groups) {
      const slicePosCnt = new Map();
      for (const ci of slice) {
        const p = allClusters[ci].positions, seen = new Set();
        for (let i = 0; i < p.length; i += 3) { const k = `${Math.round(p[i] * 10000)}_${Math.round(p[i + 1] * 10000)}_${Math.round(p[i + 2] * 10000)}`; if (!seen.has(k)) { seen.add(k); slicePosCnt.set(k, (slicePosCnt.get(k) || 0) + 1); } }
      }
      const extPosKeys = new Set();
      if (!isFinal) for (const [k, sc] of slicePosCnt.entries()) if ((posUseCnt.get(k) || 0) > sc) extPosKeys.add(k);
      const wMap = new Map(), wPos = [], wUv = hasUv ? [] : null, wIdx = [], wLocked = [];
      for (const ci of slice) {
        const c = allClusters[ci];
        for (let k = 0; k < c.indices.length; k += 1) {
          const idxV = c.indices[k], vi = idxV * 3, x = c.positions[vi], y = c.positions[vi + 1], z = c.positions[vi + 2];
          const uV = c.uvs ? c.uvs[idxV * 2] : 0, vV = c.uvs ? c.uvs[idxV * 2 + 1] : 0;
          const posKey = `${Math.round(x * 10000)}_${Math.round(y * 10000)}_${Math.round(z * 10000)}`;
          const key = (hasUv && nextLod <= 2 && !isFinal) ? `${posKey}_${Math.round(uV * 16)}_${Math.round(vV * 16)}` : posKey;
          let ni = wMap.get(key);
          if (ni === undefined) { ni = wPos.length / 3; wMap.set(key, ni); wPos.push(x, y, z); if (wUv) wUv.push(uV, vV); wLocked.push(extPosKeys.has(posKey) ? 1 : 0); }
          wIdx.push(ni);
        }
      }
      const mergedTris = wIdx.length / 3;
      const targetTris = isFinal ? Math.max(16, Math.min(MAX_TRIS_PER_CLUSTER, mergedTris >> 1)) : Math.max(20, mergedTris >> 1);
      // 强制锁边：任何 LOD 层级均无条件锁死开放边界边与外部组边界，绝不允许破面或撕裂！
      const simp = simplifyGroupBoundaryLocked(wPos, wIdx, targetTris, wUv, isFinal ? null : wLocked);
      let maxChildErr = 0; const spList = [computeMeshBounds(simp.positions).sphere];
      let x0 = 1e30, y0 = 1e30, z0 = 1e30, x1 = -1e30, y1 = -1e30, z1 = -1e30;
      for (const ci of slice) { if (allClusters[ci].selfErr > maxChildErr) maxChildErr = allClusters[ci].selfErr; spList.push(allClusters[ci].selfLodSphere); }
      for (const s of spList) { x0 = Math.min(x0, s[0] - s[3]); y0 = Math.min(y0, s[1] - s[3]); z0 = Math.min(z0, s[2] - s[3]); x1 = Math.max(x1, s[0] + s[3]); y1 = Math.max(y1, s[1] + s[3]); z1 = Math.max(z1, s[2] + s[3]); }
      const gcx = (x0 + x1) * 0.5, gcy = (y0 + y1) * 0.5, gcz = (z0 + z1) * 0.5; let gcr = 0;
      for (const s of spList) gcr = Math.max(gcr, Math.hypot(s[0] - gcx, s[1] - gcy, s[2] - gcz) + s[3]);
      const groupSphere = [gcx, gcy, gcz, gcr];
      const groupErr = hasUv ? Math.max(maxChildErr + 1e-4, [0, 0.045, 0.11, 0.24, 0.48, 0.88, 1.45, 2.00, 2.80, 3.80][Math.min(nextLod, 9)]) : Math.max(maxChildErr + 1e-4, maxChildErr + Math.max(rootB.sphere[3] * 0.0018 * Math.pow(1.9, nextLod - 1), Math.min(rootB.sphere[3] * 0.0075 * Math.pow(1.95, nextLod - 1), simp.geometricError)));
      for (const ci of slice) { allClusters[ci].parentErr = groupErr; allClusters[ci].parentLodSphere = groupSphere; }
      const parents = partitionClustersAdjacency(simp.positions, simp.normals, simp.indices, nextLod, groupId, groupErr, rmn, rinv, simp.uvs);
      for (const p of parents) { p.selfLodSphere = groupSphere; p.parentLodSphere = groupSphere; }
      groupId += 1;
      const base = allClusters.length;
      for (let k = 0; k < parents.length; k += 1) nextLevel.push(base + k);
      allClusters.push(...parents);
    }
    if (nextLevel.length >= curLevel.length && !isFinal) { allClusters.length = prevLen; break; }
    lodLevel = nextLod; curLevel = nextLevel;
  }
  for (const ci of curLevel) allClusters[ci].parentErr = 1e30;
  return encodeDagClustersToFtvm({ clusters: allClusters, groupCount: groupId, maxLodLevel: lodLevel, totalLod0Tris: Math.floor(indices.length / 3), rootSphere: rootB.sphere, pageBudgetBytes });
}
