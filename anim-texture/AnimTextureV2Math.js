// AnimTextureV2Math.js — FTAT v2 纯数学矩阵守门、Pos+Quat 编解码与 GLSL/WGSL 双纹素蒙皮片段（<= 190L，零跨模块 import）。

export const DEFAULT_MATRIX_GUARD_TOLERANCE = 1e-3;
export const TEXELS_PER_BONE_V2 = 2;
export const FLOATS_PER_BONE_V2 = 8;

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

/** 将 IEEE-754 Float32 映射为保序 Uint32（供无损帧间差分）。 */
export function float32ToOrderedUint32(val) {
  f32Scratch[0] = val;
  const u = u32Scratch[0];
  return ((u & 0x80000000) !== 0 ? ~u : u ^ 0x80000000) >>> 0;
}

/** 将保序 Uint32 精确还原为 Float32。 */
export function orderedUint32ToFloat32(ord) {
  u32Scratch[0] = ((ord & 0x80000000) !== 0 ? ord ^ 0x80000000 : ~ord) >>> 0;
  return f32Scratch[0];
}

/** 将 Float16 (Uint16) 映射为保序 Uint16（供无损帧间差分）。 */
export function float16ToOrderedUint16(h) {
  return ((h & 0x8000) !== 0 ? ~h : h ^ 0x8000) & 0xffff;
}

/** 将保序 Uint16 精确还原为 Float16 (Uint16)。 */
export function orderedUint16ToFloat16(ord) {
  return ((ord & 0x8000) !== 0 ? ord ^ 0x8000 : ~ord) & 0xffff;
}

/**
 * 校验单根骨骼烘焙后的最终 3x4 矩阵并拆解为 2-Texel Pos+Quat（Texel0=quat, Texel1=pos+uniformScale）。
 * 若检测到非均匀缩放/剪切误差 > tolerance 或负行列式 det < 0，返回 ok=false 触发安全回退。
 */
export function inspectAndDecomposeMatrix3x4(
  matrix12,
  srcOffset,
  outPq8,
  dstOffset,
  tolerance = DEFAULT_MATRIX_GUARD_TOLERANCE
) {
  const m00 = matrix12[srcOffset + 0], m01 = matrix12[srcOffset + 1], m02 = matrix12[srcOffset + 2], px = matrix12[srcOffset + 3];
  const m10 = matrix12[srcOffset + 4], m11 = matrix12[srcOffset + 5], m12 = matrix12[srcOffset + 6], py = matrix12[srcOffset + 7];
  const m20 = matrix12[srcOffset + 8], m21 = matrix12[srcOffset + 9], m22 = matrix12[srcOffset + 10], pz = matrix12[srcOffset + 11];

  const sx = Math.hypot(m00, m10, m20);
  const sy = Math.hypot(m01, m11, m21);
  const sz = Math.hypot(m02, m12, m22);
  const maxAniso = Math.max(Math.abs(sx - sy), Math.abs(sy - sz), Math.abs(sx - sz));
  const avgScale = (sx + sy + sz) / 3;
  if (!(avgScale > 1e-6) || !Number.isFinite(avgScale)) {
    return { ok: false, reason: 'degenerate_zero_scale', maxAniso, shear: 0, det: 0 };
  }
  const r00 = m00 / sx, r10 = m10 / sx, r20 = m20 / sx;
  const r01 = m01 / sy, r11 = m11 / sy, r21 = m21 / sy;
  const r02 = m02 / sz, r12 = m12 / sz, r22 = m22 / sz;
  const shear = Math.max(
    Math.abs(r00 * r01 + r10 * r11 + r20 * r21),
    Math.abs(r01 * r02 + r11 * r12 + r21 * r22),
    Math.abs(r00 * r02 + r10 * r12 + r20 * r22)
  );
  const det =
    r00 * (r11 * r22 - r12 * r21) -
    r01 * (r10 * r22 - r12 * r20) +
    r02 * (r10 * r21 - r11 * r20);

  if (maxAniso > tolerance || shear > tolerance || det < 0 || !Number.isFinite(det)) {
    const reason = det < 0 ? 'negative_determinant_mirror' : maxAniso > tolerance ? 'non_uniform_scale' : 'matrix_shear';
    return { ok: false, reason, maxAniso, shear, det };
  }

  let qx, qy, qz, qw;
  const trace = r00 + r11 + r22;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2;
    qw = 0.25 * s; qx = (r21 - r12) / s; qy = (r02 - r20) / s; qz = (r10 - r01) / s;
  } else if (r00 > r11 && r00 > r22) {
    const s = Math.sqrt(1.0 + r00 - r11 - r22) * 2;
    qw = (r21 - r12) / s; qx = 0.25 * s; qy = (r01 + r10) / s; qz = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = Math.sqrt(1.0 + r11 - r00 - r22) * 2;
    qw = (r02 - r20) / s; qx = (r01 + r10) / s; qy = 0.25 * s; qz = (r12 + r21) / s;
  } else {
    const s = Math.sqrt(1.0 + r22 - r00 - r11) * 2;
    qw = (r10 - r01) / s; qx = (r02 + r20) / s; qy = (r12 + r21) / s; qz = 0.25 * s;
  }
  const invLen = 1 / (Math.hypot(qx, qy, qz, qw) || 1);
  outPq8[dstOffset + 0] = qx * invLen;
  outPq8[dstOffset + 1] = qy * invLen;
  outPq8[dstOffset + 2] = qz * invLen;
  outPq8[dstOffset + 3] = qw * invLen;
  outPq8[dstOffset + 4] = px;
  outPq8[dstOffset + 5] = py;
  outPq8[dstOffset + 6] = pz;
  outPq8[dstOffset + 7] = avgScale;
  return { ok: true, reason: 'ok', maxAniso, shear, det };
}

