/**
 * 分析时间窗的纯逻辑（不依赖 Svelte rune，可在 node --test 下直接跑）。
 *
 * 时间轴统一用**日志绝对秒**（DataFlash TimeUS / 1e6），与后端 time_start_s/time_end_s
 * 及曲线框选回调的单位一致；显示时才减去全览起点换成"相对飞行多少秒"。
 */

import { TIME_WINDOW_TOOLS } from './analysisCatalog.ts';

export interface TimeWindow {
  startS: number;
  endS: number;
}

export interface TimeRange {
  startS: number;
  endS: number;
}

/** 时间窗是否有效：有限、非负、终点严格大于起点。 */
export function validTimeWindow(w: TimeWindow | null | undefined): w is TimeWindow {
  return (
    w !== null &&
    w !== undefined &&
    Number.isFinite(w.startS) &&
    Number.isFinite(w.endS) &&
    w.startS >= 0 &&
    w.endS > w.startS
  );
}

/** 把选区夹到日志全览范围内；完全落在范围外返回 null（不猜用户意图）。 */
export function clampTimeWindow(w: TimeWindow, full: TimeRange | null): TimeWindow | null {
  if (!validTimeWindow(w)) return null;
  if (full === null || !(full.endS > full.startS)) return w;
  const startS = Math.max(w.startS, full.startS);
  const endS = Math.min(w.endS, full.endS);
  return validTimeWindow({ startS, endS }) ? { startS, endS } : null;
}

/** 曲线双击复位/拖拽平移到全览时，把"选区"当成没有，避免把整段当窗口发给后端。 */
export function isFullWindow(w: TimeWindow | null, full: TimeRange | null): boolean {
  if (!validTimeWindow(w) || full === null) return false;
  return Math.abs(w.startS - full.startS) < 1e-3 && Math.abs(w.endS - full.endS) < 1e-3;
}

export function sameTimeWindow(a: TimeWindow | null, b: TimeWindow | null): boolean {
  if (a === null || b === null) return a === b;
  return Math.abs(a.startS - b.startS) < 1e-3 && Math.abs(a.endS - b.endS) < 1e-3;
}

/**
 * 把框选区间合并进分析作业参数。
 *
 * 三条护栏：
 *   1. 只有后端明确支持该参数工具才注入（其余工具会回 bad_params 或静默忽略）；
 *   2. 表单里已经填了 time_start_s / time_end_s 的，以表单为准（用户显式填写优先级更高）；
 *   3. 区间无效或开关关闭时原样返回，不"纠正"用户数据。
 */
export function mergeTimeWindowParams(
  tool: string,
  params: Record<string, unknown>,
  range: TimeWindow | null,
  enabled: boolean
): Record<string, unknown> {
  if (!enabled || !TIME_WINDOW_TOOLS.has(tool) || !validTimeWindow(range)) return params;
  if ('time_start_s' in params || 'time_end_s' in params) return params;
  return {
    ...params,
    time_start_s: Math.round(range.startS * 1e6) / 1e6,
    time_end_s: Math.round(range.endS * 1e6) / 1e6
  };
}

/** UI 用：秒 → 固定 2 位（小于 10 s 给 3 位，避免短窗口显示成 0.00）。 */
export function fmtWindowS(v: number): string {
  if (!Number.isFinite(v)) return '—';
  return Math.abs(v) < 10 ? v.toFixed(3) : v.toFixed(2);
}
