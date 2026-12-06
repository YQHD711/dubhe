/**
 * 日志曲线绘制（proto/log.md 的 log.series.data）。
 *
 * 为什么另写一份而不复用 render/plot.ts：
 *   - plot.ts 的数据源是"实时环形缓冲 + 每帧追加"，时间轴一直在动；
 *   - 这里是"一次性拿到 N 点 + 可自由缩放平移"，时间轴是用户控制的；
 *   - 两者共享的只有"按像素列取 min/max"这个技巧，接口差异比共性大。
 *   硬塞进 plot.ts 会让那个高频路径变复杂，得不偿失。
 *
 * 量纲问题：多字段同图时，如果两条曲线的值域跨度相差 100 倍以上，
 * 画在同一个轴上小的那条会变成一条直线。所以跨度比 > 100 就自动分左右轴。
 */

import type { LogSeries } from '../studio/logFeed';

const COLORS = [0x4aa3ff, 0x35d07f, 0xffb020, 0xff6b6b, 0xc792ea, 0x7fd6ff];
const COLOR_BG = '#080d13';
const COLOR_GRID = '#16232e';
const COLOR_DIM = '#5d7486';

export interface LogPlotStats {
  fps: number;
  drawMs: number;
  series: number;
  points: number;
  spanS: number;
  split: boolean;
  viewFromS: number;
  viewToS: number;
}

export interface LogPlotHandle {
  start(): void;
  stop(): void;
  resize(): void;
  setSeries(list: LogSeries[]): void;
  reset(): void;
  readStats(out: LogPlotStats): void;
  readonly fps: number;
  readonly drawMs: number;
}

