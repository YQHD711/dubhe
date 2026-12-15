/**
 * 分析时间窗的响应式状态（与曲线框选、分析页时间轴共用一份）。
 *
 * 生命周期跟着"当前打开的日志"：换日志/关日志时清掉旧区间，否则会把上一份日志的
 * 时间窗发给新日志，得到看似正常、实则完全错误的结果。
 */

import { clampTimeWindow, isFullWindow, validTimeWindow, type TimeRange, type TimeWindow } from './analysisWindow.ts';

export const analysisWindowState = $state<{
  /** null = 没有框选（整段日志） */
  range: TimeWindow | null;
  /** 曲线全览的绝对秒范围；为 null 时分析页时间轴不可拖拽 */
  full: TimeRange | null;
  /** 是否把区间注入支持时间窗的分析工具 */
  enabled: boolean;
  /** 防止换日志后旧区间复活 */
  logKey: string;
}>({
  range: null,
  full: null,
  enabled: true,
  logKey: ''
});

/** 换日志/关日志时调用；key 相同是幂等的（200 ms 轮询会反复调）。 */
export function syncAnalysisWindowLog(logKey: string): void {
  if (analysisWindowState.logKey === logKey) return;
  analysisWindowState.logKey = logKey;
  analysisWindowState.range = null;
  analysisWindowState.full = null;
}

/** 曲线报告的全览范围（绝对秒）。同步更新已有选区的边界。 */
export function setAnalysisFullRange(startS: number, endS: number): void {
  if (!Number.isFinite(startS) || !Number.isFinite(endS) || !(endS > startS)) return;
  const next: TimeRange = { startS, endS };
  const prev = analysisWindowState.full;
  if (prev !== null && Math.abs(prev.startS - startS) < 1e-3 && Math.abs(prev.endS - endS) < 1e-3) return;
  analysisWindowState.full = next;
  if (analysisWindowState.range !== null) {
    analysisWindowState.range = clampTimeWindow(analysisWindowState.range, next);
  }
}

/**
 * 设置框选区间。传进来的通常是曲线回调的绝对微秒 ÷ 1e6。
 * 全览范围内且覆盖整段时视为"未框选"，避免把整段日志当窗口发送。
 */
export function setAnalysisWindow(startS: number, endS: number): void {
  if (!validTimeWindow({ startS, endS })) return;
  const range = clampTimeWindow({ startS, endS }, analysisWindowState.full);
  analysisWindowState.range = isFullWindow(range, analysisWindowState.full) ? null : range;
}

export function clearAnalysisWindow(): void {
  analysisWindowState.range = null;
}

export function setAnalysisWindowEnabled(enabled: boolean): void {
  analysisWindowState.enabled = enabled;
}
