// Component.js — FTCommonTools/scene-graph 标准 Unity 风格组件基类与生命周期契约（零 Three.js、零 DOM）。
// 生命周期顺序：awake() -> onEnable() -> start() -> fixedUpdate(fixedDt) -> update(dt) -> lateUpdate(dt) -> onDisable() -> onDestroy()。

/**
 * 标准组件基类：遵循“一个组件只做一件事”的组合原则。
 */
export class Component {
  constructor(config = {}) {
    this.componentType = String(config?.componentType || this.constructor?.componentType || this.constructor?.name || 'Component');
    this.config = config && typeof config === 'object' ? config : {};
    this._enabled = config?.enabled !== false;
    this._gameObject = null;
    this._isAwakened = false;
    this._isEnabledActive = false;
    this._isStarted = false;
    this._isDestroyed = false;
  }

  get gameObject() { return this._gameObject; }
  get transform() { return this._gameObject ? this._gameObject.transform : null; }
  get enabled() { return this._enabled; }
  get isAwakened() { return this._isAwakened; }
  get isStarted() { return this._isStarted; }
  get isDestroyed() { return this._isDestroyed; }

  get isActiveAndEnabled() {
    return Boolean(!this._isDestroyed && this._enabled && this._gameObject && this._gameObject.activeInHierarchy);
  }

  setEnabled(nextEnabled) {
    const flag = Boolean(nextEnabled);
    if (this._isDestroyed || flag === this._enabled) return this;
    this._enabled = flag;
    this._syncActiveEnabledState();
    return this;
  }

  /** @internal 挂载至 GameObject 后由容器调用 */
  _attachToGameObject(gameObject) {
    this._gameObject = gameObject;
    if (!this._isAwakened) {
      this._isAwakened = true;
      if (typeof this.awake === 'function') this.awake();
    }
    this._syncActiveEnabledState();
  }

  /** @internal 同步 onEnable / onDisable 边沿触发 */
  _syncActiveEnabledState() {
    if (this._isDestroyed) return;
    const shouldBeActive = this.isActiveAndEnabled;
    if (shouldBeActive && !this._isEnabledActive) {
      this._isEnabledActive = true;
      if (typeof this.onEnable === 'function') this.onEnable();
    } else if (!shouldBeActive && this._isEnabledActive) {
      this._isEnabledActive = false;
      if (typeof this.onDisable === 'function') this.onDisable();
    }
  }

  /** @internal 首次进入活跃帧前触发 start() */
  _invokeStartIfNeeded() {
    if (this._isStarted || !this.isActiveAndEnabled) return false;
    this._isStarted = true;
    if (typeof this.start === 'function') this.start();
    return true;
  }

  /** @internal 销毁清理 */
  _destroyInternal() {
    if (this._isDestroyed) return;
    if (this._isEnabledActive) {
      this._isEnabledActive = false;
      if (typeof this.onDisable === 'function') this.onDisable();
    }
    this._isDestroyed = true;
    if (typeof this.onDestroy === 'function') this.onDestroy();
    this._gameObject = null;
  }

  awake() {}
  onEnable() {}
  start() {}
  fixedUpdate(_fixedDeltaSeconds) {}
  update(_deltaSeconds) {}
  lateUpdate(_deltaSeconds) {}
  onDisable() {}
  onDestroy() {}
}

/**
 * 函数式轻量组件工厂：无需 class 继承即可声明符合标准生命周期的组件实例。
 */
export function createComponent(definition = {}, config = {}) {
  const comp = new Component({ ...config, componentType: definition.componentType || config.componentType || 'CustomComponent' });
  const hooks = ['awake', 'onEnable', 'start', 'fixedUpdate', 'update', 'lateUpdate', 'onDisable', 'onDestroy'];
  for (let i = 0; i < hooks.length; i += 1) {
    const key = hooks[i];
    if (typeof definition[key] === 'function') {
      comp[key] = definition[key].bind(comp);
    }
  }
  if (definition.state && typeof definition.state === 'object') {
    comp.state = definition.state;
  }
  return comp;
}
