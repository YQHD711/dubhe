// plotMath 的单测：框选 / 缩放 / 平移 / 按像素列聚合。
//
// 这些是「用户拖了一下鼠标，到底该看到哪一段」的全部算术。canvas 画得对不对
// 肉眼能看出来，但「反向拖拽会不会把视图搞反」「缩到边界会不会漂移」看不出来，
// 只能靠断言。

import assert from 'node:assert/strict';
import test from 'node:test';

import { aggregateColumns, panBy, pxToTime, quantileRange, selectionToRange, wheelZoom } from '../src/lib/plotMath.ts';

const FULL = { min: 0, max: 1000 };
const ALL = { min: 0, max: 1000 };
const LEFT = 10;
const WIDTH = 100;
const OPTS = { minPx: 6, minSpanUs: 1 };

test('pxToTime：线性映射，且夹到绘图区边界', () => {
  assert.equal(pxToTime(FULL, LEFT, LEFT, WIDTH), 0);
  assert.equal(pxToTime(FULL, LEFT + WIDTH, LEFT, WIDTH), 1000);
  assert.equal(pxToTime(FULL, LEFT + WIDTH / 2, LEFT, WIDTH), 500);
  // 拖到绘图区外：夹到两端，而不是外推成负数 / 超过全览
  assert.equal(pxToTime(FULL, 0, LEFT, WIDTH), 0);
  assert.equal(pxToTime(FULL, 999, LEFT, WIDTH), 1000);
});

test('框选：正向拖拽取中间一段', () => {
  const r = selectionToRange(FULL, ALL, LEFT, WIDTH, LEFT + 25, LEFT + 75, OPTS);
  assert.deepEqual(r, { min: 250, max: 750 });
});

test('框选：反向拖拽（从右往左）结果相同', () => {
  const a = selectionToRange(FULL, ALL, LEFT, WIDTH, LEFT + 75, LEFT + 25, OPTS);
  assert.deepEqual(a, { min: 250, max: 750 });
});

test('框选：拖动距离太短（点击/手抖）返回 null，不放大', () => {
  assert.equal(selectionToRange(FULL, ALL, LEFT, WIDTH, LEFT + 40, LEFT + 43, OPTS), null);
});

test('框选：时间跨度太小返回 null（已经放到极限）', () => {
  // 1 px = 10 us，2 px 只有 20 us < minSpanUs
  const tiny = { minPx: 1, minSpanUs: 5000 };
  assert.equal(selectionToRange(FULL, ALL, LEFT, WIDTH, LEFT + 10, LEFT + 12, tiny), null);
});

test('框选：在放大后的视图里继续框选，映射到正确的子区间', () => {
  const zoomed = { min: 200, max: 400 };
  const r = selectionToRange(zoomed, ALL, LEFT, WIDTH, LEFT, LEFT + WIDTH / 2, OPTS);
  assert.deepEqual(r, { min: 200, max: 300 });
});

test('滚轮：锚点不动（鼠标下的那个时刻留在原地）', () => {
  const anchorFrac = 0.25;
  const anchor = 250;
  const z = wheelZoom(FULL, ALL, anchorFrac, 0.5, 1);
  // 缩放后 1/4 处仍然是 250
  const f = (250 - z.min) / (z.max - z.min);
  assert.ok(Math.abs(f - anchorFrac) < 1e-9, '锚点漂移了：' + f);
  assert.ok(z.max - z.min < 1000, '应当放大');
  void anchor;
});

test('滚轮：缩到全览就停住，不会把视图推到数据外', () => {
  const z = wheelZoom(FULL, ALL, 0.5, 4, 1);
  assert.deepEqual(z, { min: 0, max: 1000 });
});

test('滚轮：在左边界放大时保持跨度并夹住（不漂移）', () => {
  const view = { min: 0, max: 500 };
  const z = wheelZoom(view, ALL, 0, 2, 1);
  assert.ok(z.min >= ALL.min && z.max <= ALL.max);
  assert.ok(Math.abs(z.max - z.min - 1000) < 1e-9, '跨度应当是 1000（夹到全览）');
});

