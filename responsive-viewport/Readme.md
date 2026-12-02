# responsive-viewport

视口适配模块。解决同一份游戏在手机竖屏、手机横屏、桌面窗口、Steam 全屏下都能正确铺满或留边。

## 目录职责

| 文件 | 职责 | 依赖 |
| --- | --- | --- |
| `ViewportLayout.js` | 纯计算：画布尺寸、缩放、留边、渲染分辨率、建议垂直视场角 | 无 |
| `ViewportListener.js` | 浏览器接入：监听尺寸变化、读取安全区、回调布局 | 只依赖同目录的纯计算 |

`ViewportLayout.js` 不碰 DOM，可以直接在 Node 里跑测试；引擎相关的事情一律不做。

## 两种呈现方式

| 方式 | 行为 | 适用 |
| --- | --- | --- |
| `letterbox` | 保持设计比例，整块画布缩放进视口，四周留边 | 想保证构图与设计稿一致时 |
| `expand` | 画布铺满视口，比例差异交给相机视场角补偿 | 想尽量用满屏幕时 |

## 契约

```js
import { resolveViewportLayout } from './ViewportLayout.js';

const layout = resolveViewportLayout({
  viewportWidth: 390,
  viewportHeight: 844,
  designWidth: 1280,
  designHeight: 720,
  mode: 'expand',
  devicePixelRatio: 3,
  maximumPixelRatio: 2,
  designVerticalFieldOfView: 70,
});
```

返回字段：

| 字段 | 含义 |
| --- | --- |
| `canvasWidth` / `canvasHeight` | 画布 CSS 尺寸 |
| `offsetLeft` / `offsetTop` | 留边偏移，留边模式才有意义 |
| `pixelRatio` | 已按上限截断的像素比 |
| `renderWidth` / `renderHeight` | 渲染分辨率（画布尺寸乘像素比） |
| `aspectRatio` | 实际比例 |
| `scale` | 相对设计尺寸的缩放 |
| `orientation` / `isPortrait` | 朝向判断 |
| `safeInsets` | 安全区四边内缩 |
| `suggestedVerticalFieldOfView` | 保持水平视野不变时建议的垂直视场角；未给设计视场角则为 `null` |

浏览器里这样接：

```js
import { createViewportListener } from './ViewportListener.js';

const stop = createViewportListener({
  element: document.getElementById('stage'),
  safeAreaProbe: document.getElementById('safe-area-probe'),
  designWidth: 1280,
  designHeight: 720,
  mode: 'expand',
  designVerticalFieldOfView: 70,
  onLayoutChange(layout) {
    renderer.setPixelRatio(layout.pixelRatio);
    renderer.setSize(layout.canvasWidth, layout.canvasHeight, false);
    camera.aspect = layout.aspectRatio;
    camera.fov = layout.suggestedVerticalFieldOfView ?? 70;
    camera.updateProjectionMatrix();
  },
});
```

安全区探针示例（这个值只能通过计算样式读到）：

```html
<div id="safe-area-probe" style="position:fixed;inset:0;pointer-events:none;
  padding:env(safe-area-inset-top) env(safe-area-inset-right)
          env(safe-area-inset-bottom) env(safe-area-inset-left)"></div>
```

## 验证

```powershell
node --test .\responsive-viewport\ViewportLayout.test.mjs
```

测试覆盖：横屏与竖屏的留边、铺满的比例换算、像素比截断、安全区补零、视场角反向补偿。

## 边界

1. 不负责画布元素本身的创建与样式，调用方自己决定放在页面的哪一层。
2. 不处理设备旋转动画、不做防抖节流；`ResizeObserver` 本身已经合并了同帧内的多次变化。
3. 不读取游戏内的任何状态，纯输入输出。
