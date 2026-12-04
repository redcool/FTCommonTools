# world-streaming

零引擎耦合的 **100×100 大世界流式加载（田字 2×2 / 井字 3×3 双模式）与整格原点漂移**通用模块。

## 设计约束

- 逻辑坐标统一使用双精度（JS `number` / IEEE-754 float64），确保万米级大世界无精度退化。
- 渲染坐标相对 `originChunkCoordinate` 保持在原点附近；超过滞回阈值（默认 `75m`）时严格按 `chunkSizeMeters` 整数倍执行整格漂移。
- 支持两种流式切块模式：
  - `gridMode: 'quad2x2'`（**田字 2×2 轻量模式**）：按玩家在区块内的四象限位置 + 中心线滞回边距（默认 `quadHysteresisMeters = chunkSizeMeters * 0.1`）动态维持最多 **4 块**加载；跨区块边界时活跃集合完全连续、零瞬时卸载抖动，相比 3×3 显著降低显存与几何负载。
  - `gridMode: 'grid3x3'`（**井字 3×3 兼容模式，默认**）：加载半径与卸载半径分离（默认 `loadRadiusChunks = 1`，`unloadRadiusChunks = 2`），保持向下兼容。
- 不依赖任何渲染引擎，业务侧仅需通过回调注入具体加载、卸载和平移实现。

## 对外导出

- `WorldStreamingMath.js`：`WORLD_STREAMING_GRID_MODES`、`createWorldStreamingConfig`、`formatChunkKey`、`parseChunkKey`、`isChunkWithinWorldBounds`、`logicalToChunkCoordinate`、`logicalToRenderPosition`、`renderToLogicalPosition`、`getChunkOriginRenderPosition`、`evaluateOriginShift`、`planChunkStreamingDelta`、`evaluateQuadDirection`、`planQuad2x2StreamingDelta`
- `WorldStreamingOrchestrator.js`：`createWorldStreamingOrchestrator`

## 验证

```powershell
node --test .\world-streaming\WorldStreaming.test.mjs
```
