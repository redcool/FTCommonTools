// ManifestContract.js — Synty / FBX -> GLB 资产导出清单与项目依赖清单的纯逻辑校验器（零渲染依赖，可在 Node 独立测试）。

const SUPPORTED_OPTIMIZE_FORMATS = new Set(['jpg', 'webp']);
const SUPPORTED_SYNC_MODES = new Set(['hardlink', 'copy']);

/**
 * 校验资产导出清单对象是否符合 unitypackage-fbx-glb-pipeline 契约（同时兼容经典本地路径模式与 SharedAssets 公共库模式）。
 * @param {unknown} manifest - 解析后的清单 JSON 对象。
 * @returns {{ valid: boolean, errors: string[], summary: { packageCount: number, textureCount: number, characterCount: number, staticAssetCount: number } }} 校验结果与摘要。
 */
export function validatePipelineManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return {
      valid: false,
      errors: ['清单根节点必须为 JSON 对象'],
      summary: { packageCount: 0, textureCount: 0, characterCount: 0, staticAssetCount: 0 },
    };
  }

  const hasSharedRoot = typeof manifest.sharedRoot === 'string' && manifest.sharedRoot.trim().length > 0;
  const packages = Array.isArray(manifest.packages) ? manifest.packages : [];
  const textures = Array.isArray(manifest.textures) ? manifest.textures : [];
  const characters = Array.isArray(manifest.characters) ? manifest.characters : [];
  const staticAssets = Array.isArray(manifest.staticAssets) ? manifest.staticAssets : [];

  packages.forEach((packageEntry, index) => {
    if (!packageEntry?.packagePath) errors.push(`packages[${index}] 缺少 packagePath`);
    if (!packageEntry?.extractDirectory && !(hasSharedRoot && packageEntry?.pack)) {
      errors.push(`packages[${index}] 缺少 extractDirectory（或在 sharedRoot 模式下缺少 pack）`);
    }
    if (!Array.isArray(packageEntry?.files) || packageEntry.files.length === 0) {
      errors.push(`packages[${index}] 的 files 必须为非空数组`);
    }
  });

  textures.forEach((textureEntry, index) => {
    if (!textureEntry?.source) errors.push(`textures[${index}] 缺少 source`);
    if (!textureEntry?.output && !(hasSharedRoot && textureEntry?.pack)) {
      errors.push(`textures[${index}] 缺少 output（或在 sharedRoot 模式下缺少 pack）`);
    }
    if (textureEntry?.optimize !== undefined) {
      validateTextureOptimizeSpec(textureEntry.optimize, `textures[${index}].optimize`, errors);
    }
  });

  characters.forEach((characterEntry, index) => {
    if (!characterEntry?.sourceFbx) errors.push(`characters[${index}] 缺少 sourceFbx`);
    if (!characterEntry?.outputGlb && !(hasSharedRoot && characterEntry?.name)) {
      errors.push(`characters[${index}] 缺少 outputGlb（或在 sharedRoot 模式下缺少 name）`);
    }
    if (characterEntry?.meshNames !== undefined) {
      if (
        !Array.isArray(characterEntry.meshNames) ||
        characterEntry.meshNames.length === 0 ||
        characterEntry.meshNames.some((meshName) => typeof meshName !== 'string' || !meshName.trim())
      ) {
        errors.push(`characters[${index}].meshNames 必须为非空字符串数组`);
      }
    }
    if (characterEntry?.animations !== undefined) {
      if (!Array.isArray(characterEntry.animations)) {
        errors.push(`characters[${index}].animations 必须为数组`);
      } else {
        characterEntry.animations.forEach((clipEntry, clipIndex) => {
          if (!clipEntry?.name || !clipEntry?.sourceFbx) {
            errors.push(`characters[${index}].animations[${clipIndex}] 必须包含 name 与 sourceFbx`);
          }
        });
      }
    }
  });

  staticAssets.forEach((staticEntry, index) => {
    if (!staticEntry?.sourceFbx) errors.push(`staticAssets[${index}] 缺少 sourceFbx`);
    if (!staticEntry?.outputGlb && !(hasSharedRoot && staticEntry?.pack)) {
      errors.push(`staticAssets[${index}] 缺少 outputGlb（或在 sharedRoot 模式下缺少 pack）`);
    }
  });

  return {
    valid: errors.length === 0,
    errors,
    summary: {
      packageCount: packages.length,
      textureCount: textures.length,
      characterCount: characters.length,
      staticAssetCount: staticAssets.length,
    },
  };
}

