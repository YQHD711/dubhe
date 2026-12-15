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
  flattenRawFields,
  nextRawSampleTime,
  vehicleTimeS,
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

// ---- 采样时刻（PITFALLS F25：raw 帧成批到达，不能用到达时刻当时间戳）----

test('机载时间：优先 time_boot_ms（毫秒），其次 time_usec（微秒），都没有则 NaN', () => {
  assert.equal(vehicleTimeS({ time_boot_ms: 12345 }), 12.345);
  assert.equal(vehicleTimeS({ time_usec: 12345678 }), 12.345678);
  assert.equal(vehicleTimeS({ time_boot_ms: 1000, time_usec: 9e9 }), 1);
  assert.ok(Number.isNaN(vehicleTimeS({ roll: 0.1 })));
  assert.ok(Number.isNaN(vehicleTimeS({ time_boot_ms: 'x' })));
});

test('采样时刻：一批 4 帧挤在同一毫秒到达，仍按机载时间拉开 33 ms', () => {
  // 这是毛刺的根因：4 帧到达时刻几乎相同，机载时间才是真实间距
  let clock;
  const now = 100;
  const ts = [];
  for (let i = 0; i < 4; i++) {
    const r = nextRawSampleTime(clock, 33.3 + i * 0.0333, now); // 机载 33 ms 一帧，到达同一刻
    ts.push(r.t);
    clock = r.clock;
  }
  assert.ok(Math.abs(ts[0] - 100) < 1e-9, '首帧锚在到达时刻');
  for (let i = 1; i < 4; i++) {
    const gap = ts[i] - ts[i - 1];
    assert.ok(Math.abs(gap - 0.0333) < 1e-6, '间距应是机载的 33.3 ms，实际 ' + gap);
  }
});

test('采样时刻：机载时间回退 / 跳太远 / 没有机载时间，都重新锚定到到达时刻', () => {
  const clock = { vt: 100, lt: 50 };
  // 回退（飞控重启）
  assert.equal(nextRawSampleTime(clock, 1, 200).t, 200);
  // 跳太远（链路断过）
  assert.equal(nextRawSampleTime(clock, 100 + 30, 200).t, 200);
  // 没有机载时间
  const r = nextRawSampleTime(clock, Number.NaN, 200);
  assert.equal(r.t, 200);
  assert.equal(r.clock, null);
});

test('采样时刻：机载时间为 0 是合法值（刚上电第一帧）', () => {
  const r = nextRawSampleTime({ vt: 0, lt: 10 }, 0.0333, 99);
  assert.ok(Math.abs(r.t - 10.0333) < 1e-9);
});

test('采样时刻：机载时间没在走（d=0）时退回到达时刻，不把所有样本叠在一列', () => {
  const r = nextRawSampleTime({ vt: 5, lt: 10 }, 5, 99);
  assert.equal(r.t, 99, '时间字段冻住时要以到达时刻为准');
  assert.equal(r.clock.lt, 99);
});

test('flattenRawFields: 数值表全量展开，保留 0/布尔/字符串/null/数组每个下标/嵌套对象', () => {
  const cells = flattenRawFields({
    time_boot_ms: 1234,
    roll: 0.10000000149011612,
    zero: 0,
    armed: true,
    mode: 'AUTO',
    empty: null,
    bad: Number.NaN,
    voltages: [12.4, 0, null],
    actuator: [
      { id: 1, value: -1 },
      { id: 2, value: 0.5 }
    ],
    nothing: []
  });
  assert.deepEqual(
    cells.map((c) => c.path),
    [
      'time_boot_ms',
      'roll',
      'zero',
      'armed',
      'mode',
      'empty',
      'bad',
      'voltages[0]',
      'voltages[1]',
      'voltages[2]',
      'actuator[0].id',
      'actuator[0].value',
      'actuator[1].id',
      'actuator[1].value'
    ],
    '空数组不产生行，其余所有字段（含 0/null/文本/布尔）都在'
  );
  const byPath = Object.fromEntries(cells.map((c) => [c.path, c]));
  assert.deepEqual(byPath.time_boot_ms, { path: 'time_boot_ms', kind: 'number', text: '1234' });
  assert.equal(byPath.roll.text, '0.1', '浮点噪声按 8 位有效数字收敛，整数不截断');
  assert.equal(byPath.zero.text, '0');
  assert.equal(byPath.armed.kind, 'boolean');
  assert.equal(byPath.armed.text, 'true');
  assert.equal(byPath.mode.kind, 'string');
  assert.equal(byPath.mode.text, 'AUTO');
  assert.equal(byPath.empty.kind, 'null');
  assert.equal(byPath.empty.text, '—');
  assert.equal(byPath.bad.kind, 'null');
  assert.equal(byPath['voltages[1]'].text, '0');
  assert.equal(byPath['voltages[2]'].text, '—');
  assert.equal(byPath['actuator[1].value'].text, '0.5');
  assert.ok(cells.filter((c) => c.kind === 'number').length >= 8, '数值字段一个不丢');
  // 空对象直接返回空数组，不抛异常
  assert.deepEqual(flattenRawFields({}), []);
});
