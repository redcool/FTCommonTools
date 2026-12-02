// procedural-audio 单元测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProceduralAudioEngine, normalizeToneParameters } from './ProceduralAudio.js';

test('参数归一化可安全钳制越界频率、时长、音量与未知波形', () => {
  const normalized = normalizeToneParameters({
    startFrequency: -50,
    endFrequency: 999999,
    durationSeconds: 0,
    waveform: 'invalid_wave',
    peakGain: 10,
  });
  assert.equal(normalized.startFrequency, 24);
  assert.equal(normalized.endFrequency, 12000);
  assert.equal(normalized.durationSeconds, 0.015);
  assert.equal(normalized.waveform, 'triangle');
  assert.equal(normalized.peakGain, 0.5);
});

test('Node 无头环境下调用解锁与播放会安全降级不抛异常', () => {
  const engine = new ProceduralAudioEngine();
  assert.equal(engine.unlock(), false);
  assert.equal(engine.playTone({ startFrequency: 440 }), false);
  assert.equal(engine.toggleMute(), true);
  assert.equal(engine.toggleMute(), false);
});
