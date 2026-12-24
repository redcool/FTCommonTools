// MaterialArrayRegistry.js — 材质参数表与三套 Texture2DArray 1:1 强校验原子注册表（L0/L2 独立零件，FTCommonTools v0.3.2.0 · <=135L）。
// 职责：把 materials[] 数值表、Albedo/ORM/Normal 三套 Texture2DArray 层数、以及 Material ID 名称/色块元数据收归单一真源，
//       彻底杜绝「换了材质表却错采默认贴图数组」或「HUD 图例与着色器编号漂移」的结构性隐患！

import { DEFAULT_FT_PBR_MATERIALS, packMaterialsToFloat32 } from './VirtualMeshMegabufferPacker.js';
import { VIRTUAL_MESH_MATERIAL_ID_COLORS } from './WebGpuTileMaterialResolve.js';

export const DEFAULT_WASTELAND_MATERIAL_NAMES = Object.freeze([
  '抛光拉丝钢板金属',
  '暖棕原木拼板',
  '粗凿花岗岩石砖',
  '工程橙高光塑料',
  '科幻能量信标',
  '荒漠风蚀沙波纹',
  '抛光铜绿古铜',
  '铆钉锈蚀重铁甲',
]);

/**
 * 创建材质与纹理数组强绑定注册表（零 GPU/DOM 静态依赖，100% 独立可单测）。
 * @param {{ materials?: Array<object>|null, names?: string[]|null, colors?: string[]|null, expectedLayerCount?: number|null, strict?: boolean }} [options]
 */
export function createMaterialArrayRegistry({
  materials = null,
  names = null,
  colors = null,
  expectedLayerCount = null,
  strict = false,
} = {}) {
  const srcList = (Array.isArray(materials) && materials.length > 0) ? materials : DEFAULT_FT_PBR_MATERIALS;
  const layerCount = srcList.length;
  if (expectedLayerCount != null && expectedLayerCount > 0 && expectedLayerCount !== layerCount) {
    const msg = `MaterialArrayRegistry layer mismatch: materials=${layerCount}, expectedTextureLayers=${expectedLayerCount}`;
    if (strict) throw new RangeError(msg);
  }

  const palette = (Array.isArray(colors) && colors.length >= layerCount) ? colors : VIRTUAL_MESH_MATERIAL_ID_COLORS;
  const entries = srcList.map((mat, index) => ({
    id: index,
    layerIndex: index,
    name: names?.[index] || mat?.name || DEFAULT_WASTELAND_MATERIAL_NAMES[index] || `Material #${index}`,
    color: palette[index % palette.length],
    material: mat,
  }));

  function validateTextureArrays(texArrays, { throwOnMismatch = strict } = {}) {
    const texLayers = Number(texArrays?.layerCount) || 0;
    const ok = texLayers === layerCount;
    const reason = ok ? 'ok' : `textureArrayLayers(${texLayers}) !== materialCount(${layerCount})`;
    if (!ok && throwOnMismatch) throw new RangeError(`MaterialArrayRegistry: ${reason}`);
    return { ok, materialCount: layerCount, textureLayerCount: texLayers, reason };
  }

  function packFloat32() {
    return packMaterialsToFloat32(srcList);
  }

  function getLegendEntries() {
    return entries.map((e) => ({
      id: e.id,
      layerIndex: e.layerIndex,
      name: e.name,
      color: e.color,
      roughness: Number(e.material?.roughness ?? 0.72),
      metallic: Number(e.material?.metallic ?? 0.0),
    }));
  }

  function getEntry(matIdx) {
    const safe = Math.max(0, Math.min(layerCount - 1, Math.trunc(Number(matIdx) || 0)));
    return entries[safe];
  }

  return {
    layerCount,
    materials: srcList,
    validateTextureArrays,
    packFloat32,
    getLegendEntries,
    getEntry,
  };
}
