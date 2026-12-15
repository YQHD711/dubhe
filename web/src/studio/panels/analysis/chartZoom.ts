/**
 * 图表弹层的缩放 / 平移 / 框选纯数学部分（AnalysisChart.svelte 单独放大用）。
 *
 * 为什么单独抽出来：canvas 绘制只能靠肉眼检查，但「鼠标下的那个点缩放后还在不在鼠标下」
 * 「反向框选会不会把区间搞反」「log 轴上的框选对应哪段 Hz」「可见范围内 Y 该取多少」
 * 全是算术，而且最容易在边界上出错。抽成纯函数后可以在 node 里直接跑断言。
 *
 * 坐标约定：
 *   - `xLog` 图（AP 的频谱 / 波特图）在 log10 域里做线性缩放/平移，域坐标 = log10(max(x, 1e-12))；
 *     展示给用户的读数/范围仍通过 fromDomainX 换回原始 Hz。线性图域坐标就是原始 x。
 *   - 所有 Range 都是 domain 坐标（线性图 = 原始 x；xLog 图 = log10(Hz)）。
 */
import type { AnalysisChartSeries } from './chartTypes';

/** 视图 / 数据域区间（domain 坐标，见文件头） */
export interface ZoomRange {
  min: number;
  max: number;
}

/**
 * loadRange 返回的高分辨率数据。
 * `series` 与主图 series 同构（x 与主图同单位）；`start`/`end` 是返回数据覆盖的原始 x 域范围。
 */
export interface AnalysisChartRange {
  series: AnalysisChartSeries[];
  start: number;
  end: number;
}

const LOG_EPS = 1e-12;

/** 原始 x → 计算域坐标（xLog 时取 log10；非有限返回 NaN） */
export function toDomainX(x: number, xLog: boolean): number {
  if (!Number.isFinite(x)) return NaN;
  return xLog ? Math.log10(Math.max(x, LOG_EPS)) : x;
}

/** 计算域坐标 → 原始 x（xLog 时取 10^v） */
export function fromDomainX(v: number, xLog: boolean): number {
  return xLog ? Math.pow(10, v) : v;
}

/**
 * 数据本身覆盖的 x 范围（domain 坐标）。跳过 null/非有限 y 以及非有限 x；
 * x 省略时用点下标（与 AnalysisChart 主图一致）。没有可绘制的点返回 null。
 */
export function dataDomain(series: AnalysisChartSeries[], xLog: boolean): ZoomRange | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (const s of series) {
    s.y.forEach((v, i) => {
      if (v === null || !Number.isFinite(v)) return;
      const rawX = s.x?.[i] ?? i;
      if (!Number.isFinite(rawX)) return;
      const x = toDomainX(rawX, xLog);
      if (!Number.isFinite(x)) return;
      if (x < lo) lo = x;
      if (x > hi) hi = x;
    });
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  if (hi === lo) {
    const pad = xLog ? 0.05 : Math.max(Math.abs(lo) * 0.01, 0.5);
    lo -= pad;
    hi += pad;
  }
  return { min: lo, max: hi };
}

/** 把显式 xMin/xMax props 收窄到数据范围内（主图固定轴的含义；弹层只把初始范围夹到该区间） */
export function narrowDomain(
  domain: ZoomRange,
  xMin: number | undefined,
  xMax: number | undefined,
  xLog: boolean
): ZoomRange {
  let min = domain.min;
  let max = domain.max;
  if (xMin !== undefined && Number.isFinite(xMin)) min = Math.max(min, toDomainX(xMin, xLog));
  if (xMax !== undefined && Number.isFinite(xMax)) max = Math.min(max, toDomainX(xMax, xLog));
  if (!(max > min)) return { min: domain.min, max: domain.max };
  return { min, max };
}

