// ManifestContract.js — Synty / FBX -> GLB 资产导出清单的纯逻辑校验器（零渲染依赖，可在 Node 独立测试）。

/**
 * 校验资产导出清单对象是否符合 synty-glb-pipeline 契约。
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

  const packages = Array.isArray(manifest.packages) ? manifest.packages : [];
  const textures = Array.isArray(manifest.textures) ? manifest.textures : [];
  const characters = Array.isArray(manifest.characters) ? manifest.characters : [];
  const staticAssets = Array.isArray(manifest.staticAssets) ? manifest.staticAssets : [];

  packages.forEach((packageEntry, index) => {
    if (!packageEntry?.packagePath) errors.push(`packages[${index}] 缺少 packagePath`);
    if (!packageEntry?.extractDirectory) errors.push(`packages[${index}] 缺少 extractDirectory`);
    if (!Array.isArray(packageEntry?.files) || packageEntry.files.length === 0) {
      errors.push(`packages[${index}] 的 files 必须为非空数组`);
    }
  });

  textures.forEach((textureEntry, index) => {
    if (!textureEntry?.source) errors.push(`textures[${index}] 缺少 source`);
    if (!textureEntry?.output) errors.push(`textures[${index}] 缺少 output`);
  });

  characters.forEach((characterEntry, index) => {
    if (!characterEntry?.sourceFbx) errors.push(`characters[${index}] 缺少 sourceFbx`);
    if (!characterEntry?.outputGlb) errors.push(`characters[${index}] 缺少 outputGlb`);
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
    if (!staticEntry?.outputGlb) errors.push(`staticAssets[${index}] 缺少 outputGlb`);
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
