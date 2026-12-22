// ThreeFtInstanceAdapter.js — FT-Instance 轻量 Three.js InstancedMesh 挂载适配器（FTCommonTools v0.1.7.0 · <=180L）。
// 零跨模块 import、稳态零 GC 矩阵打包、支持 1 档或 3 档 LOD InstancedMesh 挂载与 4 轮 +0/+0 释放。

import { createFtInstanceBatchKernel } from './FtInstanceBatchKernel.js';

function packVisibleMatrices(srcMatrices, visibleIndices, visibleCount, dstArray) {
  for (let slot = 0; slot < visibleCount; slot += 1) {
    const srcOff = visibleIndices[slot] * 16;
    const dstOff = slot * 16;
    for (let k = 0; k < 16; k += 1) {
      dstArray[dstOff + k] = srcMatrices[srcOff + k];
    }
  }
}

/**
 * 挂载 FT-Instance 到 Three.js 场景（支持 100K+ 实例 GPU 实例化 + 视锥/3 档 LOD 实时批裁剪）。
 */
export function createThreeFtInstanceRenderer({
  THREE,
  scene = null,
  geometries = [],
  materials = [],
  maxInstances = 100000,
  lod0Distance = 45,
  lod1Distance = 120,
  cullDistance = 420,
  name = 'FT_InstanceGroup',
} = {}) {
  if (!THREE || !Array.isArray(geometries) || geometries.length === 0 || !Array.isArray(materials) || materials.length === 0) {
    throw new Error('createThreeFtInstanceRenderer requires THREE, geometries[], and materials[]');
  }

  const kernel = createFtInstanceBatchKernel({ maxInstances, lod0Distance, lod1Distance, cullDistance });
  const lodCount = Math.min(3, geometries.length);
  const singleBucket = lodCount === 1;
  const group = new THREE.Group();
  group.name = name;

  const meshes = [];
  for (let l = 0; l < lodCount; l += 1) {
    const geo = geometries[l];
    const mat = materials[Math.min(l, materials.length - 1)];
    const mesh = new THREE.InstancedMesh(geo, mat, kernel.capacity);
    mesh.name = `${name}_LOD${l}`;
    mesh.frustumCulled = false;
    mesh.count = 0;
    mesh.userData = { ftLodTier: l };
    group.add(mesh);
    meshes.push(mesh);
  }
  if (scene) scene.add(group);

  const vpMatScratch = typeof THREE.Matrix4 === 'function' ? new THREE.Matrix4() : null;
  let lastCull = null;
  let disposed = false;

  function update(camera, { enableFrustum = true } = {}) {
    if (disposed || !camera) return lastCull;
    let vp16 = null;
    if (enableFrustum && vpMatScratch && camera.projectionMatrix && camera.matrixWorldInverse) {
      camera.updateMatrixWorld?.();
      vpMatScratch.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      vp16 = vpMatScratch.elements;
    }
    const cx = camera.position?.x || 0;
    const cy = camera.position?.y || 0;
    const cz = camera.position?.z || 0;
    lastCull = kernel.cull(vp16, cx, cy, cz, { enableFrustum, singleBucket });

    for (let l = 0; l < lodCount; l += 1) {
      const mesh = meshes[l];
      const visCount = lastCull.lodCounts[l];
      mesh.count = visCount;
      if (visCount > 0 && mesh.instanceMatrix?.array) {
        packVisibleMatrices(kernel.matrices, lastCull.lodLists[l], visCount, mesh.instanceMatrix.array);
        mesh.instanceMatrix.needsUpdate = true;
      }
    }
    return lastCull;
  }

  function setVisible(v) {
    group.visible = Boolean(v);
  }

  function applyOriginShift(dx, dy, dz) {
    if (!disposed) kernel.applyOriginShift(dx, dy, dz);
  }

  function setMaterials(nextMaterials) {
    if (!Array.isArray(nextMaterials) || nextMaterials.length === 0) return;
    for (let l = 0; l < meshes.length; l += 1) {
      meshes[l].material = nextMaterials[Math.min(l, nextMaterials.length - 1)];
    }
  }

  function dispose({ disposeGeometries = false, disposeMaterials = false } = {}) {
    if (disposed) return;
    disposed = true;
    if (group.parent) group.parent.remove(group);
    for (let l = 0; l < meshes.length; l += 1) {
      meshes[l].dispose?.();
      if (disposeGeometries) meshes[l].geometry?.dispose?.();
      if (disposeMaterials) meshes[l].material?.dispose?.();
    }
    meshes.length = 0;
    kernel.reset();
  }

  return {
    kernel,
    group,
    meshes,
    update,
    setVisible,
    setMaterials,
    applyOriginShift,
    getLastStats: () => lastCull,
    dispose,
  };
}