/** 允许的最小视图跨度：基础跨度的 1/5000，且不小于 1e-9（防止浮点噪声下无限放大） */
export function minSpanFor(base: ZoomRange): number {
  return Math.max((base.max - base.min) / 5000, 1e-9);
}

/** 视图是否已经等于全范围（带相对容差，防止浮点误差导致永远回不到 base） */
export function isFullRange(view: ZoomRange, base: ZoomRange): boolean {
  const baseSpan = base.max - base.min;
  if (!(baseSpan > 0)) return true;
  const tol = Math.max(baseSpan * 1e-9, 1e-12);
  return view.min <= base.min + tol && view.max >= base.max - tol;
}

/** 把任意区间夹回 base，并保证跨度不小于 minSpan（不足时尽量围绕中心展开） */
export function clampDomain(view: ZoomRange, base: ZoomRange, minSpan = 0): ZoomRange {
  const baseSpan = base.max - base.min;
  const span = view.max - view.min;
  if (!(baseSpan > 0)) return { min: base.min, max: base.max };
  if (!(span > 0) || !Number.isFinite(span)) return { min: base.min, max: base.max };
  const floor = Math.min(Math.max(minSpan, 0), baseSpan);
  if (span < floor) {
    const center = (view.min + view.max) / 2;
    let min = center - floor / 2;
    let max = center + floor / 2;
    if (min < base.min) {
      min = base.min;
      max = min + floor;
    }
    if (max > base.max) {
      max = base.max;
      min = max - floor;
    }
    return { min, max };
  }
  let min = view.min;
  let max = view.max;
  if (span >= baseSpan) return { min: base.min, max: base.max };
  if (min < base.min) {
    min = base.min;
    max = min + span;
  }
  if (max > base.max) {
    max = base.max;
    min = max - span;
  }
  return { min, max };
}

/**
 * 滚轮 / 捏合缩放：以 anchorFrac（0..1，指针在绘图区横向位置）为锚点按 factor 缩放。
 * factor < 1 放大，> 1 缩小；锚点在缩放后仍停在原位置，越界时保持跨度整体平移回来。
 * 缩放后跨度小于 minSpan 或大于全范围时做保护（小于则不动，大于则回到全范围）。
 */
export function zoomAround(
  view: ZoomRange,
  base: ZoomRange,
  anchorFrac: number,
  factor: number,
  minSpan: number
): ZoomRange {
  const f = Math.min(1, Math.max(0, anchorFrac));
  const anchor = view.min + (view.max - view.min) * f;
  let min = anchor - (anchor - view.min) * factor;
  let max = anchor + (view.max - anchor) * factor;
  const span = max - min;
  if (!(span > 0) || !Number.isFinite(span)) return { min: view.min, max: view.max };
  if (span < minSpan) return { min: view.min, max: view.max };
  const baseSpan = base.max - base.min;
  if (!(baseSpan > 0) || span >= baseSpan) return { min: base.min, max: base.max };
  if (min < base.min) {
    min = base.min;
    max = min + span;
  }
  if (max > base.max) {
    max = base.max;
    min = max - span;
  }
  return { min, max };
}

/**
 * 拖拽平移：dxPixel 是鼠标横向位移（向右拖 = 看更早的数据，视图左移）；
 * 到边界时夹住且保持跨度不变，不会把视图推出全范围。
 */
export function panBy(view: ZoomRange, base: ZoomRange, dxPixel: number, width: number): ZoomRange {
  const span = view.max - view.min;
  const w = Math.max(1, width);
  const d = (dxPixel / w) * span;
  let min = view.min - d;
  let max = view.max - d;
  if (min < base.min) {
    min = base.min;
    max = min + span;
  }
  if (max > base.max) {
    max = base.max;
    min = max - span;
  }
  return { min, max };
}

/** 像素 x → domain 坐标（超出绘图区按边界夹取） */
export function pixelToDomain(view: ZoomRange, px: number, left: number, width: number): number {
  const w = Math.max(1, width);
  const f = Math.min(1, Math.max(0, (px - left) / w));
  return view.min + (view.max - view.min) * f;
}

