/**
 * 校准流程的**入站**数据：飞控主动发来的 COMMAND_LONG、MAG_CAL_PROGRESS、MAG_CAL_REPORT。
 *
 * 为什么不塞进 messagesFeed：那三条不是「给人看的消息」，是引导状态机的输入。
 * 混进消息环形缓冲里会被刷屏冲掉（一次校准几十秒，STATUSTEXT 能刷上百条），
 * 而面板每 300 ms 还要在 500 条里找自己那条——既慢又容易漏。
 *
 * 与 telemetry.ts 一样，数据本身是**非响应式的裸对象**：
 * 面板用自己的定时器轮询 version，而不是让每次回调都触发组件重渲染。
 */
import type { CommandLongFrame, MagCalProgressFrame, MagCalReportFrame } from '../lib/decode';

export interface CalibLink {
  /** 最近一条飞控发来的 COMMAND_LONG（ArduPilot 六面校准靠它推进） */
  lastLong: CommandLongFrame | null;
  /** COMMAND_LONG 的累计条数，面板用它判断「有没有新的一条」 */
  longSeq: number;
  /** 每个罗盘的进度百分比（index = compass_id）；-1 表示这个罗盘没有进度 */
  magProgress: number[];
  /** 每个罗盘的最终报告（index = compass_id） */
  magReport: (MagCalReportFrame | null)[];
  /** 任何一次更新都 +1，面板据此判断要不要重画 */
  version: number;
}

const MAX_COMPASS = 3;

export const calibLink: CalibLink = {
  lastLong: null,
  longSeq: 0,
  magProgress: [-1, -1, -1],
  magReport: [null, null, null],
  version: 0
};

const listeners = new Set<() => void>();

function notify(): void {
  calibLink.version++;
  for (const l of listeners) l();
}

/** 开始一次新的校准前清空上一轮的状态（否则新校准一进来就显示成「已完成」） */
export function resetCalibLink(): void {
  calibLink.lastLong = null;
  calibLink.magProgress = [-1, -1, -1];
  calibLink.magReport = [null, null, null];
  notify();
}

export function ingestCommandLong(f: CommandLongFrame): void {
  calibLink.lastLong = f;
  calibLink.longSeq++;
  notify();
}

export function ingestMagCalProgress(f: MagCalProgressFrame): void {
  const i = Math.round(f.compass_id);
  if (i < 0 || i >= MAX_COMPASS) return;
  calibLink.magProgress[i] = Math.max(0, Math.min(100, Math.round(f.completion_pct)));
  notify();
}

export function ingestMagCalReport(f: MagCalReportFrame): void {
  const i = Math.round(f.compass_id);
  if (i < 0 || i >= MAX_COMPASS) return;
  calibLink.magReport[i] = f;
  notify();
}

export function onCalibLink(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
