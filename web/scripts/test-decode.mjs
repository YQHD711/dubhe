/**
 * decode.ts 的单元测试（node --test，直接吃 .ts，Node 22.6+ 原生剥离类型）。
 *
 * 为什么需要：解帧是全站唯一一处「字节直接变成界面数字」的地方，1350 行里
 * 大部分是契约的 interface，真正会静默出错的只有解析那几十行。控制器那边
 * 已经有 215 个 Rust 测试，这一侧此前一个都没有。
 *
 * 盯的都是**契约允许而实现容易错**的分支（proto/frames.md §1）：
 *   * 坏帧必须返回 null，并且**不许改 out**（一帧脏数据不能污染当前画面）
 *   * 未知 field_id 忽略（向前兼容），不能越界写
 *   * 值没变不置 dirty（否则 50 Hz 全是脏标记，脏标记就失去意义）
 *   * header 是模块级单例：跨帧持有会读到别的帧，这是文档承诺的行为
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAGIC,
  KIND_TELEMETRY,
  HEADER_LEN,
  ENTRY_LEN,
  FIELD_SLOTS,
  decodeTelemetry,
  decodeTelemetryInto,
  encodeTelemetryFrame,
  parseControlFrame
} from '../src/lib/decode.ts';

function buf(entries) {
  return new Uint8Array(encodeTelemetryFrame(1, 0, entries));
}

function fresh() {
  return {
    out: new Float32Array(FIELD_SLOTS),
    dirty: new Uint8Array(FIELD_SLOTS),
    seen: new Uint8Array(FIELD_SLOTS)
  };
}

test('合法帧：值 / dirty / seen 按契约落下', () => {
  const t = fresh();
  const src = buf([
    { id: 1, value: 0.25 },
    { id: 9, value: 100 }
  ]);
  const h = decodeTelemetryInto(src, t.out, t.dirty, t.seen);

  assert.ok(h !== null);
  assert.equal(h.seq, 1);
  assert.equal(h.t, 0);
  assert.equal(h.count, 2);
  assert.equal(t.out[1], 0.25);
  assert.equal(t.out[9], 100);
  assert.equal(t.dirty[1], 1);
  assert.equal(t.dirty[9], 1);
  assert.equal(t.seen[1], 1);
  assert.equal(t.dirty[2], 0, '没出现过的字段不许是脏的');
});

test('坏帧一律返回 null，且不碰 out', () => {
  const cases = {
    太短: new Uint8Array([MAGIC, KIND_TELEMETRY, 0]),
    魔数不对: (() => {
      const b = buf([{ id: 1, value: 1 }]);
      b[0] = 0x00;
      return b;
    })(),
    种类不对: (() => {
      const b = buf([{ id: 1, value: 1 }]);
      b[1] = 0x02;
      return b;
    })(),
    count超出实际长度: (() => {
      const b = buf([{ id: 1, value: 1 }]);
      // 宣称 65535 个 entry，实际只有 1 个
      b[2] = 0xff;
      b[3] = 0xff;
      return b;
    })()
  };

  for (const [name, src] of Object.entries(cases)) {
    const t = fresh();
    t.out[1] = 42;
    assert.equal(decodeTelemetryInto(src, t.out, t.dirty, t.seen), null, name);
    assert.equal(t.out[1], 42, name + '：坏帧不许改 out');
    assert.equal(t.dirty[1], 0, name + '：坏帧不许置脏');
  }
});

test('未知 field_id 被忽略而不是越界写', () => {
  const t = fresh();
  const src = buf([
    { id: FIELD_SLOTS, value: 1 }, // 恰好越界一格
    { id: 2, value: 7 }
  ]);
  const h = decodeTelemetryInto(src, t.out, t.dirty, t.seen);
  assert.ok(h !== null);
  assert.equal(h.count, 2, 'count 说的是帧里有多少条，不是写进去多少条');
  assert.equal(t.out[2], 7);
  assert.equal(t.seen[2], 1, '第 2 条正常落下');
});

test('值没变不置 dirty，变了才置', () => {
  const t = fresh();
  decodeTelemetryInto(buf([{ id: 3, value: 1.5 }]), t.out, t.dirty, t.seen);
  assert.equal(t.dirty[3], 1);

  t.dirty.fill(0);
  decodeTelemetryInto(buf([{ id: 3, value: 1.5 }]), t.out, t.dirty, t.seen);
  assert.equal(t.dirty[3], 0, '同值重发不该把字段标脏');
  assert.equal(t.seen[3], 1, '但 seen 仍然要标：这个字段这一帧出现过');

  // 注意：值走的是 f32 通道，1.6 落下来是 1.600000023841858 —— 比较要按 f32 精度
  decodeTelemetryInto(buf([{ id: 3, value: 1.6 }]), t.out, t.dirty, t.seen);
  assert.equal(t.dirty[3], 1);
  assert.ok(Math.abs(t.out[3] - 1.6) < 1e-6);
});

test('count 变小是合法的（早期字段少，后期补齐）', () => {
  const t = fresh();
  const many = buf([
    { id: 1, value: 1 },
    { id: 2, value: 2 },
    { id: 3, value: 3 }
  ]);
  decodeTelemetryInto(many, t.out, t.dirty, t.seen);
  const h = decodeTelemetryInto(buf([{ id: 1, value: 9 }]), t.out, t.dirty, t.seen);
  assert.ok(h !== null);
  assert.equal(h.count, 1);
  assert.equal(t.out[1], 9);
  assert.equal(t.out[2], 2, '上一帧的值保留：数据帧是增量，不是快照');
});

test('dirty / seen 可为 null（契约允许）', () => {
  const t = fresh();
  const h = decodeTelemetryInto(buf([{ id: 4, value: 2.5 }]), t.out, null, null);
  assert.ok(h !== null);
  assert.equal(t.out[4], 2.5);
});

test('scratch 缓冲按需扩容：大帧（200 entry / 1212 字节）也能解', () => {
  const entries = [];
  for (let i = 1; i <= 200; i++) entries.push({ id: i, value: i * 0.5 });
  const src = buf(entries);
  assert.equal(src.length, HEADER_LEN + ENTRY_LEN * 200);

  const t = fresh();
  // 先来一帧小的，把 scratch 留在初始 1024 字节
  decodeTelemetryInto(buf([{ id: 1, value: 1 }]), t.out, t.dirty, t.seen);
  const h = decodeTelemetryInto(src, t.out, t.dirty, t.seen);
  assert.ok(h !== null);
  assert.equal(h.count, 200);
  assert.equal(t.out[200], 100);
});

test('header 是单例：跨帧持有会读到后一帧（文档承诺的行为）', () => {
  const t = fresh();
  const h1 = decodeTelemetryInto(buf([{ id: 1, value: 1 }]), t.out, t.dirty, t.seen);
  const h2 = decodeTelemetryInto(
    new Uint8Array(encodeTelemetryFrame(99, 0, [{ id: 1, value: 2 }])),
    t.out,
    t.dirty,
    t.seen
  );
  assert.equal(h1, h2, '同一个对象被就地覆写');
  assert.equal(h1.seq, 99);
});

test('decodeTelemetry 是 ArrayBuffer 入口，与 Into 版本等价', () => {
  const t = fresh();
  const ab = encodeTelemetryFrame(5, 1.25, [{ id: 6, value: 3 }]);
  const h = decodeTelemetry(ab, t.out, t.dirty, t.seen);
  assert.ok(h !== null);
  assert.equal(h.seq, 5);
  assert.equal(t.out[6], 3);
});

test('stats 可选链路流量字段：新版有值，旧服务端缺字段不报错', () => {
  const fresh = parseControlFrame(
    JSON.stringify({
      type: 'stats',
      rx_msgs: 1,
      rx_bytes: 2,
      drop_frames: 3,
      clients: 4,
      uptime_s: 5,
      rx_bytes_per_s: 3481,
      rx_frames_per_s: 48,
      tx_bytes_per_s: 102,
      tx_frames_per_s: 1
    })
  );
  assert.equal(fresh.type, 'stats');
  assert.equal(fresh.rx_bytes_per_s, 3481);
  assert.equal(fresh.rx_frames_per_s, 48);
  assert.equal(fresh.tx_bytes_per_s, 102);
  assert.equal(fresh.tx_frames_per_s, 1);
  const legacy = parseControlFrame(
    JSON.stringify({ type: 'stats', rx_msgs: 1, rx_bytes: 2, drop_frames: 3, clients: 4, uptime_s: 5 })
  );
  assert.equal(legacy.type, 'stats');
  assert.equal(legacy.rx_bytes_per_s, undefined);
});
