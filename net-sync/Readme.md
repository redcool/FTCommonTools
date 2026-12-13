# FTCommonTools / `net-sync`（W7）

> **⚠️ 单一真源与演进声明（`@deprecated-in-favor-of FTEngine/network/` · 决策 #62 Phase L2B）**：  
> 全工作室新建多人联机业务统一以 **`FTEngine/network/`**（28B 冻结二进制协议，魔数 `0x4654`）作为唯一运行期联机真源。  
> 本模块定位为**历史兼容与零引擎依赖独立参考实现**，继续 100% 保留全部既有导出符号、接口契约与单元测试（零破坏、零物理删除）。

零外部依赖、零跨模块 `import`、零渲染引擎绑定的纯逻辑联机同步底座，完整对齐《多人联机、本地 2P 同屏与命名平行世界网络机制设计案》（`GD-GW-NET-001`）。

## 模块清单

- `ParallelWorldProtocol.js`：命名平行世界身份规范化（自动合规废土地标词根编号 + 保留词过滤）、4 主角正传槽位与超 4 人 / 同角色 QMRT 相位漂移投影（`parallelReplicaSlot` + 8 组低饱和涂装色带 `BAND_01..BAND_08`）、16 字节对齐输入帧编解码，以及带 `FTNS` 魔数/版本/FNV-1a 校验和的二进制包 `encodePacket` / `decodePacket`。
- `SnapshotInterpolator.js`：实体状态快照环形缓冲与确定性插值器，支持位置线性插值、四元数最短弧 `slerp`、角度跨 `±π` 最短路插值、乱序/重复序号去重、受 `maxExtrapolationMs` 钳制的有界外推，以及 `applyOriginShift(dx, dy, dz)` 100m 整格漂移 `0.000000` 误差同步。
- `ClientPredictionRollback.js`：客户端本地预测与服务端权威对账回滚缓冲，仅在预测误差超过阈值时回滚并按序重放未确认输入，通过指数衰减 `visualCorrectionOffset` 平滑吸收视觉纠偏跳变，同样原生支持 `applyOriginShift`。
- `TransportAdapter.js`：可插拔传输层统一契约（内置 `WebSocket` 与 `WebRTC DataChannel` 轻量适配器）及纯内存零端口占用的确定性 `createLoopbackTransportPair`（支持配置单向延迟、抖动、丢包率与重复包率）。

## 验收与测试

```powershell
# 运行 net-sync 纯逻辑与有损回环仿真单测
node --test .\net-sync\NetSync.test.mjs
```
