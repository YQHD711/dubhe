/**
 * 字段中文词典（lib/i18n/fieldLabels.ts）的**覆盖率门禁**。
 *
 * 这一层不跑翻译流水线（固件文档里没有我们自己发明的 field name），所以最容易漏：
 * 后端加一个字段、前端 fields.ts 跟上，中文词典忘了加 —— 界面上就那一条是英文，
 * 而且没人会注意到。这个测试就是为此存在的。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { FIELDS } from '../src/lib/fields.ts';
import { FIELD_ZH, MSG_ZH, fieldLabel, msgLabel, rawFieldLabel } from '../src/lib/i18n/fieldLabels.ts';

test('覆盖率：fields.ts 里每个字段都有中文名，且没有多余词条', () => {
  const missing = FIELDS.filter((f) => FIELD_ZH[f.name] === undefined).map((f) => f.id + ' ' + f.name);
  assert.deepEqual(missing, [], '这些字段还没有中文名');

  const known = new Set(FIELDS.map((f) => f.name));
  const extra = Object.keys(FIELD_ZH).filter((k) => !known.has(k));
  assert.deepEqual(extra, [], '词典里有 fields.ts 已经不存在的字段名');
});

test('中文名不是占位：非空、不是英文原文、长度可控', () => {
  for (const f of FIELDS) {
    const zh = FIELD_ZH[f.name];
    assert.ok(zh.length > 0, f.name + ' 的中文名是空的');
    assert.notEqual(zh, f.name, f.name + ' 的中文名还是英文原文（等于没译）');
    assert.ok(zh.length <= 12, f.name + ' 的中文名太长（' + zh.length + ' 字），下拉与芯片放不下：' + zh);
  }
});

test('中 / 英切换：中文取译稿，英文取原文', () => {
  assert.equal(fieldLabel('roll', 'zh'), '横滚角');
  assert.equal(fieldLabel('roll', 'en'), 'roll');
  // 术语以 data/i18n/zh/review.md §1 为准：roll/pitch/yaw = 横滚 / 俯仰 / 偏航
  assert.equal(fieldLabel('pitch', 'zh'), '俯仰角');
  assert.equal(fieldLabel('yaw', 'zh'), '偏航角');
});

test('未收录的字段名两种模式都显示原文，不出现空串', () => {
  assert.equal(fieldLabel('brand_new_field', 'zh'), 'brand_new_field');
  assert.equal(fieldLabel('brand_new_field', 'en'), 'brand_new_field');
  assert.equal(msgLabel('SOME_NEW_MSG', 'zh'), 'SOME_NEW_MSG');
});

test('消息名：常用消息有中文，raw 字段名保留英文', () => {
  assert.equal(msgLabel('ATTITUDE', 'zh'), '姿态');
  assert.equal(msgLabel('ATTITUDE', 'en'), 'ATTITUDE');
  assert.equal(rawFieldLabel('SERVO_OUTPUT_RAW', 'servo1_raw', 'zh'), '舵机 / 电机输出 · servo1_raw');
  // 消息名本身不该被译成中文后再拼一遍英文
  assert.ok(Object.values(MSG_ZH).every((v) => v.length > 0));
});
