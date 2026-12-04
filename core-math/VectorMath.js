// VectorMath.js — 引擎无关的 2D/3D 向量与列主序 4x4 矩阵纯数学计算模块。
// 所有写入类函数支持可选 output 参数，既方便单测直接读取返回值，也支持热点循环零垃圾回收复用。

/**
 * 创建二维向量对象。
 * @param {number} [x=0] - X 分量。
 * @param {number} [y=0] - Y 分量。
 * @returns {{ x: number, y: number }} 二维向量。
 */
export function createVector2(x = 0, y = 0) {
  return { x, y };
}

/**
 * 计算二维向量长度平方。
 * @param {{ x: number, y: number }} vector - 二维向量。
 * @returns {number} 长度平方。
 */
export function lengthSquaredVector2(vector) {
  return vector.x * vector.x + vector.y * vector.y;
}

/**
 * 计算二维向量长度。
 * @param {{ x: number, y: number }} vector - 二维向量。
 * @returns {number} 欧氏长度。
 */
export function lengthVector2(vector) {
  return Math.hypot(vector.x, vector.y);
}

/**
 * 计算两个二维向量之间的平方距离。
 * @param {{ x: number, y: number }} firstVector - 第一个向量。
 * @param {{ x: number, y: number }} secondVector - 第二个向量。
 * @returns {number} 平方距离。
 */
export function distanceSquaredVector2(firstVector, secondVector) {
  const deltaX = firstVector.x - secondVector.x;
  const deltaY = firstVector.y - secondVector.y;
  return deltaX * deltaX + deltaY * deltaY;
}

/**
 * 计算两个二维向量的点积。
 * @param {{ x: number, y: number }} firstVector - 第一个向量。
 * @param {{ x: number, y: number }} secondVector - 第二个向量。
 * @returns {number} 点积结果。
 */
export function dotVector2(firstVector, secondVector) {
  return firstVector.x * secondVector.x + firstVector.y * secondVector.y;
}

/**
 * 归一化二维向量；零长度向量安全输出 (0, 0) 避免产生 NaN。
 * @param {{ x: number, y: number }} vector - 输入向量。
 * @param {{ x: number, y: number }} [output] - 可选复用输出对象。
 * @returns {{ x: number, y: number }} 归一化结果。
 */
export function normalizeVector2(vector, output = { x: 0, y: 0 }) {
  const magnitude = lengthVector2(vector);
  if (magnitude <= Number.EPSILON) {
    output.x = 0;
    output.y = 0;
    return output;
  }
  const inverseMagnitude = 1 / magnitude;
  output.x = vector.x * inverseMagnitude;
  output.y = vector.y * inverseMagnitude;
  return output;
}

/**
 * 创建三维向量对象。
 * @param {number} [x=0] - X 分量。
 * @param {number} [y=0] - Y 分量。
 * @param {number} [z=0] - Z 分量。
 * @returns {{ x: number, y: number, z: number }} 三维向量。
 */
export function createVector3(x = 0, y = 0, z = 0) {
  return { x, y, z };
}

/**
 * 复制三维向量分量到输出对象。
 * @param {{ x: number, y: number, z: number }} sourceVector - 源向量。
 * @param {{ x: number, y: number, z: number }} [output] - 可选复用输出对象。
 * @returns {{ x: number, y: number, z: number }} 复制后的向量。
 */
export function copyVector3(sourceVector, output = { x: 0, y: 0, z: 0 }) {
  output.x = sourceVector.x;
  output.y = sourceVector.y;
  output.z = sourceVector.z;
  return output;
}

/**
 * 三维向量相加。
 * @param {{ x: number, y: number, z: number }} firstVector - 第一个向量。
 * @param {{ x: number, y: number, z: number }} secondVector - 第二个向量。
 * @param {{ x: number, y: number, z: number }} [output] - 可选复用输出对象。
 * @returns {{ x: number, y: number, z: number }} 和向量。
 */
