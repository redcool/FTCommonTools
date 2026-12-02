# floating-joystick

全屏浮动虚拟摇杆模块。让同一份游戏在 PC 端（鼠标按住拖动）与手机端（单指触屏拖动）保持完全一致的纯摇杆操控手感。

## 目录职责

| 文件 | 职责 | 依赖 |
| --- | --- | --- |
| `JoystickMath.js` | 纯计算：死区裁剪、最大半径钳制、平滑起步归一化向量与摇杆头偏移 | 无 |
| `FloatingJoystickListener.js` | 浏览器接入：监听 Pointer 事件并维护单指/单鼠标拖动状态 | 只依赖同目录 `JoystickMath.js` |

`JoystickMath.js` 不碰 DOM，可直接运行 Node 单元测试；不依赖任何渲染引擎。

## 契约

### 纯计算

```js
import { resolveJoystickVector } from './JoystickMath.js';

const result = resolveJoystickVector({
  originX: 200,
  originY: 400,
  currentX: 254,
  currentY: 400,
  maximumRadiusPixels: 54,
  deadZonePixels: 6,
});
```

返回字段：

| 字段 | 含义 |
| --- | --- |
| `active` | 是否处于按下拖曳状态 |
| `horizontal` / `vertical` | 归一化方向分量，范围 `[-1, 1]` |
| `magnitude` | 推杆强度，范围 `[0, 1]` |
| `knobOffsetX` / `knobOffsetY` | 摇杆头相对按下原点的显示偏移（CSS 像素） |

### 浏览器接入

```js
import { createFloatingJoystickListener } from './FloatingJoystickListener.js';

const joystick = createFloatingJoystickListener({
  element: document.getElementById('game-canvas'),
  maximumRadiusPixels: 54,
  deadZonePixels: 6,
  onInteractionStart() {
    audio.unlock();
  },
});

const state = joystick.getState();
```

## 验证

```powershell
node --test .\floating-joystick\JoystickMath.test.mjs
```

测试覆盖：死区内归零、最大半径钳制、对角线单位长度保持、平滑起步强度与静止快照。

## 边界

1. 不负责绘制摇杆 DOM 或 Canvas 图形，只提供位置与偏移数据。
2. 不处理键盘按键（调用方可自行合并 `WASD` 与本模块输出）。
3. 多点触控时锁定首个按下的指针，防止误触跳动。
