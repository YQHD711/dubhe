/**
 * PX4 ESC 通道（SERIAL_CONTROL 设备 20..27）→ 输出口 → 电机号的展示映射单测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  px4MotorNoOfFunction,
  describePx4EscChannel,
  px4EscChannelOption,
  px4EscChannelShort
} from '../src/studio/px4EscChannels.ts';

function reader(map) {
  return (name) => (name in map ? map[name] : null);
}

test('输出功能 ↔ 电机号：101..108 对应电机 1..8，其它返回 null', () => {
  assert.equal(px4MotorNoOfFunction(101), 1);
  assert.equal(px4MotorNoOfFunction(108), 8);
  assert.equal(px4MotorNoOfFunction(100), null);
  assert.equal(px4MotorNoOfFunction(109), null);
  assert.equal(px4MotorNoOfFunction(0), null);
  assert.equal(px4MotorNoOfFunction(null), null);
});

test('AUX1→电机2 / AUX2→电机3 / AUX3→电机4 / AUX4→电机1：通道 3 才是电机 1', () => {
  const read = reader({
    PWM_AUX_FUNC1: 102,
    PWM_AUX_FUNC2: 103,
    PWM_AUX_FUNC3: 104,
    PWM_AUX_FUNC4: 101
  });
  assert.deepEqual(describePx4EscChannel(0, read), { output: 'AUX1', motor: 2 });
  assert.deepEqual(describePx4EscChannel(1, read), { output: 'AUX2', motor: 3 });
  assert.deepEqual(describePx4EscChannel(2, read), { output: 'AUX3', motor: 4 });
  assert.deepEqual(describePx4EscChannel(3, read), { output: 'AUX4', motor: 1 });
  assert.equal(px4EscChannelOption(3, describePx4EscChannel(3, read)), '通道 3（设备 23 · AUX4 → 电机 1）');
  assert.equal(px4EscChannelShort(0, describePx4EscChannel(0, read)), '通道 0 · AUX1 → 电机 2');
});

test('无 AUX 参数时按 MAIN1..MAIN8；未分配输出 / 无参数时给通用说明', () => {
  const read = reader({ PWM_MAIN_FUNC1: 101, PWM_MAIN_FUNC2: 0 });
  assert.deepEqual(describePx4EscChannel(0, read), { output: 'MAIN1', motor: 1 });
  assert.deepEqual(describePx4EscChannel(1, read), { output: 'MAIN2', motor: null });
  assert.deepEqual(describePx4EscChannel(7, read), { output: '第 8 路输出', motor: null });
  assert.equal(px4EscChannelOption(1, describePx4EscChannel(1, read)), '通道 1（设备 21 · MAIN2）');
});

test('有 IO 板同时存在 MAIN/AUX 参数时以 AUX（FMU 直出）为准，通道越界按 0..7 截断', () => {
  const read = reader({ PWM_AUX_FUNC1: 0, PWM_MAIN_FUNC1: 101 });
  assert.deepEqual(describePx4EscChannel(0, read), { output: 'AUX1', motor: null });
  assert.equal(px4EscChannelOption(9, { output: 'AUX8', motor: 8 }), '通道 7（设备 27 · AUX8 → 电机 8）');
  assert.equal(px4EscChannelShort(-1, { output: 'AUX1', motor: null }), '通道 0 · AUX1');
});
