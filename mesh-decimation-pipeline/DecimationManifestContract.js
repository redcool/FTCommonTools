// DecimationManifestContract.js — 离线网格减面与多级 LOD 管线的声明式清单校验器与前后对比报告计算器（纯逻辑，零渲染依赖）。

import path from 'node:path';

export const SUPPORTED_DECIMATE_DELIMIT_MODES = Object.freeze(['NORMAL', 'MATERIAL', 'SEAM', 'SHARP', 'UV']);
export const SUPPORTED_DECIMATION_PROFILES = Object.freeze(['default', 'vehicle-lowpoly', 'character-lowpoly']);
export const DEFAULT_PROFILE_OPTIONS = Object.freeze({
  default: Object.freeze({ delimit: ['UV', 'SEAM'], planarAngleDeg: 0, minWheelRatio: null, protectCornerAnchors: false, anchorProtectFactor: 0 }),
  'vehicle-lowpoly': Object.freeze({ delimit: ['UV', 'SEAM', 'SHARP', 'MATERIAL'], planarAngleDeg: 5, minWheelRatio: 0.65, protectCornerAnchors: true, anchorProtectFactor: 0.92 }),
  'character-lowpoly': Object.freeze({ delimit: ['UV', 'SEAM', 'MATERIAL'], planarAngleDeg: 0, minWheelRatio: 0.65, protectCornerAnchors: false, anchorProtectFactor: 0 }),
});

const SUPPORTED_DELIMIT_SET = new Set(SUPPORTED_DECIMATE_DELIMIT_MODES);
const SUPPORTED_PROFILE_SET = new Set(SUPPORTED_DECIMATION_PROFILES);

function validateProfileFields(scope, label, errors) {
  if (scope.profile !== undefined && (typeof scope.profile !== 'string' || !SUPPORTED_PROFILE_SET.has(scope.profile))) {
    errors.push(`${label}.profile 不支持：${scope.profile}（仅支持 ${SUPPORTED_DECIMATION_PROFILES.join(' / ')}）`);
  }
  if (scope.planarAngleDeg !== undefined) {
    const angle = Number(scope.planarAngleDeg);
    if (!Number.isFinite(angle) || angle < 0 || angle > 30) {
      errors.push(`${label}.planarAngleDeg 必须在 [0, 30] 范围内，实际为 ${scope.planarAngleDeg}`);
    }
  }
  if (scope.minWheelRatio !== undefined) {
    const minRatio = Number(scope.minWheelRatio);
    if (!Number.isFinite(minRatio) || minRatio < 0.1 || minRatio > 1.0) {
      errors.push(`${label}.minWheelRatio 必须在 [0.1, 1.0] 范围内，实际为 ${scope.minWheelRatio}`);
    }
  }
  if (scope.protectCornerAnchors !== undefined && typeof scope.protectCornerAnchors !== 'boolean') {
    errors.push(`${label}.protectCornerAnchors 必须为布尔值，实际为 ${typeof scope.protectCornerAnchors}`);
  }
  if (scope.anchorProtectFactor !== undefined) {
    const factor = Number(scope.anchorProtectFactor);
    if (!Number.isFinite(factor) || factor < 0 || factor > 1.0) {
      errors.push(`${label}.anchorProtectFactor 必须在 [0, 1] 范围内，实际为 ${scope.anchorProtectFactor}`);
    }
  }
  if (scope.protectedObjectPatterns !== undefined) {
    if (!Array.isArray(scope.protectedObjectPatterns)) {
      errors.push(`${label}.protectedObjectPatterns 必须为字符串正则数组`);
    } else {
      scope.protectedObjectPatterns.forEach((pattern, idx) => {
        if (typeof pattern !== 'string' || pattern.trim().length === 0) {
          errors.push(`${label}.protectedObjectPatterns[${idx}] 必须为非空字符串`);
          return;
        }
        try {
          new RegExp(pattern, 'i');
        } catch (err) {
          errors.push(`${label}.protectedObjectPatterns[${idx}] 非法正则 "${pattern}"：${err.message}`);
        }
      });
    }
  }
}

/**
 * 校验减面与多级 LOD 清单 JSON 是否符合 mesh-decimation-pipeline 契约。
 * @param {unknown} manifest - 解析后的清单对象。
 * @returns {{ valid: boolean, errors: string[], summary: { targetCount: number, totalLodCount: number } }} 校验结果与摘要。
 */
