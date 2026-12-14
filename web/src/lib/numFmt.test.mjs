/**
 * numFmt.ts 单测：滑块面板的数值显示精度。
 *
 * 跑法： node --test src/lib/numFmt.test.mjs
 *
 * 这些数字**不是编的**，全部来自 PX4 1.18 真机（COM14）在 PID 面板上的实际读数 ——
 * 用户报障的那一屏就是 `0.21426807 / 0.2890048 / 0.006578421`。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { formatStep, formatStepOrDash } from './numFmt.ts';

test('步进 0.01 的增益：3 位小数，不再是一串 f32 尾数', () => {
  // 真机读数：MC_ROLLRATE_P = 0.21426807，increment = 0.01
  assert.equal(formatStep(0.21426807, 0.01), '0.214');
  assert.equal(formatStep(0.2890048, 0.01), '0.289');
  // 步进给的是"有效分辨率"，不是"要四舍五入到几位"：0.0036 不能被抹成 0.004
  assert.equal(formatStep(0.0036, 0.001), '0.0036');
});

test('小步进（0.0005）保留 5 位：D 项的量级就靠这些位区分', () => {
  assert.equal(formatStep(0.006578421, 0.0005), '0.00658');
  assert.equal(formatStep(0.0005, 0.0005), '0.0005');
});

test('步进 ≥ 1 或数值 ≥ 1000 时不给小数', () => {
  assert.equal(formatStep(1500, 5), '1500');
  assert.equal(formatStep(0, 1), '0');
  // 大数上留小数只会挤掉整数位
  assert.equal(formatStep(1234.56, 0.5), '1235');
});

test('补出来的尾零要剥掉，但整数部分的零不能动', () => {
  assert.equal(formatStep(12.3, 0.5), '12.3');
  assert.equal(formatStep(0, 0.01), '0');
  assert.equal(formatStep(100, 0.5), '100');
  assert.equal(formatStep(0.01, 0.01), '0.01');
});

test('步进缺失/非法时退回整数口径，不抛异常', () => {
  assert.equal(formatStep(0.5, 0), '0.5');
  assert.equal(formatStep(0.5, Number.NaN), '0.5');
  assert.equal(formatStep(Number.POSITIVE_INFINITY, 0.01), 'Infinity');
});

test('没读到值显示破折号 —— 0 是合法读数，不能拿它冒充"未知"', () => {
  assert.equal(formatStepOrDash(null, 0.01), '—');
  assert.equal(formatStepOrDash(0, 0.01), '0');
});