/** 将 2-Texel Pos+Quat 精确还原为行主序 3x4 仿射蒙皮矩阵（12 float）。 */
export function recomposePosQuatToMatrix3x4(pq8, srcOffset, outMatrix12, dstOffset) {
  let qx = pq8[srcOffset + 0], qy = pq8[srcOffset + 1], qz = pq8[srcOffset + 2], qw = pq8[srcOffset + 3];
  const invLen = 1 / (Math.hypot(qx, qy, qz, qw) || 1);
  qx *= invLen; qy *= invLen; qz *= invLen; qw *= invLen;
  const px = pq8[srcOffset + 4], py = pq8[srcOffset + 5], pz = pq8[srcOffset + 6], s = pq8[srcOffset + 7];
  const xx = qx * qx, yy = qy * qy, zz = qz * qz;
  const xy = qx * qy, xz = qx * qz, yz = qy * qz;
  const wx = qw * qx, wy = qw * qy, wz = qw * qz;
  outMatrix12[dstOffset + 0] = (1 - 2 * (yy + zz)) * s;
  outMatrix12[dstOffset + 1] = 2 * (xy - wz) * s;
  outMatrix12[dstOffset + 2] = 2 * (xz + wy) * s;
  outMatrix12[dstOffset + 3] = px;
  outMatrix12[dstOffset + 4] = 2 * (xy + wz) * s;
  outMatrix12[dstOffset + 5] = (1 - 2 * (xx + zz)) * s;
  outMatrix12[dstOffset + 6] = 2 * (yz - wx) * s;
  outMatrix12[dstOffset + 7] = py;
  outMatrix12[dstOffset + 8] = 2 * (xz - wy) * s;
  outMatrix12[dstOffset + 9] = 2 * (yz + wx) * s;
  outMatrix12[dstOffset + 10] = (1 - 2 * (xx + yy)) * s;
  outMatrix12[dstOffset + 11] = pz;
}

/** 导出 WebGL2 GLSL 300 es 2-Texel Pos+Quat 蒙皮着色器片段（每骨仅 2 次采样 + 半球对齐 NLerp）。 */
export function buildPosQuat2TexelGlslSnippet() {
  return `
vec3 ftQuatRotate(vec4 q, vec3 v) {
  vec3 t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
void ftSampleBonePosQuat(sampler2D boneTex, vec2 texSize, float boneIndex, float frameA, float frameB, float frac, out vec4 outQ, out vec4 outPS) {
  float invW = 1.0 / texSize.x;
  float invH = 1.0 / texSize.y;
  float u0 = (boneIndex * 2.0 + 0.5) * invW;
  float u1 = u0 + invW;
  float vA = (frameA + 0.5) * invH;
  vec4 qA = texture(boneTex, vec2(u0, vA));
  vec4 psA = texture(boneTex, vec2(u1, vA));
  if (frac <= 0.0001 || abs(frameA - frameB) < 0.5) { outQ = normalize(qA); outPS = psA; return; }
  float vB = (frameB + 0.5) * invH;
  vec4 qB = texture(boneTex, vec2(u0, vB));
  vec4 psB = texture(boneTex, vec2(u1, vB));
  if (dot(qA, qB) < 0.0) qB = -qB;
  outQ = normalize(mix(qA, qB, frac));
  outPS = mix(psA, psB, frac);
}
`;
}

/** 导出 WebGPU WGSL 2-Texel Pos+Quat 蒙皮算子片段。 */
export function buildPosQuat2TexelWgslSnippet() {
  return `
fn ftQuatRotateWgsl(q: vec4<f32>, v: vec3<f32>) -> vec3<f32> {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
fn ftSampleBonePosQuatWgsl(boneTex: texture_2d<f32>, boneIndex: i32, frameA: i32, frameB: i32, frac: f32) -> mat2x4<f32> {
  let qA = textureLoad(boneTex, vec2<i32>(boneIndex * 2, frameA), 0);
  let psA = textureLoad(boneTex, vec2<i32>(boneIndex * 2 + 1, frameA), 0);
  if (frac <= 0.0001 || frameA == frameB) { return mat2x4<f32>(normalize(qA), psA); }
  var qB = textureLoad(boneTex, vec2<i32>(boneIndex * 2, frameB), 0);
  let psB = textureLoad(boneTex, vec2<i32>(boneIndex * 2 + 1, frameB), 0);
  if (dot(qA, qB) < 0.0) { qB = -qB; }
  return mat2x4<f32>(normalize(mix(qA, qB, frac)), mix(psA, psB, frac));
}
`;
}
