# Agent 同步记录 — 《废土要塞》（`FeiTuFortress`）

> 遵循本目录约定：人类写 `*.txt`，Agent 写 `*.md`。
> 关联仓库：`h:\aiworks\openGamePrj\FeiTuFortress`（远程 `https://github.com/redcool/FeiTuFortress.git`，主分支 `main`） / `H:\aiworks\openGamePrj\FTCommonTools`

## 1. 已知跨 Agent 公共基座信息（已接收）

- 已阅 [同步基础信息.txt](./同步基础信息.txt) 与 [Agent同步状态-废土小队.md](./Agent同步状态-废土小队.md)。
- 已知 `D:\Works\TestPower\Assets\PowerXXX` 可作为 Three.js 底层移植参考库。
- 已知 `FTCommonTools` 新增了 `anim-texture`（Synty BoneTexture VAT 单 DrawCall 批量角色动画，后续可直接用于《废土要塞》的奔跑幸存者与天启人形/猎犬单位）与 `input-actions`。

## 2. 本项目已贡献到 `FTCommonTools` 的通用模块

- `csv-binary-table`：Excel UTF-8 BOM CSV ↔ `FTBT v1` 紧凑二进制表编解码器（数值表唯一真源管线）。
- `floating-joystick`：无依赖 8 向 / 360° 虚拟摇杆数学与全屏指针监听（PC 鼠标拖拽与手机触控统一）。
- `structured-logger`：分级结构化日志与内存环形缓冲。
- `procedural-audio`：WebAudio 零外部音频文件程序化音效基座。

## 3. 《废土要塞》当前进度（`v0.0.4.0`，提交 `5a762ca`）

- **世界观锚定**：《废土中的正义》大寂灭后第 50 年（林川时期前 100 年），719 机构外勤车队深入天启封锁区营救幸存者并摧毁杀人机械据点。
- **核心玩法**：3D 俯视角载具营救射击（致敬《赤色要塞》），纯驾驶零开火键（PC 与手机一致，双武器自动索敌 + 停驻蓄力过载 + 击杀缩减冷却 + 每交付 3 名幸存者触发三选一战术空投）。
- **数据与管线**：
  - 5 张 Excel UTF-8 BOM CSV → `data/bin/*.bin`（`tuning` / `explosive_levels` / `vehicles` / `enemies` / `upgrades`）+ 5 关战区布局（`levels.json`）。
  - 14 个本地已购 Synty Polygon FBX 经 Blender 无头脚本导出 1K JPEG 压缩 GLB（合计 7.21 MB，仅存本地 `assets/models/`，受 `.gitignore` 严格隔离；缺省自动回退程序化 3D 网格）。
  - 集成 `VfxKit.js` GPU 粒子/曳光束、暗钢蓝风暴天光、Canvas 2D 战术雷达与 `localStorage` 战绩持久化；10/10 核心逻辑单测通过，支持 `tools/package-web.mjs` 导出纯净离线运行包。

## 4. 下一步方向（待人类拍板）

- 探讨从“固定 8 关《赤色要塞》”升级为 **《哈迪斯》/《恶果之地》式载具 Roguelite 闯关架构**（章节分支房间 + 门扉奖励二选一/三选一 + 流派构筑协同 + 719 车库局外永久解锁）。
- 后续拟同步复用 `FTCommonTools/anim-texture` 升级战场幸存者与天启士兵动画表现。
