// 视口适配的浏览器接入部分。
// 职责单一：监听尺寸变化、读取安全区，把结果交给纯计算模块，再回调给调用方。
// 不含任何渲染引擎代码，任何引擎都能用。
import { resolveViewportLayout, normalizeInsets } from './ViewportLayout.js';

/**
 * 读取刘海与圆角安全区。要求页面上存在一个探针元素，
 * 其 CSS 用 padding 承接 env(safe-area-inset-*)，因为这个值只能通过计算样式读到。
 */
export function readSafeAreaInsets(probeElement) {
  if (!probeElement || typeof getComputedStyle !== 'function') return normalizeInsets();
  const style = getComputedStyle(probeElement);
  return normalizeInsets({
    top: parseFloat(style.paddingTop),
    right: parseFloat(style.paddingRight),
    bottom: parseFloat(style.paddingBottom),
    left: parseFloat(style.paddingLeft),
  });
}

/**
 * 监听视口变化。
 *
 * @param {object} options
 * @param {HTMLElement} options.element       决定画布尺寸的元素
 * @param {HTMLElement} [options.safeAreaProbe] 安全区探针元素
 * @param {number} options.designWidth
 * @param {number} options.designHeight
 * @param {string} [options.mode]
 * @param {number} [options.maximumPixelRatio]
 * @param {number} [options.designVerticalFieldOfView]
 * @param {(layout: object) => void} options.onLayoutChange 尺寸变化时回调
 * @returns {() => void} 取消监听
 */
export function createViewportListener(options) {
  const { element, safeAreaProbe, onLayoutChange } = options;
  if (!element || typeof onLayoutChange !== 'function') {
    throw new Error('createViewportListener 需要 element 与 onLayoutChange');
  }

  const measure = () => {
    const rectangle = element.getBoundingClientRect();
    const layout = resolveViewportLayout({
      viewportWidth: rectangle.width || window.innerWidth,
      viewportHeight: rectangle.height || window.innerHeight,
      designWidth: options.designWidth,
      designHeight: options.designHeight,
      mode: options.mode,
      devicePixelRatio: window.devicePixelRatio,
      maximumPixelRatio: options.maximumPixelRatio,
      safeInsets: readSafeAreaInsets(safeAreaProbe),
      designVerticalFieldOfView: options.designVerticalFieldOfView,
    });
    onLayoutChange(layout);
  };

  // 首帧先算一次，调用方不必自己触发。
  measure();

  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
  if (observer) observer.observe(element);
  window.addEventListener('resize', measure);
  window.addEventListener('orientationchange', measure);

  return () => {
    if (observer) observer.disconnect();
    window.removeEventListener('resize', measure);
    window.removeEventListener('orientationchange', measure);
  };
}
