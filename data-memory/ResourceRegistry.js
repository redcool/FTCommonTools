// ResourceRegistry.js — 引擎无关的异步去重加载、引用计数与 LRU/手动显存回收注册表。
// 专为大世界流式区块加载与卸载设计：共享资源按引用计数防误删，引用归零后按 LRU 策略自动调用 dispose() 防止显存泄漏。

/**
 * 默认资源销毁器：兼容 Three.js（dispose()）与 WebGPU / 通用句柄（destroy()）。
 * @param {any} resourceValue - 资源对象。
 */
export function defaultResourceDisposer(resourceValue) {
  if (!resourceValue || typeof resourceValue !== 'object') {
    return;
  }
  if (typeof resourceValue.dispose === 'function') {
    resourceValue.dispose();
    return;
  }
  if (typeof resourceValue.destroy === 'function') {
    resourceValue.destroy();
  }
}

/**
 * 创建资源生命周期与引用计数注册表实例。
 * @param {{ maxCachedBytes?: number, maxUnreferencedEntries?: number, defaultDisposer?: (resourceValue: any, resourceKey: string) => void, clockProvider?: () => number, onEvent?: (event: object) => void }} [options] - 配置项。
 * @returns {object} ResourceRegistry 实例。
 */
export function createResourceRegistry(options = {}) {
  const maxCachedBytes =
    options.maxCachedBytes === undefined ? Infinity : Number(options.maxCachedBytes);
  const maxUnreferencedEntries =
    options.maxUnreferencedEntries === undefined
      ? Infinity
      : Math.floor(Number(options.maxUnreferencedEntries));
  const defaultDisposer =
    typeof options.defaultDisposer === 'function'
      ? options.defaultDisposer
      : defaultResourceDisposer;
  const clockProvider =
    typeof options.clockProvider === 'function' ? options.clockProvider : () => Date.now();
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;

  if (Number.isNaN(maxCachedBytes) || maxCachedBytes < 0) {
    throw new Error(`maxCachedBytes 必须为非负数或 Infinity，收到: ${options.maxCachedBytes}`);
  }
  if (
    Number.isNaN(maxUnreferencedEntries) ||
    (maxUnreferencedEntries !== Infinity && maxUnreferencedEntries < 0)
  ) {
    throw new Error(
      `maxUnreferencedEntries 必须为非负整数或 Infinity，收到: ${options.maxUnreferencedEntries}`
    );
  }

  /** @type {Map<string, object>} */
  const entryMap = new Map();
  /** @type {Map<string, { promise: Promise<any>, pendingAcquires: number, tagSet: Set<string>, cancelled: boolean, byteSize: number, disposer: Function }>} */
  const inFlightMap = new Map();
  // Map 的插入顺序天然充当 LRU 链表：每次进入零引用状态时写入末尾，淘汰时从头部读取最久未使用条目
  /** @type {Map<string, number>} */
  const unusedLruOrderMap = new Map();

  let totalCachedBytes = 0;
  let totalLoadCount = 0;
  let totalDeduplicatedHitCount = 0;
  let totalCacheHitCount = 0;
  let totalDisposeCount = 0;

  function normalizeResourceKey(resourceKey) {
    const normalized = String(resourceKey ?? '').trim();
    if (!normalized) {
      throw new Error('resourceKey 必须为非空字符串');
    }
    return normalized;
  }

  function normalizeByteSize(byteSize) {
    const normalized = Number(byteSize ?? 0);
    if (!Number.isFinite(normalized) || normalized < 0) {
      throw new Error(`byteSize 必须为非负有限数字，收到: ${byteSize}`);
    }
    return normalized;
  }

  function emitEvent(eventType, payload) {
    if (!onEvent) return;
    onEvent({
      type: eventType,
      timestamp: clockProvider(),
      ...payload,
    });
  }

  function mergeTags(targetTagSet, tagsInput) {
    if (!tagsInput) return;
    if (typeof tagsInput === 'string') {
      if (tagsInput.trim()) targetTagSet.add(tagsInput.trim());
      return;
    }
    if (Array.isArray(tagsInput) || tagsInput instanceof Set) {
      for (const tagItem of tagsInput) {
        const trimmed = String(tagItem ?? '').trim();
        if (trimmed) targetTagSet.add(trimmed);
      }
    }
  }

  function disposeEntryInternal(resourceKey, reason) {
    const entry = entryMap.get(resourceKey);
    if (!entry) {
      return 0;
    }
    entryMap.delete(resourceKey);
    unusedLruOrderMap.delete(resourceKey);
    totalCachedBytes = Math.max(0, totalCachedBytes - entry.byteSize);
    totalDisposeCount += 1;

    try {
      entry.disposer(entry.resourceValue, resourceKey);
    } finally {
      emitEvent('disposed', {
        resourceKey,
        byteSize: entry.byteSize,
        reason,
      });
    }
    return entry.byteSize;
  }

  /**
   * 当零引用条目数或总缓存字节数超出预算时，按 LRU 顺序自动淘汰零引用资源。
   * 仅淘汰 referenceCount === 0 的条目，绝不误删仍在活跃使用中的资源。
   */
  function enforceLruBudgets() {
    const evictedKeys = [];
    let freedBytes = 0;

    while (
      unusedLruOrderMap.size > 0 &&
      (unusedLruOrderMap.size > maxUnreferencedEntries || totalCachedBytes > maxCachedBytes)
    ) {
      const oldestUnusedKey = unusedLruOrderMap.keys().next().value;
      const entry = entryMap.get(oldestUnusedKey);
      if (!entry || entry.referenceCount > 0) {
        unusedLruOrderMap.delete(oldestUnusedKey);
        continue;
      }
      const releasedBytes = disposeEntryInternal(oldestUnusedKey, 'lru_budget');
      evictedKeys.push(oldestUnusedKey);
      freedBytes += releasedBytes;
    }

    return { evictedKeys, freedBytes };
  }

  /**
   * 手动注册已经构造好的资源（例如程序化生成的 BufferGeometry 或 DataTexture）。
   * @param {string} resourceKey - 资源唯一键。
   * @param {any} resourceValue - 资源实例。
   * @param {{ byteSize?: number, initialReferenceCount?: number, tags?: string[] | string, disposer?: (resourceValue: any, resourceKey: string) => void }} [metadata] - 元数据。
   * @returns {any} 注册后的资源实例。
   */
  function registerResource(resourceKey, resourceValue, metadata = {}) {
    const key = normalizeResourceKey(resourceKey);
    if (entryMap.has(key) || inFlightMap.has(key)) {
      throw new Error(`资源键已存在或正在加载中，禁止覆盖注册: ${key}`);
    }

    const byteSize = normalizeByteSize(metadata.byteSize);
    const initialReferenceCount = Math.floor(Number(metadata.initialReferenceCount ?? 1));
    if (!Number.isInteger(initialReferenceCount) || initialReferenceCount < 0) {
      throw new Error(`initialReferenceCount 必须为非负整数，收到: ${metadata.initialReferenceCount}`);
    }

    const disposer = typeof metadata.disposer === 'function' ? metadata.disposer : defaultDisposer;
    const tagSet = new Set();
    mergeTags(tagSet, metadata.tags);

    const timestamp = clockProvider();
    const entry = {
      resourceKey: key,
      resourceValue,
      byteSize,
      referenceCount: initialReferenceCount,
      disposer,
      tagSet,
      createdTimestamp: timestamp,
      lastUsedTimestamp: timestamp,
    };

    entryMap.set(key, entry);
    totalCachedBytes += byteSize;
    emitEvent('registered', {
      resourceKey: key,
      byteSize,
      referenceCount: initialReferenceCount,
    });

    if (initialReferenceCount === 0) {
      unusedLruOrderMap.set(key, timestamp);
      enforceLruBudgets();
    }

    return resourceValue;
  }

  /**
   * 异步获取资源：已缓存则复用并加引用；加载中则去重共享 Promise 并累加引用；未加载则执行 loaderFunction。
   * @param {string} resourceKey - 资源唯一键。
   * @param {() => Promise<any> | any} loaderFunction - 异步或同步资源加载器。
   * @param {{ byteSize?: number, tags?: string[] | string, disposer?: (resourceValue: any, resourceKey: string) => void, estimateByteSize?: (resourceValue: any) => number }} [metadata] - 元数据。
   * @returns {Promise<any>} 加载完成的资源实例。
   */
  async function acquireAsync(resourceKey, loaderFunction, metadata = {}) {
    const key = normalizeResourceKey(resourceKey);
    const existingEntry = entryMap.get(key);
    if (existingEntry) {
      existingEntry.referenceCount += 1;
      existingEntry.lastUsedTimestamp = clockProvider();
      mergeTags(existingEntry.tagSet, metadata.tags);
      unusedLruOrderMap.delete(key);
      totalCacheHitCount += 1;
      emitEvent('acquired', {
        resourceKey: key,
        referenceCount: existingEntry.referenceCount,
        source: 'cache',
      });
      return existingEntry.resourceValue;
    }

    const existingInFlight = inFlightMap.get(key);
    if (existingInFlight) {
      existingInFlight.pendingAcquires += 1;
      mergeTags(existingInFlight.tagSet, metadata.tags);
      totalDeduplicatedHitCount += 1;
      emitEvent('deduplicated', {
        resourceKey: key,
        pendingAcquires: existingInFlight.pendingAcquires,
      });
      return existingInFlight.promise;
    }

    if (typeof loaderFunction !== 'function') {
      throw new Error(`资源 "${key}" 尚未缓存，必须提供 loaderFunction`);
    }

    const tagSet = new Set();
    mergeTags(tagSet, metadata.tags);
    const disposer = typeof metadata.disposer === 'function' ? metadata.disposer : defaultDisposer;
    const explicitByteSize =
      metadata.byteSize === undefined ? null : normalizeByteSize(metadata.byteSize);

    const inFlightRecord = {
      promise: null,
      pendingAcquires: 1,
      tagSet,
      cancelled: false,
      disposer,
    };

    let rawLoaderPromise;
    try {
      rawLoaderPromise = Promise.resolve(loaderFunction(key));
    } catch (syncError) {
      rawLoaderPromise = Promise.reject(syncError);
    }

    const loadPromise = rawLoaderPromise
      .then((loadedResource) => {
        // 如果加载尚未结束时注册表被 disposeAll 清空，立刻销毁刚返回的对象，防止幽灵显存泄漏
        if (inFlightRecord.cancelled || inFlightMap.get(key) !== inFlightRecord) {
          disposer(loadedResource, key);
          totalDisposeCount += 1;
          emitEvent('disposed', {
            resourceKey: key,
            byteSize: 0,
            reason: 'cancelled_in_flight',
          });
          throw new Error(`资源 "${key}" 在加载完成前已被清空取消`);
        }

        inFlightMap.delete(key);
        totalLoadCount += 1;

        const resolvedByteSize =
          explicitByteSize !== null
            ? explicitByteSize
            : typeof metadata.estimateByteSize === 'function'
              ? normalizeByteSize(metadata.estimateByteSize(loadedResource))
              : 0;

        const timestamp = clockProvider();
        const entry = {
          resourceKey: key,
          resourceValue: loadedResource,
          byteSize: resolvedByteSize,
          referenceCount: inFlightRecord.pendingAcquires,
          disposer,
          tagSet: inFlightRecord.tagSet,
          createdTimestamp: timestamp,
          lastUsedTimestamp: timestamp,
        };

        entryMap.set(key, entry);
        totalCachedBytes += resolvedByteSize;
        emitEvent('loaded', {
          resourceKey: key,
          byteSize: resolvedByteSize,
          referenceCount: entry.referenceCount,
        });

        // 新资源入库后若总字节数超过预算，顺便清理零引用 LRU 旧资源
        enforceLruBudgets();
        return loadedResource;
      })
      .catch((error) => {
        if (inFlightMap.get(key) === inFlightRecord) {
          inFlightMap.delete(key);
        }
        emitEvent('load_failed', {
          resourceKey: key,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        throw error;
      });

    inFlightRecord.promise = loadPromise;
    inFlightMap.set(key, inFlightRecord);
    return loadPromise;
  }

  /**
   * 同步获取已缓存资源并递增引用计数。
   * @param {string} resourceKey - 资源唯一键。
   * @param {string[] | string} [tags] - 可选追加的关联标签（例如区块标签）。
   * @returns {any} 资源实例。
   */
  function acquireSync(resourceKey, tags = null) {
    const key = normalizeResourceKey(resourceKey);
    const entry = entryMap.get(key);
    if (!entry) {
      throw new Error(`同步获取失败，资源尚未加载: ${key}`);
    }
    entry.referenceCount += 1;
    entry.lastUsedTimestamp = clockProvider();
    mergeTags(entry.tagSet, tags);
    unusedLruOrderMap.delete(key);
    totalCacheHitCount += 1;
    emitEvent('acquired', {
      resourceKey: key,
      referenceCount: entry.referenceCount,
      source: 'sync',
    });
    return entry.resourceValue;
  }

  /**
   * 释放资源引用计数；当计数归零时进入零引用 LRU 池并按预算触发自动 dispose()。
   * @param {string} resourceKey - 资源唯一键。
   * @param {number} [releaseCount=1] - 释放的引用次数。
   * @returns {{ remainingReferenceCount: number, evictedKeys: string[], freedBytes: number }} 释放结果。
   */
  function release(resourceKey, releaseCount = 1) {
    const key = normalizeResourceKey(resourceKey);
    const entry = entryMap.get(key);
    if (!entry) {
      throw new Error(`释放失败，未找到已注册资源: ${key}`);
    }
    const normalizedReleaseCount = Math.floor(Number(releaseCount));
    if (!Number.isInteger(normalizedReleaseCount) || normalizedReleaseCount <= 0) {
      throw new Error(`releaseCount 必须为正整数，收到: ${releaseCount}`);
    }
    if (entry.referenceCount < normalizedReleaseCount) {
      throw new Error(
        `资源 "${key}" 引用计数下溢：当前 ${entry.referenceCount}，尝试释放 ${normalizedReleaseCount}`
      );
    }

    entry.referenceCount -= normalizedReleaseCount;
    entry.lastUsedTimestamp = clockProvider();
    emitEvent('released', {
      resourceKey: key,
      referenceCount: entry.referenceCount,
    });

    let budgetResult = { evictedKeys: [], freedBytes: 0 };
    if (entry.referenceCount === 0) {
      unusedLruOrderMap.delete(key);
      unusedLruOrderMap.set(key, entry.lastUsedTimestamp);
      budgetResult = enforceLruBudgets();
    }

    return {
      remainingReferenceCount: entry.referenceCount,
      evictedKeys: budgetResult.evictedKeys,
      freedBytes: budgetResult.freedBytes,
    };
  }

  /**
   * 批量释放带有指定标签（例如大世界已卸载区块 "chunk:1,0"）的资源引用，并移除该标签。
   * @param {string} tagName - 标签名称。
   * @returns {{ releasedKeys: string[], evictedKeys: string[], freedBytes: number }} 批量释放结果。
   */
  function releaseByTag(tagName) {
    const normalizedTag = String(tagName ?? '').trim();
    if (!normalizedTag) {
      throw new Error('releaseByTag 需要非空标签名');
    }

    const matchingKeys = [];
    for (const [key, entry] of entryMap.entries()) {
      if (entry.tagSet.has(normalizedTag)) {
        matchingKeys.push(key);
      }
    }

    const releasedKeys = [];
    const evictedKeys = [];
    let freedBytes = 0;

    for (const key of matchingKeys) {
      const entry = entryMap.get(key);
      if (!entry) continue;
      entry.tagSet.delete(normalizedTag);
      if (entry.referenceCount > 0) {
        const result = release(key, 1);
        releasedKeys.push(key);
        evictedKeys.push(...result.evictedKeys);
        freedBytes += result.freedBytes;
      }
    }

    return { releasedKeys, evictedKeys, freedBytes };
  }

  /**
   * 手动按 LRU 顺序淘汰零引用资源，直到回收达到 targetFreeBytes（或清空全部零引用项）。
   * @param {number} [targetFreeBytes=Infinity] - 目标回收字节数。
   * @returns {{ evictedKeys: string[], freedBytes: number }} 淘汰结果。
   */
  function evictUnusedByLru(targetFreeBytes = Infinity) {
    const normalizedTarget = Number(targetFreeBytes);
    if (Number.isNaN(normalizedTarget) || normalizedTarget < 0) {
      throw new Error(`targetFreeBytes 必须为非负数或 Infinity，收到: ${targetFreeBytes}`);
    }

    const evictedKeys = [];
    let freedBytes = 0;

    while (unusedLruOrderMap.size > 0 && freedBytes < normalizedTarget) {
      const oldestUnusedKey = unusedLruOrderMap.keys().next().value;
      const entry = entryMap.get(oldestUnusedKey);
      if (!entry || entry.referenceCount > 0) {
        unusedLruOrderMap.delete(oldestUnusedKey);
        continue;
      }
      const releasedBytes = disposeEntryInternal(oldestUnusedKey, 'manual_lru');
      evictedKeys.push(oldestUnusedKey);
      freedBytes += releasedBytes;
    }

    return { evictedKeys, freedBytes };
  }

  /**
   * 手动立即淘汰全部零引用资源。
   * @returns {{ evictedKeys: string[], freedBytes: number }} 淘汰结果。
   */
  function evictAllUnused() {
    return evictUnusedByLru(Infinity);
  }

  /**
   * 强制释放注册表中所有资源并取消全部在途加载（用于退出场景或引擎销毁）。
   * @returns {{ disposedKeys: string[], cancelledInFlightKeys: string[], freedBytes: number }} 清理统计。
   */
  function disposeAll() {
    const cancelledInFlightKeys = [];
    for (const [key, inFlightRecord] of inFlightMap.entries()) {
      inFlightRecord.cancelled = true;
      cancelledInFlightKeys.push(key);
    }
    inFlightMap.clear();

    const disposedKeys = Array.from(entryMap.keys());
    let freedBytes = 0;
    for (const key of disposedKeys) {
      freedBytes += disposeEntryInternal(key, 'dispose_all');
    }

    return { disposedKeys, cancelledInFlightKeys, freedBytes };
  }

  function hasResource(resourceKey) {
    return entryMap.has(normalizeResourceKey(resourceKey));
  }

  function getEntryInfo(resourceKey) {
    const key = normalizeResourceKey(resourceKey);
    const entry = entryMap.get(key);
    if (!entry) return null;
    return {
      resourceKey: entry.resourceKey,
      byteSize: entry.byteSize,
      referenceCount: entry.referenceCount,
      tags: Array.from(entry.tagSet),
      createdTimestamp: entry.createdTimestamp,
      lastUsedTimestamp: entry.lastUsedTimestamp,
      isUnusedCached: entry.referenceCount === 0,
    };
  }

  function getStatistics() {
    let activeEntryCount = 0;
    for (const entry of entryMap.values()) {
      if (entry.referenceCount > 0) {
        activeEntryCount += 1;
      }
    }
    return {
      totalEntryCount: entryMap.size,
      activeEntryCount,
      unusedCachedCount: unusedLruOrderMap.size,
      inFlightCount: inFlightMap.size,
      totalCachedBytes,
      maxCachedBytes,
      maxUnreferencedEntries,
      totalLoadCount,
      totalCacheHitCount,
      totalDeduplicatedHitCount,
      totalDisposeCount,
      unusedLruKeys: Array.from(unusedLruOrderMap.keys()),
    };
  }

  return {
    registerResource,
    acquireAsync,
    acquireSync,
    release,
    releaseByTag,
    evictUnusedByLru,
    evictAllUnused,
    disposeAll,
    hasResource,
    getEntryInfo,
    getStatistics,
  };
}
