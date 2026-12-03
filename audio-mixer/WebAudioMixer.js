// WebAudioMixer.js — 跨项目 WebAudio 三总线混音与样本/合成双轨播放器（零第三方依赖）。
// 支持：主/音乐/音效三总线 + 内置动态压限器防削波 + 样本预加载与变体随机音高 +
// 样本缺失时自动降级为高表现力分层程序合成（带通白噪枪声/爆炸/斩击 + 频率包络），离线即开即响。

import {
  computeRandomizedPlaybackRate,
  computeVoiceGainWithDucking,
  normalizeBusVolumes,
  selectVariationIndex,
  shouldTriggerAudioCue,
} from './AudioMixerMath.js';

export class WebAudioMixer {
  /**
   * 创建 WebAudio 混音器实例。
   * @param {object} [options] - 初始化参数。
   * @param {number} [options.masterVolume] - 主音量（0..1）。
   * @param {number} [options.musicVolume] - 背景音乐音量（0..1）。
   * @param {number} [options.effectsVolume] - 音效音量（0..1）。
   * @param {number} [options.maximumPolyphony] - 最大并发音效声部数（默认 16）。
   * @param {boolean} [options.muted] - 初始静音标记。
   */
  constructor(options = {}) {
    this.volumes = normalizeBusVolumes({
      master: options.masterVolume,
      music: options.musicVolume,
      effects: options.effectsVolume,
    });
    this.maximumPolyphony = Math.max(1, Math.floor(Number(options.maximumPolyphony) || 16));
    this.muted = Boolean(options.muted);

    /** @type {AudioContext | null} */
    this.audioContext = null;
    this.masterGainNode = null;
    this.musicGainNode = null;
    this.effectsGainNode = null;
    this.compressorNode = null;
    this.whiteNoiseBuffer = null;

    this.activeVoiceCount = 0;
    /** @type {Map<string, object>} */
    this.effectCues = new Map();
    /** @type {Map<string, AudioBuffer>} */
    this.decodedBufferCache = new Map();
    this.currentMusicSource = null;
    this.currentMusicGainNode = null;
  }

