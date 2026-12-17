// index.js — FTCommonTools/scene-graph 统一聚合导出入口（Unity 风格零 Three 依赖组件化对象层 + Hybrid SoA 连续存储底座）。

export {
  DenseSoAStore,
  SOA_ALIGNMENT_BYTES,
  alignByteLength16,
  createDenseSoAStore,
} from './DenseSoAStore.js';
export { TransformSoAStore, createTransformSoAStore } from './TransformSoAStore.js';
export { Transform, createTransform } from './Transform.js';
export { Component, createComponent } from './Component.js';
export { GameObject, createGameObject } from './GameObject.js';
export { SceneGraphWorld, createSceneGraphWorld } from './SceneGraphWorld.js';
