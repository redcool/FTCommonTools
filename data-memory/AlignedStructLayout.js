// AlignedStructLayout.js — WebGL2 (std140) 与 WebGPU (WGSL) 16 字节对齐结构体布局规划器。
// 统一计算每个字段的字节偏移、浮点偏移与尾部填充，避免手算偏移引发 UBO / StorageBuffer 错位。

export const GPU_ALIGNMENT_RULES = Object.freeze({
  STD140: 'std140',
  STD430: 'std430',
});

export const GPU_FIELD_TYPE_SPECS = Object.freeze({
  f32: Object.freeze({
    typeName: 'f32',
    scalarKind: 'f32',
    componentCount: 1,
    byteSize: 4,
    std140AlignmentBytes: 4,
    std430AlignmentBytes: 4,
    glslType: 'float',
    wgslType: 'f32',
  }),
  u32: Object.freeze({
    typeName: 'u32',
    scalarKind: 'u32',
    componentCount: 1,
    byteSize: 4,
    std140AlignmentBytes: 4,
    std430AlignmentBytes: 4,
    glslType: 'uint',
    wgslType: 'u32',
  }),
  i32: Object.freeze({
    typeName: 'i32',
    scalarKind: 'i32',
    componentCount: 1,
    byteSize: 4,
    std140AlignmentBytes: 4,
    std430AlignmentBytes: 4,
    glslType: 'int',
    wgslType: 'i32',
  }),
  vec2: Object.freeze({
    typeName: 'vec2',
    scalarKind: 'f32',
    componentCount: 2,
    byteSize: 8,
    std140AlignmentBytes: 8,
    std430AlignmentBytes: 8,
    glslType: 'vec2',
    wgslType: 'vec2<f32>',
  }),
  vec3: Object.freeze({
    typeName: 'vec3',
    scalarKind: 'f32',
    componentCount: 3,
    byteSize: 12,
    // std140 与 WGSL 均规定 vec3 对齐为 16 字节，统一按 16 字节对齐以保证双轨零偏差
    std140AlignmentBytes: 16,
    std430AlignmentBytes: 16,
    glslType: 'vec3',
    wgslType: 'vec3<f32>',
  }),
  vec4: Object.freeze({
    typeName: 'vec4',
    scalarKind: 'f32',
    componentCount: 4,
    byteSize: 16,
    std140AlignmentBytes: 16,
    std430AlignmentBytes: 16,
    glslType: 'vec4',
    wgslType: 'vec4<f32>',
  }),
  mat4: Object.freeze({
    typeName: 'mat4',
    scalarKind: 'f32',
    componentCount: 16,
    byteSize: 64,
    std140AlignmentBytes: 16,
    std430AlignmentBytes: 16,
    glslType: 'mat4',
    wgslType: 'mat4x4<f32>',
  }),
});

/**
 * 将字节数向上对齐到指定 2 的幂对齐边界。
 * @param {number} byteValue - 原始字节偏移或长度。
 * @param {number} alignmentBytes - 对齐字节数（必须为正整数）。
 * @returns {number} 对齐后的字节数。
 */
export function alignUpBytes(byteValue, alignmentBytes) {
  if (!Number.isInteger(byteValue) || byteValue < 0) {
    throw new Error(`byteValue 必须为非负整数，收到: ${byteValue}`);
  }
  if (!Number.isInteger(alignmentBytes) || alignmentBytes <= 0) {
    throw new Error(`alignmentBytes 必须为正整数，收到: ${alignmentBytes}`);
  }
  const remainder = byteValue % alignmentBytes;
  return remainder === 0 ? byteValue : byteValue + (alignmentBytes - remainder);
}

/**
 * 根据字段定义构建 16 字节对齐的跨后端（WebGL2 UBO + WebGPU StorageBuffer）结构体布局表。
 * @param {Array<{ name: string, type: string }>} fieldDefinitions - 字段定义数组。
 * @param {{ alignmentRule?: string, minimumStrideAlignmentBytes?: number }} [options] - 布局配置。
 * @returns {object} 冻结的结构体布局对象，包含完整字段偏移表与步长信息。
 */
