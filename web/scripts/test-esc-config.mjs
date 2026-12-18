/**
 * 内置电调调参（AM32 / BLHeli_S）纯逻辑与 4way 流程单测：解析、校验、按字段写回保留原字节、回读校验。
 * 用假电调内存模拟 DeviceReset/InitFlash/Read/PageErase/Write，不依赖真实硬件。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseInitFlash,
  resolveEscHardware,
  buildEscSnapshot,
  readEscConfigFrom,
  writeEscConfigTo,
  serializeEscValues,
  fieldDisplayValue,
  fieldRawValue,
  fieldRawValid,
  fieldErrorText,
  escFieldVisible,
  escChangedFields,
  BLHELI_S_LAYOUT_SIZE,
  AM32_LAYOUT_SIZE
} from '../src/studio/escConfig.ts';

// ---------------------------------------------------------------------------
// 假电调（4way bootloader 内存模型）
// ---------------------------------------------------------------------------

function makeFakeEsc({
  signature,
  input,
  interfaceMode,
  address,
  bytes,
  failWrite = false,
  ignoreWrite = false,
  failReset = false
}) {
  const mem = new Uint8Array(bytes); // 从参数区地址 0 起算的整块内存（测试只需要配置区）
  const calls = [];
  const req = async (cmd, addr, payload, timeoutMs) => {
    calls.push({ cmd, addr, payload: Array.from(payload), timeoutMs });
    if (cmd === 0x35) {
      if (failReset) return { ok: false, payload: new Uint8Array(), ack: 0x0f, ackText: '一般错误', error: '' };
      return { ok: true, payload: new Uint8Array(), ack: 0, ackText: 'OK', error: '' };
    }
    if (cmd === 0x37) {
      return {
        ok: true,
        payload: new Uint8Array([signature & 0xff, (signature >> 8) & 0xff, input, interfaceMode]),
        ack: 0,
        ackText: 'OK',
        error: ''
      };
    }
    if (cmd === 0x39) {
      const page = payload[0];
      // 测试里页面按 512 字节：把该页对应配置区范围清零（配置区地址 0x1A00 时页 13 -> 偏移 0）
      const pageStart = page * 512;
      if (pageStart >= address && pageStart < address + mem.length) {
        const from = pageStart - address;
        const to = Math.min(mem.length, from + 512);
        mem.fill(0xff, from, to);
      }
      return { ok: true, payload: new Uint8Array(), ack: 0, ackText: 'OK', error: '' };
    }
    if (cmd === 0x3a) {
      const len = payload[0] === 0 ? 256 : payload[0];
      const start = addr - address;
      if (start < 0 || start >= mem.length) {
        return { ok: false, payload: new Uint8Array(), ack: 0x09, ackText: '非法参数', error: '' };
      }
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) out[i] = mem[start + i] ?? 0xff;
      return { ok: true, payload: out, ack: 0, ackText: 'OK', error: '' };
    }
    if (cmd === 0x3b) {
      if (failWrite) return { ok: false, payload: new Uint8Array(), ack: 0x0f, ackText: '一般错误', error: '' };
      if (!ignoreWrite) {
        const start = addr - address;
        for (let i = 0; i < payload.length; i += 1) mem[start + i] = payload[i];
      }
      return { ok: true, payload: new Uint8Array(), ack: 0, ackText: 'OK', error: '' };
    }
    return { ok: false, payload: new Uint8Array(), ack: 2, ackText: '非法命令', error: '' };
  };
  return { mem, calls, req };
}

function baseBlheliSBuffer() {
  const raw = new Uint8Array(BLHELI_S_LAYOUT_SIZE).fill(0xa5);
  raw[0x00] = 16;
  raw[0x01] = 7;
  raw[0x02] = 33;
  raw[0x09] = 9; // STARTUP_POWER
  raw[0x0b] = 1; // MOTOR_DIRECTION 正常
  raw[0x0f] = 1; // PROGRAMMING_BY_TX
  raw[0x15] = 3; // COMMUTATION_TIMING
  raw[0x19] = 37; // PPM_MIN_THROTTLE -> 1148
  raw[0x1a] = 208; // PPM_MAX_THROTTLE -> 1832
  raw[0x1b] = 40; // BEEP_STRENGTH
  raw[0x1c] = 80; // BEACON_STRENGTH
  raw[0x1d] = 4; // BEACON_DELAY
  raw[0x1f] = 2; // DEMAG
  raw[0x21] = 122; // PPM_CENTER -> 1488
  raw[0x23] = 7; // TEMP 140C
  raw[0x24] = 1; // LOW_RPM_PROTECTION
  raw[0x27] = 0; // BRAKE_ON_STOP
  raw[0x28] = 0; // LED
  // LAYOUT 字符串 0x40..0x50：第二位 E 才显示 LED 字段
  const layout = new TextEncoder().encode('AE-30');
  raw.set(layout, 0x40);
  const mcu = new TextEncoder().encode('EFM8B21');
  raw.set(mcu, 0x50);
  const name = new TextEncoder().encode('BLHeli_S');
  raw.set(name, 0x60);
  return raw;
}

function baseAm32Buffer({ rev = 2, timing = 2 } = {}) {
  const raw = new Uint8Array(AM32_LAYOUT_SIZE).fill(0x7e); // 模拟未识别/提示音字节
  raw[0x00] = 0;
  raw[0x01] = rev;
  raw[0x02] = 0;
  raw[0x03] = 2;
  raw[0x04] = 14;
  raw[0x11] = 0; // MOTOR_DIRECTION
  raw[0x12] = 1; // BIDIRECTIONAL_MODE
  raw[0x13] = 0; // SINUSOIDAL_STARTUP
  raw[0x14] = 1; // COMPLEMENTARY_PWM
  raw[0x15] = 1; // VARIABLE_PWM_FREQUENCY
  raw[0x16] = 1; // STUCK_ROTOR_PROTECTION
  raw[0x17] = timing;
  raw[0x18] = 24; // PWM_FREQUENCY
  raw[0x19] = 100; // STARTUP_POWER
  raw[0x1a] = 55; // MOTOR_KV -> 2220
  raw[0x1b] = 14; // MOTOR_POLES
  raw[0x1c] = 1; // BRAKE_ON_STOP
  raw[0x1d] = 0; // STALL_PROTECTION
  raw[0x1e] = 5; // BEEP_VOLUME
  raw[0x1f] = 0; // INTERVAL_TELEMETRY
  raw[0x20] = 128;
  raw[0x21] = 128;
  raw[0x22] = 128;
  raw[0x23] = 50;
  raw[0x24] = 1; // LOW_VOLTAGE_CUTOFF
  raw[0x25] = 80; // LOW_VOLTAGE_THRESHOLD -> 3.3V
  raw[0x26] = 0;
  raw[0x27] = 0;
  raw[0x28] = 8;
  raw[0x29] = 10;
  raw[0x2a] = 10;
  raw[0x2b] = 100; // TEMPERATURE_LIMIT 100C
  raw[0x2c] = 50; // CURRENT_LIMIT -> 100A
  raw[0x2d] = 6;
  raw[0x2e] = 1; // ESC_PROTOCOL DShot
  raw[0x2f] = 0;
  return raw;
}

const AM32_INIT = { signature: 0x1f06, input: 0x02, interfaceMode: 4 };
const AM32_HW = {
  family: 'am32',
  mcuName: 'STM32F051',
  address: 0x7c00,
  layoutSize: AM32_LAYOUT_SIZE,
  pageErase: null
};
const SILABS_INIT = { signature: 0xe8b2, input: 0x00, interfaceMode: 1 };
const SILABS_HW = {
  family: 'blheli_s',
  mcuName: 'EFM8BB21x',
  address: 0x1a00,
  layoutSize: BLHELI_S_LAYOUT_SIZE,
  pageErase: 13
};

// ---------------------------------------------------------------------------
// 硬件识别
// ---------------------------------------------------------------------------

test('InitFlash 解析：签名小端（B2 E8 00 01 → 0xE8B2 / 接口模式 1）', () => {
  const init = parseInitFlash(new Uint8Array([0xb2, 0xe8, 0x00, 0x01]));
  assert.deepEqual(init, { signature: 0xe8b2, input: 0, interfaceMode: 1 });
  assert.equal(parseInitFlash(new Uint8Array([1, 2])), null);
});

test('硬件识别：BFM8BB21 → BLHeli_S 0x1A00，STM32F051 → AM32 0x7C00，旧 Atmel 拒绝', () => {
  const sil = resolveEscHardware({ signature: 0xe8b2, input: 0, interfaceMode: 1 });
  assert.equal(sil.error, '');
  assert.equal(sil.hardware?.family, 'blheli_s');
  assert.equal(sil.hardware?.address, 0x1a00);
  assert.equal(sil.hardware?.pageErase, 13);

  const bb51 = resolveEscHardware({ signature: 0xe8b5, input: 0, interfaceMode: 1 });
  assert.equal(bb51.hardware?.address, 0x3000);
  assert.equal(bb51.hardware?.pageErase, 24);

  const arm = resolveEscHardware({ signature: 0x1f06, input: 0x02, interfaceMode: 4 });
  assert.equal(arm.hardware?.family, 'am32');
  assert.equal(arm.hardware?.address, 0x7c00);
  assert.equal(arm.hardware?.pageErase, null);

  const old = resolveEscHardware({ signature: 0x1f06, input: 0, interfaceMode: 2 });
  assert.equal(old.hardware, null);
  assert.ok(old.error.includes('Atmel'));

  const unknown = resolveEscHardware({ signature: 0x1234, input: 0, interfaceMode: 1 });
  assert.equal(unknown.hardware, null);
  assert.ok(unknown.error.includes('不支持的 SiLabs MCU'));
});

// ---------------------------------------------------------------------------
// BLHeli_S 解析 / 修改 / 校验
// ---------------------------------------------------------------------------

test('BLHeli_S 布局 33 解析：固件版本、名称、字段值与显示换算', () => {
  const built = buildEscSnapshot(0, SILABS_INIT, SILABS_HW, baseBlheliSBuffer());
  assert.equal(built.error, '');
  const snap = built.snapshot;
  assert.ok(snap);
  assert.equal(snap.family, 'blheli_s');
  assert.equal(snap.firmware, 'BLHeli_S 16.7');
  assert.equal(snap.name, 'BLHeli_S');
  assert.equal(snap.layoutRevision, 33);
  assert.equal(snap.writable, true);
  assert.equal(snap.warning, '');
  assert.ok(snap.displayName.includes('BLHeli_S 16.7'));
  assert.ok(snap.displayName.includes('布局 33'));

  const field = (key) => snap.fields.find((f) => f.key === key);
  assert.equal(field('STARTUP_POWER')?.options?.length, 13);
  assert.equal(snap.values.MOTOR_DIRECTION, 1);
  assert.equal(snap.values.BEEP_STRENGTH, 40);
  assert.equal(fieldDisplayValue(field('PPM_MIN_THROTTLE'), snap.values.PPM_MIN_THROTTLE), 1148);
  assert.equal(fieldDisplayValue(field('PPM_MAX_THROTTLE'), snap.values.PPM_MAX_THROTTLE), 1832);
  assert.equal(fieldDisplayValue(field('PPM_CENTER_THROTTLE'), snap.values.PPM_CENTER_THROTTLE), 1488);
  assert.equal(fieldRawValue(field('PPM_MIN_THROTTLE'), 1500), 125);
  assert.equal(snap.values.TEMPERATURE_PROTECTION, 7);
  assert.ok(field('LED_CONTROL'), '布局第二位 E：显示 LED 字段');
  // MOTOR_DIRECTION=1 时双向中位隐藏
  assert.equal(escFieldVisible(field('PPM_CENTER_THROTTLE'), { MOTOR_DIRECTION: 1 }), false);
  assert.equal(escFieldVisible(field('PPM_CENTER_THROTTLE'), { MOTOR_DIRECTION: 3 }), true);
});

test('BLHeli_S 序列化：只改被修改的字节，其余（含未知区）原样保留', () => {
  const snap = buildEscSnapshot(0, SILABS_INIT, SILABS_HW, baseBlheliSBuffer()).snapshot;
  assert.ok(snap);
  const values = { ...snap.values, MOTOR_DIRECTION: 2, BEEP_STRENGTH: 41, BIDIRECTIONAL_MODE: 0 };
  assert.deepEqual(
    escChangedFields(snap, values)
      .map((f) => f.key)
      .sort(),
    ['BEEP_STRENGTH', 'MOTOR_DIRECTION']
  );
  const res = serializeEscValues(snap, values);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.changedKeys.sort(), ['BEEP_STRENGTH', 'MOTOR_DIRECTION']);
  const diff = [];
  for (let i = 0; i < snap.raw.length; i += 1) if (res.bytes[i] !== snap.raw[i]) diff.push(i);
  assert.deepEqual(diff, [0x0b, 0x1b]);
  assert.equal(res.bytes[0x0b], 2);
  assert.equal(res.bytes[0x1b], 41);
  // 未能识别的字节段（例如 0x30..0x3F）保持原值 0xa5
  assert.equal(res.bytes[0x30], 0xa5);
  assert.equal(res.bytes[0x2c], 0xa5);
});

test('BLHeli_S 校验：越界强度 / 非法方向被拒绝并给出字段错误', () => {
  const snap = buildEscSnapshot(0, SILABS_INIT, SILABS_HW, baseBlheliSBuffer()).snapshot;
  assert.ok(snap);
  const values = { ...snap.values, BEEP_STRENGTH: 0, MOTOR_DIRECTION: 9 };
  const res = serializeEscValues(snap, values);
  assert.equal(res.changedKeys.length, 0);
  assert.equal(res.errors.length, 2);
  assert.ok(res.errors.some((e) => e.includes('提示音强度')));
  assert.ok(res.errors.some((e) => e.includes('电机方向')));
  const beep = snap.fields.find((f) => f.key === 'BEEP_STRENGTH');
  assert.equal(fieldRawValid(beep, 0), false);
  assert.ok(fieldErrorText(beep, 0).includes('1–255'));
  // 未修改的越界历史值不阻止保存其他字段
  snap.values.BEEP_STRENGTH = 0;
  snap.fields.find((f) => f.key === 'BEEP_STRENGTH');
  assert.equal(fieldRawValid(beep, 0), false);
});

test('BLHeli_S 变体与不支持布局：拒绝写入并给出明确警告', () => {
  const bluejay = baseBlheliSBuffer();
  bluejay.set(new TextEncoder().encode('Bluejay'), 0x60);
  const bj = buildEscSnapshot(0, SILABS_INIT, SILABS_HW, bluejay).snapshot;
  assert.ok(bj);
  assert.equal(bj.writable, false);
  assert.equal(bj.fields.length, 0);
  assert.ok(bj.warning.includes('Bluejay'));

  const oldLayout = baseBlheliSBuffer();
  oldLayout[0x02] = 31;
  const old = buildEscSnapshot(0, SILABS_INIT, SILABS_HW, oldLayout).snapshot;
  assert.ok(old);
  assert.equal(old.writable, false);
  assert.ok(old.warning.includes('布局版本 31'));

  const allff = buildEscSnapshot(0, SILABS_INIT, SILABS_HW, new Uint8Array(BLHELI_S_LAYOUT_SIZE).fill(0xff));
  assert.equal(allff.snapshot, null);
  assert.ok(allff.error.includes('0xFF'));
});

// ---------------------------------------------------------------------------
// AM32 解析 / 修改 / 校验
// ---------------------------------------------------------------------------

test('AM32 布局 v2 解析：电机 KV / 电压 / 电流 / 温度 / 提前角显示换算', () => {
  const built = buildEscSnapshot(0, AM32_INIT, AM32_HW, baseAm32Buffer());
  assert.equal(built.error, '');
  const snap = built.snapshot;
  assert.ok(snap);
  assert.equal(snap.family, 'am32');
  assert.equal(snap.layoutRevision, 2);
  assert.equal(snap.writable, true);
  assert.ok(snap.displayName.includes('AM32'));
  assert.ok(snap.displayName.includes('STM32F051'));
  const field = (key) => snap.fields.find((f) => f.key === key);

  assert.equal(fieldDisplayValue(field('MOTOR_KV'), snap.values.MOTOR_KV), 2220);
  assert.equal(fieldRawValue(field('MOTOR_KV'), 2220), 55);
  assert.equal(fieldDisplayValue(field('LOW_VOLTAGE_THRESHOLD'), snap.values.LOW_VOLTAGE_THRESHOLD), 3.3);
  assert.equal(fieldRawValue(field('LOW_VOLTAGE_THRESHOLD'), 3.3), 80);
  assert.equal(fieldDisplayValue(field('CURRENT_LIMIT'), snap.values.CURRENT_LIMIT), 100);
  assert.equal(fieldDisplayValue(field('SERVO_LOW_THRESHOLD'), snap.values.SERVO_LOW_THRESHOLD), 1006);
  assert.equal(fieldDisplayValue(field('SERVO_HIGH_THRESHOLD'), snap.values.SERVO_HIGH_THRESHOLD), 2006);
  assert.equal(fieldDisplayValue(field('SERVO_NEUTRAL'), snap.values.SERVO_NEUTRAL), 1502);
  assert.equal(snap.values.ESC_PROTOCOL, 1);
  assert.equal(field('ESC_PROTOCOL')?.options?.find((o) => o.value === 1)?.label, 'DShot');
  // 旧版提前角编码 0..3 → 7.5° 步进
  assert.deepEqual(
    field('TIMING_ADVANCE')?.options?.map((o) => o.label),
    ['0°', '7.5°', '15°', '22.5°']
  );
  assert.equal(snap.values.TIMING_ADVANCE, 2);
  // 温度：100 °C 可选；关闭值为 255
  assert.ok(field('TEMPERATURE_LIMIT')?.options?.some((o) => o.value === 100 && o.label === '100 °C'));
  assert.ok(field('TEMPERATURE_LIMIT')?.options?.some((o) => o.value === 255 && o.label === '关闭'));
  // 可见性
  assert.equal(escFieldVisible(field('PWM_FREQUENCY'), { VARIABLE_PWM_FREQUENCY: 1 }), false);
  assert.equal(escFieldVisible(field('PWM_FREQUENCY'), { VARIABLE_PWM_FREQUENCY: 0 }), true);
  assert.equal(escFieldVisible(field('BRAKE_STRENGTH'), { BRAKE_ON_STOP: 0 }), false);
  assert.equal(escFieldVisible(field('LOW_VOLTAGE_THRESHOLD'), { LOW_VOLTAGE_CUTOFF: 1 }), true);
  assert.equal(escFieldVisible(field('SINE_MODE_POWER'), { SINUSOIDAL_STARTUP: 0 }), false);
});

test('AM32 新提前角编码 10..42：按 0.9375° 生成选项，不混入旧编码', () => {
  const snap = buildEscSnapshot(0, AM32_INIT, AM32_HW, baseAm32Buffer({ timing: 20 })).snapshot;
  assert.ok(snap);
  const timing = snap.fields.find((f) => f.key === 'TIMING_ADVANCE');
  assert.equal(timing?.options?.length, 33);
  assert.equal(timing?.options?.[0].value, 10);
  assert.equal(timing?.options?.[0].label, '0°');
  assert.equal(timing?.options?.find((o) => o.value === 20)?.label, '9.375°');
  assert.equal(timing?.options?.[32].value, 42);
  assert.equal(timing?.options?.[32].label, '30°');
  assert.equal(snap.values.TIMING_ADVANCE, 20);
});

test('AM32 布局 v0/v1 字段裁剪：保留旧布局不认识的字段不被显示', () => {
  const v1 = buildEscSnapshot(0, AM32_INIT, AM32_HW, baseAm32Buffer({ rev: 1 })).snapshot;
  assert.ok(v1);
  const keys1 = v1.fields.map((f) => f.key);
  assert.ok(keys1.includes('BEEP_VOLUME'));
  assert.ok(keys1.includes('LOW_VOLTAGE_CUTOFF'));
  assert.ok(!keys1.includes('USE_HALL_SENSORS'));
  assert.ok(!keys1.includes('ESC_PROTOCOL'));
  assert.ok(!keys1.includes('CURRENT_LIMIT'));

  const v0 = buildEscSnapshot(0, AM32_INIT, AM32_HW, baseAm32Buffer({ rev: 0 })).snapshot;
  assert.ok(v0);
  const keys0 = v0.fields.map((f) => f.key);
  assert.ok(!keys0.includes('BEEP_VOLUME'));
  assert.ok(!keys0.includes('SERVO_NEUTRAL'));
  assert.ok(keys0.includes('MOTOR_KV'));
});

test('AM32 序列化：只修改改动字节并保留提示音（0x30..0xAF）等原值', () => {
  const snap = buildEscSnapshot(0, AM32_INIT, AM32_HW, baseAm32Buffer()).snapshot;
  assert.ok(snap);
  const current = snap.fields.find((f) => f.key === 'CURRENT_LIMIT');
  const values = {
    ...snap.values,
    MOTOR_DIRECTION: 1,
    CURRENT_LIMIT: fieldRawValue(current, 120), // 120A -> 原始 60
    TEMPERATURE_LIMIT: 255
  };
  const res = serializeEscValues(snap, values);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.changedKeys.sort(), ['CURRENT_LIMIT', 'MOTOR_DIRECTION', 'TEMPERATURE_LIMIT']);
  const diff = [];
  for (let i = 0; i < snap.raw.length; i += 1) if (res.bytes[i] !== snap.raw[i]) diff.push(i);
  assert.deepEqual(diff, [0x11, 0x2b, 0x2c]);
  assert.equal(res.bytes[0x11], 1);
  assert.equal(res.bytes[0x2c], 60);
  assert.equal(res.bytes[0x2b], 255);
  // 0x00..0x10 固件私有头与 0x30..0xAF 提示音都不动
  for (let i = 0x00; i <= 0x10; i += 1) assert.equal(res.bytes[i], snap.raw[i]);
  for (let i = 0x30; i < AM32_LAYOUT_SIZE; i += 1) assert.equal(res.bytes[i], 0x7e);
});

test('AM32 校验：电流超 200A / 温度非法 / KV 非步进值被拒绝', () => {
  const snap = buildEscSnapshot(0, AM32_INIT, AM32_HW, baseAm32Buffer()).snapshot;
  assert.ok(snap);
  const current = snap.fields.find((f) => f.key === 'CURRENT_LIMIT');
  assert.equal(fieldRawValid(current, 101), false);
  assert.equal(fieldRawValid(current, 100), true);
  assert.equal(fieldRawValid(current, 0), true);
  const res = serializeEscValues(snap, {
    ...snap.values,
    CURRENT_LIMIT: 101,
    TEMPERATURE_LIMIT: 200,
    MOTOR_KV: 300 // 原始 300 超过 uint8
  });
  assert.equal(res.errors.length, 3);
  assert.equal(res.changedKeys.length, 0);
});

test('AM32 识别保护：未知引脚且无 AM32 名称按 BLHeli_32 拒绝', () => {
  const raw = baseAm32Buffer();
  raw.fill(0x00, 0x05, 0x11); // 名称区不可打印
  const bad = buildEscSnapshot(0, { signature: 0x1f06, input: 0x99, interfaceMode: 4 }, AM32_HW, raw);
  assert.equal(bad.snapshot, null);
  assert.ok(bad.error.includes('BLHeli_32'));

  // 名称区含 AM32 时即使引脚不在默认集合也接受
  raw.set(new TextEncoder().encode('AM32_F051'), 0x05);
  const ok = buildEscSnapshot(0, { signature: 0x1f06, input: 0x99, interfaceMode: 4 }, AM32_HW, raw);
  assert.ok(ok.snapshot);
});

// ---------------------------------------------------------------------------
// 4way 读写流程
// ---------------------------------------------------------------------------

test('读取流程（BLHeli_S）：Reset → InitFlash → DeviceRead，地址 0x1A00', async () => {
  const buf = baseBlheliSBuffer();
  const fake = makeFakeEsc({ ...SILABS_INIT, address: 0x1a00, bytes: buf });
  const res = await readEscConfigFrom(0, fake.req);
  assert.equal(res.error, '');
  const snap = res.snapshot;
  assert.ok(snap);
  assert.equal(snap.family, 'blheli_s');
  assert.equal(snap.channel, 0);
  assert.deepEqual(
    fake.calls.map((c) => c.cmd),
    [0x35, 0x37, 0x3a]
  );
  assert.equal(fake.calls[2].addr, 0x1a00);
  assert.deepEqual(fake.calls[2].payload, [BLHELI_S_LAYOUT_SIZE]);
  assert.equal(snap.values.BEEP_STRENGTH, 40);
});

test('读取流程（AM32）：Reset → InitFlash → DeviceRead，地址 0x7C00', async () => {
  const fake = makeFakeEsc({ ...AM32_INIT, address: 0x7c00, bytes: baseAm32Buffer() });
  const res = await readEscConfigFrom(3, fake.req);
  assert.equal(res.error, '');
  assert.ok(res.snapshot);
  assert.equal(res.snapshot.family, 'am32');
  assert.equal(res.snapshot.channel, 3);
  assert.equal(fake.calls[2].addr, 0x7c00);
  assert.deepEqual(fake.calls[2].payload, [AM32_LAYOUT_SIZE]);
  assert.equal(res.snapshot.values.BEEP_VOLUME, 5);
});

test('读取失败：复位错误、通道非法、全 0xFF 均返回可读错误', async () => {
  const fail = makeFakeEsc({ ...SILABS_INIT, address: 0x1a00, bytes: baseBlheliSBuffer(), failReset: true });
  const r1 = await readEscConfigFrom(0, fail.req);
  assert.equal(r1.snapshot, null);
  assert.ok(r1.error.includes('复位到引导程序失败'));

  const r2 = await readEscConfigFrom(
    8,
    makeFakeEsc({ ...SILABS_INIT, address: 0x1a00, bytes: baseBlheliSBuffer() }).req
  );
  assert.ok(r2.error.includes('0–7'));

  const blank = makeFakeEsc({
    ...SILABS_INIT,
    address: 0x1a00,
    bytes: new Uint8Array(BLHELI_S_LAYOUT_SIZE).fill(0xff)
  });
  const r3 = await readEscConfigFrom(0, blank.req);
  assert.equal(r3.snapshot, null);
  assert.ok(r3.error.includes('0xFF'));
});

test('写入流程（BLHeli_S）：重新 InitFlash → 擦页 13 → 写 112 字节 → 回读校验，内存生效且其余字节不变', async () => {
  const buf = baseBlheliSBuffer();
  const fake = makeFakeEsc({ ...SILABS_INIT, address: 0x1a00, bytes: buf });
  const snap = (await readEscConfigFrom(0, fake.req)).snapshot;
  assert.ok(snap);
  fake.calls.length = 0;
  const res = await writeEscConfigTo(snap, { ...snap.values, MOTOR_DIRECTION: 2, BEEP_STRENGTH: 55 }, fake.req);
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.changedKeys.sort(), ['BEEP_STRENGTH', 'MOTOR_DIRECTION']);
  assert.ok(res.snapshot);
  assert.equal(res.snapshot.values.MOTOR_DIRECTION, 2);
  assert.equal(res.snapshot.values.BEEP_STRENGTH, 55);
  // 重新读入的原始区中未改字节仍保持原样
  assert.equal(res.snapshot.raw[0x30], 0xa5);
  assert.equal(res.snapshot.raw[0x50], 'E'.charCodeAt(0));
  assert.deepEqual(
    fake.calls.map((c) => [c.cmd, c.addr]),
    [
      [0x37, 0],
      [0x39, 0], // 擦页：地址 0，payload [13]
      [0x3b, 0x1a00],
      [0x3a, 0x1a00]
    ]
  );
  assert.deepEqual(fake.calls[1].payload, [13]);
  assert.equal(fake.calls[2].payload.length, BLHELI_S_LAYOUT_SIZE);
  assert.equal(fake.mem[0x0b], 2);
  assert.equal(fake.mem[0x1b], 55);
  assert.equal(fake.mem[0x30], 0xa5);
});

test('写入流程（AM32）：不擦页，DeviceWrite 到 0x7C00 后回读校验；0x30..0xAF 保持', async () => {
  const fake = makeFakeEsc({ ...AM32_INIT, address: 0x7c00, bytes: baseAm32Buffer() });
  const snap = (await readEscConfigFrom(1, fake.req)).snapshot;
  assert.ok(snap);
  fake.calls.length = 0;
  const res = await writeEscConfigTo(snap, { ...snap.values, MOTOR_DIRECTION: 1, MOTOR_POLES: 12 }, fake.req);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.snapshot?.values.MOTOR_POLES, 12);
  assert.deepEqual(
    fake.calls.map((c) => c.cmd),
    [0x37, 0x3b, 0x3a]
  );
  assert.equal(fake.calls[1].addr, 0x7c00);
  assert.equal(fake.calls[1].payload.length, AM32_LAYOUT_SIZE);
  assert.equal(fake.mem[0x11], 1);
  assert.equal(fake.mem[0x1b], 12);
  assert.equal(fake.mem[0x30], 0x7e);
});

test('写入保护：未修改不发任何帧；非可写快照拒绝；参数非法不发帧', async () => {
  const fake = makeFakeEsc({ ...AM32_INIT, address: 0x7c00, bytes: baseAm32Buffer() });
  const snap = (await readEscConfigFrom(0, fake.req)).snapshot;
  assert.ok(snap);
  fake.calls.length = 0;
  const same = await writeEscConfigTo(snap, { ...snap.values }, fake.req);
  assert.equal(same.ok, true);
  assert.equal(same.changedKeys.length, 0);
  assert.equal(fake.calls.length, 0);

  const ro = { ...snap, writable: false, warning: '只读测试' };
  const r1 = await writeEscConfigTo(ro, { ...snap.values, MOTOR_DIRECTION: 1 }, fake.req);
  assert.equal(r1.ok, false);
  assert.ok(r1.error.includes('只读测试'));

  const r2 = await writeEscConfigTo(snap, { ...snap.values, CURRENT_LIMIT: 101 }, fake.req);
  assert.equal(r2.ok, false);
  assert.ok(r2.error.includes('电流限制'));
  assert.equal(fake.calls.length, 0);
});

test('写入失败与回读不一致：明确报错且不误报成功', async () => {
  const failFake = makeFakeEsc({ ...AM32_INIT, address: 0x7c00, bytes: baseAm32Buffer(), failWrite: true });
  const snap = (await readEscConfigFrom(0, failFake.req)).snapshot;
  assert.ok(snap);
  const r1 = await writeEscConfigTo(snap, { ...snap.values, MOTOR_DIRECTION: 1 }, failFake.req);
  assert.equal(r1.ok, false);
  assert.ok(r1.error.includes('写入电调配置失败'));
  assert.ok(r1.error.includes('部分写入') && r1.error.includes('重新读取'), '写失败应提示可能部分写入并请重新读取');
  assert.equal(r1.needsReread, true, '写失败后旧快照不可信');

  const ignoreFake = makeFakeEsc({ ...AM32_INIT, address: 0x7c00, bytes: baseAm32Buffer(), ignoreWrite: true });
  const snap2 = (await readEscConfigFrom(0, ignoreFake.req)).snapshot;
  assert.ok(snap2);
  const r2 = await writeEscConfigTo(snap2, { ...snap2.values, MOTOR_DIRECTION: 1 }, ignoreFake.req);
  assert.equal(r2.ok, false);
  assert.ok(r2.error.includes('回读校验失败'));
  assert.ok(r2.error.includes('重新读取'));
  assert.equal(r2.needsReread, true, '回读不一致后需重新读取');
});

test('写入前失败（参数非法 / 未修改）不要求重新读取；擦页失败要求重新读取', async () => {
  const fake = makeFakeEsc({ ...AM32_INIT, address: 0x7c00, bytes: baseAm32Buffer() });
  const snap = (await readEscConfigFrom(0, fake.req)).snapshot;
  assert.ok(snap);
  const bad = await writeEscConfigTo(snap, { ...snap.values, CURRENT_LIMIT: 999 }, fake.req);
  assert.equal(bad.ok, false);
  assert.equal(bad.needsReread, false);
  const same = await writeEscConfigTo(snap, { ...snap.values }, fake.req);
  assert.equal(same.ok, true);
  assert.equal(same.needsReread, false);

  // BLHeli_S 擦页失败：配置页可能已被部分擦除，必须重新读取
  const eraseFailFake = makeFakeEsc({
    signature: 0xe8b2,
    input: 0,
    interfaceMode: 1,
    address: 0x1a00,
    bytes: baseBlheliSBuffer()
  });
  const baseReq = eraseFailFake.req;
  eraseFailFake.req = async (cmd, addr, payload, timeoutMs) => {
    if (cmd === 0x39) {
      return { ok: false, payload: new Uint8Array(), ack: 0x0f, ackText: '一般错误', error: '' };
    }
    return baseReq(cmd, addr, payload, timeoutMs);
  };
  const snapS = (await readEscConfigFrom(0, eraseFailFake.req)).snapshot;
  assert.ok(snapS);
  const r3 = await writeEscConfigTo(snapS, { ...snapS.values, MOTOR_DIRECTION: 2 }, eraseFailFake.req);
  assert.equal(r3.ok, false);
  assert.ok(r3.error.includes('擦除配置页') && r3.error.includes('重新读取'));
  assert.equal(r3.needsReread, true, '擦页失败后旧快照不可信');
});
