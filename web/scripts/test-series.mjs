/**
 * 曲线序列键（studio/series.ts）—— 支持任意消息字段之后，键的解析与取值必须可测。
 *
 * 这里覆盖的都是"会静默画错"的路径：
 *   * 键解析错 → 序列永远没数据（图上一条空线，看起来像飞控没发）；
 *   * raw 取值错 → 非数值被当成 0 画进去（比空线更糟，会让人以为真是 0）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseKey,
  plottableRawFields,
  rawFieldValue,
  rawKey,
  seriesLabel,
  seriesUnit,
  snapKey,
  snapIdOf,
  isKnownSnapKey
} from '../src/studio/series.ts';

test('键的构造与解析：快照与 raw 各自往返', () => {
  assert.deepEqual(parseKey(snapKey(47)), { kind: 'snap', id: 47 });
  assert.deepEqual(parseKey(rawKey('SERVO_OUTPUT_RAW', 'servo1_raw')), {
    kind: 'raw',
    msg: 'SERVO_OUTPUT_RAW',
    field: 'servo1_raw'
  });
});

test('认不出的键一律返回 null，不抛异常', () => {
  for (const bad of ['', 'x:', 's:', 's:abc', 's:0', 'r:', 'r:ATTITUDE', 'r::roll', 'roll']) {
    assert.equal(parseKey(bad), null, '应当拒绝：' + JSON.stringify(bad));
  }
  // 数组下标里的冒号不会出现在字段名里，但键里出现两次冒号不该把字段名截断
  assert.deepEqual(parseKey('r:ATTITUDE:roll'), { kind: 'raw', msg: 'ATTITUDE', field: 'roll' });
});

test('raw 取值：数字留下，非数值一律 NaN（不能被当成 0 画进图里）', () => {
  const f = {
    roll: 0.12,
    armed: true,
    mode: 'AUTO',
    nothing: null,
    bad: Number.NaN,
    voltages: [12.4, 12.3, Number.NaN]
  };
  assert.equal(rawFieldValue(f, 'roll'), 0.12);
  assert.ok(Number.isNaN(rawFieldValue(f, 'armed')), '布尔不当 0/1 画');
  assert.ok(Number.isNaN(rawFieldValue(f, 'mode')));
  assert.ok(Number.isNaN(rawFieldValue(f, 'nothing')));
  assert.ok(Number.isNaN(rawFieldValue(f, 'bad')));
  assert.ok(Number.isNaN(rawFieldValue(f, 'missing')));
  // 数组下标：真实存在的槽能取到，空槽是 NaN
  assert.equal(rawFieldValue(f, 'voltages[0]'), 12.4);
  assert.ok(Number.isNaN(rawFieldValue(f, 'voltages[5]')), '越界不是 0');
  assert.ok(Number.isNaN(rawFieldValue(f, 'voltages[x]')), '非法下标不当字段名');
});

test('可画字段清单：数组按下标展开，只列数值项', () => {
  const fields = plottableRawFields({
    time_boot_ms: 1234,
    servo1_raw: 1500,
    voltages: [12.4, 12.3, null, 0xffff],
    flag: true,
    name: 'x'
  });
  // 0xFFFF 是 MAVLink 的"空槽"约定值，但在 raw 通道里它就是个数（原始单位、不做归一化），
  // 所以照样列出来 —— 该不该把它当空，是消费者按固件约定判断的事，不是这一层。
  assert.deepEqual(fields.sort(), ['servo1_raw', 'time_boot_ms', 'voltages[0]', 'voltages[1]', 'voltages[3]'].sort());
});

test('显示名与单位：快照走中文字典，raw 走"消息中文名 · 字段原名"且单位为空', () => {
  assert.equal(seriesLabel(snapKey(1), 'zh'), '横滚角');
  assert.equal(seriesLabel(snapKey(1), 'en'), 'roll');
  assert.equal(seriesUnit(snapKey(1)), 'rad');
  // raw 字段名保留英文：它是 MAVLink 方言里的标识符，译了就搜不到源码
  assert.equal(seriesLabel(rawKey('ATTITUDE', 'rollspeed'), 'zh'), '姿态 · rollspeed');
  assert.equal(seriesLabel(rawKey('ATTITUDE', 'rollspeed'), 'en'), 'ATTITUDE · rollspeed');
  assert.equal(seriesUnit(rawKey('ATTITUDE', 'rollspeed')), '', 'raw 通道是原始单位，不猜');
});

test('快照键的辅助判断', () => {
  assert.equal(snapIdOf(snapKey(9)), 9);
  assert.equal(snapIdOf(rawKey('ATTITUDE', 'roll')), 0);
  assert.equal(isKnownSnapKey(snapKey(78)), true);
  assert.equal(isKnownSnapKey(snapKey(999)), false, '配置里可能留着已删除的字段');
});