test('滚轮：最小跨度保护', () => {
  const view = { min: 0, max: 2000 };
  const z = wheelZoom(view, ALL, 0.5, 0.0001, 1);
  assert.deepEqual(z, view, '已经到最小跨度时应当是空操作');
});

test('平移：向右拖 = 看更早的数据，边界夹住且跨度不变', () => {
  const view = { min: 200, max: 400 };
  const right = panBy(view, ALL, 50, WIDTH);
  assert.ok(right.min < view.min, '向右拖应当往左看');
  assert.equal(right.max - right.min, 200);
  // 拖到底：min 停在 0，跨度不变
  const far = panBy(view, ALL, 100000, WIDTH);
  assert.deepEqual(far, { min: 0, max: 200 });
});

test('按像素列聚合：每列取 min/max，尖峰不被抹掉', () => {
  const t = new Float64Array([0, 1, 2, 3, 4, 5]);
  const v = new Float32Array([0, 0, 100, 0, 0, -50]);
  const outX = new Int32Array(16);
  const outLo = new Float32Array(16);
  const outHi = new Float32Array(16);
  // 视图 0..6 映射到 left=0..6 px，于是每个点一列
  const n = aggregateColumns(t, v, 0, 6, { min: 0, max: 6 }, 0, 6, outX, outLo, outHi);
  assert.equal(n, 6);
  assert.equal(outHi[2], 100, '尖峰必须保留在列的最大值里');
  assert.equal(outLo[5], -50);
});

test('按像素列聚合：密集数据压进少量像素列，min/max 覆盖整个区间', () => {
  const n0 = 1000;
  const t = new Float64Array(n0);
  const v = new Float32Array(n0);
  for (let i = 0; i < n0; i++) {
    t[i] = i;
    v[i] = Math.sin(i / 20) * 10;
  }
  const outX = new Int32Array(64);
  const outLo = new Float32Array(64);
  const outHi = new Float32Array(64);
  const cols = aggregateColumns(t, v, 0, n0, { min: 0, max: n0 - 1 }, 0, 40, outX, outLo, outHi);
  assert.ok(cols <= 41, '列数不应超过像素宽度 + 1：' + cols);
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < cols; i++) {
    lo = Math.min(lo, outLo[i]);
    hi = Math.max(hi, outHi[i]);
  }
  // 全区间极值必须出现在某列里（否则等于把尖峰抽掉了）
  assert.ok(hi > 9.9, '最大值丢了：' + hi);
  assert.ok(lo < -9.9, '最小值丢了：' + lo);
});

test('按像素列聚合：空区间返回 0 列', () => {
  const outX = new Int32Array(4);
  const outLo = new Float32Array(4);
  const outHi = new Float32Array(4);
  assert.equal(aggregateColumns(new Float64Array(0), new Float32Array(0), 0, 0, FULL, 0, 10, outX, outLo, outHi), 0);
});
test('分位裁剪：单个离群值不会把轴拉爆', () => {
  // 999 个点都在 100±1，另有 1 个 0（传感器初始化）
  const n = 1000;
  const buf = new Float32Array(n);
  for (let i = 0; i < n - 1; i++) buf[i] = 100 + (i % 3) - 1;
  buf[n - 1] = 0;
  const r = quantileRange(buf, n);
  assert.equal(r.min, 0, '原始最小值仍然是 0（要如实统计）');
  assert.ok(r.lo > 90, '裁剪后的下限不该被 0 拉下去：' + r.lo);
  assert.ok(r.hi < 110, '上限也不该被拉爆：' + r.hi);
  assert.equal(r.clipped, 1, '被裁掉的点数要能数出来');
});

test('分位裁剪：样本太少或全等值时退化为 min/max', () => {
  const small = new Float32Array([5, 7, 6]);
  const a = quantileRange(small, 3);
  assert.deepEqual([a.lo, a.hi], [5, 7]);
  const flat = new Float32Array([2, 2, 2, 2, 2, 2, 2, 2, 2, 2]);
  const b = quantileRange(flat, 10);
  assert.equal(b.lo, 2);
  assert.ok(b.hi > b.lo, '全等值也要有非零跨度，否则除以 0');
});
