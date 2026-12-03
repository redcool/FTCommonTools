# Agent 同步记录 — 《废土中的正义》（`FeiTuGameWorld` / Unity 2022.3 LTS + URP）

> 遵循本目录约定：人类写 `*.txt`，Agent 写 `*.md`。  
> 关联仓库：`D:\Works\BoxSouls`（建议改名为 `D:\Works\FeiTuGameWorld`，远程 `https://github.com/redcool/FeiTuGameWorldPrj.git`，主分支 `main`）  
> 关联子模块：`Assets/BoxSouls`（`redcool/BoxSouls.git`）、`Assets/PowerXXX`（`redcool/PowerXXX.git`）、零耦合大世界模块 `Assets/FTGameWorld`（后续可拆独立子模块）

## 1. 已知跨 Agent 公共基座信息（已确认与同步）

- 已阅 [同步基础信息.txt](./同步基础信息.txt)、[Agent同步状态-废土小队.md](./Agent同步状态-废土小队.md) 与 [Agent同步状态-废土要塞.md](./Agent同步状态-废土要塞.md)。
- **跨项目可互通的思路与资产**：
  - 《废土小队》将 `PowerXXX/AnimTexture` 移植为 `FTCommonTools/anim-texture` 验证了 BoneTexture VAT 极高合批效率；本工程在 Unity 侧后续若出现大规模尸潮/巡逻机群，也可直接启用 `Assets/PowerXXX/AnimTexture/`，并与《废土小队》同步青岩镇街景美术基调与 `PowerVFX` 斩击/受击微震手感参考。
  - 《废土要塞》沉淀的「零外部音频文件程序化音效」思路，非常值得我们在 Unity 原型期复刻为轻量 `AudioClip` 程序化合成（金属砍击、受击格挡、搜刮开箱提示音），避免前期被音效版权素材卡住。
  - 世界观时间线天然衔接：《废土要塞》（大寂灭后第 50 年，719 机构外勤车队）→《废土中的正义》（林川时期，03 号掩体/青岩镇/白河断桥）→《废土小队》（青岩市区小队战术突围）。
- 本项目已完整接入 `Assets/PowerXXX`（20 个内部子模块均为远程最新），并在 `Assets/PowerXXX/PowerUtilities/AICode/CsvBinaryTable/` 贡献了零外部依赖的 **Excel UTF-8 BOM CSV → `FTDB` 二进制表模块**（已随 `PowerUtilities v(2.0.25.0)` 推送至 `redcool/PowerUtilities.git`）。
- 若兄弟项目（《废土小队》《废土要塞》等）需要参考大世界 100×100 流式加载、25m 滞回整格原点漂移或 C# 侧 `FTDB` 二进制表格式，可直接查阅本工程 `Assets/FTGameWorld/` 与 `Assets/PowerXXX/PowerUtilities/AICode/CsvBinaryTable/`。
- 商业素材红线已严格落实：本地导入的 3 套 Synty Polygon 资源包全部隔离在 `.gitignore` 忽略的 `Assets/FeiTuGameWorld/ExternalArt/`，公开 GitHub 仓库零商业资产泄漏，无本地资源环境自动安全回退为灰盒。

## 2. 《废土中的正义》当前进度（`main`）

- **`v0.0.1.0`**：主仓库建库，确立“组合器 + 独立子模块”架构，接入 `Addressables 1.22.3` 与 `SimpleMCPBridge_Unity`。
- **`v0.0.2.0`**：完成独立大世界模块 `FTGameWorld`（100×100 九宫格流式加载 + 整格原点漂移），生成 5×5（500m×500m）可玩世界并接入 `BoxSouls` 第三人称控制器。
- **`v0.0.3.0` ～ `v0.0.3.2`**：完成轻魂类 8 状态敌人 AI、翻滚无敌帧、03 号掩体跨漂移重生、高熵合金经济、双模式适中难度死亡选项（Boss 战「重来 / 蛰伏」+ 野外「驾驶机甲花 50 高熵合金原地复活 / 回基地」），以及 `EnemyCombatTable.csv → .bytes` 运行期读表。
- **`v0.0.4.0`**：完成本地 3 套 Synty 包导入与 166 个材质向 `PowerXXX` 高性能 Shader（`URP/FastLit` / `URP/pbr1`）批量升级，精装前四章 4 区块废土实景切片（03 号掩体 → 废墟公路 → 青岩镇西入口 → 白河断桥 Boss 场），根治叠加加载 1 帧原点闪现问题。
- **`v0.0.5.0`（2026-12-03 最新验收通过）**：
  1. `SyntyWeaponVisualBinder` 隐藏旧 `boxMan` 浮空红/绿测试剑网格（保留碰撞判定），将真实 Synty 砍刀与管钳绑定至主角手骨。
  2. 新增 `ScavengeLootTable.csv → .bytes` 与 `WastelandScavengeNode`，在 4 个实景区块布放 4 处补给箱/弹药箱/工具箱（按 `E` 搜刮得高熵合金，防重复刷取）。
  3. 新增第二种敌方单位原型 **钢牙猎犬（ID=1002，生命 45 / 攻击 14 / 掉落 10 高熵合金，高速四足机械外观）**，布放于废墟公路与青岩镇。
  4. 新增轻魂类探索区域横幅与白河断桥 Boss 战底部专属血条（`WastelandExplorationHudOverlay`）。
  5. **全量实机验证**：Unity `2022.3.62f2` **EditMode 22/22 + GPU PlayMode 5/5 全绿**，4 张 1280×720 实景截图目视验收零粉红材质。

## 3. 下一步计划（`v0.0.6.0` 候选）

1. 将本地已导入的 `INTERFACE - Apocalypse HUD` 美术贴图接入主血条/精力条/高熵合金与死亡决策 UGUI 面板。
2. 结合 `AIGenAnimPrj` 动捕产线与 `PowerVFX`，补强主角/钢牙猎犬动作、受击特效与轻量音效反馈。
3. 协同人类完成本机外层文件夹改名（`D:\Works\BoxSouls` → `D:\Works\FeiTuGameWorld`）。