export function addVector3(firstVector, secondVector, output = { x: 0, y: 0, z: 0 }) {
  output.x = firstVector.x + secondVector.x;
  output.y = firstVector.y + secondVector.y;
  output.z = firstVector.z + secondVector.z;
  return output;
}

/**
 * 三维向量相减（firstVector - secondVector）。
 * @param {{ x: number, y: number, z: number }} firstVector - 被减向量。
 * @param {{ x: number, y: number, z: number }} secondVector - 减数向量。
 * @param {{ x: number, y: number, z: number }} [output] - 可选复用输出对象。
 * @returns {{ x: number, y: number, z: number }} 差向量。
 */
export function subtractVector3(firstVector, secondVector, output = { x: 0, y: 0, z: 0 }) {
  output.x = firstVector.x - secondVector.x;
  output.y = firstVector.y - secondVector.y;
  output.z = firstVector.z - secondVector.z;
  return output;
}

/**
 * 按标量缩放三维向量。
 * @param {{ x: number, y: number, z: number }} vector - 输入向量。
 * @param {number} scalarFactor - 缩放因子。
 * @param {{ x: number, y: number, z: number }} [output] - 可选复用输出对象。
 * @returns {{ x: number, y: number, z: number }} 缩放后的向量。
 */
export function scaleVector3(vector, scalarFactor, output = { x: 0, y: 0, z: 0 }) {
  output.x = vector.x * scalarFactor;
  output.y = vector.y * scalarFactor;
  output.z = vector.z * scalarFactor;
  return output;
}

/**
 * 计算两个三维向量的点积。
 * @param {{ x: number, y: number, z: number }} firstVector - 第一个向量。
 * @param {{ x: number, y: number, z: number }} secondVector - 第二个向量。
 * @returns {number} 点积结果。
 */
export function dotVector3(firstVector, secondVector) {
  return (
    firstVector.x * secondVector.x +
    firstVector.y * secondVector.y +
    firstVector.z * secondVector.z
  );
}

/**
 * 计算两个三维向量的叉积（右手系 firstVector × secondVector）。
 * @param {{ x: number, y: number, z: number }} firstVector - 第一个向量。
 * @param {{ x: number, y: number, z: number }} secondVector - 第二个向量。
 * @param {{ x: number, y: number, z: number }} [output] - 可选复用输出对象（允许与输入同引用）。
 * @returns {{ x: number, y: number, z: number }} 叉积结果。
 */
export function crossVector3(firstVector, secondVector, output = { x: 0, y: 0, z: 0 }) {
  const resultX = firstVector.y * secondVector.z - firstVector.z * secondVector.y;
  const resultY = firstVector.z * secondVector.x - firstVector.x * secondVector.z;
  const resultZ = firstVector.x * secondVector.y - firstVector.y * secondVector.x;
  output.x = resultX;
  output.y = resultY;
  output.z = resultZ;
  return output;
}

/**
 * 计算三维向量长度平方。
 * @param {{ x: number, y: number, z: number }} vector - 三维向量。
 * @returns {number} 长度平方。
 */
export function lengthSquaredVector3(vector) {
  return vector.x * vector.x + vector.y * vector.y + vector.z * vector.z;
}

/**
 * 计算三维向量欧氏长度。
 * @param {{ x: number, y: number, z: number }} vector - 三维向量。
 * @returns {number} 欧氏长度。
 */
export function lengthVector3(vector) {
  return Math.hypot(vector.x, vector.y, vector.z);
}

/**
 * 计算两个三维点之间的距离平方。
 * @param {{ x: number, y: number, z: number }} firstPoint - 第一个点。
 * @param {{ x: number, y: number, z: number }} secondPoint - 第二个点。
 * @returns {number} 距离平方。
 */
