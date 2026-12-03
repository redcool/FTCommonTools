// audio-mixer 单元测试：覆盖三总线音量归一、冷却限流、防连重变体抽取、随机音高抖动、多声部压限与无头降级。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeRandomizedPlaybackRate,
  computeVoiceGainWithDucking,
  normalizeBusVolumes,
  selectVariationIndex,
  shouldTriggerAudioCue,
} from './AudioMixerMath.js';
import { WebAudioMixer } from './WebAudioMixer.js';

test('三总线音量归一正确钳制越界值并计算音乐与音效有效增益', () => {
  const volumes = normalizeBusVolumes({ master: 0.8, music: 1.5, effects: -0.2 });
  assert.equal(volumes.master, 0.8);
  assert.equal(volumes.music, 1.0);
  assert.equal(volumes.effects, 0);
  assert.equal(volumes.effectiveMusicGain, 0.8);
  assert.equal(volumes.effectiveEffectsGain, 0);
});

test('冷却限流阻止高频重复触发并在冷却结束后放行', () => {
  assert.equal(shouldTriggerAudioCue(-Infinity, 100, 60), true);
  assert.equal(shouldTriggerAudioCue(100, 140, 60), false);
  assert.equal(shouldTriggerAudioCue(100, 160, 60), true);
});

test('随机播放速率围绕基准对称分布且受 [0.5, 2.0] 安全区间约束', () => {
  assert.ok(Math.abs(computeRandomizedPlaybackRate(1.0, 0.1, 0) - 0.9) < 1e-6);
  assert.ok(Math.abs(computeRandomizedPlaybackRate(1.0, 0.1, 0.5) - 1.0) < 1e-6);
  assert.ok(Math.abs(computeRandomizedPlaybackRate(1.0, 0.1, 1) - 1.1) < 1e-6);
  assert.equal(computeRandomizedPlaybackRate(5.0, 0.2, 1), 2.0);
});

test('多变体抽取在 2 个以上变体时避免连续重复同一音频', () => {
  for (let sample = 0; sample < 20; sample += 1) {
    const picked = selectVariationIndex(3, 1, sample / 20);
    assert.notEqual(picked, 1);
    assert.ok(picked >= 0 && picked < 3);
  }
  assert.equal(selectVariationIndex(1, 0, 0.5), 0);
  assert.equal(selectVariationIndex(0, -1, 0.5), -1);
});

test('多声部压限在超过 4 声部后平滑衰减并在达到并发上限时丢弃', () => {
  const quiet = computeVoiceGainWithDucking(0.5, 2, 16);
  const crowded = computeVoiceGainWithDucking(0.5, 9, 16);
  const capped = computeVoiceGainWithDucking(0.5, 16, 16);
  assert.equal(quiet, 0.5);
  assert.ok(crowded < quiet && crowded > 0);
  assert.equal(capped, 0);
});

test('WebAudioMixer 在 Node 无头环境注册与触发音效时安全降级不抛异常', () => {
  const mixer = new WebAudioMixer({ masterVolume: 0.9 });
  assert.equal(mixer.unlock(), false);
  mixer.registerEffectCue('rifle_shot', {
    cooldownMilliseconds: 60,
    volume: 0.3,
    fallbackSynth: { tone: { startFrequency: 280, endFrequency: 90, durationSeconds: 0.06 } },
  });
  assert.equal(mixer.playEffect('rifle_shot', { nowMilliseconds: 100 }), false);
  assert.equal(mixer.toggleMute(), true);
});
