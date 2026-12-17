// GameObject.js — FTCommonTools/scene-graph Unity 风格薄组件容器（零 Three.js、零 DOM）。
// 核心职责：
//   1. 构造自带唯一必选 Transform 组件，提供 addComponent / getComponent / getComponentsInChildren / removeComponent；
//   2. 维护 activeSelf / activeInHierarchy 级联传播与组件 onEnable / onDisable 精确边沿触发；
//   3. 支持 UE 风格虚拟大纲文件夹 editorFolderPath（纯字符串元数据，零运行时矩阵乘法开销）。

import { Transform } from './Transform.js';
import { Component, createComponent } from './Component.js';

let nextAutoGameObjectId = 1;

function matchesComponentQuery(component, typeOrName) {
  if (!component || component.isDestroyed) return false;
  if (typeof typeOrName === 'string') {
    return component.componentType === typeOrName;
  }
  if (typeof typeOrName === 'function') {
    return component instanceof typeOrName || component.componentType === typeOrName.componentType || component.componentType === typeOrName.name;
  }
  return false;
}

/**
 * Unity 风格轻量组件容器：默认内含唯一 Transform。
 */
export class GameObject {
  constructor(options = {}) {
    this.id = String(options.id || `go_${nextAutoGameObjectId++}`);
    this.name = String(options.name || this.id);
    this.tag = String(options.tag || 'Untagged');
    this.layer = Number.isInteger(options.layer) ? options.layer : 0;
    this.editorFolderPath = String(options.editorFolderPath || '');

    this._activeSelf = options.activeSelf !== false;
    this._activeInHierarchy = this._activeSelf;
    this._isDestroyed = false;
    this._world = null;
    this._components = [];

    this.transform = new Transform(this, {
      transformStore: options.transformStore,
      position: options.position,
      rotation: options.rotation,
      scale: options.scale,
      boneSocketBinding: options.boneSocketBinding,
    });
  }

  get activeSelf() { return this._activeSelf; }
  get activeInHierarchy() { return this._activeInHierarchy; }
  get isDestroyed() { return this._isDestroyed; }
  get world() { return this._world; }
  get components() { return this._components; }

  setEditorFolderPath(folderPath) {
    this.editorFolderPath = String(folderPath || '').trim();
    return this;
  }

  setActive(nextActive) {
    const flag = Boolean(nextActive);
    if (this._isDestroyed || flag === this._activeSelf) return this;
    this._activeSelf = flag;
    this._recomputeHierarchyActive();
    return this;
  }

  /** @internal */
  _attachWorld(world) {
    this._world = world || null;
    const children = this.transform.children;
    for (let i = 0; i < children.length; i += 1) {
      if (children[i].gameObject) children[i].gameObject._attachWorld(world);
    }
  }

  /** @internal 当 Transform.setParent 变更父节点时同步层级激活态与 World 根节点登记 */
  _onParentHierarchyChanged(oldParent, newParent) {
    if (this._world && typeof this._world._onGameObjectParentChanged === 'function') {
      this._world._onGameObjectParentChanged(this, oldParent, newParent);
    }
    this._recomputeHierarchyActive();
  }

  /** @internal */
  _recomputeHierarchyActive() {
    const parentGo = this.transform.parent ? this.transform.parent.gameObject : null;
    const parentActive = parentGo ? parentGo.activeInHierarchy : true;
    const nextHierarchy = Boolean(!this._isDestroyed && this._activeSelf && parentActive);
    if (nextHierarchy !== this._activeInHierarchy) {
      this._activeInHierarchy = nextHierarchy;
      for (let i = 0; i < this._components.length; i += 1) {
        this._components[i]._syncActiveEnabledState();
      }
      if (this._world && typeof this._world._markComponentCacheDirty === 'function') {
        this._world._markComponentCacheDirty();
      }
    }
    const children = this.transform.children;
    for (let i = 0; i < children.length; i += 1) {
      if (children[i].gameObject) children[i].gameObject._recomputeHierarchyActive();
    }
  }

  addComponent(componentOrCtorOrDef, config = {}) {
    if (this._isDestroyed) throw new Error(`GameObject "${this.name}" 已销毁，禁止挂载组件`);
    let instance;
    if (componentOrCtorOrDef instanceof Component) {
      instance = componentOrCtorOrDef;
    } else if (typeof componentOrCtorOrDef === 'function') {
      instance = componentOrCtorOrDef.prototype instanceof Component || componentOrCtorOrDef === Component
        ? new componentOrCtorOrDef(config)
        : componentOrCtorOrDef(config);
      if (!(instance instanceof Component)) {
        instance = createComponent(instance || {}, config);
      }
    } else if (componentOrCtorOrDef && typeof componentOrCtorOrDef === 'object') {
      instance = createComponent(componentOrCtorOrDef, config);
    } else {
      throw new Error('addComponent 需要传入 Component 实例、子类构造函数或定义对象');
    }

    this._components.push(instance);
    instance._attachToGameObject(this);
    if (this._world && typeof this._world._markComponentCacheDirty === 'function') {
      this._world._markComponentCacheDirty();
    }
    return instance;
  }

  getComponent(typeOrName) {
    for (let i = 0; i < this._components.length; i += 1) {
      if (matchesComponentQuery(this._components[i], typeOrName)) {
        return this._components[i];
      }
    }
    return null;
  }

  getComponents(typeOrName, out = []) {
    out.length = 0;
    for (let i = 0; i < this._components.length; i += 1) {
      if (matchesComponentQuery(this._components[i], typeOrName)) {
        out.push(this._components[i]);
      }
    }
    return out;
  }

  getComponentsInChildren(typeOrName, includeInactive = false, out = []) {
    out.length = 0;
    const visit = (go) => {
      if (!go || go._isDestroyed) return;
      if (!includeInactive && !go._activeInHierarchy) return;
      for (let i = 0; i < go._components.length; i += 1) {
        if (matchesComponentQuery(go._components[i], typeOrName)) {
          out.push(go._components[i]);
        }
      }
      const children = go.transform.children;
      for (let i = 0; i < children.length; i += 1) {
        if (children[i].gameObject) visit(children[i].gameObject);
      }
    };
    visit(this);
    return out;
  }

  removeComponent(componentInstance) {
    const idx = this._components.indexOf(componentInstance);
    if (idx < 0) return false;
    this._components.splice(idx, 1);
    componentInstance._destroyInternal();
    if (this._world && typeof this._world._markComponentCacheDirty === 'function') {
      this._world._markComponentCacheDirty();
    }
    return true;
  }

  destroy() {
    if (this._isDestroyed) return;
    this._isDestroyed = true;
    this._activeSelf = false;
    this._activeInHierarchy = false;

    // 先销毁子孙节点，保证父节点仍处于合法链上完成清理且绝不因拆父误触发 onEnable
    while (this.transform.children.length > 0) {
      const childTf = this.transform.children[this.transform.children.length - 1];
      if (childTf.gameObject) {
        childTf.gameObject.destroy();
      } else {
        childTf.setParent(null, false);
      }
    }
    if (this.transform.parent) {
      this.transform.setParent(null, false);
    }
    this.transform.dispose();

    for (let i = this._components.length - 1; i >= 0; i -= 1) {
      this._components[i]._destroyInternal();
    }
    this._components.length = 0;

    if (this._world && typeof this._world._onGameObjectDestroyed === 'function') {
      this._world._onGameObjectDestroyed(this);
    }
    this._world = null;
  }
}

export function createGameObject(options = {}) {
  return new GameObject(options);
}
