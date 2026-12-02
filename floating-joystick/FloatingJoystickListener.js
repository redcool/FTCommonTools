// 浮动虚拟摇杆浏览器接入模块。
// 职责单一：在指定 DOM 元素上监听 Pointer 事件，将拖曳坐标交由 JoystickMath 计算并输出当前状态。
// 不依赖任何具体渲染引擎，同一套代码同时支持 PC 鼠标按住拖动与手机触屏单指拖动。
import { createIdleJoystickState, resolveJoystickVector } from './JoystickMath.js';

/**
 * 在目标元素上创建全区域浮动摇杆监听器。
 *
 * @param {object} options - 监听器配置。
 * @param {HTMLElement} options.element - 接收指针拖动的画布或容器元素。
 * @param {number} [options.maximumRadiusPixels] - 摇杆最大半径（像素），默认 54。
 * @param {number} [options.deadZonePixels] - 中心死区（像素），默认 6。
 * @param {(state: Record<string, number | boolean>) => void} [options.onChange] - 状态变化回调。
 * @param {() => void} [options.onInteractionStart] - 首次按下交互回调（常用于解锁音频）。
 * @returns {{ getState: () => Record<string, number | boolean>, reset: () => void, destroy: () => void }}
 */
export function createFloatingJoystickListener(options) {
  const { element, onChange, onInteractionStart } = options;
  if (!element) {
    throw new Error('createFloatingJoystickListener 需要有效的 element 参数');
  }

  const maximumRadiusPixels = options.maximumRadiusPixels ?? 54;
  const deadZonePixels = options.deadZonePixels ?? 6;

  let activePointerId = null;
  let currentState = createIdleJoystickState();

  const notifyChange = () => {
    if (typeof onChange === 'function') {
      onChange({ ...currentState });
    }
  };

  const reset = () => {
    activePointerId = null;
    currentState = createIdleJoystickState();
    notifyChange();
  };

  const handlePointerDown = pointerEvent => {
    if (activePointerId !== null) {
      return;
    }
    pointerEvent.preventDefault();
    if (typeof onInteractionStart === 'function') {
      onInteractionStart();
    }
    activePointerId = pointerEvent.pointerId;
    element.setPointerCapture?.(pointerEvent.pointerId);
    currentState = {
      ...createIdleJoystickState(),
      active: true,
      originX: pointerEvent.clientX,
      originY: pointerEvent.clientY,
    };
    notifyChange();
  };

  const handlePointerMove = pointerEvent => {
    if (pointerEvent.pointerId !== activePointerId) {
      return;
    }
    const resolved = resolveJoystickVector({
      originX: currentState.originX,
      originY: currentState.originY,
      currentX: pointerEvent.clientX,
      currentY: pointerEvent.clientY,
      maximumRadiusPixels,
      deadZonePixels,
    });
    currentState = {
      ...resolved,
      originX: currentState.originX,
      originY: currentState.originY,
    };
    notifyChange();
  };

  const handlePointerRelease = pointerEvent => {
    if (pointerEvent.pointerId !== activePointerId) {
      return;
    }
    reset();
  };

  element.addEventListener('pointerdown', handlePointerDown);
  element.addEventListener('pointermove', handlePointerMove);
  element.addEventListener('pointerup', handlePointerRelease);
  element.addEventListener('pointercancel', handlePointerRelease);
  element.addEventListener('lostpointercapture', handlePointerRelease);
  globalThis.addEventListener('blur', reset);

  return {
    getState() {
      return { ...currentState };
    },
    reset,
    destroy() {
      element.removeEventListener('pointerdown', handlePointerDown);
      element.removeEventListener('pointermove', handlePointerMove);
      element.removeEventListener('pointerup', handlePointerRelease);
      element.removeEventListener('pointercancel', handlePointerRelease);
      element.removeEventListener('lostpointercapture', handlePointerRelease);
      globalThis.removeEventListener('blur', reset);
      reset();
    },
  };
}