export function createAlignedStructLayout(fieldDefinitions, options = {}) {
  if (!Array.isArray(fieldDefinitions) || fieldDefinitions.length === 0) {
    throw new Error('createAlignedStructLayout 需要至少包含 1 个字段定义');
  }

  const alignmentRule = options.alignmentRule ?? GPU_ALIGNMENT_RULES.STD140;
  if (
    alignmentRule !== GPU_ALIGNMENT_RULES.STD140 &&
    alignmentRule !== GPU_ALIGNMENT_RULES.STD430
  ) {
    throw new Error(`alignmentRule 必须为 "std140" 或 "std430"，收到: ${String(alignmentRule)}`);
  }

  // 默认强制单元素步长 16 字节对齐，确保同一份 ArrayBuffer 同时兼容 WebGL2 UBO 数组与 WebGPU StorageBuffer
  const minimumStrideAlignmentBytes = Number(options.minimumStrideAlignmentBytes ?? 16);
  if (
    !Number.isInteger(minimumStrideAlignmentBytes) ||
    minimumStrideAlignmentBytes < 16 ||
    minimumStrideAlignmentBytes % 16 !== 0
  ) {
    throw new Error(
      `minimumStrideAlignmentBytes 必须为 16 的正整数倍，收到: ${minimumStrideAlignmentBytes}`
    );
  }

  const seenFieldNames = new Set();
  const resolvedFields = [];
  const fieldByName = new Map();

  let cursorBytes = 0;
  let maxFieldAlignmentBytes = 4;
  let totalPayloadBytes = 0;

  for (const fieldDefinition of fieldDefinitions) {
    if (!fieldDefinition || typeof fieldDefinition.name !== 'string' || !fieldDefinition.name.trim()) {
      throw new Error('字段定义缺少合法的字符串 name');
    }
    const fieldName = fieldDefinition.name.trim();
    if (seenFieldNames.has(fieldName)) {
      throw new Error(`结构体布局存在重复字段名: ${fieldName}`);
    }
    seenFieldNames.add(fieldName);

    const typeSpec = GPU_FIELD_TYPE_SPECS[fieldDefinition.type];
    if (!typeSpec) {
      throw new Error(
        `不支持的 GPU 字段类型 "${String(fieldDefinition.type)}"，允许值: ${Object.keys(GPU_FIELD_TYPE_SPECS).join(', ')}`
      );
    }

    const fieldAlignmentBytes =
      alignmentRule === GPU_ALIGNMENT_RULES.STD140
        ? typeSpec.std140AlignmentBytes
        : typeSpec.std430AlignmentBytes;

    const alignedOffsetBytes = alignUpBytes(cursorBytes, fieldAlignmentBytes);
    const paddingBeforeBytes = alignedOffsetBytes - cursorBytes;

    const resolvedField = Object.freeze({
      name: fieldName,
      type: typeSpec.typeName,
      scalarKind: typeSpec.scalarKind,
      componentCount: typeSpec.componentCount,
      byteSize: typeSpec.byteSize,
      alignmentBytes: fieldAlignmentBytes,
      byteOffset: alignedOffsetBytes,
      elementOffset: alignedOffsetBytes / 4,
      paddingBeforeBytes,
      glslType: typeSpec.glslType,
      wgslType: typeSpec.wgslType,
    });

    resolvedFields.push(resolvedField);
    fieldByName.set(fieldName, resolvedField);

    cursorBytes = alignedOffsetBytes + typeSpec.byteSize;
    totalPayloadBytes += typeSpec.byteSize;
    if (fieldAlignmentBytes > maxFieldAlignmentBytes) {
      maxFieldAlignmentBytes = fieldAlignmentBytes;
    }
  }

  const structAlignmentBytes = Math.max(minimumStrideAlignmentBytes, maxFieldAlignmentBytes);
  const strideBytes = alignUpBytes(cursorBytes, structAlignmentBytes);
  const tailPaddingBytes = strideBytes - cursorBytes;
  const totalPaddingBytes = strideBytes - totalPayloadBytes;

  return Object.freeze({
    alignmentRule,
    structAlignmentBytes,
    strideBytes,
    strideElements: strideBytes / 4,
    totalPayloadBytes,
    totalPaddingBytes,
    tailPaddingBytes,
    fields: Object.freeze(resolvedFields),
    fieldByName,
  });
}

