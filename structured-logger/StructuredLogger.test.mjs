// structured-logger 单元测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import { LOG_LEVEL, StructuredLogger, formatLogRecord } from './StructuredLogger.js';

test('日志格式化保留模块名、等级、事件与结构化附带字段', () => {
  const record = formatLogRecord({
    moduleName: 'CombatSystem',
    level: LOG_LEVEL.info,
    eventName: 'explosion',
    details: { radius: 4.4 },
    timestamp: '2026-12-02T00:00:00.000Z',
  });
  assert.equal(record.module, 'CombatSystem');
  assert.equal(record.level, 'INFO');
  assert.equal(record.event, 'explosion');
  assert.equal(record.details.radius, 4.4);
  assert.equal(record.timestamp, '2026-12-02T00:00:00.000Z');
});

test('环形缓冲区超出上限时自动淘汰最早日志，避免内存增长', () => {
  const logger = new StructuredLogger('TestModule', { maximumRecords: 3, silent: true });
  logger.info('event_1');
  logger.info('event_2');
  logger.warn('event_3');
  logger.error('event_4');

  const records = logger.getRecentRecords();
  assert.equal(records.length, 3);
  assert.equal(records[0].event, 'event_2');
  assert.equal(records[2].event, 'event_4');
  assert.equal(records[2].level, 'ERROR');
});

test('清空记录后缓冲区归零', () => {
  const logger = new StructuredLogger('TestModule', { silent: true });
  logger.info('boot');
  assert.equal(logger.getRecentRecords().length, 1);
  logger.clearRecords();
  assert.equal(logger.getRecentRecords().length, 0);
});
