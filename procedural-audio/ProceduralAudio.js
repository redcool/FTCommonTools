// 程序化 WebAudio 音效合成引擎（零外部音频资源依赖）。
// 职责单一：参数安全归一化、浏览器音频上下文解锁、静音控制与单音包络合成。
// 纯参数规范化部分不碰浏览器 API，可直接跑 Node 单元测试。

const ALLOWED_WAVEFORMS = new Set(['sine', 'square', 'sawtooth', 'triangle']);

/**
 * 规范化单段合成音参数，防止非法频率、负时长或越界音量引发 WebAudio 异常。
 *
 * @param {object} input - 合成音原始参数。
 * @param {number} input.startFrequency - 起始频率（赫兹）。
 * @param {number} [input.endFrequency] - 结束频率（赫兹），默认等于起始频率的一半。
 * @param {number} [input.durationSeconds] - 持续时长（秒），默认 0.1。
 * @param {'sine' | 'square' | 'sawtooth' | 'triangle'} [input.waveform] - 波形类型，默认 triangle。
 * @param {number} [input.peakGain] - 峰值音量（0~0.5），默认 0.05。
 * @returns {{ startFrequency: number, endFrequency: number, durationSeconds: number, waveform: OscillatorType, peakGain: number }}
 */
export function normalizeToneParameters(input) {
  const rawStart = Number(input?.startFrequency);
  const startFrequency = Number.isFinite(rawStart) ? Math.max(24, Math.min(12000, rawStart)) : 440;

  const rawEnd = Number(input?.endFrequency);
  const endFrequency = Number.isFinite(rawEnd)
    ? Math.max(24, Math.min(12000, rawEnd))
    : Math.max(24, startFrequency * 0.5);

  const rawDuration = Number(input?.durationSeconds);
  const durationSeconds = Number.isFinite(rawDuration)
    ? Math.max(0.015, Math.min(2.5, rawDuration))
    : 0.1;

  const waveform = ALLOWED_WAVEFORMS.has(input?.waveform) ? input.waveform : 'triangle';

  const rawGain = Number(input?.peakGain);
  const peakGain = Number.isFinite(rawGain) ? Math.max(0.001, Math.min(0.5, rawGain)) : 0.05;

  return {
    startFrequency,
    endFrequency,
    durationSeconds,
    waveform: /** @type {OscillatorType} */ (waveform),
    peakGain,
  };
}

export class ProceduralAudioEngine {
  /**
   * 创建程序化音频引擎实例。
   * @param {{ muted?: boolean }} [options] - 初始选项。
   */
  constructor(options = {}) {
    /** @type {AudioContext | null} */
    this.audioContext = null;
    this.muted = Boolean(options.muted);
  }

  /**
   * 在首次用户交互时初始化并恢复浏览器 AudioContext（满足 iOS Safari / Chrome 自动播放限制）。
   * @returns {boolean} 是否成功持有可用音频上下文。
   */
  unlock() {
    const AudioContextConstructor =
      globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioContextConstructor) {
      return false;
    }
    if (!this.audioContext) {
      this.audioContext = new AudioContextConstructor();
    }
    if (this.audioContext.state === 'suspended') {
      this.audioContext.resume().catch(() => {});
    }
    return true;
  }

  /**
   * 切换静音状态并返回最新静音标记。
   * @returns {boolean} 是否处于静音状态。
   */
  toggleMute() {
    this.muted = !this.muted;
    return this.muted;
  }

  /**
   * 播放一段带指数频率滑动与增益衰减包络的合成音效。
   * @param {object} rawParameters - 合成音参数。
   * @returns {boolean} 是否成功触发播放。
   */
  playTone(rawParameters) {
    if (this.muted || !this.audioContext || this.audioContext.state !== 'running') {
      return false;
    }
    const parameters = normalizeToneParameters(rawParameters);
    const startTime = this.audioContext.currentTime;
    const oscillator = this.audioContext.createOscillator();
    const gainNode = this.audioContext.createGain();

    oscillator.type = parameters.waveform;
    oscillator.frequency.setValueAtTime(parameters.startFrequency, startTime);
    oscillator.frequency.exponentialRampToValueAtTime(
      parameters.endFrequency,
      startTime + parameters.durationSeconds,
    );

    gainNode.gain.setValueAtTime(parameters.peakGain, startTime);
    gainNode.gain.exponentialRampToValueAtTime(0.0001, startTime + parameters.durationSeconds);

    oscillator.connect(gainNode);
    gainNode.connect(this.audioContext.destination);
    oscillator.onended = () => {
      oscillator.disconnect();
      gainNode.disconnect();
    };
    oscillator.start(startTime);
    oscillator.stop(startTime + parameters.durationSeconds + 0.01);
    return true;
  }
}
