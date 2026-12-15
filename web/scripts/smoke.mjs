/**
 * 一次性解码冒烟测试（留在仓库里当回归用）。
 *
 * 跑法：  pnpm smoke   （= node scripts/smoke.mjs）
 *
 * 为什么可以直接 import .ts：Node 22.6+ 起内置类型剥离，Node 26 默认开启，
 * decode.ts 只用了可擦除语法（interface / 类型注解，无 enum / namespace），
 * 所以不需要 tsx / ts-node / 预编译，也不需要 jsdom。
 *
 * 关键：**手工按 frames.md 的偏移拼字节**做第一组断言，
 * 而不是用我们自己的 encodeTelemetryFrame 造帧——否则编码器和解码器一起错
 * （比如小端写成大端）也能"通过"。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const decodeUrl = new URL('../src/lib/decode.ts', import.meta.url);
const {
  decodeTelemetry,
  decodeTelemetryInto,
  encodeTelemetryFrame,
  parseControlFrame,
  MAGIC,
  KIND_TELEMETRY,
  HEADER_LEN,
  ENTRY_LEN,
  FIELD_SLOTS
} = await import(decodeUrl.href);

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(['PASS', name]);
  } catch (err) {
    results.push(['FAIL', name, err && err.message ? err.message : String(err)]);
  }
}

// ---------------------------------------------------------------------------
// 1) 手工拼一帧：3 个字段（roll=1.5, pitch=-2.25, yaw=3.75）
//    偏移严格照 frames.md §1：magic@0 kind@1 count@2(u16) seq@4(u32) t@8(f32)
// ---------------------------------------------------------------------------
function manualFrame(entries, seq, t) {
  const buf = new ArrayBuffer(12 + 6 * entries.length);
  const v = new DataView(buf);
  v.setUint8(0, 0x4e); // 'N'
  v.setUint8(1, 0x01); // 1 = TELEMETRY
  v.setUint16(2, entries.length, true);
  v.setUint32(4, seq, true);
  v.setFloat32(8, t, true);
  for (let i = 0; i < entries.length; i++) {
    v.setUint16(12 + i * 6, entries[i][0], true);
    v.setFloat32(12 + i * 6 + 2, entries[i][1], true);
  }
  return buf;
}

check('手工帧：3 字段 id/value 正确、seq/t 正确、dirty 只标这 3 个', () => {
  const out = new Float32Array(FIELD_SLOTS);
  const dirty = new Uint8Array(FIELD_SLOTS);
  const seen = new Uint8Array(FIELD_SLOTS);
  const buf = manualFrame(
    [
      [1, 1.5],
      [2, -2.25],
      [3, 3.75]
    ],
    42,
    123.5
  );
  const h = decodeTelemetry(buf, out, dirty, seen);
  assert.ok(h, 'decodeTelemetry 返回 null');
  assert.equal(h.seq, 42);
  assert.equal(h.t, Math.fround(123.5));
  assert.equal(h.count, 3);
  assert.equal(out[1], Math.fround(1.5));
  assert.equal(out[2], Math.fround(-2.25));
  assert.equal(out[3], Math.fround(3.75));
  assert.equal(out[4], 0, '帧里没有的 id 必须保持原值');
  assert.deepEqual(Array.from(dirty).filter((x) => x === 1).length, 3);
  assert.equal(dirty[1], 1);
  assert.equal(dirty[2], 1);
  assert.equal(dirty[3], 1);
  assert.equal(dirty[4], 0);
  assert.equal(seen[1], 1);
  assert.equal(seen[4], 0);
});

check('字节序真的是小端（大端解出来的值会明显不同）', () => {
  const out = new Float32Array(FIELD_SLOTS);
  const buf = manualFrame([[9, 100.5]], 1, 0);
  const h = decodeTelemetry(buf, out, null, null);
  assert.ok(h);
  assert.equal(out[9], Math.fround(100.5));
});

check('未知 field_id 被忽略、不越界（id=999）', () => {
  const out = new Float32Array(FIELD_SLOTS);
  const buf = manualFrame(
    [
      [7, 1],
      [999, 2],
      [8, 3]
    ],
    2,
    0
  );
  const h = decodeTelemetry(buf, out, null, null);
  assert.ok(h);
  assert.equal(h.count, 3);
  assert.equal(out[7], Math.fround(1));
  assert.equal(out[8], Math.fround(3));
});

check('count 变小（早期字段少）能正常处理', () => {
  const out = new Float32Array(FIELD_SLOTS);
  assert.ok(
    decodeTelemetry(
      manualFrame(
        [
          [1, 1],
          [2, 2],
          [3, 3]
        ],
        1,
        0
      ),
      out,
      null,
      null
    )
  );
  const h = decodeTelemetry(manualFrame([[1, 5]], 2, 1), out, null, null);
  assert.ok(h);
  assert.equal(h.count, 1);
  assert.equal(out[1], Math.fround(5));
  assert.equal(out[2], Math.fround(2), '上一帧的字段要保持');
});

check('坏帧全部返回 null，不抛异常', () => {
  const out = new Float32Array(FIELD_SLOTS);
  // magic 错
  const badMagic = manualFrame([[1, 1]], 1, 0);
  new DataView(badMagic).setUint8(0, 0x00);
  assert.equal(decodeTelemetry(badMagic, out, null, null), null);
  // kind 错
  const badKind = manualFrame([[1, 1]], 1, 0);
  new DataView(badKind).setUint8(1, 0x02);
  assert.equal(decodeTelemetry(badKind, out, null, null), null);
  // 截断：count=10 但只给 12 字节
  const trunc = new ArrayBuffer(12);
  new DataView(trunc).setUint8(0, 0x4e);
  new DataView(trunc).setUint8(1, 0x01);
  new DataView(trunc).setUint16(2, 10, true);
  assert.equal(decodeTelemetry(trunc, out, null, null), null);
  // 空 buffer
  assert.equal(decodeTelemetry(new ArrayBuffer(0), out, null, null), null);
});

check('encodeTelemetryFrame 与手工布局逐字节一致（round-trip）', () => {
  const entries = [
    { id: 1, value: 0.5 },
    { id: 10, value: 120.5 },
    { id: 15, value: 14.25 }
  ];
  const encoded = new Uint8Array(encodeTelemetryFrame(7, 9.5, entries));
  const manual = new Uint8Array(
    manualFrame(
      [
        [1, 0.5],
        [10, 120.5],
        [15, 14.25]
      ],
      7,
      9.5
    )
  );
  assert.equal(encoded.length, 12 + 6 * 3);
  assert.deepEqual(Array.from(encoded), Array.from(manual));

  const out = new Float32Array(FIELD_SLOTS);
  const h = decodeTelemetryInto(encoded, out, null, null);
  assert.ok(h);
  assert.equal(h.seq, 7);
  assert.equal(out[1], Math.fround(0.5));
  assert.equal(out[10], Math.fround(120.5));
  assert.equal(out[15], Math.fround(14.25));
});

check('脏标记：同一个值重复收到不再置脏', () => {
  const out = new Float32Array(FIELD_SLOTS);
  const dirty = new Uint8Array(FIELD_SLOTS);
  decodeTelemetry(manualFrame([[1, 2]], 1, 0), out, dirty, null);
  assert.equal(dirty[1], 1);
  dirty.fill(0);
  decodeTelemetry(manualFrame([[1, 2]], 2, 1), out, dirty, null);
  assert.equal(dirty[1], 0, '值没变就不该脏');
  decodeTelemetry(manualFrame([[1, 3]], 3, 2), out, dirty, null);
  assert.equal(dirty[1], 1);
});

// ---------------------------------------------------------------------------
// 2) 控制帧
// ---------------------------------------------------------------------------
check('控制帧 hello 解析出字段字典', () => {
  const f = parseControlFrame(
    JSON.stringify({ type: 'hello', proto: 1, server: 'gcsd/0.1.0', fields: [{ id: 1, name: 'roll', unit: 'rad' }] })
  );
  assert.ok(f);
  assert.equal(f.type, 'hello');
  assert.equal(f.proto, 1);
  assert.equal(f.fields.length, 1);
  assert.equal(f.fields[0].name, 'roll');
});

check('控制帧 status / stats / error / pong 解析', () => {
  const s = parseControlFrame(
    JSON.stringify({
      type: 'status',
      link: 'connected',
      endpoint: 'tcp:127.0.0.1:5760',
      mavlink_version: 2,
      sysid: 1,
      compid: 1
    })
  );
  assert.ok(s && s.type === 'status');
  assert.equal(s.link, 'connected');
  const st = parseControlFrame(
    JSON.stringify({ type: 'stats', rx_msgs: 1, rx_bytes: 2, drop_frames: 3, clients: 4, uptime_s: 5 })
  );
  assert.ok(st && st.type === 'stats');
  assert.equal(st.drop_frames, 3);
  const e = parseControlFrame(JSON.stringify({ type: 'error', code: 'bad_frame', message: 'x' }));
  assert.ok(e && e.type === 'error');
  assert.equal(e.code, 'bad_frame');
  const p = parseControlFrame(JSON.stringify({ type: 'pong', t: 1, server_t: 2 }));
  assert.ok(p && p.type === 'pong');
  assert.equal(p.server_t, 2);
});

check('坏控制帧降级：非法 JSON 返回 null，未知 type 归 UnknownFrame', () => {
  assert.equal(parseControlFrame('{not json'), null);
  assert.equal(parseControlFrame('[]'), null);
  assert.equal(parseControlFrame('"str"'), null);
  const u = parseControlFrame(JSON.stringify({ type: 'future_thing', x: 1 }));
  assert.ok(u);
  assert.equal(u.type, 'future_thing');
  assert.equal(u.unknownType, 'future_thing');
  assert.equal(u.x, 1);
});

// ---------------------------------------------------------------------------
// 3) 契约常量和字段表自检
// ---------------------------------------------------------------------------
check('常量与 frames.md §1 一致', () => {
  assert.equal(MAGIC, 0x4e);
  assert.equal(KIND_TELEMETRY, 0x01);
  assert.equal(HEADER_LEN, 12);
  assert.equal(ENTRY_LEN, 6);
  assert.ok(FIELD_SLOTS >= 60);
});

check('fields.ts 的字段表就是 §3 的 1..60，无空洞', () => {
  const src = readFileSync(resolve(here, '../src/lib/fields.ts'), 'utf8');
  const ids = [...src.matchAll(/\{ id: (\d+), name: '([^']+)', unit: '([^']+)' \}/g)].map((m) => Number(m[1]));
  assert.equal(ids.length, 60, '应有 60 条');
  for (let i = 0; i < 60; i++) assert.equal(ids[i], i + 1, '第 ' + (i + 1) + ' 条 id 不是 ' + (i + 1));
});

// ---------------------------------------------------------------------------
let failed = 0;
for (const [status, name, msg] of results) {
  if (status === 'FAIL') failed++;
  console.log((status === 'PASS' ? '  ok  ' : '  FAIL') + '  ' + name + (msg ? '\n         ' + msg : ''));
}
console.log('\n' + (results.length - failed) + '/' + results.length + ' 通过');
if (failed > 0) process.exit(1);
