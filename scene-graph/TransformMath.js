// TransformMath.js — FTCommonTools/scene-graph 纯数学变换工具子单元（零 GC 四元数/向量/TRS 列主序矩阵，零 DOM/Three 依赖）。

export function sanitizeFinite(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function normalizeQuatInto(x, y, z, w, out, offset = 0) {
  const len = Math.hypot(x, y, z, w);
  if (len <= 1e-12) {
    out[offset] = 0;
    out[offset + 1] = 0;
    out[offset + 2] = 0;
    out[offset + 3] = 1;
    return out;
  }
  const inv = 1 / len;
  out[offset] = x * inv;
  out[offset + 1] = y * inv;
  out[offset + 2] = z * inv;
  out[offset + 3] = w * inv;
  return out;
}

export function multiplyQuatInto(a, b, out) {
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  const bx = b[0], by = b[1], bz = b[2], bw = b[3];
  return normalizeQuatInto(
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
    out
  );
}

export function rotateVec3ByQuatInto(vx, vy, vz, q, out) {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const ix = qw * vx + qy * vz - qz * vy;
  const iy = qw * vy + qz * vx - qx * vz;
  const iz = qw * vz + qx * vy - qy * vx;
  const iw = -qx * vx - qy * vy - qz * vz;
  out[0] = ix * qw + iw * -qx + iy * -qz - iz * -qy;
  out[1] = iy * qw + iw * -qy + iz * -qx - ix * -qz;
  out[2] = iz * qw + iw * -qz + ix * -qy - iy * -qx;
  return out;
}

export function composeTrsColumnMajorInto(pos, quat, scl, outMat16) {
  const x = quat[0], y = quat[1], z = quat[2], w = quat[3];
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const sx = scl[0], sy = scl[1], sz = scl[2];

  outMat16[0] = (1 - (yy + zz)) * sx;
  outMat16[1] = (xy + wz) * sx;
  outMat16[2] = (xz - wy) * sx;
  outMat16[3] = 0;

  outMat16[4] = (xy - wz) * sy;
  outMat16[5] = (1 - (xx + zz)) * sy;
  outMat16[6] = (yz + wx) * sy;
  outMat16[7] = 0;

  outMat16[8] = (xz + wy) * sz;
  outMat16[9] = (yz - wx) * sz;
  outMat16[10] = (1 - (xx + yy)) * sz;
  outMat16[11] = 0;

  outMat16[12] = pos[0];
  outMat16[13] = pos[1];
  outMat16[14] = pos[2];
  outMat16[15] = 1;
  return outMat16;
}

export function basisToQuatInto(rx, ry, rz, ux, uy, uz, fx, fy, fz, out) {
  const trace = rx + uy + fz;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2;
    return normalizeQuatInto((uz - fy) / s, (fx - rz) / s, (ry - ux) / s, 0.25 * s, out);
  }
  if (rx > uy && rx > fz) {
    const s = Math.sqrt(1.0 + rx - uy - fz) * 2;
    return normalizeQuatInto(0.25 * s, (ux + ry) / s, (fx + rz) / s, (uz - fy) / s, out);
  }
  if (uy > fz) {
    const s = Math.sqrt(1.0 + uy - rx - fz) * 2;
    return normalizeQuatInto((ux + ry) / s, 0.25 * s, (fy + uz) / s, (fx - rz) / s, out);
  }
  const s = Math.sqrt(1.0 + fz - rx - uy) * 2;
  return normalizeQuatInto((fx + rz) / s, (fy + uz) / s, 0.25 * s, (ry - ux) / s, out);
}

export function writeVec3Out(src, out) {
  if (!out) return { x: src[0], y: src[1], z: src[2] };
  if (ArrayBuffer.isView(out) || Array.isArray(out)) {
    out[0] = src[0];
    out[1] = src[1];
    out[2] = src[2];
    return out;
  }
  out.x = src[0];
  out.y = src[1];
  out.z = src[2];
  return out;
}

export function writeQuatOut(src, out) {
  if (!out) return { x: src[0], y: src[1], z: src[2], w: src[3] };
  if (ArrayBuffer.isView(out) || Array.isArray(out)) {
    out[0] = src[0];
    out[1] = src[1];
    out[2] = src[2];
    out[3] = src[3];
    return out;
  }
  out.x = src[0];
  out.y = src[1];
  out.z = src[2];
  out.w = src[3];
  return out;
}

export function readVec3Args(a, b, c, out) {
  if (a && typeof a === 'object') {
    if (ArrayBuffer.isView(a) || Array.isArray(a)) {
      out[0] = sanitizeFinite(a[0], 0);
      out[1] = sanitizeFinite(a[1], 0);
      out[2] = sanitizeFinite(a[2], 0);
      return out;
    }
    out[0] = sanitizeFinite(a.x, 0);
    out[1] = sanitizeFinite(a.y, 0);
    out[2] = sanitizeFinite(a.z, 0);
    return out;
  }
  out[0] = sanitizeFinite(a, 0);
  out[1] = sanitizeFinite(b, 0);
  out[2] = sanitizeFinite(c, 0);
  return out;
}
