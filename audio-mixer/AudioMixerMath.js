// AudioMixerMath.js — 通用游戏混音器纯数学模块（零浏览器与引擎依赖，可直接跑 Node 单测）。
// 提供三总线音量归一、冷却限流、防连重变体抽取、随机音高抖动与多声部防削波压限计算。

/**
 * 将数值钳制到指定闭区间。
 * @param {number} value - 输入数值。
 * @param {number} minimum - 下限。
 * @param {number} maximum - 上限。
 * @param {number} fallback - 非有限数时的默认值。
 * @returns {number} 钳制结果。
 */
export function clampUnitNumber(value, minimum, maximum, fallback) {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) return fallback;
  return Math.max(minimum, Math.min(maximum, numericValue));
}

/**
 * 规范化主音量、音乐总线与音效总线音量（0..1），并计算有效线性增益。
 * @param {object} [rawVolumes] - 原始总线音量对象。
 * @param {number} [rawVolumes.master] - 主音量（默认 1.0）。
 * @param {number} [rawVolumes.music] - 音乐总线音量（默认 0.55）。
 * @param {number} [rawVolumes.effects] - 音效总线音量（默认 0.85）。
 * @returns {{ master: number, music: number, effects: number, effectiveMusicGain: number, effectiveEffectsGain: number }} 归一化总线音量。
 */
export function normalizeBusVolumes(rawVolumes = {}) {
  const master = clampUnitNumber(rawVolumes.master, 0, 1, 1.0);
  const music = clampUnitNumber(rawVolumes.music, 0, 1, 0.55);
  const effects = clampUnitNumber(rawVolumes.effects, 0, 1, 0.85);
  return {
    master,
    music,
    effects,
    effectiveMusicGain: master * music,
    effectiveEffectsGain: master * effects,
  };
}

/**
 * 判断某音效条目是否已过冷却期，避免同帧或高频齐射触发叠音爆响。
 * @param {number} lastPlayedMilliseconds - 上次触发时间戳（毫秒，未播放过传 -Infinity）。
 * @param {number} nowMilliseconds - 当前时间戳（毫秒）。
 * @param {number} cooldownMilliseconds - 冷却间隔（毫秒）。
 * @returns {boolean} 允许播放返回 true。
 */
export function shouldTriggerAudioCue(lastPlayedMilliseconds, nowMilliseconds, cooldownMilliseconds) {
  const safeCooldown = Math.max(0, Number(cooldownMilliseconds) || 0);
  if (!Number.isFinite(lastPlayedMilliseconds)) return true;
  return nowMilliseconds - lastPlayedMilliseconds >= safeCooldown;
}

/**
 * 为音效播放速率施加微小随机抖动，消除连发武器/连续命中时的机械重复感。
 * @param {number} baseRate - 基础播放速率（通常 1.0）。
 * @param {number} pitchJitter - 抖动幅度（例如 0.08 表示 ±8%）。
 * @param {number} randomValue - 0..1 随机数。
 * @returns {number} 钳制在 [0.5, 2.0] 的最终播放速率。
 */
export function computeRandomizedPlaybackRate(baseRate, pitchJitter, randomValue) {
  const safeBase = clampUnitNumber(baseRate, 0.5, 2.0, 1.0);
  const safeJitter = clampUnitNumber(pitchJitter, 0, 0.5, 0);
  const centeredOffset = (clampUnitNumber(randomValue, 0, 1, 0.5) * 2 - 1) * safeJitter;
  return clampUnitNumber(safeBase * (1 + centeredOffset), 0.5, 2.0, safeBase);
}

/**
 * 在多份音频变体中抽取下一次播放索引，尽量避免与上一次完全重复。
 * @param {number} variationCount - 变体总数。
 * @param {number} lastPlayedIndex - 上次播放的索引（无记录传 -1）。
 * @param {number} randomValue - 0..1 随机数。
 * @returns {number} 选中的索引（无可用变体时返回 -1）。
 */
export function selectVariationIndex(variationCount, lastPlayedIndex, randomValue) {
  const totalCount = Math.floor(Number(variationCount) || 0);
  if (totalCount <= 0) return -1;
  if (totalCount === 1) return 0;

  const clampedRandom = Math.min(0.999999, Math.max(0, Number(randomValue) || 0));
  if (lastPlayedIndex < 0 || lastPlayedIndex >= totalCount) {
    return Math.floor(clampedRandom * totalCount);
  }
  const offsetIndex = Math.floor(clampedRandom * (totalCount - 1));
  return offsetIndex >= lastPlayedIndex ? offsetIndex + 1 : offsetIndex;
}

/**
 * 按当前并发声部数计算温和的防削波增益衰减，确保大场面齐射不破音。
 * @param {number} clipVolume - 单条音效基础音量（0..1）。
 * @param {number} activeVoiceCount - 当前正在发声的音效数。
 * @param {number} maximumPolyphony - 允许的最大并发声部数。
 * @returns {number} 衰减后的单声部增益（超过上限返回 0 表示丢弃）。
 */
export function computeVoiceGainWithDucking(clipVolume, activeVoiceCount, maximumPolyphony = 16) {
  const safeCap = Math.max(1, Math.floor(Number(maximumPolyphony) || 16));
  const safeActive = Math.max(0, Math.floor(Number(activeVoiceCount) || 0));
  if (safeActive >= safeCap) return 0;
  const safeClipVolume = clampUnitNumber(clipVolume, 0, 1.5, 0.5);
  // 并发超过 4 声部后按平方根平滑收敛，兼顾响度与净空
  const duckingFactor = safeActive <= 4 ? 1.0 : 1.0 / Math.sqrt(safeActive / 4);
  return safeClipVolume * duckingFactor;
}
