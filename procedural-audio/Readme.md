# procedural-audio

跨项目的零依赖 WebAudio 程序化音效合成模块。封装首次用户交互解锁（适配 iOS Safari / 微信 WebView / Steam WebView2）、静音开关、节点自动断连防泄漏与参数安全归一化。

## 目录职责

| 文件 | 职责 | 依赖 |
| --- | --- | --- |
| `ProceduralAudio.js` | 参数归一化纯函数与 WebAudio 合成引擎类 | 无 |
| `ProceduralAudio.test.mjs` | Node 单元测试 | 只依赖同目录 `ProceduralAudio.js` |

## 契约

```js
import { ProceduralAudioEngine } from './ProceduralAudio.js';

const audioEngine = new ProceduralAudioEngine();

// 必须在首次点击或按键时调用一次解锁
audioEngine.unlock();

audioEngine.playTone({
  startFrequency: 340,
  endFrequency: 140,
  durationSeconds: 0.05,
  waveform: 'square',
  peakGain: 0.03,
});
```

## 验证

```powershell
node --test .\procedural-audio\ProceduralAudio.test.mjs
```

测试覆盖：频率/时长/音量边界钳制、非法波形回退、无音频上下文时安全静默降级、静音开关。

## 边界

1. 不包含任何具体游戏的业务事件名（各游戏在自己的音频适配层将领域事件映射到 `playTone` 参数）。
2. 不加载外部 mp3/wav 文件，专门服务离线即时音效。
