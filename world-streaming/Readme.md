# world-streaming

零引擎耦合的 **100×100 大世界九宫格流式加载与整格原点漂移**通用模块（移植自《废土中的正义》`FTGameWorld` 引擎层）。

## 设计约束

- 逻辑坐标统一使用双精度（JS `number` / IEEE-754 float64），确保万米级大世界无精度退化。
- 渲染坐标相对 `originChunkCoordinate` 保持在原点附近；超过滞回阈值（默认 `75m`）时严格按 `chunkSizeMeters` 整数倍执行整格漂移。
- 加载半径与卸载半径分离（默认 `loadRadiusChunks = 1` 九宫格，`unloadRadiusChunks = 2` 滞回防抖），避免在区块边界往复移动时高频卸载/重载。
- 不依赖任何渲染引擎，业务侧仅需通过回调注入具体加载、卸载和平移实现。

## 对外导出

- `WorldStreamingMath.js`：`createWorldStreamingConfig`、`formatChunkKey`、`parseChunkKey`、`isChunkWithinWorldBounds`、`logicalToChunkCoordinate`、`logicalToRenderPosition`、`renderToLogicalPosition`、`getChunkOriginRenderPosition`、`evaluateOriginShift`、`planChunkStreamingDelta`
- `WorldStreamingOrchestrator.js`：`createWorldStreamingOrchestrator`

## 验证

```powershell
node --test .\world-streaming\WorldStreaming.test.mjs
```
