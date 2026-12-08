/**
 * 日志曲线的纯数学部分（框选 / 缩放 / 按像素列聚合）。
 *
 * 为什么从 render/logPlot.ts 里抽出来：canvas 绘制没法单测，但
 * 「鼠标画出的那一小段对应哪个时间区间」「缩放后会不会越界」是纯算术，
 * 而且正是最容易错的地方（反向拖拽、拖到绘图区外、选区太窄、放大到全览之外）。
 * 抽成纯函数之后这些边界可以在 node 里跑几十个用例。
 */

/** 视图区间（微秒） */
export interface Range {
  min: number;
  max: number;
}

/** 像素 x → 时间（微秒）。超出绘图区会按边界夹取。 */
export function pxToTime(view: Range, px: number, left: number, width: number): number {
  const w = Math.max(1, width);
  const f = Math.min(1, Math.max(0, (px - left) / w));
  return view.min + (view.max - view.min) * f;
}

/**
 * 框选 → 新的视图区间。
 *
 * 三种返回 null 的情况都要保住语义：
 *   1. 拖动距离小于 minPx（点击、手抖）—— 不能把视图放大到看不见；
 *   2. 换算出的时间跨度小于 minSpanUs（已经放到极限了）；
 *   3. 区间完全落在数据范围之外（正常拖不出来，防御性处理）。
 *
 * 反向拖拽（从右往左）必须同样有效：min/max 交换，不是把 lo>hi 传下去。
 */
export function selectionToRange(
  view: Range,
  all: Range,
  left: number,
  width: number,
  pxA: number,
  pxB: number,
  opts: { minPx: number; minSpanUs: number }
): Range | null {
  if (Math.abs(pxB - pxA) < opts.minPx) return null;
  const t1 = pxToTime(view, pxA, left, width);
  const t2 = pxToTime(view, pxB, left, width);
  let min = Math.min(t1, t2);
  let max = Math.max(t1, t2);
  // 夹到全览范围（框选在绘图区内本来就夹过了，这里挡浮点误差）
  min = Math.max(all.min, min);
  max = Math.min(all.max, max);
  if (!(max > min)) return null;
  if (max - min < opts.minSpanUs) return null;
  return { min, max };
}

/**
 * 滚轮缩放：以鼠标位置为锚点，把 [min,max] 按 k 缩放。
 *
 * 锚点算法（而不是以中心缩放）：用户把鼠标放在某个尖峰上滚动时，
 * 那个尖峰必须停在鼠标下面 —— 否则想看清的那一瞬间会跑出屏幕。
 *
 * 缩放后若越过全览边界，就整体平移回来（保持跨度），而不是直接截断（那会让锚点漂移）。
 */
export function wheelZoom(view: Range, all: Range, anchorFrac: number, k: number, minSpanUs: number): Range {
  const f = Math.min(1, Math.max(0, anchorFrac));
  const anchor = view.min + (view.max - view.min) * f;
  let min = anchor - (anchor - view.min) * k;
  let max = anchor + (view.max - anchor) * k;
  const span = max - min;
  if (span < minSpanUs) return view;
  const allSpan = all.max - all.min;
  if (span >= allSpan) return { min: all.min, max: all.max };
  if (min < all.min) {
    min = all.min;
    max = min + span;
  }
  if (max > all.max) {
    max = all.max;
    min = max - span;
  }
  return { min, max };
}

/**
 * 拖拽平移的位移（时间量）。dxPixel 是鼠标位移，向右拖 = 看更早的数据（视图左移）。
 * 平移到边界时夹住（不把视图推出数据范围）。
 */
export function panBy(view: Range, all: Range, dxPixel: number, width: number): Range {
  const span = view.max - view.min;
  const w = Math.max(1, width);
  const dUs = (dxPixel / w) * span;
  let min = view.min - dUs;
  let max = view.max - dUs;
  if (min < all.min) {
    min = all.min;
    max = min + span;
  }
  if (max > all.max) {
    max = all.max;
    min = max - span;
  }
  return { min, max };
}

/**
 * 按像素列聚合：每列取 min/max，写进调用方预分配的数组，返回列数。
 *
 * 为什么不用等间隔抽样：等间隔会把尖峰抽掉，而尖峰恰恰是调试时要找的东西。
 * 为什么列里存 min+max 而不是平均值：平均值会把一条 20 g 的冲击画成 0。
 *
 * 索引区间 [a,b) 由调用方用二分算好（视图窗口内的点）。
 */
export function aggregateColumns(
  t: Float64Array,
  v: Float32Array,
  a: number,
  b: number,
  view: Range,
  left: number,
  width: number,
  outX: Int32Array,
  outLo: Float32Array,
  outHi: Float32Array
): number {
  if (b <= a) return 0;
  const w = Math.max(1, width);
  const dx = view.max - view.min || 1;
  let n = 0;
  let curCol = -1;
  let lo = 0;
  let hi = 0;
  let curX = 0;
  for (let k = a; k < b; k++) {
    const x = Math.round(left + ((t[k]! - view.min) / dx) * w);
    const val = v[k]!;
    if (x !== curCol) {
      if (curCol >= 0) {
        outX[n] = curX;
        outLo[n] = lo;
        outHi[n] = hi;
        n++;
        if (n >= outX.length) return n;
      }
      curCol = x;
      curX = x;
      lo = val;
      hi = val;
    } else {
      if (val < lo) lo = val;
      if (val > hi) hi = val;
    }
  }
  if (curCol >= 0) {
    outX[n] = curX;
    outLo[n] = lo;
    outHi[n] = hi;
    n++;
  }
  return n;
}
/**
 * 从采样里取"能代表绝大多数数据"的值域（分位裁剪）。
 *
 * 为什么不用 min/max：日志里一个 0 值（传感器初始化、未定位时的占位）就能把
 * 整条曲线压成贴着轴的一条线——用户看到的是"分左右轴以后什么都没画"。
 * 取 0.5%~99.5% 分位，超出的点会被裁剪掉（画到区外），曲线本身始终看得见。
 *
 * 返回原始 min/max 与裁剪后的 lo/hi，以及被裁掉的点数（界面可显示提示）。
 */
export function quantileRange(
  samples: Float32Array,
  n: number
): { min: number; max: number; lo: number; hi: number; clipped: number } {
  if (n <= 0) return { min: 0, max: 0, lo: 0, hi: 1, clipped: 0 };
  const view = samples.subarray(0, n);
  const sorted = Float32Array.from(view).sort();
  const min = sorted[0]!;
  const max = sorted[n - 1]!;
  if (n < 8 || min === max) return { min, max, lo: min, hi: max === min ? min + 1 : max, clipped: 0 };
  const at = (q: number): number => sorted[Math.min(n - 1, Math.max(0, Math.floor(q * (n - 1))))]!;
  let lo = at(0.005);
  let hi = at(0.995);
  if (!(hi > lo)) {
    lo = min;
    hi = max;
  }
  let clipped = 0;
  for (let i = 0; i < n; i++) {
    const v = view[i]!;
    if (v < lo || v > hi) clipped++;
  }
  return { min, max, lo, hi, clipped };
}
