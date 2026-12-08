/** 语言切换的纯逻辑（display.ts）——UI 开关的行为由它决定，必须可测。 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { pickEnum, pickEnumPair, pickName } from '../src/lib/i18n/display.ts';

const meta = { human_name: '罗盘朝向', human_name_en: 'Compass orientation' };
const metaZhOnly = { human_name: '罗盘朝向' };
const v = { text: '禁用', text_en: 'Disabled' };
const vUntouched = { text: 'GlobalPosition' };

test('中文模式：显示译稿', () => {
  assert.equal(pickName(meta, 'zh'), '罗盘朝向');
  assert.equal(pickEnum(v, 'zh'), '禁用');
});

test('英文模式：显示原文（对照官方文档用）', () => {
  assert.equal(pickName(meta, 'en'), 'Compass orientation');
  assert.equal(pickEnum(v, 'en'), 'Disabled');
});

test('没翻译过的条目：两种模式都显示原值，不出现空串', () => {
  assert.equal(pickName(metaZhOnly, 'en'), '罗盘朝向', '没有 _en 时退回当前值');
  assert.equal(pickEnum(vUntouched, 'en'), 'GlobalPosition');
  assert.equal(pickEnum(vUntouched, 'zh'), 'GlobalPosition');
  assert.equal(pickName(null, 'zh', '（无）'), '（无）');
  assert.equal(pickName(undefined, 'en', '（无）'), '（无）');
});

test('对照形式：中文模式带原文，英文模式不自我重复', () => {
  assert.equal(pickEnumPair(v, 'zh'), '禁用（Disabled）');
  assert.equal(pickEnumPair(v, 'en'), 'Disabled', '英文模式不该出现 Disabled（Disabled）');
  assert.equal(pickEnumPair(vUntouched, 'zh'), 'GlobalPosition');
});