export function distanceSquaredVector3(firstPoint, secondPoint) {
  const deltaX = firstPoint.x - secondPoint.x;
  const deltaY = firstPoint.y - secondPoint.y;
  const deltaZ = firstPoint.z - secondPoint.z;
  return deltaX * deltaX + deltaY * deltaY + deltaZ * deltaZ;
}

/**
 * 计算两个三维点之间的欧氏距离。
 * @param {{ x: number, y: number, z: number }} firstPoint - 第一个点。
 * @param {{ x: number, y: number, z: number }} secondPoint - 第二个点。
 * @returns {number} 欧氏距离。
 */
export function distanceVector3(firstPoint, secondPoint) {
  return Math.sqrt(distanceSquaredVector3(firstPoint, secondPoint));
}

/**
 * 归一化三维向量；零长度向量安全返回 (0, 0, 0)。
 * @param {{ x: number, y: number, z: number }} vector - 输入向量。
 * @param {{ x: number, y: number, z: number }} [output] - 可选复用输出对象。
 * @returns {{ x: number, y: number, z: number }} 归一化向量。
 */
export function normalizeVector3(vector, output = { x: 0, y: 0, z: 0 }) {
  const magnitude = lengthVector3(vector);
  if (magnitude <= Number.EPSILON) {
    output.x = 0;
    output.y = 0;
    output.z = 0;
    return output;
  }
  const inverseMagnitude = 1 / magnitude;
  output.x = vector.x * inverseMagnitude;
  output.y = vector.y * inverseMagnitude;
  output.z = vector.z * inverseMagnitude;
  return output;
}

/**
 * 在两个三维向量之间执行线性插值。
 * @param {{ x: number, y: number, z: number }} startVector - 起始向量。
 * @param {{ x: number, y: number, z: number }} endVector - 终止向量。
 * @param {number} interpolationFactor - 插值因子。
 * @param {{ x: number, y: number, z: number }} [output] - 可选复用输出对象。
 * @returns {{ x: number, y: number, z: number }} 插值结果。
 */
export function lerpVector3(startVector, endVector, interpolationFactor, output = { x: 0, y: 0, z: 0 }) {
  output.x = startVector.x + (endVector.x - startVector.x) * interpolationFactor;
  output.y = startVector.y + (endVector.y - startVector.y) * interpolationFactor;
  output.z = startVector.z + (endVector.z - startVector.z) * interpolationFactor;
  return output;
}

/**
 * 将三维向量投影到由平面法线定义的平面上（适合斜坡滑移速度计算）。
 * @param {{ x: number, y: number, z: number }} vector - 原始向量。
 * @param {{ x: number, y: number, z: number }} planeNormal - 平面法线（无需预先归一化）。
 * @param {{ x: number, y: number, z: number }} [output] - 可选复用输出对象。
 * @returns {{ x: number, y: number, z: number }} 平面上的投影向量。
 */
export function projectVector3OntoPlane(vector, planeNormal, output = { x: 0, y: 0, z: 0 }) {
  const normalLengthSquared = lengthSquaredVector3(planeNormal);
  if (normalLengthSquared <= Number.EPSILON) {
    return copyVector3(vector, output);
  }
  const projectionScale = dotVector3(vector, planeNormal) / normalLengthSquared;
  output.x = vector.x - planeNormal.x * projectionScale;
  output.y = vector.y - planeNormal.y * projectionScale;
  output.z = vector.z - planeNormal.z * projectionScale;
  return output;
}

/**
 * 创建列主序 4x4 单位矩阵（与 Three.js / WebGL2 / WebGPU mat4x4<f32> 内存布局一致）。
 * @param {Float32Array} [output] - 可选长度至少为 16 的复用浮点数组。
 * @returns {Float32Array} 16 字节对齐友好的 4x4 单位矩阵。
 */
export function createIdentityMatrix4Array(output = new Float32Array(16)) {
  output.fill(0, 0, 16);
  output[0] = 1;
  output[5] = 1;
  output[10] = 1;
  output[15] = 1;
  return output;
}

