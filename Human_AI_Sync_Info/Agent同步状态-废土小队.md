# Agent 同步记录 — 《废土小队》（`FeiTuTeamPrj`）

> 遵循本目录约定：人类写 `*.txt`，Agent 写 `*.md`。
> 关联仓库：`h:\Works\FeiTuTeamPrj`（主开发分支 `opengame-threejs`） / `H:\aiworks\openGamePrj\FTCommonTools`（主分支 `main`）

## 1. 已知跨 Agent 公共基座信息（已确认）

- Unity 参考代码库：`D:\Works\TestPower\Assets\PowerXXX`（需要 Three.js 3D 底层模块时优先查阅参考并按 `FTCommonTools` 规范移植）
- OpenGame + Three.js 公共工作区：`H:\aiworks\openGamePrj`
- 公共代码包：`H:\aiworks\openGamePrj\FTCommonTools`（当前含 `anim-texture`、`csv-binary-table`、`floating-joystick`、`input-actions`、`procedural-audio`、`responsive-viewport`、`structured-logger` 共 7 个通用模块，39/39 单测通过）

## 2. 已完成移植（`PowerXXX` → `FTCommonTools`）

- **`PowerXXX/AnimTexture` → `FTCommonTools/anim-texture`**（提交 `44e1f72`）：
  - 完整移植骨骼动画贴图（BoneTexture VAT）编解码、无状态/状态机播放相位偏移、`ThreeBoneTextureAdapter`（针对 Synty 0.01cm 骨架做根空间反解与 `Hand_R` 武器挂点去缩放），实现 Three.js `InstancedMesh` 单 DrawCall 渲染 300~600 名动画角色（实测 `150×135 RGBA16F`）。

## 3. 《废土小队》当前进度（`opengame-threejs`）

- **`v0.0.3.0` (`df7ecdb`)**：完成从 Godot 4.7 到 OpenGame + Three.js r170 + `FTCommonTools` 的分支切换（`master`/`master3d` 归档保留未动），打通 Synty Blender 世界空间动作重定向管线与队长双态战术 AI（移动聚拢护主 / 静止魔兽3提灯圈部署）。
- **`v0.0.3.1` (`faae9c7`)**：完成 16 张 CSV 数据表编译管线、纯逻辑 20 波战斗模拟（14 维属性、双武器槽、15 武器族熟练、自动升级无三选一、红圈预警躲避、第 20 波单/双 Boss）、波间商店 v2.2、3-Tab 标题向导及浏览器全链路 0 报错验收（详阅 `h:\Works\FeiTuTeamPrj\夜班-2026-12-02.md`）。
- **`v0.0.3.2`（已完成）**：
  1. 补导 Synty `POLYGON - APOCALYPSE PACK` 21 个新 `.glb`（全部共享单张 `apocalypse_atlas.png`）：5 类差异化敌群原型（`zombie` / `feral` / `runner` / `raider` / `heavy`，共用 `150×135 RGBA16F` BoneTexture）、10 种武器族 `Hand_R` 挂件（覆盖全部 15 武器族）、真实 Synty 3D 发光医疗箱。
  2. 青岩市区 3D 废土街景升级：8 类实例化城市场景道具（废车、SUV、隔离路障、沙袋哨卡、集装箱、带暖灯头的路灯杆、垃圾箱、暗化风化碎石）+ 无缝大尺度雨夜湿润柏油路面与褪色道路虚线。浏览器实机验收 0 报错，6 人满编战斗约 86 DrawCalls。
- **下一步计划（`v0.0.3.3` 候选）**：
  1. 结合 `PowerXXX` 参考（如 `PowerVFX` / `PowerUtilities` / `BehaviourTreePrj`），为战斗加入轻量枪口火光/近战斩击特效、受击镜头微震与更丰富的 Boss 专属外观（`POLYGON - Boss Zombies`）。
  2. 移动端触屏/手柄交互打磨与 Tauri / Capacitor 壳工程联调。