/**
 * 校验单个贴图压缩配置对象或配置数组（支持同时输出 JPG 与 WebP）。
 * @param {unknown} optimizeSpec - 优化配置。
 * @param {string} fieldPath - 字段路径（用于精准报错）。
 * @param {string[]} errors - 错误收集数组。
 */
function validateTextureOptimizeSpec(optimizeSpec, fieldPath, errors) {
  const specList = Array.isArray(optimizeSpec) ? optimizeSpec : [optimizeSpec];
  if (specList.length === 0) {
    errors.push(`${fieldPath} 不能为空数组`);
    return;
  }
  specList.forEach((spec, specIndex) => {
    const label = Array.isArray(optimizeSpec) ? `${fieldPath}[${specIndex}]` : fieldPath;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      errors.push(`${label} 必须为配置对象`);
      return;
    }
    const format = spec.format ?? 'jpg';
    if (!SUPPORTED_OPTIMIZE_FORMATS.has(format)) {
      errors.push(`${label}.format 仅支持 jpg 或 webp，实际为 ${format}`);
    }
    if (spec.maximumEdge !== undefined && (!Number.isFinite(spec.maximumEdge) || spec.maximumEdge <= 0)) {
      errors.push(`${label}.maximumEdge 必须为正数`);
    }
    if (spec.quality !== undefined && (!Number.isFinite(spec.quality) || spec.quality <= 0)) {
      errors.push(`${label}.quality 必须为正数`);
    }
  });
}

/**
 * 校验项目公共资产依赖清单（`assets.deps.json`），供按清单硬链接/拷贝同步与发版打包使用。
 * @param {unknown} dependenciesManifest - 依赖清单 JSON 对象。
 * @returns {{ valid: boolean, errors: string[], summary: { assetCount: number, mode: string } }} 校验结果。
 */
export function validateProjectAssetDependencies(dependenciesManifest) {
  const errors = [];
  if (!dependenciesManifest || typeof dependenciesManifest !== 'object' || Array.isArray(dependenciesManifest)) {
    return {
      valid: false,
      errors: ['依赖清单根节点必须为 JSON 对象'],
      summary: { assetCount: 0, mode: 'hardlink' },
    };
  }

  const mode = dependenciesManifest.mode ?? 'hardlink';
  if (!SUPPORTED_SYNC_MODES.has(mode)) {
    errors.push(`mode 仅支持 hardlink 或 copy，实际为 ${mode}`);
  }

  const assets = dependenciesManifest.assets;
  if (!Array.isArray(assets) || assets.length === 0) {
    errors.push('assets 必须为非空数组');
  } else {
    assets.forEach((assetSpec, index) => {
      if (typeof assetSpec === 'string') {
        if (!assetSpec.trim()) errors.push(`assets[${index}] 路径字符串不能为空`);
      } else if (assetSpec && typeof assetSpec === 'object' && !Array.isArray(assetSpec)) {
        if (!assetSpec.path && !assetSpec.id) {
          errors.push(`assets[${index}] 必须提供 path 或 id`);
        }
      } else {
        errors.push(`assets[${index}] 必须为路径字符串或对象`);
      }
    });
  }

  return {
    valid: errors.length === 0,
    errors,
    summary: {
      assetCount: Array.isArray(assets) ? assets.length : 0,
      mode,
    },
  };
}