export function createLogPlot(canvas: HTMLCanvasElement): LogPlotHandle {
  const got = canvas.getContext('2d', { alpha: false });
  if (got === null) {
    return {
      start() {},
      stop() {},
      resize() {},
      setSeries() {},
      reset() {},
      readStats() {},
      get fps() {
        return 0;
      },
      get drawMs() {
        return 0;
      }
    };
  }
  const ctx: CanvasRenderingContext2D = got;

  let cssW = 1;
  let cssH = 1;
  let dpr = 1;

  let series: LogSeries[] = [];
  /** 全览范围（微秒） */
  let allMin = 0;
  let allMax = 1;
  /** 当前视图范围（微秒） */
  let viewMin = 0;
  let viewMax = 1;
  let splitAxis = false;

  // 屏幕坐标是逐点即时算的：按像素列聚合本来就要一次遍历，不需要预分配坐标数组。

  let fps = 0;
  let fpsFrames = 0;
  let fpsStart = 0;
  let lastTs = 0;
  let drawMs = 0;

  const stats: LogPlotStats = {
    fps: 0,
    drawMs: 0,
    series: 0,
    points: 0,
    spanS: 0,
    split: false,
    viewFromS: 0,
    viewToS: 0
  };

  function resize(): void {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const d = Math.min(3, window.devicePixelRatio || 1);
    if (w === cssW && h === cssH && d === dpr) return;
    cssW = w;
    cssH = h;
    dpr = d;
    canvas.width = Math.round(w * d);
    canvas.height = Math.round(h * d);
  }

  /**
   * 觉得比值的"跨度"。常数字段（比如 AEKF 全程 =1）跨度是 0，
   * 直接用它当分母会让比值永远是 1；所以跨度取 max(极差, |最大值|)，
   * 这样一个恒定在 1 的布尔字段与 ±180 度的角度字段比出来才是 355 倍。
   */
  function span(s: LogSeries): number {
    const r = Math.abs(s.max - s.min);
    const m = Math.abs(s.max);
    return Math.max(r, m) === 0 ? 1 : Math.max(r, m);
  }

  function setSeries(list: LogSeries[]): void {
    series = list;
    let lo = Number.POSITIVE_INFINITY;
    let hi = Number.NEGATIVE_INFINITY;
    for (const s of list) {
      if (s.count === 0) continue;
      if (s.t[0]! < lo) lo = s.t[0]!;
      if (s.t[s.count - 1]! > hi) hi = s.t[s.count - 1]!;
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) {
      lo = 0;
      hi = 1;
    }
    allMin = lo;
    allMax = hi;
    viewMin = lo;
    viewMax = hi;
    // 量纲判断：跨度相差 100 倍以上就分左右轴
    let minSpan = Number.POSITIVE_INFINITY;
    let maxSpan = 0;
    for (const s of list) {
      const sp = span(s);
      if (sp < minSpan) minSpan = sp;
      if (sp > maxSpan) maxSpan = sp;
    }
    splitAxis = list.length > 1 && minSpan > 0 && maxSpan / minSpan > 100;
  }

  function reset(): void {
    viewMin = allMin;
    viewMax = allMax;
  }

  /** 二分：第一个 t >= target 的索引 */
  function lowerBound(s: LogSeries, target: number): number {
    let lo = 0;
    let hi = s.count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (s.t[mid]! < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function hex(c: number): string {
    return '#' + c.toString(16).padStart(6, '0');
  }

  const M_LEFT = 46;
  const M_RIGHT = 46;
  const M_TOP = 24;
  const M_BOTTOM = 22;

  function draw(): void {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = COLOR_BG;
    ctx.fillRect(0, 0, cssW, cssH);

    if (series.length === 0) {
      ctx.fillStyle = COLOR_DIM;
      ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('选择日志文件与消息字段后在这里显示曲线', cssW / 2, cssH / 2);
      return;
    }

    const plotW = Math.max(10, cssW - M_LEFT - M_RIGHT);
    const plotH = Math.max(10, cssH - M_TOP - M_BOTTOM);
    const x0 = viewMin;
    const x1 = viewMax;
    const dx = x1 - x0 || 1;

    // 左右轴的取值范围
    let loL = Number.POSITIVE_INFINITY;
    let hiL = Number.NEGATIVE_INFINITY;
    let loR = Number.POSITIVE_INFINITY;
    let hiR = Number.NEGATIVE_INFINITY;
    const useRight: boolean[] = [];
    const baseSpan = series.length > 0 ? span(series[0]!) : 1;
    for (let i = 0; i < series.length; i++) {
      const s = series[i]!;
      const sp = span(s);
      const right = splitAxis && baseSpan > 0 && sp / baseSpan > 100;
      useRight.push(right);
      // 只统计视图内的值域（缩放后纵向刻度要跟着变）
      const a = lowerBound(s, x0);
      const b = Math.min(s.count, lowerBound(s, x1) + 1);
      for (let k = a; k < b; k++) {
        const v = s.v[k]!;
        if (right) {
          if (v < loR) loR = v;
          if (v > hiR) hiR = v;
        } else {
          if (v < loL) loL = v;
          if (v > hiL) hiL = v;
        }
      }
    }
    if (!Number.isFinite(loL)) {
      loL = 0;
      hiL = 1;
    }
    if (hiL === loL) hiL = loL + 1;
    if (!Number.isFinite(loR)) {
      loR = 0;
      hiR = 1;
    }
    if (hiR === loR) hiR = loR + 1;

    // 网格 + 轴刻度
    ctx.strokeStyle = COLOR_GRID;
    ctx.lineWidth = 1;
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = COLOR_DIM;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const spanS = dx / 1e6;
    const unit = spanS >= 120 ? 60 : 1;
    const unitLabel = unit === 60 ? 'min' : 's';
    const ticks = 6;
    for (let i = 0; i <= ticks; i++) {
      const gx = M_LEFT + (plotW * i) / ticks;
      ctx.beginPath();
      ctx.moveTo(gx, M_TOP);
      ctx.lineTo(gx, M_TOP + plotH);
      ctx.stroke();
      const tLabel = (x0 + (dx * i) / ticks) / (unit * 1e6);
      ctx.fillText(tLabel.toFixed(unit === 60 ? 1 : 0), gx, M_TOP + plotH + 4);
    }
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 4; i++) {
      const gy = M_TOP + (plotH * i) / 4;
      ctx.beginPath();
      ctx.moveTo(M_LEFT, gy);
      ctx.lineTo(M_LEFT + plotW, gy);
      ctx.stroke();
      const vL = hiL - ((hiL - loL) * i) / 4;
      ctx.fillStyle = hex(COLORS[0]!);
      ctx.fillText(formatNum(vL), M_LEFT - 5, gy);
      if (splitAxis) {
        const vR = hiR - ((hiR - loR) * i) / 4;
        ctx.fillStyle = hex(COLORS[2]!);
        ctx.textAlign = 'left';
        ctx.fillText(formatNum(vR), M_LEFT + plotW + 5, gy);
        ctx.textAlign = 'right';
      }
    }
    ctx.fillStyle = COLOR_DIM;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText('t (' + unitLabel + ')', M_LEFT + plotW, M_TOP + plotH + 4);

    // 曲线：按像素列聚合 min/max，逐列画竖线（保证尖峰不丢）
    let totalPoints = 0;
    for (let si = 0; si < series.length; si++) {
      const s = series[si]!;
      if (s.count === 0) continue;
      const a = lowerBound(s, x0);
      const b = Math.min(s.count, lowerBound(s, x1) + 1);
      if (b <= a) continue;
      const lo = useRight[si] === true ? loR : loL;
      const hi = useRight[si] === true ? hiR : hiL;
      const vspan = hi - lo || 1;
      ctx.strokeStyle = hex(COLORS[si % COLORS.length]!);
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      // 每列最多两点（min/max），列宽 1 px
      let col = -1;
      let colMin = Number.POSITIVE_INFINITY;
      let colMax = Number.NEGATIVE_INFINITY;
      let colFirst = 0;
      let started = false;
      for (let k = a; k < b; k++) {
        totalPoints++;
        const px2 = M_LEFT + ((s.t[k]! - x0) / dx) * plotW;
        const c = Math.round(px2);
        const v = s.v[k]!;
        if (c !== col) {
          if (col >= 0 && colMin <= colMax) {
            const y1 = M_TOP + plotH - ((colMax - lo) / vspan) * plotH;
            const y2 = M_TOP + plotH - ((colMin - lo) / vspan) * plotH;
            if (!started) {
              ctx.moveTo(colFirst, y1);
              started = true;
            } else {
              ctx.lineTo(colFirst, y1);
            }
            if (y2 !== y1) ctx.lineTo(colFirst, y2);
          }
          col = c;
          colMin = v;
          colMax = v;
          colFirst = c;
        } else {
          if (v < colMin) colMin = v;
          if (v > colMax) colMax = v;
        }
      }
      if (col >= 0 && colMin <= colMax) {
        const y1 = M_TOP + plotH - ((colMax - lo) / vspan) * plotH;
        const y2 = M_TOP + plotH - ((colMin - lo) / vspan) * plotH;
        if (!started) ctx.moveTo(colFirst, y1);
        else ctx.lineTo(colFirst, y1);
        if (y2 !== y1) ctx.lineTo(colFirst, y2);
      }
      ctx.stroke();
    }

    // 图例
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    let lx = M_LEFT + 4;
    for (let si = 0; si < series.length; si++) {
      const s = series[si]!;
      ctx.fillStyle = hex(COLORS[si % COLORS.length]!);
      ctx.fillRect(lx, 8, 8, 8);
      const label = s.field + (useRight[si] === true ? ' (右)' : '');
      ctx.fillText(label, lx + 11, 12);
      lx += 11 + ctx.measureText(label).width + 14;
    }

    stats.series = series.length;
    stats.points = totalPoints;
    stats.spanS = spanS;
    stats.split = splitAxis;
    stats.viewFromS = (x0 - allMin) / 1e6;
    stats.viewToS = (x1 - allMin) / 1e6;
  }

  function formatNum(v: number): string {
    if (!Number.isFinite(v)) return '—';
    const a = Math.abs(v);
    if (a >= 1e6) return (v / 1e6).toFixed(1) + 'M';
    if (a >= 1000) return v.toFixed(0);
    if (a >= 10) return v.toFixed(1);
    if (a >= 1) return v.toFixed(2);
    if (a >= 0.01) return v.toFixed(3);
    return v.toExponential(1);
  }

  function frame(now: number): void {
    raf = requestAnimationFrame(frame);
    if (lastTs !== 0 && now - lastTs > 1000) {
      fpsStart = now;
      fpsFrames = 0;
    }
    lastTs = now;
    fpsFrames++;
    if (fpsStart === 0) fpsStart = now;
    const win = now - fpsStart;
    if (win >= 500) {
      fps = (fpsFrames * 1000) / win;
      fpsStart = now;
      fpsFrames = 0;
    }
    const t0 = performance.now();
    draw();
    const dt = performance.now() - t0;
    drawMs = drawMs === 0 ? dt : drawMs * 0.85 + dt * 0.15;
    stats.fps = fps;
    stats.drawMs = drawMs;
  }

  // ---- 交互 ----
  let dragging = false;
  let dragX = 0;
  let dragFrom = 0;
  let dragTo = 0;

  function onWheel(ev: WheelEvent): void {
    ev.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const plotW = Math.max(10, cssW - M_LEFT - M_RIGHT);
    const frac = Math.max(0, Math.min(1, (mx - M_LEFT) / plotW));
    const anchor = viewMin + (viewMax - viewMin) * frac;
    const k = ev.deltaY > 0 ? 1.25 : 0.8;
    let lo = anchor - (anchor - viewMin) * k;
    let hi = anchor + (viewMax - anchor) * k;
    // 至少保留 1 ms 的窗口，最多不超过全览
    if (hi - lo < 1000) return;
    if (lo < allMin) {
      hi += allMin - lo;
      lo = allMin;
    }
    if (hi > allMax) {
      lo -= hi - allMax;
      hi = allMax;
    }
    viewMin = Math.max(allMin, lo);
    viewMax = Math.min(allMax, hi);
  }

  function onPointerDown(ev: PointerEvent): void {
    dragging = true;
    dragX = ev.clientX;
    dragFrom = viewMin;
    dragTo = viewMax;
    canvas.setPointerCapture(ev.pointerId);
  }

  function onPointerMove(ev: PointerEvent): void {
    if (!dragging) return;
    const plotW = Math.max(10, cssW - M_LEFT - M_RIGHT);
    const dUs = ((ev.clientX - dragX) / plotW) * (dragTo - dragFrom);
    let lo = dragFrom - dUs;
    let hi = dragTo - dUs;
    if (lo < allMin) {
      hi += allMin - lo;
      lo = allMin;
    }
    if (hi > allMax) {
      lo -= hi - allMax;
      hi = allMax;
    }
    viewMin = lo;
    viewMax = hi;
  }

  function onPointerUp(ev: PointerEvent): void {
    dragging = false;
    if (canvas.hasPointerCapture(ev.pointerId)) canvas.releasePointerCapture(ev.pointerId);
  }

  function onDblClick(): void {
    reset();
  }

  let raf = 0;
  let running = false;
  let observer: ResizeObserver | null = null;

  function start(): void {
    if (running) return;
    running = true;
    resize();
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => resize());
      observer.observe(canvas);
    } else {
      window.addEventListener('resize', resize);
    }
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('dblclick', onDblClick);
    raf = requestAnimationFrame(frame);
  }

  function stop(): void {
    running = false;
    if (raf !== 0) cancelAnimationFrame(raf);
    raf = 0;
    if (observer !== null) {
      observer.disconnect();
      observer = null;
    } else {
      window.removeEventListener('resize', resize);
    }
    canvas.removeEventListener('pointerdown', onPointerDown);
    canvas.removeEventListener('pointermove', onPointerMove);
    canvas.removeEventListener('pointerup', onPointerUp);
    canvas.removeEventListener('pointercancel', onPointerUp);
    canvas.removeEventListener('wheel', onWheel);
    canvas.removeEventListener('dblclick', onDblClick);
  }

  return {
    start,
    stop,
    resize,
    setSeries,
    reset,
    readStats(out: LogPlotStats) {
      out.fps = stats.fps;
      out.drawMs = stats.drawMs;
      out.series = stats.series;
      out.points = stats.points;
      out.spanS = stats.spanS;
      out.split = stats.split;
      out.viewFromS = stats.viewFromS;
      out.viewToS = stats.viewToS;
    },
    get fps() {
      return fps;
    },
    get drawMs() {
      return drawMs;
    }
  };
}