/**
 * 对结构体布局执行 WebGL2 std140 / WebGPU WGSL 双轨对齐自检，返回详细诊断报告。
 * @param {object} layout - 由 createAlignedStructLayout 生成的布局对象。
 * @returns {{ valid: boolean, isWebGl2UboCompatible: boolean, isWebGpuStorageCompatible: boolean, issues: string[], summary: object }} 对齐自检报告。
 */
export function verifyStructLayoutAlignment(layout) {
  const issues = [];
  if (!layout || !Array.isArray(layout.fields) || layout.fields.length === 0) {
    return {
      valid: false,
      isWebGl2UboCompatible: false,
      isWebGpuStorageCompatible: false,
      issues: ['布局对象为空或缺少字段定义'],
      summary: null,
    };
  }

  if (layout.strideBytes % 16 !== 0) {
    issues.push(`strideBytes (${layout.strideBytes}) 未按 16 字节对齐`);
  }

  let previousEndByte = 0;
  for (const field of layout.fields) {
    if (field.byteOffset % field.alignmentBytes !== 0) {
      issues.push(
        `字段 "${field.name}" 偏移 ${field.byteOffset} 未满足 ${field.alignmentBytes} 字节对齐要求`
      );
    }
    if (field.byteOffset < previousEndByte) {
      issues.push(`字段 "${field.name}" 与前置字段存在内存重叠`);
    }
    if (field.byteOffset + field.byteSize > layout.strideBytes) {
      issues.push(`字段 "${field.name}" 越出结构体总步长 ${layout.strideBytes}`);
    }
    previousEndByte = field.byteOffset + field.byteSize;
  }

  const valid = issues.length === 0;
  return {
    valid,
    isWebGl2UboCompatible: valid && layout.strideBytes % 16 === 0,
    isWebGpuStorageCompatible: valid && layout.strideBytes % 16 === 0,
    issues,
    summary: {
      alignmentRule: layout.alignmentRule,
      fieldCount: layout.fields.length,
      strideBytes: layout.strideBytes,
      strideElements: layout.strideElements,
      payloadBytes: layout.totalPayloadBytes,
      paddingBytes: layout.totalPaddingBytes,
      efficiencyPercent: Number(((layout.totalPayloadBytes / layout.strideBytes) * 100).toFixed(1)),
    },
  };
}

/**
 * 生成与当前内存布局字节级一一对应的 GLSL（std140）与 WGSL 结构体代码片段，便于着色器对接与人工核验。
 * @param {string} structName - 结构体名称。
 * @param {object} layout - 结构体布局对象。
 * @returns {{ glslStruct: string, wgslStruct: string }} 双轨着色器结构体代码。
 */
export function generateShaderStructSnippets(structName, layout) {
  const safeStructName = String(structName || 'AlignedInstance').replace(/[^A-Za-z0-9_]/g, '_');

  const glslLines = [`struct ${safeStructName} {`];
  const wgslLines = [`struct ${safeStructName} {`];

  for (const field of layout.fields) {
    glslLines.push(
      `  ${field.glslType} ${field.name}; // offset=${field.byteOffset}B, size=${field.byteSize}B, align=${field.alignmentBytes}B`
    );
    wgslLines.push(
      `  ${field.name}: ${field.wgslType}, // offset=${field.byteOffset}B, size=${field.byteSize}B, align=${field.alignmentBytes}B`
    );
  }

  if (layout.tailPaddingBytes > 0) {
    glslLines.push(`  // 尾部自动对齐填充: ${layout.tailPaddingBytes}B (总步长 ${layout.strideBytes}B)`);
    wgslLines.push(`  // 尾部自动对齐填充: ${layout.tailPaddingBytes}B (总步长 ${layout.strideBytes}B)`);
  }

  glslLines.push('};');
  wgslLines.push('};');

  return {
    glslStruct: glslLines.join('\n'),
    wgslStruct: wgslLines.join('\n'),
  };
}
