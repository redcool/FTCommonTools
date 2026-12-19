// index.js — FTCommonTools/arena-hazard-director 统一薄门面（仅重导出，零跨模块 import，零 DOM/Three.js 依赖）。

export {
  HAZARD_IDS,
  HAZARD_PHASE,
  WASTELAND_HAZARD_CATALOG,
  getHazardDefinition,
  listScheduledHazardIds,
  resolveFactionHazardModifier,
  validateHazardCatalog,
} from './HazardCatalogAndPresets.js';

export { createWastelandHazardDirector } from './WastelandHazardDirector.js';