  /**
   * 在首次用户交互时初始化并恢复浏览器 AudioContext 与三总线拓扑。
   * @returns {boolean} 是否成功持有可用音频上下文。
   */
  unlock() {
    const AudioContextConstructor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioContextConstructor) {
      return false;
    }
    if (!this.audioContext) {
      this.audioContext = new AudioContextConstructor();
      this.compressorNode = this.audioContext.createDynamicsCompressor();
      this.compressorNode.threshold.value = -10;
      this.compressorNode.knee.value = 18;
      this.compressorNode.ratio.value = 6;
      this.compressorNode.attack.value = 0.003;
      this.compressorNode.release.value = 0.12;

      this.masterGainNode = this.audioContext.createGain();
      this.musicGainNode = this.audioContext.createGain();
      this.effectsGainNode = this.audioContext.createGain();

      this.musicGainNode.connect(this.masterGainNode);
      this.effectsGainNode.connect(this.masterGainNode);
      this.masterGainNode.connect(this.compressorNode);
      this.compressorNode.connect(this.audioContext.destination);

      this.whiteNoiseBuffer = this.buildWhiteNoiseBuffer(this.audioContext, 0.6);
      this.applyBusGains();
    }
    if (this.audioContext.state === 'suspended') {
      this.audioContext.resume().catch(() => {});
    }
    return true;
  }

  /**
   * 预生成一份复用的白噪声缓冲，供枪声、斩击、爆炸等程序合成层共享（零运行期分配）。
   * @param {AudioContext} context - WebAudio 上下文。
   * @param {number} durationSeconds - 缓冲时长（秒）。
   * @returns {AudioBuffer} 白噪声 AudioBuffer。
   */
  buildWhiteNoiseBuffer(context, durationSeconds) {
    const sampleCount = Math.max(1, Math.floor(context.sampleRate * durationSeconds));
    const buffer = context.createBuffer(1, sampleCount, context.sampleRate);
    const channelData = buffer.getChannelData(0);
    for (let index = 0; index < sampleCount; index += 1) {
      channelData[index] = Math.random() * 2 - 1;
    }
    return buffer;
  }

  /**
   * 同步三总线音量与静音状态到 WebAudio 节点。
   * @returns {void}
   */
  applyBusGains() {
    if (!this.audioContext || !this.masterGainNode) return;
    const now = this.audioContext.currentTime;
    this.masterGainNode.gain.setTargetAtTime(this.muted ? 0 : this.volumes.master, now, 0.015);
    this.musicGainNode.gain.setTargetAtTime(this.volumes.music, now, 0.02);
    this.effectsGainNode.gain.setTargetAtTime(this.volumes.effects, now, 0.015);
  }

  /**
   * 调整主/音乐/音效总线音量。
   * @param {object} nextVolumes - 局部或全量音量设置。
   * @returns {{ master: number, music: number, effects: number, effectiveMusicGain: number, effectiveEffectsGain: number }}
   */
  setVolumes(nextVolumes) {
    this.volumes = normalizeBusVolumes({
      master: nextVolumes.master ?? this.volumes.master,
      music: nextVolumes.music ?? this.volumes.music,
      effects: nextVolumes.effects ?? this.volumes.effects,
    });
    this.applyBusGains();
    return { ...this.volumes };
  }

  /**
   * 设置静音开关。
   * @param {boolean} isMuted - 是否静音。
   * @returns {boolean} 最新静音状态。
   */
  setMuted(isMuted) {
    this.muted = Boolean(isMuted);
    this.applyBusGains();
    return this.muted;
  }

  /**
   * 切换静音开关。
   * @returns {boolean} 切换后的静音状态。
   */
  toggleMute() {
    return this.setMuted(!this.muted);
  }

  /**
   * 注册一个命名音效条目（可绑定多份外部样本 URL，同时配置冷却、音高抖动与兜底合成配方）。
   * @param {string} cueName - 音效名（如 `rifle_shot`、`melee_slash`）。
   * @param {object} configuration - 音效定义。
   * @param {string[]} [configuration.urls] - 可选外部音频变体 URL 列表。
   * @param {number} [configuration.cooldownMilliseconds] - 冷却限流（毫秒）。
   * @param {number} [configuration.volume] - 基础音量（0..1）。
   * @param {number} [configuration.pitchJitter] - 随机音高抖动幅度（如 0.08）。
   * @param {object} [configuration.fallbackSynth] - 无样本或解码失败时的程序化分层合成配方。
   * @returns {void}
   */
  registerEffectCue(cueName, configuration) {
    this.effectCues.set(String(cueName), {
      urls: Array.isArray(configuration?.urls) ? [...configuration.urls] : [],
      cooldownMilliseconds: Number(configuration?.cooldownMilliseconds ?? 55),
      volume: Number(configuration?.volume ?? 0.35),
      pitchJitter: Number(configuration?.pitchJitter ?? 0.08),
      fallbackSynth: configuration?.fallbackSynth || null,
      lastPlayedMilliseconds: -Infinity,
      lastVariationIndex: -1,
    });
  }

  /**
   * 预加载并解码单个音频 URL 至内部缓存。
   * @param {string} url - 音频相对或绝对路径。
   * @returns {Promise<AudioBuffer | null>} 解码结果，失败返回 null。
   */
  async loadAudioBuffer(url) {
    if (!this.audioContext || typeof fetch === 'undefined') return null;
    if (this.decodedBufferCache.has(url)) {
      return this.decodedBufferCache.get(url);
    }
    try {
      const response = await fetch(url);
      if (!response.ok) return null;
      const arrayBuffer = await response.arrayBuffer();
      const decodedBuffer = await this.audioContext.decodeAudioData(arrayBuffer);
      this.decodedBufferCache.set(url, decodedBuffer);
      return decodedBuffer;
    } catch {
      return null;
    }
  }

  /**
   * 异步预加载全部已注册音效的外部样本（单条失败不阻断其余样本）。
   * @returns {Promise<number>} 成功缓存的样本数量。
   */
  async preloadRegisteredEffects() {
    if (!this.audioContext) return 0;
    const uniqueUrls = new Set();
    for (const cue of this.effectCues.values()) {
      for (const url of cue.urls) {
        uniqueUrls.add(url);
      }
    }
    const results = await Promise.all([...uniqueUrls].map((url) => this.loadAudioBuffer(url)));
    return results.filter(Boolean).length;
  }

  /**
   * 触发一个已注册音效（自动执行冷却限流、防削波压限、防连重变体抽取与兜底合成）。
   * @param {string} cueName - 已注册的音效名称。
   * @param {object} [playOptions] - 本次触发覆写参数。
   * @param {number} [playOptions.nowMilliseconds] - 当前时间戳（毫秒）。
   * @param {number} [playOptions.volumeScale] - 额外音量倍率。
   * @param {number} [playOptions.pitchScale] - 额外音高倍率。
   * @returns {boolean} 成功触发返回 true。
   */
  playEffect(cueName, playOptions = {}) {
    if (this.muted || !this.audioContext || this.audioContext.state !== 'running') {
      return false;
    }
    const cue = this.effectCues.get(String(cueName));
    if (!cue) return false;

    const nowMilliseconds =
      Number.isFinite(playOptions.nowMilliseconds) ? playOptions.nowMilliseconds : performance.now();
    if (!shouldTriggerAudioCue(cue.lastPlayedMilliseconds, nowMilliseconds, cue.cooldownMilliseconds)) {
      return false;
    }

    const volumeScale = Number.isFinite(playOptions.volumeScale) ? playOptions.volumeScale : 1.0;
    const voiceGain = computeVoiceGainWithDucking(
      cue.volume * volumeScale,
      this.activeVoiceCount,
      this.maximumPolyphony
    );
    if (voiceGain <= 0.0005) return false;

    const pitchScale = Number.isFinite(playOptions.pitchScale) ? playOptions.pitchScale : 1.0;
    const playbackRate = computeRandomizedPlaybackRate(pitchScale, cue.pitchJitter, Math.random());

    // 优先使用已解码外部样本变体
    const loadedBuffers = cue.urls
      .map((url) => this.decodedBufferCache.get(url))
      .filter(Boolean);

    if (loadedBuffers.length > 0) {
      const selectedIndex = selectVariationIndex(loadedBuffers.length, cue.lastVariationIndex, Math.random());
      cue.lastVariationIndex = selectedIndex;
      cue.lastPlayedMilliseconds = nowMilliseconds;
      this.triggerDecodedBufferVoice(loadedBuffers[selectedIndex], voiceGain, playbackRate);
      return true;
    }

    // 样本未配置或尚未加载时，降级到内置分层程序合成器
    if (cue.fallbackSynth) {
      cue.lastPlayedMilliseconds = nowMilliseconds;
      this.triggerLayeredSynthVoice(cue.fallbackSynth, voiceGain, playbackRate);
      return true;
    }
    return false;
  }

  /**
   * 播放单声部已解码 AudioBuffer。
   * @param {AudioBuffer} audioBuffer - 音频缓冲。
   * @param {number} gainValue - 声部增益。
   * @param {number} playbackRate - 播放速率。
   * @returns {void}
   */
  triggerDecodedBufferVoice(audioBuffer, gainValue, playbackRate) {
    const context = this.audioContext;
    const sourceNode = context.createBufferSource();
    const gainNode = context.createGain();
    sourceNode.buffer = audioBuffer;
    sourceNode.playbackRate.value = playbackRate;
    gainNode.gain.value = gainValue;

    sourceNode.connect(gainNode);
    gainNode.connect(this.effectsGainNode);
    this.activeVoiceCount += 1;
    sourceNode.onended = () => {
      this.activeVoiceCount = Math.max(0, this.activeVoiceCount - 1);
      sourceNode.disconnect();
      gainNode.disconnect();
    };
    sourceNode.start(context.currentTime);
  }

  /**
   * 使用带通白噪声 + 频率包络振荡器双层合成高打击感音效（枪声、斩击、爆炸、治疗等）。
   * @param {object} recipe - 合成配方。
   * @param {number} gainValue - 声部总增益。
   * @param {number} pitchMultiplier - 音高随机倍率。
   * @returns {void}
   */
  triggerLayeredSynthVoice(recipe, gainValue, pitchMultiplier) {
    const context = this.audioContext;
    const startTime = context.currentTime;
    let longestDuration = 0.08;

    if (recipe.tone) {
      const duration = Math.max(0.02, Number(recipe.tone.durationSeconds) || 0.08);
      longestDuration = Math.max(longestDuration, duration);
      const oscillator = context.createOscillator();
      const toneGain = context.createGain();
      oscillator.type = recipe.tone.waveform || 'triangle';
      const startFreq = Math.max(30, (Number(recipe.tone.startFrequency) || 320) * pitchMultiplier);
      const endFreq = Math.max(24, (Number(recipe.tone.endFrequency) || 110) * pitchMultiplier);
      const layerWeight = Number(recipe.tone.weight ?? 0.65);

      oscillator.frequency.setValueAtTime(startFreq, startTime);
      oscillator.frequency.exponentialRampToValueAtTime(endFreq, startTime + duration);
      toneGain.gain.setValueAtTime(Math.max(0.0002, gainValue * layerWeight), startTime);
      toneGain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

      oscillator.connect(toneGain);
      toneGain.connect(this.effectsGainNode);
      oscillator.onended = () => {
        oscillator.disconnect();
        toneGain.disconnect();
      };
      oscillator.start(startTime);
      oscillator.stop(startTime + duration + 0.01);
    }

    if (recipe.noise && this.whiteNoiseBuffer) {
      const duration = Math.max(0.02, Number(recipe.noise.durationSeconds) || 0.07);
      longestDuration = Math.max(longestDuration, duration);
      const noiseSource = context.createBufferSource();
      const filter = context.createBiquadFilter();
      const noiseGain = context.createGain();

      noiseSource.buffer = this.whiteNoiseBuffer;
      filter.type = recipe.noise.filterType || 'bandpass';
      filter.frequency.setValueAtTime(
        Math.max(80, (Number(recipe.noise.frequency) || 1400) * pitchMultiplier),
        startTime
      );
      filter.Q.value = Number(recipe.noise.qFactor ?? 1.2);

      const layerWeight = Number(recipe.noise.weight ?? 0.55);
      noiseGain.gain.setValueAtTime(Math.max(0.0002, gainValue * layerWeight), startTime);
      noiseGain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

      noiseSource.connect(filter);
      filter.connect(noiseGain);
      noiseGain.connect(this.effectsGainNode);
      noiseSource.onended = () => {
        noiseSource.disconnect();
        filter.disconnect();
        noiseGain.disconnect();
      };
      noiseSource.start(startTime);
      noiseSource.stop(startTime + duration + 0.01);
    }

    this.activeVoiceCount += 1;
    setTimeout(() => {
      this.activeVoiceCount = Math.max(0, this.activeVoiceCount - 1);
    }, Math.ceil(longestDuration * 1000) + 15);
  }

  /**
   * 播放并平滑淡入背景音乐循环轨道。
   * @param {string} url - 音乐文件 URL。
   * @param {object} [options] - 淡入配置。
   * @param {number} [options.volume] - 轨道相对音量（默认 1.0）。
   * @param {number} [options.fadeSeconds] - 淡入时长（秒，默认 0.6）。
   * @param {boolean} [options.loop] - 是否循环（默认 true）。
   * @returns {Promise<boolean>} 是否成功启动播放。
   */
  async playMusic(url, options = {}) {
    if (!this.audioContext || this.audioContext.state !== 'running') return false;
    const buffer = await this.loadAudioBuffer(url);
    if (!buffer) return false;

    this.stopMusic(0.25);
    const context = this.audioContext;
    const sourceNode = context.createBufferSource();
    const trackGainNode = context.createGain();
    sourceNode.buffer = buffer;
    sourceNode.loop = options.loop !== false;

    const targetVolume = Math.max(0, Math.min(1, Number(options.volume ?? 1.0)));
    const fadeSeconds = Math.max(0.02, Number(options.fadeSeconds ?? 0.6));
    const now = context.currentTime;
    trackGainNode.gain.setValueAtTime(0.0001, now);
    trackGainNode.gain.linearRampToValueAtTime(targetVolume, now + fadeSeconds);

    sourceNode.connect(trackGainNode);
    trackGainNode.connect(this.musicGainNode);
    sourceNode.start(now);

    this.currentMusicSource = sourceNode;
    this.currentMusicGainNode = trackGainNode;
    return true;
  }

  /**
   * 平滑淡出并停止当前背景音乐。
   * @param {number} [fadeSeconds] - 淡出时长（秒）。
   * @returns {void}
   */
  stopMusic(fadeSeconds = 0.3) {
    if (!this.currentMusicSource || !this.audioContext) return;
    const source = this.currentMusicSource;
    const gainNode = this.currentMusicGainNode;
    this.currentMusicSource = null;
    this.currentMusicGainNode = null;
    try {
      const now = this.audioContext.currentTime;
      const safeFade = Math.max(0.02, Number(fadeSeconds) || 0.3);
      gainNode.gain.cancelScheduledValues(now);
      gainNode.gain.setValueAtTime(Math.max(0.0001, gainNode.gain.value), now);
      gainNode.gain.linearRampToValueAtTime(0.0001, now + safeFade);
      source.stop(now + safeFade + 0.02);
    } catch {
      // 已停止的声源忽略清理异常
    }
  }
}
