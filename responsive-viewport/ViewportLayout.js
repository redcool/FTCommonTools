// 视口适配的纯计算部分。
// 职责单一：给定视口尺寸与设计尺寸，算出画布尺寸、缩放、留边、渲染分辨率与建议垂直视场角。
// 不依赖 DOM，也不依赖任何渲染引擎，因此可以直接在 Node 里测试。

/** 呈现方式：留边（保持设计比例）或铺满（拉伸到整个视口）。 */
export const PRESENTATION_MODE = Object.freeze({
  letterbox: 'letterbox',
  expand: 'expand',
});

const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));

/**
 * 计算视口布局。
 *
 * @param {object} input
 * @param {number} input.viewportWidth   视口宽（CSS 像素）
 * @param {number} input.viewportHeight  视口高（CSS 像素）
 * @param {number} input.designWidth     设计宽（美术与相机按这个比例调）
 * @param {number} input.designHeight    设计高
 * @param {string} [input.mode]          呈现方式，默认留边
 * @param {number} [input.devicePixelRatio] 设备像素比，默认 1
 * @param {number} [input.maximumPixelRatio] 像素比上限，默认 2，避免高分屏过度绘制
 * @param {object} [input.safeInsets]    安全区内缩（刘海、圆角、Home 指示条），单位 CSS 像素
 * @param {number} [input.designVerticalFieldOfView] 设计垂直视场角（度），给出时才计算建议值
 * @returns {object} 布局结果
 */
export function resolveViewportLayout(input) {
  const viewportWidth = Math.max(1, Number(input.viewportWidth) || 0);
  const viewportHeight = Math.max(1, Number(input.viewportHeight) || 0);
  const designWidth = Math.max(1, Number(input.designWidth) || 0);
  const designHeight = Math.max(1, Number(input.designHeight) || 0);
  const mode = input.mode === PRESENTATION_MODE.expand ? PRESENTATION_MODE.expand : PRESENTATION_MODE.letterbox;
  const devicePixelRatio = Math.max(0.5, Number(input.devicePixelRatio) || 1);
  const maximumPixelRatio = Math.max(0.5, Number(input.maximumPixelRatio) || 2);
  const safeInsets = normalizeInsets(input.safeInsets);

  const designAspect = designWidth / designHeight;
  const viewportAspect = viewportWidth / viewportHeight;

  let canvasWidth;
  let canvasHeight;

  if (mode === PRESENTATION_MODE.letterbox) {
    // 保持设计比例，整块画布缩放到视口内，四周留边。
    if (viewportAspect > designAspect) {
      canvasHeight = viewportHeight;
      canvasWidth = canvasHeight * designAspect;
    } else {
      canvasWidth = viewportWidth;
      canvasHeight = canvasWidth / designAspect;
    }
  } else {
    // 铺满：画布等于视口，比例交给相机视场角去补偿。
    canvasWidth = viewportWidth;
    canvasHeight = viewportHeight;
  }

  const offsetLeft = (viewportWidth - canvasWidth) / 2;
  const offsetTop = (viewportHeight - canvasHeight) / 2;
  const pixelRatio = clamp(devicePixelRatio, 0.5, maximumPixelRatio);

  const actualAspect = canvasWidth / canvasHeight;
  const designVerticalFieldOfView = Number(input.designVerticalFieldOfView);

  return {
    mode,
    // orientation 描述的是画布比例：留边模式下画布仍是设计比例，与设备朝向可能不同。
    orientation: actualAspect >= 1 ? 'landscape' : 'portrait',
    isPortrait: actualAspect < 1,
    // 设备朝向单独给出，UI 排版通常需要它。
    viewportOrientation: viewportAspect >= 1 ? 'landscape' : 'portrait',
    isViewportPortrait: viewportAspect < 1,
    canvasWidth,
    canvasHeight,
    offsetLeft,
    offsetTop,
    pixelRatio,
    renderWidth: Math.max(1, Math.round(canvasWidth * pixelRatio)),
    renderHeight: Math.max(1, Math.round(canvasHeight * pixelRatio)),
    aspectRatio: actualAspect,
    designAspectRatio: designAspect,
    viewportAspectRatio: viewportAspect,
    scale: canvasWidth / designWidth,
    safeInsets,
    // 只有调用方给了设计视场角才返回建议值，否则为 null，避免编造默认值。
    suggestedVerticalFieldOfView: Number.isFinite(designVerticalFieldOfView)
      ? recommendVerticalFieldOfView({
        designVerticalFieldOfView,
        designAspectRatio: designAspect,
        actualAspectRatio: actualAspect,
      })
      : null,
  };
}

/**
 * 建议垂直视场角：保持水平视野不变，按实际比例反推垂直角。
 * 竖屏时垂直角变大，超宽屏时变小，这样横向可观测范围稳定。
 * 结果会被夹在上下限之间：竖屏若不做上限会出现鱼眼，超宽屏若不做下限会看不清脚下。
 */
export function recommendVerticalFieldOfView(input) {
  const designVerticalFieldOfView = Number(input.designVerticalFieldOfView);
  const designAspectRatio = Number(input.designAspectRatio);
  const actualAspectRatio = Number(input.actualAspectRatio);
  if (!(designVerticalFieldOfView > 0 && designVerticalFieldOfView < 179)) return null;
  if (!(designAspectRatio > 0) || !(actualAspectRatio > 0)) return null;

  const minimum = Number.isFinite(Number(input.minimumVerticalFieldOfView))
    ? Number(input.minimumVerticalFieldOfView)
    : DEFAULT_MINIMUM_VERTICAL_FIELD_OF_VIEW;
  const maximum = Number.isFinite(Number(input.maximumVerticalFieldOfView))
    ? Number(input.maximumVerticalFieldOfView)
    : DEFAULT_MAXIMUM_VERTICAL_FIELD_OF_VIEW;

  const halfVerticalRadians = (designVerticalFieldOfView * Math.PI) / 360;
  const halfHorizontalTangent = Math.tan(halfVerticalRadians) * designAspectRatio;
  const suggestedHalfVertical = Math.atan(halfHorizontalTangent / actualAspectRatio);
  const suggested = (suggestedHalfVertical * 360) / Math.PI;
  return clamp(suggested, minimum, maximum);
}

export const DEFAULT_MINIMUM_VERTICAL_FIELD_OF_VIEW = 30;
export const DEFAULT_MAXIMUM_VERTICAL_FIELD_OF_VIEW = 100;

/** 安全区补零，并保证是非负数。 */
export function normalizeInsets(rawInsets) {
  const source = rawInsets ?? {};
  return {
    top: Math.max(0, Number(source.top) || 0),
    right: Math.max(0, Number(source.right) || 0),
    bottom: Math.max(0, Number(source.bottom) || 0),
    left: Math.max(0, Number(source.left) || 0),
  };
}
