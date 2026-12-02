# structured-logger

跨项目的结构化环形日志模块。用于记录关键业务事件与明确异常，防止在代码里散落裸 `console.log`，同时限制内存占用。

## 目录职责

| 文件 | 职责 | 依赖 |
| --- | --- | --- |
| `StructuredLogger.js` | 日志格式化纯函数与环形缓冲区日志类 | 无 |
| `StructuredLogger.test.mjs` | Node 单元测试 | 只依赖同目录 `StructuredLogger.js` |

## 契约

```js
import { StructuredLogger } from './StructuredLogger.js';

const logger = new StructuredLogger('GameOrchestrator', {
  maximumRecords: 200,
  silent: false,
});

logger.info('mission_started', { levelId: 'qingyan_blockade' });
logger.warn('audio_context_blocked', { reason: 'autoplay_policy' });
logger.error('webgl_init_failed', { errorMessage: 'No WebGL context' });

const recent = logger.getRecentRecords();
```

## 验证

```powershell
node --test .\structured-logger\StructuredLogger.test.mjs
```

测试覆盖：字段格式化、环形上限裁剪、静音模式隔离、清空记录。

## 边界

1. 默认只在 `WARN` 与 `ERROR` 等级写控制台输出，`INFO` 仅入环形缓冲区，保持浏览器控制台整洁。
2. 不做磁盘写文件，也不依赖任何第三方日志库。
