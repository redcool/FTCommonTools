// index.js — FTCommonTools/scene-grid-ir 统一薄门面（仅重导出，零跨模块 import，零 DOM/Three.js 依赖）。

export {
  ALLOWED_L0_UNITS,
  L0_CELL_TYPES,
  L1_COVER_HEIGHTS,
  L1_UNIT_METERS,
  L2_UNIT_METERS,
  SCENE_GRID_IR_SCHEMA_VERSION,
  WALKABLE_L0_CELL_TYPES,
  buildL0WalkableGraph,
  createSceneGridIRTemplate,
  findL0ShortestPath,
  normalizeL0Cell,
  validateL0Connectivity,
  validateSceneGridIR,
} from './SceneGridSchemaAndValidator.js';

export {
  evaluateDeterministicNoise3D,
  evaluateSdfOperations,
  evaluateSdfPrimitive,
  extractMarchingSquaresContours,
  extractSparseSdfSurfaceMesh,
  sdfSmoothSubtract,
  sdfSmoothUnion,
} from './SdfMarchingCubesAndSquares.js';

export {
  buildCameraAntiClipShell,
  compileSceneGridIR,
  computeRotatedWorldAabb,
} from './SceneGridFourWayCompiler.js';
