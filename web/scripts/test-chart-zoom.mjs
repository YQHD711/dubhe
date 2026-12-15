// chartZoom 的单测：AnalysisChart 放大弹层的缩放 / 平移 / 框选 / log 域 / Y 自适应 / 读数格式。
//
// 这些是「在弹层里拖一下/滚一下，到底看到哪一段、读数显示什么」的全部算术。
// canvas 画得对不对肉眼能看出来，但锚点漂移、反向框选、log 轴换算、边界夹取只能靠断言。

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  boxSelectionToRange,
  clampDomain,
  dataDomain,
  domainToPixel,
  formatRange,
  formatReadout,
  formatTick,
  formatValue,
  fromDomainX,
  isFullRange,
  minSpanFor,
  narrowDomain,
  nearestSampleIndex,
  panBy,
  pixelToDomain,
  toDomainX,
  trimZeros,
  visibleYRange,
  zoomAround
} from '../src/studio/panels/analysis/chartZoom.ts';

const FULL = { min: 0, max: 1000 };
const LEFT = 10;
const WIDTH = 100;
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} !~ ${b}`);

// ---- log 域换算 ----

test('log 域换算：toDomainX/fromDomainX 往返，非正数夹到 1e-12', () => {
  close(toDomainX(100, true), 2);
  close(toDomainX(1, true), 0);
  close(toDomainX(0.1, true), -1);
  close(fromDomainX(2, true), 100);
  close(fromDomainX(toDomainX(31.62, true), true), 31.62, 1e-9);
  close(toDomainX(0, true), -12);
  close(toDomainX(-5, true), -12);
  // 线性图不换算
  assert.equal(toDomainX(42, false), 42);
  assert.equal(fromDomainX(42, false), 42);
  assert.ok(Number.isNaN(toDomainX(NaN, false)));
  assert.ok(Number.isNaN(toDomainX(Infinity, true)));
});

// ---- 基础数据域 ----

test('dataDomain：跳过 null/NaN 的 y 与非有限 x，x 省略时用下标', () => {
  assert.deepEqual(dataDomain([{ y: [1, 2, 3] }], false), { min: 0, max: 2 });
  const s = { x: [0, 1, 2, 3, 4], y: [null, 5, NaN, null, 9] };
  assert.deepEqual(dataDomain([s], false), { min: 1, max: 4 });
  const badX = { x: [NaN, 10, 20, Infinity], y: [1, 2, 3, 4] };
  // 只有下标 1/2 有效，但仍按 rawX 取范围
  assert.deepEqual(dataDomain([badX], false), { min: 10, max: 20 });
  // 跨序列合并范围
  assert.deepEqual(
    dataDomain(
      [
        { x: [5, 6], y: [1, 2] },
        { x: [1, 2], y: [3, 4] }
      ],
      false
    ),
    { min: 1, max: 6 }
  );
});

test('dataDomain：单点 / 空数据 / log 域', () => {
  assert.deepEqual(dataDomain([{ x: [1], y: [5] }], false), { min: 0.5, max: 1.5 });
  assert.equal(dataDomain([{ y: [null, NaN] }], false), null);
  assert.equal(dataDomain([], false), null);
  assert.deepEqual(dataDomain([{ x: [1, 10, 100], y: [4, 5, 6] }], true), { min: 0, max: 2 });
  // 单点 log：±0.05 decade，不产生 -Infinity
  const one = dataDomain([{ x: [10], y: [1] }], true);
  close(one.min, 0.95);
  close(one.max, 1.05);
  close(fromDomainX(one.min, true), 10 ** 0.95, 1e-9);
});

test('narrowDomain：显式 xMin/xMax 收窄；收窄成空区间时回退原范围', () => {
  assert.deepEqual(narrowDomain({ min: 0, max: 100 }, 10, undefined, false), { min: 10, max: 100 });
  assert.deepEqual(narrowDomain({ min: 0, max: 100 }, undefined, 80, false), { min: 0, max: 80 });
  assert.deepEqual(narrowDomain({ min: 0, max: 100 }, 10, 80, false), { min: 10, max: 80 });
  assert.deepEqual(narrowDomain({ min: 0, max: 100 }, 200, undefined, false), { min: 0, max: 100 });
  assert.deepEqual(narrowDomain({ min: 0, max: 100 }, undefined, 0, false), { min: 0, max: 100 });
  // log 域：xMin=10 → domain 1
  assert.deepEqual(narrowDomain({ min: 0, max: 2 }, 10, 1000, true), { min: 1, max: 2 });
});

test('minSpanFor / isFullRange', () => {
  close(minSpanFor({ min: 0, max: 1000 }), 0.2);
  close(minSpanFor({ min: 0, max: 8 }), 0.0016);
  close(minSpanFor({ min: 0, max: 1e-12 }), 1e-9);
  assert.equal(isFullRange({ min: 0, max: 1000 }, FULL), true);
  assert.equal(isFullRange({ min: 0.5, max: 1000 }, FULL), false);
  assert.equal(isFullRange({ min: 0, max: 999.5 }, FULL), false);
  // 相对容差 1e-9：浮点误差不算离开全范围
  assert.equal(isFullRange({ min: 1e-9, max: 1000 - 1e-9 }, FULL), true);
  assert.equal(isFullRange({ min: -0, max: 1000 }, FULL), true);
  assert.equal(isFullRange({ min: 5, max: 5 }, { min: 5, max: 5 }), true);
});

// ---- clamp / zoom / pan ----

test('clampDomain：夹回全范围并保持跨度', () => {
  assert.deepEqual(clampDomain({ min: -100, max: 2000 }, FULL), { min: 0, max: 1000 });
  assert.deepEqual(clampDomain({ min: 100, max: 200 }, FULL), { min: 100, max: 200 });
  assert.deepEqual(clampDomain({ min: 900, max: 1200 }, FULL), { min: 700, max: 1000 });
  assert.deepEqual(clampDomain({ min: -100, max: 100 }, FULL), { min: 0, max: 200 });
  assert.deepEqual(clampDomain({ min: 5, max: 5 }, FULL), { min: 0, max: 1000 });
  assert.deepEqual(clampDomain({ min: NaN, max: 10 }, FULL), { min: 0, max: 1000 });
});

test('clampDomain：最小跨度围绕中心展开再夹回边界', () => {
  const a = clampDomain({ min: 500, max: 500.001 }, FULL, 10);
  close(a.max - a.min, 10);
  close((a.min + a.max) / 2, 500.0005);
  const b = clampDomain({ min: 995, max: 999 }, FULL, 20);
  close(b.max, 1000);
  close(b.min, 980);
  // minSpan 比全范围还大时按全范围处理，不产生越界
  const c = clampDomain({ min: 400, max: 600 }, FULL, 5000);
  assert.deepEqual(c, { min: 0, max: 1000 });
});

test('zoomAround：指针锚点在缩放前后停在原地', () => {
  const z = zoomAround({ min: 0, max: 1000 }, FULL, 0.25, 0.5, 1);
  close(z.min, 125);
  close(z.max, 625);
  close((250 - z.min) / (z.max - z.min), 0.25);
  close(z.max - z.min, 500);
});

test('zoomAround：放大到 1/4 后锚点仍然不动', () => {
  const view = { min: 200, max: 600 };
  const z = zoomAround(view, FULL, 0.75, 0.5, 1);
  close(z.min, 350);
  close(z.max, 550);
  close((500 - z.min) / (z.max - z.min), 0.75);
});

test('zoomAround：缩小超过全范围时回到全范围', () => {
  assert.deepEqual(zoomAround({ min: 0, max: 1000 }, FULL, 0.5, 4, 1), { min: 0, max: 1000 });
  assert.deepEqual(zoomAround({ min: 400, max: 600 }, FULL, 0.5, 100, 1), { min: 0, max: 1000 });
});

test('zoomAround：缩小越界时保持跨度并夹回边界', () => {
  const z = zoomAround({ min: 0, max: 200 }, FULL, 0.9, 3, 1);
  close(z.min, 0);
  close(z.max - z.min, 600);
  assert.ok(z.min >= 0 && z.max <= 1000);
});

test('zoomAround：最小跨度保护（已到极限时是空操作）', () => {
  const view = { min: 0, max: 2000 };
  assert.deepEqual(zoomAround(view, { min: 0, max: 2000 }, 0.5, 0.0001, 1), view);
  assert.deepEqual(zoomAround(view, { min: 0, max: 2000 }, 0.5, 0, 1), view);
});

test('zoomAround：log 域缩放，锚点对应原始 Hz 也保持不动', () => {
  const base = { min: 0, max: 3 }; // 1 Hz .. 1000 Hz
  const anchorFrac = 1 / 3; // 1 Hz 在 log 域 1/3 处 → 10 Hz
  const z = zoomAround(base, base, anchorFrac, 0.5, 0.001);
  close(z.min, 0.5);
  close(z.max, 2);
  // 10 Hz 仍在该位置
  close((toDomainX(10, true) - z.min) / (z.max - z.min), anchorFrac);
  close(fromDomainX(z.min, true), Math.sqrt(10));
  close(fromDomainX(z.max, true), 100);
});

test('panBy：向右拖看更早数据，边界夹住且跨度不变', () => {
  assert.deepEqual(panBy({ min: 200, max: 400 }, FULL, 50, WIDTH), { min: 100, max: 300 });
  const far = panBy({ min: 200, max: 400 }, FULL, 100000, WIDTH);
  assert.deepEqual(far, { min: 0, max: 200 });
  const left = panBy({ min: 200, max: 400 }, FULL, -1000, WIDTH);
  assert.deepEqual(left, { min: 800, max: 1000 });
  assert.deepEqual(panBy({ min: 200, max: 400 }, FULL, 0, WIDTH), { min: 200, max: 400 });
  // width 为 0 不产生 NaN
  const z = panBy({ min: 200, max: 400 }, FULL, 10, 0);
  assert.ok(Number.isFinite(z.min) && Number.isFinite(z.max));
});

test('panBy：log 域平移按 decade 比例，边界仍夹在全范围', () => {
  const base = { min: 0, max: 2 };
  const p = panBy({ min: 0.5, max: 1.5 }, base, 50, WIDTH);
  close(p.min, 0);
  close(p.max, 1);
  assert.ok(p.min >= base.min && p.max <= base.max);
});

// ---- 像素 ↔ domain ----

test('pixelToDomain：线性映射并夹到绘图区边界', () => {
  assert.equal(pixelToDomain({ min: 0, max: 1000 }, LEFT, LEFT, WIDTH), 0);
  assert.equal(pixelToDomain({ min: 0, max: 1000 }, LEFT + WIDTH, LEFT, WIDTH), 1000);
  assert.equal(pixelToDomain({ min: 0, max: 1000 }, LEFT + WIDTH / 2, LEFT, WIDTH), 500);
  assert.equal(pixelToDomain({ min: 0, max: 1000 }, 0, LEFT, WIDTH), 0);
  assert.equal(pixelToDomain({ min: 0, max: 1000 }, 9999, LEFT, WIDTH), 1000);
});

test('domainToPixel 与 pixelToDomain 往返', () => {
  const view = { min: 12, max: 48 };
  const px = domainToPixel(view, 30, LEFT, WIDTH);
  close(px, LEFT + WIDTH / 2);
  close(pixelToDomain(view, px, LEFT, WIDTH), 30);
  // 视口外的点按外推返回（交给 canvas clip 裁剪）
  assert.ok(domainToPixel(view, 0, LEFT, WIDTH) < LEFT);
  assert.ok(domainToPixel(view, 100, LEFT, WIDTH) > LEFT + WIDTH);
  // 零点跨度不产生 NaN
  assert.equal(domainToPixel({ min: 5, max: 5 }, 5, LEFT, WIDTH), LEFT + WIDTH / 2);
});

// ---- 框选 ----

test('boxSelectionToRange：正向 / 反向拖拽结果相同', () => {
  const opts = { minPx: 6, minSpan: 1 };
  assert.deepEqual(boxSelectionToRange(FULL, FULL, LEFT, WIDTH, LEFT + 25, LEFT + 75, opts), { min: 250, max: 750 });
  assert.deepEqual(boxSelectionToRange(FULL, FULL, LEFT, WIDTH, LEFT + 75, LEFT + 25, opts), { min: 250, max: 750 });
});

test('boxSelectionToRange：拖动太短（点击/手抖）或跨度太小返回 null', () => {
  const opts = { minPx: 6, minSpan: 1 };
  assert.equal(boxSelectionToRange(FULL, FULL, LEFT, WIDTH, LEFT + 40, LEFT + 43, opts), null);
  assert.equal(boxSelectionToRange(FULL, FULL, LEFT, WIDTH, LEFT + 40, LEFT + 45, opts), null);
  // 恰好达到 minPx 阈值就算有效框选
  assert.deepEqual(boxSelectionToRange(FULL, FULL, LEFT, WIDTH, LEFT + 40, LEFT + 46, opts), { min: 400, max: 460 });
  const tiny = { minPx: 1, minSpan: 5000 };
  assert.equal(boxSelectionToRange(FULL, FULL, LEFT, WIDTH, LEFT + 10, LEFT + 12, tiny), null);
  // 拖到绘图区外：按边界夹取，不是 null
  assert.deepEqual(boxSelectionToRange(FULL, FULL, LEFT, WIDTH, -100, LEFT + 40, opts), { min: 0, max: 400 });
});

test('boxSelectionToRange：在放大后的视图里继续框选；选区夹在 base 内', () => {
  const opts = { minPx: 6, minSpan: 1 };
  const zoomed = { min: 200, max: 400 };
  assert.deepEqual(boxSelectionToRange(zoomed, FULL, LEFT, WIDTH, LEFT, LEFT + WIDTH / 2, opts), {
    min: 200,
    max: 300
  });
  // 全选放大后的视图 = 当前视图本身
  assert.deepEqual(boxSelectionToRange(zoomed, FULL, LEFT, WIDTH, LEFT, LEFT + WIDTH, opts), { min: 200, max: 400 });
});

test('boxSelectionToRange：log 图框选在 log10 域换算，结果换回 Hz 是几何中点', () => {
  const base = dataDomain([{ x: [1, 10, 100], y: [1, 2, 3] }], true);
  assert.deepEqual(base, { min: 0, max: 2 });
  const r = boxSelectionToRange(base, base, 0, 100, 25, 75, { minPx: 5, minSpan: 0.001 });
  close(r.min, 0.5);
  close(r.max, 1.5);
  close(fromDomainX(r.min, true), Math.sqrt(10), 1e-9);
  close(fromDomainX(r.max, true), Math.sqrt(1000), 1e-9);
  // 反向拖同样
  const rev = boxSelectionToRange(base, base, 0, 100, 75, 25, { minPx: 5, minSpan: 0.001 });
  close(rev.min, r.min);
  close(rev.max, r.max);
});

// ---- 最近样本 / 悬浮读数 ----

test('nearestSampleIndex：线性取最近有效样本，跳过 null y', () => {
  const s = { x: [0, 10, 20, 30], y: [1, null, 3, 4] };
  assert.equal(nearestSampleIndex(s, 9), 0);
  assert.equal(nearestSampleIndex(s, 11), 2);
  assert.equal(nearestSampleIndex(s, 29), 3);
  assert.equal(nearestSampleIndex(s, -100), 0);
  assert.equal(nearestSampleIndex(s, 1000), 3);
  // x 省略 → 下标
  assert.equal(nearestSampleIndex({ y: [5, null, 7] }, 1.6), 2);
  // 全无效
  assert.equal(nearestSampleIndex({ x: [0, 1], y: [null, NaN] }, 0), -1);
});

test('nearestSampleIndex：log 图按屏幕（log10）距离取最近，而非原始数值距离', () => {
  const s = { x: [1, 10, 100], y: [1, 2, 3] };
  // 线性下 50 离 10 更近（40 vs 50）；log 域下离 100 更近（0.301 vs 0.699 decade）
  assert.equal(nearestSampleIndex(s, 50, { xLog: true }), 2);
  assert.equal(nearestSampleIndex(s, 50, { xLog: false }), 1);
});

test('nearestSampleIndex：像素距离阈值过滤', () => {
  const s = { x: [1, 10, 100], y: [1, 2, 3] };
  const view = { min: 0, max: 2 };
  const opts = { xLog: true, view, left: 0, width: 100, maxPx: 18 };
  // 100 Hz 在 x=100px；50 Hz 在 x≈84.95px → 最近样本 100，距离 15.05 < 18
  assert.equal(nearestSampleIndex(s, 50, opts), 2);
  // 2.5 Hz 在 x≈19.9px；离最近样本 1 Hz（0px）与 10 Hz（50px）都超过 18px
  assert.equal(nearestSampleIndex(s, 2.5, opts), -1);
  // 不带 view/阈值时不受限
  assert.equal(nearestSampleIndex(s, 2.5, { xLog: true }), 0);
});

test('formatValue：按量级格式化，null/非有限显示 —', () => {
  assert.equal(formatValue(null), '—');
  assert.equal(formatValue(undefined), '—');
  assert.equal(formatValue(NaN), '—');
  assert.equal(formatValue(Infinity), '—');
  assert.equal(formatValue(0), '0');
  assert.equal(formatValue(1234.567), '1234.6');
  assert.equal(formatValue(123.4567), '123.46');
  assert.equal(formatValue(12.34567), '12.346');
  assert.equal(formatValue(1.23456), '1.235');
  assert.equal(formatValue(0.00123456), '0.0012');
  assert.equal(formatValue(-3.14159), '-3.142');
  assert.equal(formatValue(100), '100');
  assert.equal(formatValue(1000), '1000');
  // 极大/极小走科学计数法，不出现 10 位小数
  assert.equal(formatValue(1.234e-5), '1.234e-5');
  assert.equal(formatValue(-2.5e-6), '-2.5e-6');
  assert.equal(formatValue(1e8), '1e8');
  for (const v of [1 / 3, 12345.6789, 1e-7, 987654.321, 0.000123456]) {
    const text = formatValue(v);
    assert.ok(text.length <= 12, `读数过长: ${text}`);
    assert.ok(!/\d{7,}/.test(text.replace(/^0\.0+/, '')), `小数位过多: ${text}`);
  }
});

test('trimZeros / formatTick', () => {
  assert.equal(trimZeros('12.300'), '12.3');
  assert.equal(trimZeros('12.000'), '12');
  assert.equal(trimZeros('100'), '100');
  assert.equal(trimZeros('-0.500'), '-0.5');
  assert.equal(formatTick(0), '0');
  assert.equal(formatTick(1234), '1234');
  assert.equal(formatTick(12.345), '12.3');
  assert.equal(formatTick(1.234), '1.23');
  assert.equal(formatTick(0.1234), '0.123');
  assert.equal(formatTick(-0.5), '-0.5');
  assert.equal(formatTick(123456), '1.2e5');
  assert.equal(formatTick(0.00012), '1.2e-4');
});

test('formatReadout：x 与各序列 name/value 行；空值 —；保留颜色', () => {
  const r = formatReadout(12.3456, [
    { name: '实测', color: '#4aa3ff', value: 12.34567 },
    { name: '设定', color: '#35d07f', value: null },
    { name: '估计', color: '#ffb020', value: NaN }
  ]);
  assert.equal(r.x, '12.346');
  assert.deepEqual(r.rows, [
    { name: '实测', color: '#4aa3ff', text: '12.346' },
    { name: '设定', color: '#35d07f', text: '—' },
    { name: '估计', color: '#ffb020', text: '—' }
  ]);
  // 没有序列时只显示 x
  assert.deepEqual(formatReadout(5, []), { x: '5', rows: [] });
});

test('formatRange：线性显示原值；log 图换回 Hz', () => {
  assert.deepEqual(formatRange({ min: 10.5, max: 20.25 }, false), { start: '10.5', end: '20.25' });
  const log = formatRange({ min: 0.5, max: 1.5 }, true);
  assert.equal(log.start, '3.162');
  assert.equal(log.end, '31.623');
});

// ---- Y 自适应 ----

test('visibleYRange：只按当前可见 x 范围取 min/max 并加 padding', () => {
  const s = { x: [0, 1, 2, 3, 4, 5], y: [0, 10, 20, 100, 30, 40] };
  const r = visibleYRange([s], { min: 0, max: 2 }, false);
  assert.equal(r.count, 3);
  close(r.min, -1.2);
  close(r.max, 21.2);
  // 放大到只含 [3,4]：Y 跟着变成 100/30 附近，而不是被全图 0..100 固定死
  const z = visibleYRange([s], { min: 3, max: 4 }, false);
  assert.equal(z.count, 2);
  close(z.min, 30 - (100 - 30) * 0.06);
  close(z.max, 100 + (100 - 30) * 0.06);
  // 不修改入参
  assert.deepEqual(s.y, [0, 10, 20, 100, 30, 40]);
});

test('visibleYRange：可见范围没有点时退回全数据范围（仍不是固定常量）', () => {
  const s = { x: [0, 1, 2], y: [10, 20, 30] };
  const r = visibleYRange([s], { min: 5, max: 6 }, false);
  assert.equal(r.count, 0);
  close(r.min, 10 - 20 * 0.06);
  close(r.max, 30 + 20 * 0.06);
  assert.equal(visibleYRange([{ y: [null, NaN] }], FULL, false), null);
});

test('visibleYRange：多序列合并可见范围，跳过 null；相等值也有厚度', () => {
  const a = { x: [0, 1, 2], y: [1, 2, 3] };
  const b = { x: [0, 1, 2], y: [null, -5, 10] };
  const r = visibleYRange([a, b], { min: 0, max: 1 }, false);
  assert.equal(r.count, 3); // a:1,2 + b:-5
  close(r.min, -5 - 7 * 0.06);
  close(r.max, 2 + 7 * 0.06);
  const flat = visibleYRange([{ x: [0, 1], y: [5, 5] }], { min: 0, max: 1 }, false);
  close(flat.min, 4.75);
  close(flat.max, 5.25);
});

test('visibleYRange：显式 yMin/yMax 作为硬边界（与主图一致）', () => {
  const s = { x: [0, 1, 2], y: [0, 50, 100] };
  const r = visibleYRange([s], { min: 0, max: 2 }, false, -5, 60);
  assert.equal(r.min, -5);
  assert.equal(r.max, 60);
  assert.equal(r.count, 3);
  // 只给一侧：另一侧仍然自动 + padding
  const top = visibleYRange([s], { min: 0, max: 2 }, false, undefined, 200);
  assert.equal(top.max, 200);
  close(top.min, -6);
});

test('visibleYRange：log 图按 log10 域判断可见 x', () => {
  const s = { x: [1, 10, 100, 1000], y: [1, 2, 3, 4] };
  const r = visibleYRange([s], { min: 0, max: 2 }, true);
  assert.equal(r.count, 3);
  close(r.min, 1 - 2 * 0.06);
  close(r.max, 3 + 2 * 0.06);
});
