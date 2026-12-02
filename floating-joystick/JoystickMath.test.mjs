// floating-joystick 纯计算单元测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createIdleJoystickState, resolveJoystickVector } from './JoystickMath.js';

test('死区内输出零方向向量，避免轻微抖动导致角色误移动', () => {
  const result = resolveJoystickVector({
    originX: 100,
    originY: 100,
    currentX: 103,
    currentY: 104,
    maximumRadiusPixels: 54,
    deadZonePixels: 6,
  });
  assert.equal(result.active, true);
  assert.equal(result.horizontal, 0);
  assert.equal(result.vertical, 0);
  assert.equal(result.magnitude, 0);
});

test('超出最大半径时钳制偏移并输出单位方向向量', () => {
  const result = resolveJoystickVector({
    originX: 100,
    originY: 200,
    currentX: 300,
    currentY: 200,
    maximumRadiusPixels: 50,
    deadZonePixels: 5,
  });
  assert.equal(result.horizontal, 1);
  assert.equal(result.vertical, 0);
  assert.equal(result.magnitude, 1);
  assert.equal(result.knobOffsetX, 50);
  assert.equal(result.knobOffsetY, 0);
});

test('对角线满推时保持单位圆约束，斜向移动不超速', () => {
  const result = resolveJoystickVector({
    originX: 0,
    originY: 0,
    currentX: 120,
    currentY: -120,
    maximumRadiusPixels: 60,
    deadZonePixels: 6,
  });
  const combinedLength = Math.hypot(result.horizontal, result.vertical);
  assert.ok(Math.abs(combinedLength - 1) < 0.0001);
  assert.ok(result.horizontal > 0 && result.vertical < 0);
});

test('静止快照处于未激活状态且全部数值归零', () => {
  const idle = createIdleJoystickState();
  assert.equal(idle.active, false);
  assert.equal(idle.horizontal, 0);
  assert.equal(idle.vertical, 0);
  assert.equal(idle.magnitude, 0);
});
