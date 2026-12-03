# audio-mixer

跨项目的 **WebAudio 三总线混音与样本/程序合成双轨音效器**（零第三方依赖、不依赖具体渲染引擎）。

相比极简单音的 `procedural-audio`，本模块面向完整 3D/2D 动作游戏提供：
1. **三总线 + 动态压限器**：`music` / `effects` → `master` → `DynamicsCompressorNode`，大场面多人齐射不破音。
2. **冷却限流 + 防连重变体 + 随机音高抖动**：彻底消除连发武器机械重复感与高频叠音爆响。
3. **外部样本与分层合成双轨兜底**：配置 `.ogg` / `.mp3` / `.wav` 时自动预加载并随机抽变体；离线未配样本或解码失败时，自动降级为带通白噪声 + 频率包络双层合成，保证游戏随时有扎实听感。

## 目录职责

| 文件 | 职责 | 依赖 |
| --- | --- | --- |
| `AudioMixerMath.js` | 总线音量归一、冷却判断、随机音高、防连重抽取、多声部压限纯计算 | 无 |
| `WebAudioMixer.js` | 浏览器 WebAudio 三总线混音器、样本缓存、双层兜底合成与 BGM 淡入淡出 | 只依赖同目录 `AudioMixerMath.js` |
| `AudioMixer.test.mjs` | Node 单元测试 | 只依赖同目录文件 |

## 契约示例

```js
import { WebAudioMixer } from './WebAudioMixer.js';

const audioMixer = new WebAudioMixer({ masterVolume: 0.85, effectsVolume: 0.9, musicVolume: 0.45 });
audioMixer.registerEffectCue('rifle_shot', {
  urls: ['./assets/audio/rifle_01.ogg', './assets/audio/rifle_02.ogg'], // 可选，留空即用下方合成
  cooldownMilliseconds: 65,
  volume: 0.28,
  pitchJitter: 0.09,
  fallbackSynth: {
    noise: { frequency: 1900, qFactor: 1.4, durationSeconds: 0.055, weight: 0.65 },
    tone: { startFrequency: 260, endFrequency: 82, durationSeconds: 0.055, waveform: 'triangle', weight: 0.5 },
  },
});

// 首次用户交互解锁并预加载外部样本
audioMixer.unlock();
audioMixer.preloadRegisteredEffects();

// 战斗中随时触发
audioMixer.playEffect('rifle_shot');
```

## 验证

```powershell
node --test .\audio-mixer\AudioMixer.test.mjs
```
