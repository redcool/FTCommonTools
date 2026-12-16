# input-actions

把键盘、手柄、触控摇杆统一成同一套「动作」，游戏代码只读动作，不直接读按键与轴。

## 为什么需要它

键盘是离散按键，手柄是模拟轴与扳机，触控是拖拽向量——三者形状完全不同。
如果不统一，游戏里会散落大量 `if (key === 'KeyW')` 与 `gamepad.axes[0]`，换平台就要改一遍。

本模块把三者归一成九个动作，并在每次采样时给出「刚按下 / 刚抬起」的边缘事件。

## 目录职责

| 文件 | 职责 | 依赖 |
| --- | --- | --- |
| `ActionBindings.js` | 纯计算：动作名定义、默认绑定表、键盘与手柄原始读数换算 | 无 |
| `ActionSnapshot.js` | 纯计算：多来源合并、边缘检测、按下判定 | 只依赖 `ActionBindings.js` 的动作名 |
| `KeyboardInputSource.js` | 浏览器接入：维护按下的按键码集合 | 无 |
| `GamepadInputSource.js` | 浏览器接入：读取第一个已连接手柄 | 无 |
| `InputActionResolver.js` | 编排：每帧汇总各来源，产出动作快照 | 同目录四个文件 |
| `InputModifierPipeline.js` | L0 纯计算（零 DOM）：径向死区、鼠标尖峰钳制与响应曲线 | 无 |
| `InputTriggerProcessor.js` | L0 纯计算（零 DOM）：0ms 轻攻/蓄力、`DodgeOrSprint` Tap/Hold、`UseItemOrCycle` `<0.35s` 弹起喝药/`>=0.35s` 长按切药与动态宽容缓冲 | 无 |
| `InputAssistProfile.js` | L0 纯计算（零 DOM）：Pad `min>=600` 双手锁定 + 6 项设备分层可覆盖辅助（含 `autoJumpOnLedge`）与 JSON 导入导出 | 无 |
| `TouchGestureEngine.js` | L0 纯计算（零 DOM）：固定槽零 GC 单主钮触屏多指手势状态机（无灰区三态、`holdTargetFire >= 200ms`、周围与底缘快划翻滚、非战斗主钮点击穿透坐标） | 只依赖 `InputAssistProfile.js` |
| `InputMappingContextStack.js` | L0 纯计算（零 DOM）：7 层优先级输入上下文栈（含 `AIM_ZOOM(210)`、`WeaponCycleLeft/Right`、`UseItemOrCycle`）、零 GC 亚帧虚拟按钮锁存与同键冲突静态校验 | 同目录 L0 纯计算文件 |
| `index.js` | 统一只做重导出的薄门面 | 同目录模块 |

前两个文件不碰 DOM，可以直接在 Node 里测试。

## 动作清单

| 动作 | 类型 | 键盘默认 | 手柄默认 |
| --- | --- | --- | --- |
| `accelerate` | 模拟 0–1 | W / ↑ | A、RT |
| `brake` | 模拟 0–1 | S / ↓ | B、LT |
| `steer` | 模拟 -1–1 | A / D 或 ← → | 左摇杆 X 轴 |
| `drift` | 布尔 | 空格 | RB、X |
| `item` | 布尔 | E、左 Shift | LB、Y |
| `lookBack` | 布尔 | C | 无 |
| `pause` | 布尔 | Esc、P | Start |
| `mute` | 布尔 | M | 无 |
| `confirm` | 布尔 | Enter | A |

同概念只用一个名字：动作名、绑定表键名、游戏侧读取名保持一致。

## 契约

```js
import { createInputActionResolver } from './InputActionResolver.js';
import { ACTION_NAME } from './ActionBindings.js';

const input = createInputActionResolver({
  // 触控摇杆由调用方注入，本模块不 import floating-joystick
  analogSources: [
    () => {
      const state = joystick.getState();
      if (!state.active) return null;
      return {
        steer: state.horizontal,
        accelerate: Math.max(0, -state.vertical),
      };
    },
  ],
});

function frame() {
  const snapshot = input.sample();
  const throttle = snapshot.values[ACTION_NAME.accelerate];
  const steering = snapshot.values[ACTION_NAME.steer];
  if (snapshot.justPressed.includes(ACTION_NAME.item)) useItem();
  requestAnimationFrame(frame);
}
```

快照结构：

| 字段 | 含义 |
| --- | --- |
| `values` | 本帧全部动作值，模拟为数字、布尔为 `true/false` |
| `justPressed` | 本帧刚按下的动作名数组 |
| `justReleased` | 本帧刚抬起的动作名数组 |
| `isHeld(name)` | 按阈值判断某动作是否处于按下 |

辅助函数：`hasJustPressed(snapshot, name)`、`hasJustReleased(snapshot, name)`。

## 与 floating-joystick 的分工

两个模块**互不引用**，由游戏做组装根：

| 模块 | 负责 |
| --- | --- |
| `floating-joystick` | 手指按下的原点、拖拽向量、死区、摇杆头偏移 |
| `input-actions` | 把摇杆向量与键盘、手柄合并成动作，并产生边缘事件 |

`floating-joystick` 的 Readme 也明确写了它「不处理键盘按键，调用方自行合并」，本模块正是那个调用方。

## 验证

```powershell
node --test .\input-actions\ActionSnapshot.test.mjs .\input-actions\UnifiedInputSystem.test.mjs
```

测试覆盖：双键位映射、左右同时按住归零、扳机模拟量与半程阈值、多来源合并与钳制、边缘事件只触发一次、模拟动作阈值判定、绑定表可替换。

## 边界

1. 不绘制任何界面，摇杆图形与按键提示由游戏自己画。
2. 不接管 pointer 事件，触控交由 `floating-joystick` 或游戏自己处理。
3. 不做按键长按连发、不做组合键、不做宏。
4. 手柄只读第一个已连接设备；多设备与热插拔的界面提示不在本模块范围。