export function validateDecimationManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return {
      valid: false,
      errors: ['减面清单根节点必须为 JSON 对象'],
      summary: { targetCount: 0, totalLodCount: 0 },
    };
  }

  validateProfileFields(manifest, 'manifest', errors);

  const targets = manifest.targets;
  if (!Array.isArray(targets) || targets.length === 0) {
    errors.push('targets 必须为非空数组');
    return {
      valid: false,
      errors,
      summary: { targetCount: 0, totalLodCount: 0 },
    };
  }

  let totalLodCount = 0;
  targets.forEach((targetEntry, targetIndex) => {
    if (!targetEntry || typeof targetEntry !== 'object' || Array.isArray(targetEntry)) {
      errors.push(`targets[${targetIndex}] 必须为对象`);
      return;
    }

    if (!targetEntry.inputPath || typeof targetEntry.inputPath !== 'string') {
      errors.push(`targets[${targetIndex}] 缺少有效的 inputPath`);
    }

    validateProfileFields(targetEntry, `targets[${targetIndex}]`, errors);

    if (targetEntry.delimit !== undefined) {
      if (!Array.isArray(targetEntry.delimit)) {
        errors.push(`targets[${targetIndex}].delimit 必须为数组`);
      } else {
        for (const mode of targetEntry.delimit) {
          if (!SUPPORTED_DELIMIT_SET.has(mode)) {
            errors.push(`targets[${targetIndex}].delimit 包含不支持的保护项：${mode}`);
          }
        }
      }
    }

    const lodList = targetEntry.lods;
    if (!Array.isArray(lodList) || lodList.length === 0) {
      errors.push(`targets[${targetIndex}].lods 必须为非空数组`);
      return;
    }

    const seenLevels = new Set();
    lodList.forEach((lodEntry, lodIndex) => {
      totalLodCount += 1;
      if (!lodEntry || typeof lodEntry !== 'object') {
        errors.push(`targets[${targetIndex}].lods[${lodIndex}] 必须为对象`);
        return;
      }
      const level = String(lodEntry.level || '').trim();
      if (!level) {
        errors.push(`targets[${targetIndex}].lods[${lodIndex}] 缺少 level（如 lod0/lod1/lod2）`);
      } else if (seenLevels.has(level)) {
        errors.push(`targets[${targetIndex}].lods 存在重复档位：${level}`);
      } else {
        seenLevels.add(level);
      }

      const ratio = Number(lodEntry.ratio);
      if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
        errors.push(`targets[${targetIndex}].lods[${lodIndex}].ratio 必须在 (0, 1] 范围内，实际为 ${lodEntry.ratio}`);
      }
    });
  });

  return {
    valid: errors.length === 0,
    errors,
    summary: {
      targetCount: targets.length,
      totalLodCount,
    },
  };
}

/** 推导单个 LOD 档位的标准输出 GLB 文件路径（如 `SM_Veh_Buggy_01.lod1.glb`）。 */
export function resolveLodOutputPath(inputPath, outputDirectory, lodLevel, explicitOutputPath) {
  if (explicitOutputPath) return explicitOutputPath;
  const normalizedLevel = String(lodLevel).trim().toLowerCase();
  const parsed = path.parse(inputPath);
  return path.join(outputDirectory || parsed.dir, `${parsed.name}.${normalizedLevel}.glb`);
}

/** 计算单档位减面前后的面数、顶点数与文件体积缩减统计。 */
export function computeDecimationComparison(beforeMetrics, afterMetrics, targetRatio) {
  const beforeTriangles = Math.max(1, Number(beforeMetrics.triangleCount) || 0);
  const beforeVertices = Math.max(1, Number(beforeMetrics.vertexCount) || 0);
  const beforeBytes = Math.max(1, Number(beforeMetrics.byteSize) || 0);
  const afterTriangles = Number(afterMetrics.triangleCount) || 0;
  const afterVertices = Number(afterMetrics.vertexCount) || 0;
  const afterBytes = Number(afterMetrics.byteSize) || 0;

  return {
    actualRatio: Number((afterTriangles / beforeTriangles).toFixed(4)),
    ratioDelta: Number(Math.abs(afterTriangles / beforeTriangles - targetRatio).toFixed(4)),
    triangleReductionPercent: Number((((beforeTriangles - afterTriangles) / beforeTriangles) * 100).toFixed(2)),
    vertexReductionPercent: Number((((beforeVertices - afterVertices) / beforeVertices) * 100).toFixed(2)),
    sizeReductionPercent: Number((((beforeBytes - afterBytes) / beforeBytes) * 100).toFixed(2)),
  };
}