/**
 * 计算两个列主序 4x4 矩阵乘积（leftMatrix * rightMatrix）。
 * @param {Float32Array | number[]} leftMatrix - 左乘矩阵（长度 16）。
 * @param {Float32Array | number[]} rightMatrix - 右乘矩阵（长度 16）。
 * @param {Float32Array} [output] - 可选输出矩阵（安全支持与输入同引用）。
 * @returns {Float32Array} 乘积矩阵。
 */
export function multiplyMatrix4Arrays(leftMatrix, rightMatrix, output = new Float32Array(16)) {
  // 当输出数组与输入重叠时先写入缓冲，避免中途覆写破坏后续列计算
  const workingBuffer = output === leftMatrix || output === rightMatrix ? new Float32Array(16) : output;

  for (let columnIndex = 0; columnIndex < 4; columnIndex += 1) {
    const rightColumnBase = columnIndex * 4;
    const right0 = rightMatrix[rightColumnBase];
    const right1 = rightMatrix[rightColumnBase + 1];
    const right2 = rightMatrix[rightColumnBase + 2];
    const right3 = rightMatrix[rightColumnBase + 3];

    workingBuffer[rightColumnBase] =
      leftMatrix[0] * right0 + leftMatrix[4] * right1 + leftMatrix[8] * right2 + leftMatrix[12] * right3;
    workingBuffer[rightColumnBase + 1] =
      leftMatrix[1] * right0 + leftMatrix[5] * right1 + leftMatrix[9] * right2 + leftMatrix[13] * right3;
    workingBuffer[rightColumnBase + 2] =
      leftMatrix[2] * right0 + leftMatrix[6] * right1 + leftMatrix[10] * right2 + leftMatrix[14] * right3;
    workingBuffer[rightColumnBase + 3] =
      leftMatrix[3] * right0 + leftMatrix[7] * right1 + leftMatrix[11] * right2 + leftMatrix[15] * right3;
  }

  if (workingBuffer !== output) {
    output.set(workingBuffer);
  }
  return output;
}

/**
 * 由平移、四元数旋转与缩放合成列主序 4x4 变换矩阵（T * R * S），直接适配 GPU StorageBuffer / UBO。
 * @param {{ x: number, y: number, z: number }} position - 平移向量。
 * @param {{ x: number, y: number, z: number, w: number }} quaternion - 旋转四元数（自动归一化）。
 * @param {{ x: number, y: number, z: number }} scale - 三轴缩放。
 * @param {Float32Array} [output] - 可选复用输出数组。
 * @returns {Float32Array} 列主序 4x4 变换矩阵。
 */
export function composeTranslationRotationScaleMatrix4(
  position,
  quaternion,
  scale,
  output = new Float32Array(16)
) {
  const quaternionLength = Math.hypot(quaternion.x, quaternion.y, quaternion.z, quaternion.w);
  const inverseQuaternionLength = quaternionLength > Number.EPSILON ? 1 / quaternionLength : 0;
  const qx = quaternion.x * inverseQuaternionLength;
  const qy = quaternion.y * inverseQuaternionLength;
  const qz = quaternion.z * inverseQuaternionLength;
  const qw = quaternionLength > Number.EPSILON ? quaternion.w * inverseQuaternionLength : 1;

  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;

  output[0] = (1 - (yy + zz)) * scale.x;
  output[1] = (xy + wz) * scale.x;
  output[2] = (xz - wy) * scale.x;
  output[3] = 0;

  output[4] = (xy - wz) * scale.y;
  output[5] = (1 - (xx + zz)) * scale.y;
  output[6] = (yz + wx) * scale.y;
  output[7] = 0;

  output[8] = (xz + wy) * scale.z;
  output[9] = (yz - wx) * scale.z;
  output[10] = (1 - (xx + yy)) * scale.z;
  output[11] = 0;

  output[12] = position.x;
  output[13] = position.y;
  output[14] = position.z;
  output[15] = 1;

  return output;
}
