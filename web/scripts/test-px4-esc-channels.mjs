/**
 * PX4 ESC 通道（SERIAL_CONTROL 设备 20..27）→ 输出口 → 电机号的展示映射，
 * 以及 PX4 侧诊断信息（serialpassthrough status / dmesg）解析单测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  px4MotorNoOfFunction,
  describePx4EscChannel,
  px4EscChannelOption,
  px4EscChannelShort,
  parseSerialPassthroughStatus,
  filterPassthroughLog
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
  assert.deepEqual(describePx4EscChannel(0, read), { output: 'AUX1', motor: 2, known: true });
  assert.deepEqual(describePx4EscChannel(1, read), { output: 'AUX2', motor: 3, known: true });
  assert.deepEqual(describePx4EscChannel(2, read), { output: 'AUX3', motor: 4, known: true });
  assert.deepEqual(describePx4EscChannel(3, read), { output: 'AUX4', motor: 1, known: true });
  assert.equal(px4EscChannelOption(3, describePx4EscChannel(3, read)), '通道 3（设备 23 · AUX4 → 电机 1）');
  assert.equal(px4EscChannelShort(0, describePx4EscChannel(0, read)), '通道 0 · AUX1 → 电机 2');
});

test('无 AUX 参数时按 MAIN1..MAIN8；未分配输出 / 无参数时给通用说明', () => {
  const read = reader({ PWM_MAIN_FUNC1: 101, PWM_MAIN_FUNC2: 0 });
  assert.deepEqual(describePx4EscChannel(0, read), { output: 'MAIN1', motor: 1, known: true });
  assert.deepEqual(describePx4EscChannel(1, read), { output: 'MAIN2', motor: null, known: true });
  assert.deepEqual(describePx4EscChannel(7, read), { output: '第 8 路输出', motor: null, known: false });
  assert.equal(px4EscChannelOption(1, describePx4EscChannel(1, read)), '通道 1（设备 21 · MAIN2）');
});

test('有 IO 板同时存在 MAIN/AUX 参数时以 AUX（FMU 直出）为准，通道越界按 0..7 截断', () => {
  const read = reader({ PWM_AUX_FUNC1: 0, PWM_MAIN_FUNC1: 101 });
  assert.deepEqual(describePx4EscChannel(0, read), { output: 'AUX1', motor: null, known: true });
  assert.equal(px4EscChannelOption(9, { output: 'AUX8', motor: 8, known: true }), '通道 7（设备 27 · AUX8 → 电机 8）');
  assert.equal(px4EscChannelShort(-1, { output: 'AUX1', motor: null, known: true }), '通道 0 · AUX1');
});

test('parseSerialPassthroughStatus：识别当前通道的实例 / 其它通道实例 / 无实例 / 无输出', () => {
  const status = [
    '> serialpassthrough status',
    'INFO  [serialpassthrough] [0] device_id=23  dev=  baud=19200  esc_ch=3  swap=0  single=0',
    'INFO  [serialpassthrough]     pending rx(mavlink->uart)=0  tx(uart->mavlink)=0'
  ].join('\n');
  assert.deepEqual(parseSerialPassthroughStatus(status, 23), {
    kind: 'instance',
    deviceId: 23,
    channel: 3,
    baud: 19200
  });
  // 查的是另一个设备号：应报 other 并带上实际在跑的设备/通道
  assert.deepEqual(parseSerialPassthroughStatus(status, 20), {
    kind: 'other',
    deviceId: 23,
    channel: 3,
    baud: 19200
  });
  assert.deepEqual(
    parseSerialPassthroughStatus('INFO  [serialpassthrough] serialpassthrough: no instances running', 23),
    { kind: 'none', deviceId: null, channel: null, baud: null }
  );
  // 固件没有编译 serialpassthrough 驱动：nsh 报 command not found
  assert.deepEqual(
    parseSerialPassthroughStatus(
      '> serialpassthrough status\nserialpassthrough status\nnsh: serialpassthrough: command not found\nnsh>',
      23
    ),
    { kind: 'missing', deviceId: null, channel: null, baud: null }
  );
  assert.deepEqual(parseSerialPassthroughStatus('> serialpassthrough status', 23), {
    kind: 'unknown',
    deviceId: null,
    channel: null,
    baud: null
  });
  assert.deepEqual(parseSerialPassthroughStatus('', 23), {
    kind: 'unknown',
    deviceId: null,
    channel: null,
    baud: null
  });
  // 非空 dev 路径（普通串口直通实例）也要能匹配
  const devPath = 'INFO  [serialpassthrough] [0] device_id=0  dev=/dev/ttyS1  baud=57600  esc_ch=-1  swap=0  single=0';
  assert.equal(parseSerialPassthroughStatus(devPath, 20).kind, 'other');
  assert.equal(parseSerialPassthroughStatus(devPath, 20).channel, null);
});

test('filterPassthroughLog：只保留 ESC 直通 / bit-bang 相关日志行并去重', () => {
  const dmesg = [
    '> dmesg',
    'INFO  [logger] logger started (mode=all)',
    'INFO  [serialpassthrough] serialpassthrough: starting on ESC bitbang channel 3 at 19200 baud',
    'INFO  [serialpassthrough] serialpassthrough: starting on ESC bitbang channel 3 at 19200 baud',
    'ERROR [serialpassthrough] serialpassthrough: output 4 is not assigned to a motor',
    'WARN  [serialpassthrough] serialpassthrough: refusing ESC channel 3 while armed',
    'ERROR [serialpassthrough] Failed to init bitbang_uart at 19200 baud',
    'INFO  [commander] Takeoff detected'
  ].join('\r\n');
  const lines = filterPassthroughLog(dmesg);
  assert.equal(lines.length, 4);
  assert.match(lines[0], /starting on ESC bitbang channel 3/);
  assert.match(lines[1], /not assigned to a motor/);
  assert.match(lines[2], /refusing ESC channel 3 while armed/);
  assert.match(lines[3], /Failed to init bitbang_uart/);
  assert.deepEqual(filterPassthroughLog('INFO  [logger] nothing here'), []);
  assert.equal(filterPassthroughLog(dmesg, 2).length, 2);
});