/**
 * 校验单件模型的减面导出报告是否满足验收红线：面数收敛、UV 完好不越界、蒙皮权重归一化不破损。
 * @param {object} targetReport - Blender 减面器生成的单目标报告。
 * @param {{ ratioTolerance?: number, uvBoundsEpsilon?: number, maxWeightDeviation?: number }} [thresholds] - 可选验收阈值。
 * @returns {{ passed: boolean, issues: string[] }} 验收判定结果。
 */
export function evaluateDecimationAcceptance(targetReport, thresholds = {}) {
  const issues = [];
  const ratioTolerance = Number.isFinite(thresholds.ratioTolerance) ? thresholds.ratioTolerance : 0.15;
  const uvBoundsEpsilon = Number.isFinite(thresholds.uvBoundsEpsilon) ? thresholds.uvBoundsEpsilon : 0.005;
  const maxWeightDeviation = Number.isFinite(thresholds.maxWeightDeviation) ? thresholds.maxWeightDeviation : 0.002;

  const before = targetReport?.before;
  const lodResults = Array.isArray(targetReport?.lods) ? targetReport.lods : [];
  if (!before || lodResults.length === 0) {
    return { passed: false, issues: ['减面报告缺少 before 基线或 lods 结果列表'] };
  }

  for (const lodResult of lodResults) {
    const label = `${targetReport.assetId || targetReport.inputPath}#${lodResult.level}`;
    if (!Number.isFinite(lodResult.byteSize) || lodResult.byteSize <= 0) {
      issues.push(`${label} 导出文件为空`);
    }
    if (!Number.isFinite(lodResult.triangleCount) || lodResult.triangleCount <= 0) {
      issues.push(`${label} 减面后三角面数为 0`);
    }

    const comparison = computeDecimationComparison(before, lodResult, lodResult.targetRatio);
    const upperTargetRatio = Number.isFinite(lodResult.effectiveTargetRatio)
      ? Math.max(lodResult.targetRatio, lodResult.effectiveTargetRatio)
      : lodResult.targetRatio;
    if (comparison.actualRatio > upperTargetRatio + ratioTolerance && lodResult.targetRatio < 0.999) {
      issues.push(
        `${label} 面数未按目标收敛：目标比例 ${upperTargetRatio}，实际比例 ${comparison.actualRatio}`
      );
    }

    if ((before.uvLayerCount || 0) > 0) {
      if ((lodResult.uvLayerCount || 0) < before.uvLayerCount) {
        issues.push(`${label} UV 通道丢失（原 ${before.uvLayerCount}，现 ${lodResult.uvLayerCount}）`);
      }
      if (lodResult.hasInvalidUv) {
        issues.push(`${label} 存在 NaN 或无穷大异常 UV 坐标`);
      }
      if (Array.isArray(before.uvBounds) && Array.isArray(lodResult.uvBounds)) {
        const [minUBefore, minVBefore, maxUBefore, maxVBefore] = before.uvBounds;
        const [minUAfter, minVAfter, maxUAfter, maxVAfter] = lodResult.uvBounds;
        if (
          minUAfter < minUBefore - uvBoundsEpsilon ||
          minVAfter < minVBefore - uvBoundsEpsilon ||
          maxUAfter > maxUBefore + uvBoundsEpsilon ||
          maxVAfter > maxVBefore + uvBoundsEpsilon
        ) {
          issues.push(`${label} 减面后 UV 超出原始图集包络，存在错位风险`);
        }
      }
    }

    if (before.isSkinned) {
      if (!lodResult.isSkinned) {
        issues.push(`${label} 蒙皮骨架或顶点组丢失`);
      } else if (
        Number.isFinite(lodResult.maxBoneWeightDeviation) &&
        lodResult.maxBoneWeightDeviation > maxWeightDeviation
      ) {
        issues.push(
          `${label} 蒙皮骨骼权重未归一化（最大偏差 ${lodResult.maxBoneWeightDeviation}）`
        );
      }
    }
  }

  return {
    passed: issues.length === 0,
    issues,
  };
}
