// index.js — FTCommonTools/net-sync 统一聚合导出入口（W7 联机快照插值、预测回滚、命名平行世界协议与可插拔传输层）。
//
// @deprecated-in-favor-of FTEngine/network/
// 单一真源声明（决策 #62 Phase L2B）：
//   全工作室新建联机业务统一采用 FTEngine/network/（28B 冻结二进制协议，魔数 0x4654）。
//   本模块保留为历史兼容与独立零依赖纯逻辑参考实现，100% 保持全部既有导出与单测兼容，严禁物理删除。

export * from './ParallelWorldProtocol.js';
export * from './SnapshotInterpolator.js';
export * from './ClientPredictionRollback.js';
export * from './TransportAdapter.js';
