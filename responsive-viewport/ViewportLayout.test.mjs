// ViewportLayout 的单元测试。只测纯计算，不碰 DOM。
// 运行：node --test .\responsive-viewport\ViewportLayout.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveViewportLayout,
  recommendVerticalFieldOfView,
  normalizeInsets,
  PRESENTATION_MODE,
} from './ViewportLayout.js';

const close = (actual, expected, tolerance = 0.01) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `期望 ${expected}，实际 ${actual}`);

test('留边模式：16:9 视口铺满设计尺寸的两倍', () => {
  const layout = resolveViewportLayout({
    viewportWidth: 2560,
    viewportHeight: 1440,
    designWidth: 1280,
    designHeight: 720,
    mode: PRESENTATION_MODE.letterbox,
  });
  close(layout.canvasWidth, 2560);
  close(layout.canvasHeight, 1440);
  close(layout.offsetLeft, 0);
  close(layout.offsetTop, 0);
  close(layout.scale, 2);
  assert.equal(layout.orientation, 'landscape');
});

test('留边模式：竖屏视口按宽度铺满，上下留边', () => {
  const layout = resolveViewportLayout({
    viewportWidth: 390,
    viewportHeight: 844,
    designWidth: 1280,
    designHeight: 720,
  });
  close(layout.canvasWidth, 390);
  close(layout.canvasHeight, 390 * (720 / 1280));
  close(layout.offsetLeft, 0);
  close(layout.offsetTop, (844 - 219.375) / 2);
  // 留边时画布仍是设计比例，所以画布朝向是横屏；设备朝向才是竖屏。
  assert.equal(layout.orientation, 'landscape');
  assert.equal(layout.isPortrait, false);
  assert.equal(layout.viewportOrientation, 'portrait');
  assert.equal(layout.isViewportPortrait, true);
});

test('铺满模式：画布等于视口，比例由相机补偿', () => {
  const layout = resolveViewportLayout({
    viewportWidth: 390,
    viewportHeight: 844,
    designWidth: 1280,
    designHeight: 720,
    mode: PRESENTATION_MODE.expand,
  });
  close(layout.canvasWidth, 390);
  close(layout.canvasHeight, 844);
  close(layout.offsetLeft, 0);
  close(layout.offsetTop, 0);
  close(layout.aspectRatio, 390 / 844);
});

test('像素比被上限截断，渲染分辨率按截断后的值计算', () => {
  const layout = resolveViewportLayout({
    viewportWidth: 1000,
    viewportHeight: 1000,
    designWidth: 1000,
    designHeight: 1000,
    mode: PRESENTATION_MODE.expand,
    devicePixelRatio: 3,
    maximumPixelRatio: 2,
  });
  close(layout.pixelRatio, 2);
  assert.equal(layout.renderWidth, 2000);
  assert.equal(layout.renderHeight, 2000);
});

test('安全区：缺省与负数都归零', () => {
  assert.deepEqual(normalizeInsets(undefined), { top: 0, right: 0, bottom: 0, left: 0 });
  assert.deepEqual(normalizeInsets({ top: -12, right: 8 }), { top: 0, right: 8, bottom: 0, left: 0 });
});

test('视场角：超宽屏按水平视野守恒收窄，且不低于下限', () => {
  const suggested = recommendVerticalFieldOfView({
    designVerticalFieldOfView: 70,
    designAspectRatio: 16 / 9,
    actualAspectRatio: 21 / 9,
  });
  close(suggested, 56.2, 0.5);
});

test('视场角：竖屏放大但被上限夹住，不出现鱼眼', () => {
  const suggested = recommendVerticalFieldOfView({
    designVerticalFieldOfView: 70,
    designAspectRatio: 16 / 9,
    actualAspectRatio: 390 / 844,
  });
  close(suggested, 100);
});

test('视场角：输入非法时返回 null，不编造默认值', () => {
  assert.equal(recommendVerticalFieldOfView({ designVerticalFieldOfView: 0, designAspectRatio: 1.7, actualAspectRatio: 1 }), null);
  assert.equal(
    recommendVerticalFieldOfView({ designVerticalFieldOfView: 70, designAspectRatio: 0, actualAspectRatio: 1 }),
    null,
  );
});

test('未给设计视场角时，布局里的建议值为 null', () => {
  const layout = resolveViewportLayout({
    viewportWidth: 800,
    viewportHeight: 600,
    designWidth: 1280,
    designHeight: 720,
  });
  assert.equal(layout.suggestedVerticalFieldOfView, null);
});
