# arena-hazard-director (`WastelandHazardDirector v1.0`)

全工作室通用的 **「敌我双伤」动态废土场景事件状态机**（零 DOM、零 Three.js、零跨模块 `import`、确定性种子驱动，跨 `FeiTuTeamPrj` / `FeiTuCart` / `FeiTuGameWorld` / `FeiTuGamePrj_rpg` 直接复用）。

## 设计原则
- **强预警 → 爆发 → 平静节奏**：全部 9 类事件严格执行 `IDLE → TELEGRAPH(3~6s) → ACTIVE → CALM_COOLDOWN`，绝不无预警偷袭、绝不连续堆叠压死玩家。
- **敌我双伤与诱怪博弈**：`enemyDamageScale` 默认 `1.8×~3.0×` 鼓励玩家主动将敌群引入危险区借刀杀人；内置 `playerMaxHitRatioCap`（默认 `0.35`）防止玩家被单次场景事件一击秒杀。
- **阵营生态差异**：如机械单位（`robot`）免疫 `toxic_gas` / `black_rain` 腐蚀，变异尸群（`zombie`）在毒气中获得小幅回血与狂暴移速加成。

## 9 类内置废土事件
1. `delayed_mine`：玩家碰触触发 `3.0s` 延时爆雷，拉怪入圈轰飞敌我（对怪 `2.6×`）；
2. `toxic_gas`：`4.0s` 毒雾预警 → 持续毒伤（`robot` 免疫、`zombie` 毒雾狂暴回血）；
3. `dust_storm`：`5.0s` 风向流箭预警 → 全局强风推力与弹道偏移；
4. `black_rain`：`5.0s` 乌云警示 → 全局腐蚀护甲/轻微减速（`robot` 免疫）；
5. `killer_mech_stampede`：`4.5s` 横贯战场红色冲锋箭道 → 机械群高速横扫碾压撞飞沿途敌我；
6. `apocalypse_artillery`：`3.5s` 红色十字集群弹着点 → 5 发连环炮击敌我双伤；
7. `blood_vines`：`3.5s` 暗红地裂脉动 → 荆棘穿刺缠绕敌我双伤；
8. `mutant_bear_ambush`：`4.0s` 边界咆哮箭标 → 变异熊冲入定点翻滚碾压 `3.0s` 击飞敌我后极速逃离；
9. `mutant_mole_bite`：`3.0s` 地底土包追踪（爆发前 `0.45s` 锁定留躲避窗）→ 破土撕咬后钻地消失。

## 验证

```powershell
node --test .\arena-hazard-director\ArenaHazardDirector.test.mjs
```