/** domain 坐标 → 像素 x（不夹取；用于绘制正在视口外的点，由 canvas clip 裁剪） */
export function domainToPixel(view: ZoomRange, v: number, left: number, width: number): number {
  const w = Math.max(1, width);
  const span = view.max - view.min;
  const f = span > 0 ? (v - view.min) / span : 0.5;
  return left + f * w;
}

/**
 * 框选 → 新视图（domain 坐标）。
 * 三种返回 null：拖动像素距离 < minPx（点击/手抖）；换算跨度 < minSpan；区间无效。
 * 反向拖拽同样有效；选区夹在 base 内。
 */
export function boxSelectionToRange(
  view: ZoomRange,
  base: ZoomRange,
  left: number,
  width: number,
  pxA: number,
  pxB: number,
  opts: { minPx: number; minSpan: number }
): ZoomRange | null {
  if (Math.abs(pxB - pxA) < opts.minPx) return null;
  const a = pixelToDomain(view, pxA, left, width);
  const b = pixelToDomain(view, pxB, left, width);
  let min = Math.min(a, b);
  let max = Math.max(a, b);
  min = Math.max(base.min, min);
  max = Math.min(base.max, max);
  if (!(max > min)) return null;
  if (max - min < opts.minSpan) return null;
  return { min, max };
}

/** 最近样本查询选项 */
export interface NearestOptions {
  xLog?: boolean;
  /** 当前视图（domain 坐标）；与 left/width/maxPx 同时给出时再按像素距离阈值过滤 */
  view?: ZoomRange;
  left?: number;
  width?: number;
  /** 像素距离阈值；<= 0 或未给不限制 */
  maxPx?: number;
}

/**
 * 在一条序列里找离 targetX（原始 x 单位）最近的**有效**样本（y 有限）。
 * 最近按计算域（xLog 时 log10）距离算，也就是屏幕上的横向距离；
 * 给了 view/left/width/maxPx 时，若最近样本的像素距离超过 maxPx 返回 -1。
 */
export function nearestSampleIndex(
  series: Pick<AnalysisChartSeries, 'x' | 'y'>,
  targetX: number,
  opts: NearestOptions = {}
): number {
  const { xLog = false, view, left = 0, width = 1, maxPx = Infinity } = opts;
  const target = toDomainX(targetX, xLog);
  if (!Number.isFinite(target)) return -1;
  let best = -1;
  let bestDist = Infinity;
  let bestRaw = NaN;
  for (let i = 0; i < series.y.length; i++) {
    const v = series.y[i];
    if (v === null || v === undefined || !Number.isFinite(v)) continue;
    const rawX = series.x?.[i] ?? i;
    if (!Number.isFinite(rawX)) continue;
    const d = Math.abs(toDomainX(rawX, xLog) - target);
    if (d < bestDist) {
      bestDist = d;
      best = i;
      bestRaw = rawX;
    }
  }
  if (best < 0) return -1;
  if (view && maxPx > 0 && Number.isFinite(maxPx)) {
    const sx = domainToPixel(view, toDomainX(bestRaw, xLog), left, width);
    const tx = domainToPixel(view, target, left, width);
    if (Math.abs(sx - tx) > maxPx) return -1;
  }
  return best;
}

/** 可见 Y 范围 */
export interface VisibleYRange {
  min: number;
  max: number;
  /** 落在当前 view 内的有效点数；为 0 时 min/max 退回全部数据范围 */
  count: number;
}

/**
 * 弹层 Y 轴自动适配：只取当前 view（domain x 区间）内的有效点算 min/max，再加 6% padding。
 * 当前范围内没有点时退回全部数据范围（仍然不是固定死全图范围）。
 * 显式 yMin/yMax props 存在时作为硬边界（与主图一致）：给了哪一侧就固定哪一侧，不 padding。
 */
