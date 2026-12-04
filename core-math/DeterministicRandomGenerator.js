// DeterministicRandomGenerator.js — 跨平台确定性伪随机数生成器（Mulberry32 + FNV-1a 字符串哈希）。
// 游戏逻辑、程序化关卡与战斗回放必须摆脱 Math.random() 的不可复现性，因此提供可存档、可派生子流的确定性随机源。

const UINT32_SCALE_RECIPROCAL = 1 / 4294967296;
const FNV1A_OFFSET_BASIS = 0x811c9dc5;
const FNV1A_PRIME = 0x01000193;

/**
 * 使用 32 位 FNV-1a 算法将任意字符串映射为稳定的无符号 32 位整型种子。
 * @param {string} seedText - 种子文本。
 * @returns {number} 无符号 32 位整型哈希值。
 */
export function hashSeedString(seedText) {
  const normalizedText = String(seedText);
  let hashValue = FNV1A_OFFSET_BASIS;
  for (let characterIndex = 0; characterIndex < normalizedText.length; characterIndex += 1) {
    hashValue ^= normalizedText.charCodeAt(characterIndex);
    hashValue = Math.imul(hashValue, FNV1A_PRIME);
  }
  return hashValue >>> 0;
}

/**
 * 将数字或字符串输入归一为无符号 32 位整型种子。
 * @param {number | string} initialSeed - 初始种子（整数、浮点数或字符串）。
 * @returns {number} 归一化后的无符号 32 位整数种子。
 */
export function normalizeSeedValue(initialSeed) {
  if (typeof initialSeed === 'string') {
    return hashSeedString(initialSeed);
  }
  if (typeof initialSeed === 'number' && Number.isFinite(initialSeed)) {
    return (Math.floor(initialSeed) >>> 0);
  }
  throw new Error(`随机种子必须为有限数字或字符串，收到: ${String(initialSeed)}`);
}

/**
 * 创建确定性伪随机数生成器实例（Mulberry32）。
 * @param {number | string} [initialSeed=1] - 初始种子。
 * @returns {object} 提供浮点数、整型范围、权重洗牌、子流派生与状态读写的生成器对象。
 */
export function createDeterministicRandomGenerator(initialSeed = 1) {
  let internalState = normalizeSeedValue(initialSeed);

  /**
   * 推进内部状态并返回一个无符号 32 位随机整数。
   * @returns {number} 范围 [0, 4294967295] 的整数。
   */
  function nextUint32() {
    internalState = (internalState + 0x6d2b79f5) >>> 0;
    let mixedValue = Math.imul(internalState ^ (internalState >>> 15), 1 | internalState);
    mixedValue = (mixedValue + Math.imul(mixedValue ^ (mixedValue >>> 7), 61 | mixedValue)) ^ mixedValue;
    return (mixedValue ^ (mixedValue >>> 14)) >>> 0;
  }

  /**
   * 返回半开区间 [0, 1) 内的均匀分布浮点数。
   * @returns {number} 浮点数。
   */
  function nextFloat() {
    return nextUint32() * UINT32_SCALE_RECIPROCAL;
  }

  /**
   * 返回半开区间 [minimumValue, maximumValue) 内的均匀分布浮点数。
   * @param {number} minimumValue - 下界（包含）。
   * @param {number} maximumValue - 上界（不包含）。
   * @returns {number} 区间内随机浮点数。
   */
  function nextRange(minimumValue, maximumValue) {
    if (!Number.isFinite(minimumValue) || !Number.isFinite(maximumValue)) {
      throw new Error('nextRange 参数必须为有限数字');
    }
    if (maximumValue < minimumValue) {
      throw new Error(`nextRange 上界不得小于下界: [${minimumValue}, ${maximumValue}]`);
    }
    return minimumValue + (maximumValue - minimumValue) * nextFloat();
  }

  /**
   * 返回闭区间 [minimumInteger, maximumInteger] 内的均匀分布整数。
   * @param {number} minimumInteger - 最小整数（包含）。
   * @param {number} maximumInteger - 最大整数（包含）。
   * @returns {number} 区间内随机整数。
   */
  function nextIntegerRange(minimumInteger, maximumInteger) {
    const lowerBound = Math.ceil(minimumInteger);
    const upperBound = Math.floor(maximumInteger);
    if (!Number.isFinite(lowerBound) || !Number.isFinite(upperBound) || upperBound < lowerBound) {
      throw new Error(`nextIntegerRange 范围非法: [${minimumInteger}, ${maximumInteger}]`);
    }
    const spanSize = upperBound - lowerBound + 1;
    return lowerBound + Math.floor(nextFloat() * spanSize);
  }

  /**
   * 按指定概率返回布尔值。
   * @param {number} [probability=0.5] - 返回 true 的概率，钳制到 [0, 1]。
   * @returns {boolean} 随机布尔结果。
   */
  function nextBoolean(probability = 0.5) {
    if (probability <= 0) return false;
    if (probability >= 1) return true;
    return nextFloat() < probability;
  }

  /**
   * 从非空数组中均匀随机抽取一个元素。
   * @template ItemType
   * @param {readonly ItemType[]} items - 候选数组。
   * @returns {ItemType} 抽取的元素。
   */
  function pickItem(items) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('pickItem 需要至少包含 1 个元素的数组');
    }
    const selectedIndex = Math.floor(nextFloat() * items.length);
    return items[selectedIndex];
  }

  /**
   * 使用 Fisher-Yates 算法对数组执行确定性原地洗牌。
   * @template ItemType
   * @param {ItemType[]} items - 待洗牌数组。
   * @returns {ItemType[]} 原地洗牌后的同一数组引用。
   */
  function shuffleInPlace(items) {
    if (!Array.isArray(items)) {
      throw new Error('shuffleInPlace 参数必须为数组');
    }
    for (let currentIndex = items.length - 1; currentIndex > 0; currentIndex -= 1) {
      const swapIndex = Math.floor(nextFloat() * (currentIndex + 1));
      const preservedItem = items[currentIndex];
      items[currentIndex] = items[swapIndex];
      items[swapIndex] = preservedItem;
    }
    return items;
  }

  /**
   * 基于当前状态与子标签派生独立的确定性子生成器，避免区块/子系统随机消耗互相干扰。
   * @param {string | number} subSeedLabel - 子流标识（例如区块坐标键 "3,-2"）。
   * @returns {object} 新的确定性随机生成器实例。
   */
  function fork(subSeedLabel) {
    const labelHash = normalizeSeedValue(subSeedLabel);
    const derivedSeed = (Math.imul(internalState ^ labelHash, FNV1A_PRIME) ^ 0x9e3779b9) >>> 0;
    return createDeterministicRandomGenerator(derivedSeed);
  }

  /**
   * 读取当前内部状态（用于存档或确定性断点快照）。
   * @returns {number} 无符号 32 位内部状态值。
   */
  function getState() {
    return internalState;
  }

  /**
   * 恢复内部状态（与 getState 配对实现精确回放）。
   * @param {number} stateValue - 先前保存的状态值。
   */
  function setState(stateValue) {
    if (typeof stateValue !== 'number' || !Number.isFinite(stateValue)) {
      throw new Error(`setState 需要有限数字状态，收到: ${String(stateValue)}`);
    }
    internalState = Math.floor(stateValue) >>> 0;
  }

  return {
    nextUint32,
    nextFloat,
    nextRange,
    nextIntegerRange,
    nextBoolean,
    pickItem,
    shuffleInPlace,
    fork,
    getState,
    setState,
  };
}
