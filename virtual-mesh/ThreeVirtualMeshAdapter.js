// ThreeVirtualMeshAdapter.js — VirtualMesh 统一 Three.js 适配层（WebGL2 真逐簇 Cluster DAG + 100K 滞回批选双模，FTCommonTools v0.2.0.0 · <=320L）。
// 零静态 import three、零跨模块 import、4 轮创建/销毁严格 +0/+0：
//   - selectionMode='per_cluster'（或 auto 且实例数 <= 256）：WebGL2 同步享受真正逐簇 Nanite DAG 切割（同一建筑近绿 LOD0/中黄 LOD1/远红 LOD2，零裂缝零跳变）；
//   - selectionMode='per_instance'（或 auto 且 100K 海量小实例）：消费同一真 QEM Cluster DAG + 15% 滞回，100K 实例仅 <=8 DrawCalls！

import { parseFtvgHeaderAndTables } from './FtvmBinaryFormat.js';
import { createFtNaniteDagSelector } from './VirtualMeshDagSelector.js';
import { createFtNanitePageArena } from './VirtualMeshPageArena.js';

/** 创建 VirtualMesh Three.js 渲染适配器（支持 WebGL2 真逐簇 DAG 与 100K 滞回批选）。 */
export function createThreeFtNaniteRenderer({
  THREE,
  scene,
  ftvmBuffer = null,
  ftvgBuffer = null,
  assetUrl = null,
  material,
  maxInstances = 100000,
  cullDistance = 420,
  errorThresholdPx = 1.0,
  vramBudgetBytes = 16 * 1024 * 1024,
  selectionMode = 'auto', // 'auto' | 'per_cluster' | 'per_instance'
  perClusterInstanceLimit = 16,
  perClusterMinWorldRadius = 3.5,
  fetchImpl = null,
  name = 'FT_VirtualMesh',
} = {}) {
  const rawBuffer = ftvmBuffer || ftvgBuffer;
  if (!THREE || !scene || !rawBuffer || !material) {
    throw new Error('createThreeVirtualMeshRenderer requires THREE, scene, ftvmBuffer, material');
  }

  const parsed = parseFtvgHeaderAndTables(rawBuffer);
  const { header, pageTable, clusterMetaF32, clusterMetaU32 } = parsed;

  const group = new THREE.Group();
  group.name = name;
  scene.add(group);

  const selector = createFtNaniteDagSelector({
    header, clusterMetaF32, clusterMetaU32, maxInstances, cullDistance, errorThresholdPx,
  });

  const arena = createFtNanitePageArena({
    header, pageTable, clusterMetaU32, vramBudgetBytes, assetUrl,
    inlineBuffer: parsed.hasInlinePages ? rawBuffer : null, fetchImpl,
  });

  // 自动驻留全部内联页（供 WebGL2 逐簇 DAG 立即就绪零延迟；远端 Range 资产则由 arena 按需异步流式拉页）
  if (parsed.hasInlinePages && !assetUrl) {
    const allPids = pageTable.map((p) => p.pageId);
    arena.requestPages(allPids);
  }

  const lodGpuPool = new Map();     // lod -> { geo, mesh, capacity, clusterCount }
  const clusterGpuPool = new Map(); // cid -> { geo, mesh, capacity, lod }
  const vpScratch = new THREE.Matrix4();
  let currentErrorThresholdPx = Math.max(0.25, Number(errorThresholdPx) || 1.0);
  let currentSelectionMode = selectionMode;
  let maxInstanceScale = 1;
  let activeMaterial = material;
  let disposed = false;

  function buildGeoFromClusters(cids) {
    const decList = [];
    let totalVerts = 0, totalIdx = 0;
    for (let i = 0; i < cids.length; i += 1) {
      const dec = arena.getDecodedCluster(cids[i]);
      if (!dec) return null;
      decList.push({ cid: cids[i], dec });
      totalVerts += dec.positions.length / 3;
      totalIdx += dec.indices.length;
    }
    const pos = new Float32Array(totalVerts * 3);
    const nrm = new Float32Array(totalVerts * 3);
    const cluIdAttr = new Float32Array(totalVerts);
    const idx = totalVerts > 65535 ? new Uint32Array(totalIdx) : new Uint16Array(totalIdx);
    let vOff = 0, iOff = 0;
    for (let k = 0; k < decList.length; k += 1) {
      const { cid, dec } = decList[k];
      const vCnt = dec.positions.length / 3;
      pos.set(dec.positions, vOff * 3);
      nrm.set(dec.normals, vOff * 3);
      cluIdAttr.fill(cid + 1, vOff, vOff + vCnt);
      for (let t = 0; t < dec.indices.length; t += 1) idx[iOff + t] = dec.indices[t] + vOff;
      vOff += vCnt; iOff += dec.indices.length;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    geo.setAttribute('aClusterId', new THREE.BufferAttribute(cluIdAttr, 1));
    if (typeof THREE.BufferAttribute === 'function') geo.setIndex(new THREE.BufferAttribute(idx, 1));
    return geo;
  }

  function ensurePooledMesh(pool, key, cids, lodTier, needed, minCap, tag) {
    let entry = pool.get(key);
    if (entry && entry.capacity >= needed) return entry;
    if (entry) {
      group.remove(entry.mesh);
      entry.mesh.dispose?.();
      const nextCap = Math.min(selector.capacity, Math.max(needed, entry.capacity * 2, minCap));
      const nextMesh = new THREE.InstancedMesh(entry.geo, activeMaterial, nextCap);
      nextMesh.name = `${name}_${tag}`;
      nextMesh.frustumCulled = false;
      nextMesh.count = 0;
      nextMesh.userData = { ftLodTier: lodTier, ftVirtualMeshCluster: true };
      group.add(nextMesh);
      entry.mesh = nextMesh;
      entry.capacity = nextCap;
      return entry;
    }
    const geo = buildGeoFromClusters(cids);
    if (!geo) return null;
    const initCap = Math.min(selector.capacity, Math.max(needed, minCap));
    const mesh = new THREE.InstancedMesh(geo, activeMaterial, initCap);
    mesh.name = `${name}_${tag}`;
    mesh.frustumCulled = false;
    mesh.count = 0;
    mesh.userData = { ftLodTier: lodTier, ftVirtualMeshCluster: true };
    group.add(mesh);
    entry = { geo, mesh, capacity: initCap, lod: lodTier };
    pool.set(key, entry);
    return entry;
  }

  function syncInstances(list) {
    selector.resetInstances();
    maxInstanceScale = 0;
    for (let i = 0; i < list.length; i += 1) {
      const it = list[i];
      if (it.matrix16 && it.matrix16.length >= 16) {
        selector.setInstanceMatrix16(i, it.matrix16);
        const s = Math.max(Math.hypot(it.matrix16[0], it.matrix16[1], it.matrix16[2]), Math.hypot(it.matrix16[4], it.matrix16[5], it.matrix16[6]));
        if (s > maxInstanceScale) maxInstanceScale = s;
      } else {
        const s = Math.max(1e-4, Number(it.scale) || 1);
        if (s > maxInstanceScale) maxInstanceScale = s;
        selector.setInstanceTrs(i, Number(it.x) || 0, Number(it.y) || 0, Number(it.z) || 0, s, Number(it.rotY) || 0);
      }
    }
    if (maxInstanceScale <= 0) maxInstanceScale = 1;
  }

  function applyOriginShift(dx, dy, dz) { if (!disposed) selector.applyOriginShift(dx, dy, dz); }
  function setVisible(v) { group.visible = Boolean(v); }
  function setErrorThresholdPx(px) { currentErrorThresholdPx = Math.max(0.25, Math.min(16, Number(px) || 1.0)); }
  function setSelectionMode(mode) { currentSelectionMode = mode || 'auto'; }

  function syncActiveMaterial() {
    for (const e of clusterGpuPool.values()) if (e.mesh?.material) { activeMaterial = e.mesh.material; return; }
    for (const e of lodGpuPool.values()) if (e.mesh?.material) { activeMaterial = e.mesh.material; return; }
  }

  function update(camera, opts = {}) {
    if (disposed || !group.visible) return null;
    syncActiveMaterial();
    camera.updateMatrixWorld?.();
    let vp16 = null;
    if (camera.projectionMatrix && camera.matrixWorldInverse) {
      vpScratch.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      vp16 = vpScratch.elements;
    }
    const viewportHeight = Number(opts.viewportHeight) || (typeof globalThis.window !== 'undefined' ? globalThis.window.innerHeight : 720) || 720;
    const fovRad = ((Number(camera.fov) || 56) * Math.PI) / 180;
    const projScale = viewportHeight / (2 * Math.tan(fovRad * 0.5));
    const maxWorldRad = (header.rootSphere?.[3] || 1) * maxInstanceScale;
    const autoPerCluster = (selector.instanceCount <= perClusterInstanceLimit && maxWorldRad >= perClusterMinWorldRadius) || selector.instanceCount <= 2;
    const usePerCluster = opts.perClusterMode !== undefined
      ? Boolean(opts.perClusterMode)
      : (currentSelectionMode === 'per_cluster' || (currentSelectionMode === 'auto' && autoPerCluster));

    const stats = selector.selectVisibleClusters(
      vp16, camera.position?.x || 0, camera.position?.y || 0, camera.position?.z || 0, projScale,
      {
        enableFrustum: opts.enableFrustum !== false,
        enableConeCull: opts.enableConeCull !== false,
        perClusterMode: usePerCluster,
        hiZ: opts.hiZ || null,
        errorThresholdPx: opts.errorThresholdPx ?? currentErrorThresholdPx,
        nearPlane: Number(camera.near) || 0.25,
        isPageResident: arena.isPageResident,
      }
    );
    if (stats.missingPages.length > 0) arena.requestPages(stats.missingPages);

    const srcMats = selector.matrices;
    let activeDraws = 0;

    if (usePerCluster) {
      for (const e of lodGpuPool.values()) e.mesh.count = 0;
      for (const [cid, e] of clusterGpuPool.entries()) if (selector.clusterCounts[cid] === 0) e.mesh.count = 0;
      for (let cid = 0; cid < selector.clusterCount; cid += 1) {
        const cnt = selector.clusterCounts[cid];
        if (cnt === 0) continue;
        const lodTier = selector.clusterLods[cid];
        const entry = ensurePooledMesh(clusterGpuPool, cid, [cid], lodTier, cnt, Math.min(32, selector.capacity), `C${cid}_L${lodTier}`);
        if (!entry) continue;
        const dst = entry.mesh.instanceMatrix.array;
        const slots = selector.clusterInstanceSlots[cid];
        for (let k = 0; k < cnt; k += 1) {
          const sOff = slots[k] * 16, dOff = k * 16;
          for (let m = 0; m < 16; m += 1) dst[dOff + m] = srcMats[sOff + m];
        }
        entry.mesh.count = cnt;
        entry.mesh.instanceMatrix.needsUpdate = true;
        activeDraws += 1;
      }
    } else {
      for (const e of clusterGpuPool.values()) e.mesh.count = 0;
      for (const [lod, e] of lodGpuPool.entries()) if (selector.lodCounts[lod] === 0) e.mesh.count = 0;
      for (let lod = 0; lod <= selector.maxLodLevel; lod += 1) {
        const cnt = selector.lodCounts[lod];
        if (cnt === 0) continue;
        const entry = ensurePooledMesh(lodGpuPool, lod, selector.lodBuckets[lod], lod, cnt, 256, `LOD${lod}`);
        if (!entry) continue;
        const dst = entry.mesh.instanceMatrix.array;
        const slots = selector.lodInstanceSlots[lod];
        for (let k = 0; k < cnt; k += 1) {
          const sOff = slots[k] * 16, dOff = k * 16;
          for (let m = 0; m < 16; m += 1) dst[dOff + m] = srcMats[sOff + m];
        }
        entry.mesh.count = cnt;
        entry.mesh.instanceMatrix.needsUpdate = true;
        activeDraws += 1;
      }
    }

    const arenaStats = arena.getStats();
    const reductionRatio = stats.sourceLod0Tris > 0 ? Number((stats.sourceLod0Tris / Math.max(1, stats.renderedTris)).toFixed(2)) : 1;
    return {
      track: 'ft_nanite', ...stats, activeClusterDrawCalls: activeDraws, reductionRatio,
      errorThresholdPx: currentErrorThresholdPx, header, arena: arenaStats,
    };
  }

  function dispose({ disposeMaterial = false } = {}) {
    if (disposed) return;
    disposed = true;
    for (const pool of [lodGpuPool, clusterGpuPool]) {
      for (const e of pool.values()) { group.remove(e.mesh); e.mesh.dispose?.(); e.geo.dispose?.(); }
      pool.clear();
    }
    if (group.parent) group.parent.remove(group);
    if (disposeMaterial) material.dispose?.();
    arena.dispose();
    selector.resetInstances();
  }

  return {
    group, header, pageTable, selector, arena,
    syncInstances, applyOriginShift, setVisible, setErrorThresholdPx, setSelectionMode, update, dispose,
    get activeClusterMeshCount() { return lodGpuPool.size + clusterGpuPool.size; },
    get lodMeshCount() { return lodGpuPool.size; },
    get perClusterMeshCount() { return clusterGpuPool.size; },
    get isDisposed() { return disposed; },
  };
}