export function visibleYRange(
  series: AnalysisChartSeries[],
  view: ZoomRange,
  xLog: boolean,
  yMin?: number,
  yMax?: number
): VisibleYRange | null {
  let lo = Infinity;
  let hi = -Infinity;
  let count = 0;
  let allLo = Infinity;
  let allHi = -Infinity;
  for (const s of series) {
    s.y.forEach((v, i) => {
      if (v === null || !Number.isFinite(v)) return;
      const rawX = s.x?.[i] ?? i;
      if (!Number.isFinite(rawX)) return;
      if (v < allLo) allLo = v;
      if (v > allHi) allHi = v;
      const x = toDomainX(rawX, xLog);
      if (x < view.min || x > view.max) return;
      count++;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    });
  }
  if (count === 0) {
    lo = allLo;
    hi = allHi;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  const hasYMin = yMin !== undefined && Number.isFinite(yMin);
  const hasYMax = yMax !== undefined && Number.isFinite(yMax);
  if (hi === lo) {
    const pad = Math.abs(lo || 1) * 0.05;
    if (!hasYMin) lo -= pad;
    if (!hasYMax) hi += pad;
  } else {
    const pad = (hi - lo) * 0.06;
    if (!hasYMin) lo -= pad;
    if (!hasYMax) hi += pad;
  }
  const min = hasYMin ? (yMin as number) : lo;
  let max = hasYMax ? (yMax as number) : hi;
  if (!(max > min)) max = min + (Math.abs(min) || 1) * 0.1;
  return { min, max, count };
}

/** 去掉小数末尾多余的 0（以及孤立的小数点） */
export function trimZeros(s: string): string {
  if (!s.includes('.')) return s;
  return s.replace(/\.?0+$/, '');
}

/** 读数数值格式化：按量级选小数位，避免 10 位小数；null/非有限 → — */
export function formatValue(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v === 0) return '0';
  const a = Math.abs(v);
  if (a >= 1e7 || a < 1e-4) {
    return v
      .toExponential(3)
      .replace(/\.?0+e/, 'e')
      .replace('e+', 'e');
  }
  const digits = a >= 1000 ? 1 : a >= 100 ? 2 : a >= 1 ? 3 : 4;
  return trimZeros(v.toFixed(digits));
}

/** 坐标轴刻度文字（比读数更短，避免刻度互相压住） */
export function formatTick(v: number): string {
  if (v === 0) return '0';
  const a = Math.abs(v);
  if (a >= 1e5 || a < 1e-3) {
    return v.toExponential(1).replace(/\.0e/, 'e').replace('e+', 'e');
  }
  if (a >= 100) return trimZeros(v.toFixed(0));
  if (a >= 10) return trimZeros(v.toFixed(1));
  return trimZeros(v.toFixed(a >= 1 ? 2 : 3));
}

/** 悬浮读数的一行 */
export interface ReadoutSample {
  name: string;
  color: string;
  value: number | null | undefined;
}
export interface ReadoutRow {
  name: string;
  color: string;
  text: string;
}
export interface Readout {
  /** 格式化后的 x 文本（不含前缀 'x = ' 与单位） */
  x: string;
  rows: ReadoutRow[];
}

/** 悬浮读数：x + 各序列 name/value（空/非有限 → —） */
export function formatReadout(x: number, samples: ReadoutSample[]): Readout {
  return {
    x: formatValue(x),
    rows: samples.map((s) => ({ name: s.name, color: s.color, text: formatValue(s.value) }))
  };
}

/** 当前 x 范围显示文本（原始单位，xLog 时换回 Hz） */
export function formatRange(view: ZoomRange, xLog: boolean): { start: string; end: string } {
  return { start: formatValue(fromDomainX(view.min, xLog)), end: formatValue(fromDomainX(view.max, xLog)) };
}
