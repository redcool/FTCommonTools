// DeterministicFractureSimulator.js — 零依赖确定性预破碎几何体切分 + 刚体爆裂坍塌轨迹仿真器。
// 职责：
//   1. 为单元测试与无 Blender 环境提供 100% 确定性（Mulberry32 种子）刚体碎片仿真与合法多碎片 GLB 导出。
//   2. 与 Blender 实机模式输出完全一致的 Y-up (glTF 约定) restPivots + frames 轨迹结构，供 FractureVatCodec 统一编码。

import { FRACTURE_VAT_FLOATS_PER_KEY } from './FractureVatCodec.js';

function createMulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function multiplyQuat(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

function integrateQuaternion(q, wx, wy, wz, dt) {
  const speed = Math.hypot(wx, wy, wz);
  if (speed < 1e-6) return q;
  const halfAngle = 0.5 * speed * dt;
  const s = Math.sin(halfAngle) / speed;
  const dq = [wx * s, wy * s, wz * s, Math.cos(halfAngle)];
  const next = multiplyQuat(dq, q);
  const len = Math.hypot(next[0], next[1], next[2], next[3]) || 1;
  return [next[0] / len, next[1] / len, next[2] / len, next[3] / len];
}

/**
 * 将给定包围盒切分为 nx*ny*nz 块带微扰的碎片体，并仿真完整爆裂弹跳落定轨迹（Y-up 坐标系，地面 y=0）。
 */
export function simulateDeterministicFracture(options = {}) {
  const dimensions = Array.isArray(options.dimensions) && options.dimensions.length === 3
    ? options.dimensions.map(Number)
    : [0.8, 1.0, 0.8];
  const grid = Array.isArray(options.grid) && options.grid.length === 3
    ? options.grid.map((n) => Math.max(1, Math.floor(n)))
    : [2, 3, 2]; // 默认 12 块碎片
  const frameCount = Math.max(8, Math.floor(options.frameCount || 48));
  const fps = Math.max(10, Number(options.fps || 30));
  const seed = Number.isFinite(options.seed) ? options.seed : 20261209;
  const impulse = Number.isFinite(options.impulse) ? options.impulse : 4.2;
  const gravity = Number.isFinite(options.gravity) ? options.gravity : -9.81;
  const restitution = Number.isFinite(options.restitution) ? options.restitution : 0.34;
  const friction = Number.isFinite(options.friction) ? options.friction : 0.72;

  const rng = createMulberry32(seed);
  const [dimX, dimY, dimZ] = dimensions;
  const [gx, gy, gz] = grid;
  const cellX = dimX / gx;
  const cellY = dimY / gy;
  const cellZ = dimZ / gz;

  const pieces = [];
  for (let iy = 0; iy < gy; iy += 1) {
    for (let ix = 0; ix < gx; ix += 1) {
      for (let iz = 0; iz < gz; iz += 1) {
        const px = -dimX * 0.5 + (ix + 0.5) * cellX;
        const py = (iy + 0.5) * cellY;
        const pz = -dimZ * 0.5 + (iz + 0.5) * cellZ;
        const halfExtentY = cellY * 0.5;

        // 由爆心 (0, dimY * 0.35, 0) 向外爆裂飞散
        let dx = px;
        let dy = py - dimY * 0.35;
        let dz = pz;
        const dLen = Math.hypot(dx, dy, dz) || 1;
        dx /= dLen;
        dy /= dLen;
        dz /= dLen;

        const speed = impulse * (0.65 + rng() * 0.7);
        pieces.push({
          name: `piece_${String(pieces.length).padStart(2, '0')}`,
          size: [cellX * 0.96, cellY * 0.96, cellZ * 0.96],
          restPivot: [px, py, pz],
          pos: [px, py, pz],
          quat: [0, 0, 0, 1],
          vel: [
            dx * speed + (rng() - 0.5) * 1.1,
            Math.max(1.2, dy * speed + 1.8 + rng() * 1.4),
            dz * speed + (rng() - 0.5) * 1.1,
          ],
          angVel: [
            (rng() - 0.5) * 11.0,
            (rng() - 0.5) * 11.0,
            (rng() - 0.5) * 11.0,
          ],
          floorY: halfExtentY * 0.85,
        });
      }
    }
  }

  const pieceCount = pieces.length;
  const restPivots = new Float32Array(pieceCount * 3);
  for (let p = 0; p < pieceCount; p += 1) {
    restPivots[p * 3 + 0] = pieces[p].restPivot[0];
    restPivots[p * 3 + 1] = pieces[p].restPivot[1];
    restPivots[p * 3 + 2] = pieces[p].restPivot[2];
  }

  const frames = new Float32Array(frameCount * pieceCount * FRACTURE_VAT_FLOATS_PER_KEY);
  const dt = 1 / fps;
  const substeps = 4;
  const subDt = dt / substeps;

  for (let f = 0; f < frameCount; f += 1) {
    for (let p = 0; p < pieceCount; p += 1) {
      const piece = pieces[p];
      const base = (f * pieceCount + p) * FRACTURE_VAT_FLOATS_PER_KEY;
      frames[base + 0] = piece.pos[0];
      frames[base + 1] = piece.pos[1];
      frames[base + 2] = piece.pos[2];
      frames[base + 3] = piece.quat[0];
      frames[base + 4] = piece.quat[1];
      frames[base + 5] = piece.quat[2];
      frames[base + 6] = piece.quat[3];
    }

    if (f === frameCount - 1) break;

    for (let s = 0; s < substeps; s += 1) {
      for (let p = 0; p < pieceCount; p += 1) {
        const piece = pieces[p];
        piece.vel[1] += gravity * subDt;
        piece.pos[0] += piece.vel[0] * subDt;
        piece.pos[1] += piece.vel[1] * subDt;
        piece.pos[2] += piece.vel[2] * subDt;

        // 地面 y = floorY 弹跳与滑动摩擦阻尼
        if (piece.pos[1] < piece.floorY) {
          piece.pos[1] = piece.floorY;
          if (piece.vel[1] < 0) {
            piece.vel[1] = -piece.vel[1] * restitution;
            if (Math.abs(piece.vel[1]) < 0.22) piece.vel[1] = 0;
          }
          piece.vel[0] *= Math.pow(friction, subDt * 18);
          piece.vel[2] *= Math.pow(friction, subDt * 18);
          piece.angVel[0] *= Math.pow(friction, subDt * 20);
          piece.angVel[1] *= Math.pow(friction, subDt * 20);
          piece.angVel[2] *= Math.pow(friction, subDt * 20);
        }

        piece.quat = integrateQuaternion(
          piece.quat,
          piece.angVel[0],
          piece.angVel[1],
          piece.angVel[2],
          subDt
        );
      }
    }
  }

  return {
    pieceCount,
    frameCount,
    fps,
    pieces,
    restPivots,
    frames,
  };
}

/**
 * 将确定性碎片列表打包为标准 glTF 2.0 Binary (.glb)，每个碎片为独立节点（局部原点居中、节点平移设为 restPivot）。
 */
export function buildPiecesGlbFromSimulation(simResult) {
  const align4 = (n) => (n + 3) & ~3;
  const boxPositions = [
    // +Z
    -0.5, -0.5, 0.5,  0.5, -0.5, 0.5,  0.5, 0.5, 0.5, -0.5, 0.5, 0.5,
    // -Z
     0.5, -0.5,-0.5, -0.5, -0.5,-0.5, -0.5, 0.5,-0.5,  0.5, 0.5,-0.5,
    // +Y
    -0.5,  0.5, 0.5,  0.5,  0.5, 0.5,  0.5, 0.5,-0.5, -0.5, 0.5,-0.5,
    // -Y
    -0.5, -0.5,-0.5,  0.5, -0.5,-0.5,  0.5,-0.5, 0.5, -0.5,-0.5, 0.5,
    // +X
     0.5, -0.5, 0.5,  0.5, -0.5,-0.5,  0.5, 0.5,-0.5,  0.5, 0.5, 0.5,
    // -X
    -0.5, -0.5,-0.5, -0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5,-0.5,
  ];
  const boxNormals = [
    0,0,1, 0,0,1, 0,0,1, 0,0,1,
    0,0,-1, 0,0,-1, 0,0,-1, 0,0,-1,
    0,1,0, 0,1,0, 0,1,0, 0,1,0,
    0,-1,0, 0,-1,0, 0,-1,0, 0,-1,0,
    1,0,0, 1,0,0, 1,0,0, 1,0,0,
    -1,0,0, -1,0,0, -1,0,0, -1,0,0,
  ];
  const boxIndices = [];
  for (let face = 0; face < 6; face += 1) {
    const b = face * 4;
    boxIndices.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }

  const normArr = new Float32Array(boxNormals);
  const idxArr = new Uint16Array(boxIndices);

  const chunks = [];
  let cursor = 0;
  const pushChunk = (typedArr) => {
    const off = cursor;
    const bytes = new Uint8Array(typedArr.buffer, typedArr.byteOffset, typedArr.byteLength);
    chunks.push({ off, bytes });
    cursor = align4(cursor + bytes.byteLength);
    return { byteOffset: off, byteLength: bytes.byteLength };
  };

  const bufferViews = [];
  const accessors = [];
  const meshes = [];
  const nodes = [];

  const normBv = pushChunk(normArr);
  const normBvIdx = bufferViews.length;
  bufferViews.push({ buffer: 0, ...normBv });
  const normAccIdx = accessors.length;
  accessors.push({ bufferView: normBvIdx, componentType: 5126, count: 24, type: 'VEC3' });

  const idxBv = pushChunk(idxArr);
  const idxBvIdx = bufferViews.length;
  bufferViews.push({ buffer: 0, ...idxBv });
  const idxAccIdx = accessors.length;
  accessors.push({ bufferView: idxBvIdx, componentType: 5123, count: idxArr.length, type: 'SCALAR' });

  for (let i = 0; i < simResult.pieces.length; i += 1) {
    const p = simResult.pieces[i];
    const [sx, sy, sz] = p.size;
    const pos = new Float32Array(boxPositions.length);
    for (let v = 0; v < 24; v += 1) {
      pos[v * 3 + 0] = boxPositions[v * 3 + 0] * sx;
      pos[v * 3 + 1] = boxPositions[v * 3 + 1] * sy;
      pos[v * 3 + 2] = boxPositions[v * 3 + 2] * sz;
    }
    const posBv = pushChunk(pos);
    const posBvIdx = bufferViews.length;
    bufferViews.push({ buffer: 0, ...posBv });
    const posAccIdx = accessors.length;
    accessors.push({
      bufferView: posBvIdx,
      componentType: 5126,
      count: 24,
      type: 'VEC3',
      min: [-sx * 0.5, -sy * 0.5, -sz * 0.5],
      max: [sx * 0.5, sy * 0.5, sz * 0.5],
    });

    meshes.push({
      name: p.name,
      primitives: [{ attributes: { POSITION: posAccIdx, NORMAL: normAccIdx }, indices: idxAccIdx }],
    });
    nodes.push({
      name: p.name,
      mesh: i,
      translation: p.restPivot,
    });
  }

  const binBuf = new Uint8Array(cursor);
  for (const ch of chunks) binBuf.set(ch.bytes, ch.off);

  const gltf = {
    asset: { version: '2.0', generator: 'FTCommonTools/fracture-bake-pipeline' },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, idx) => idx) }],
    nodes,
    meshes,
    buffers: [{ byteLength: binBuf.byteLength }],
    bufferViews,
    accessors,
  };

  const jsonRaw = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonLen = align4(jsonRaw.byteLength);
  const jsonBuf = new Uint8Array(jsonLen);
  jsonBuf.fill(0x20);
  jsonBuf.set(jsonRaw);

  const totalLen = 12 + 8 + jsonLen + 8 + binBuf.byteLength;
  const glb = new ArrayBuffer(totalLen);
  const dv = new DataView(glb);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, 0x4e4f534a, true);
  new Uint8Array(glb, 20, jsonLen).set(jsonBuf);
  const binStart = 20 + jsonLen;
  dv.setUint32(binStart, binBuf.byteLength, true);
  dv.setUint32(binStart + 4, 0x004e4942, true);
  new Uint8Array(glb, binStart + 8, binBuf.byteLength).set(binBuf);

  return new Uint8Array(glb);
}
