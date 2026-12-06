/**
 * Raw Messages 通道的客户端缓冲（proto/raw.md）。
 *
 * 和遥测/曲线不一样，这条通道是**低频调试用**（服务端限流 ≤50 Hz，默认 10，
 * 本面板默认 20），所以这里允许用普通对象 + Svelte 响应式（PITFALLS F2 只约束 20–50 Hz 的
 * 定长二进制数据通路，不约束这条 JSON 通道）。
 *
 * 三条纪律：
 *   1. **环形缓冲 + 上限**：只留最近 RAW_CAPACITY 条，DOM 只渲染可见行，
 *      面板开一整天也不会把内存和 DOM 撑爆；
 *   2. **限流统计要显示出来**：丢帧是服务端的预期行为（§4 规则 2），
 *      不告诉用户"你看到的不全"，调试时会被误导；
 *   3. 订阅状态是全局单例，面板开/关用引用计数，避免两个面板互相把订阅关掉。
 */

import type { RawFrame } from '../lib/decode';

/** 保留的条数上限。2000 条 × 平均 ~200 B ≈ 400 KB，够翻很久，也不会失控 */
export const RAW_CAPACITY = 2000;

export interface RawEntry {
  /** 本地单调序号，用来排序与判断新旧 */
  id: number;
  msg: string;
  sysid: number;
  compid: number;
  seq: number;
  /** 服务器收到的 Unix 秒 */
  t: number;
  fields: Record<string, unknown>;
  /**
   * 预计算的小写检索串（msg 名 + 所有字段名）。
   * 为什么预计算：关键字过滤每次按键都要跑一遍 2000 条，
   * 每条现拼字符串会是几十万个临时字符串——这是唯一会卡的地方。
   */
  search: string;
}

const ring: (RawEntry | null)[] = new Array(RAW_CAPACITY).fill(null);
let head = 0;
let count = 0;
let idSeq = 0;
/** 第一条消息的时间戳，用于算"相对秒" */
let firstT = Number.NaN;

export const rawStats = {
  /** 累计收到（含已滚出缓冲的） */
  received: 0,
  /** 服务端限流丢掉的（raw.dropped 累加） */
  dropped: 0,
  /** 当前缓冲里的条数 */
  buffered: 0,
  /** 最近一条的 Unix 秒 */
  lastT: Number.NaN
};

/**
 * 按消息名的累计统计。**基于全部收到的帧**，不是缓冲里的——
 * 否则环形缓冲一滚动，老消息的频率就会掉下来，看起来像飞控少发了。
 */
export interface MsgStat {
  msg: string;
  /** 累计条数 */
  count: number;
  /** 窗口内条数（最近 WINDOW_MS） */
  recent: number;
  /** 估算频率：用首次到最近的跨度算，跨度太小则用窗口 */
  hz: number;
  /** 最近一条的时间 */
  lastT: number;
}

const STAT_WINDOW_MS = 5000;

interface MsgStatRaw {
  count: number;
  firstT: number;
  lastT: number;
  /** 最近窗口内的时间戳环形缓冲（只留 64 个足够算频率） */
  recent: number[];
}

// eslint-disable-next-line svelte/prefer-svelte-reactivity
const perMsg = new Map<string, MsgStatRaw>();

function bumpStat(msg: string, tMs: number): void {
  let s = perMsg.get(msg);
  if (s === undefined) {
    s = { count: 0, firstT: tMs, lastT: tMs, recent: [] };
    perMsg.set(msg, s);
  }
  s.count++;
  s.lastT = tMs;
  s.recent.push(tMs);
  if (s.recent.length > 64) s.recent.shift();
}

/** 当前各消息的统计，按频率降序 */
export function msgStats(nowMs: number): MsgStat[] {
  const out: MsgStat[] = [];
  for (const [msg, s] of perMsg) {
    // 窗口内条数
    let recent = 0;
    for (let i = s.recent.length - 1; i >= 0; i--) {
      if (nowMs - s.recent[i]! > STAT_WINDOW_MS) break;
      recent++;
    }
    // 频率优先用"最近窗口"，窗口内不足 2 条时退回全程平均
    let hz = 0;
    if (recent >= 2) {
      const span = s.recent[s.recent.length - 1]! - s.recent[s.recent.length - recent]!;
      if (span > 0) hz = ((recent - 1) * 1000) / span;
    } else if (s.count >= 2 && s.lastT > s.firstT) {
      hz = ((s.count - 1) * 1000) / (s.lastT - s.firstT);
    }
    out.push({ msg, count: s.count, recent, hz, lastT: s.lastT });
  }
  out.sort((a, b) => b.hz - a.hz || b.count - a.count);
  return out;
}

function buildSearch(msg: string, fields: Record<string, unknown>): string {
  // 键名 + msg 名即可：用户过滤的是"含 vz 的字段"这种，不需要进值
  let s = msg.toLowerCase();
  for (const k in fields) s += ' ' + k.toLowerCase();
  return s;
}

/** 喂一条 raw 帧（WebSocket 与 mock 合成源共用） */
export function ingestRaw(frame: RawFrame): void {
  const entry: RawEntry = {
    id: idSeq++,
    msg: frame.msg,
    sysid: frame.sysid,
    compid: frame.compid,
    seq: frame.seq,
    t: frame.t,
    fields: frame.fields,
    search: buildSearch(frame.msg, frame.fields)
  };
  if (Number.isNaN(firstT)) firstT = frame.t;
  // 统计用本地时钟：服务器时间戳在回放时会跳，用它会算出负频率
  bumpStat(frame.msg, performance.now());
  ring[head] = entry;
  head = (head + 1) % RAW_CAPACITY;
  if (count < RAW_CAPACITY) count++;
  rawStats.received++;
  rawStats.buffered = count;
  rawStats.lastT = frame.t;
}

/** 服务端限流统计（proto/raw.md §3 raw.dropped） */
export function ingestDropped(n: number): void {
  if (n > 0) rawStats.dropped += n;
}

/** 第 i 条（0 = 最旧） */
export function rawAt(i: number): RawEntry | null {
  if (i < 0 || i >= count) return null;
  return ring[(head - count + i + RAW_CAPACITY) % RAW_CAPACITY];
}

/** 相对秒（第一条为 0）。没有数据时返回 NaN */
export function relativeSeconds(t: number): number {
  return Number.isNaN(firstT) ? Number.NaN : t - firstT;
}

export function clearRaw(): void {
  ring.fill(null);
  head = 0;
  count = 0;
  firstT = Number.NaN;
  perMsg.clear();
  rawStats.received = 0;
  rawStats.dropped = 0;
  rawStats.buffered = 0;
  rawStats.lastT = Number.NaN;
}

// ---------------------------------------------------------------------------
// 订阅：面板只表达"我要看什么"，怎么送出去由 source 决定（真链路 or mock）
// ---------------------------------------------------------------------------

export interface RawSource {
  /** 订阅变化时调用。names 为空 = 全部消息（§2） */
  configure(names: string[], maxHz: number): void;
  stop(): void;
}

let source: RawSource | null = null;
/**
 * 默认只订阅 ATTITUDE：raw 通道是调试用，默认"全部消息"会把带宽和列表都灌满。
 * 用户点"全部"才切到空数组语义（proto/raw.md §2：names 空 = 全部）。
 */
let names: string[] = ['ATTITUDE'];
let maxHz = 20;
let acquireCount = 0;

export function setRawSource(src: RawSource | null): void {
  source = src;
  if (src !== null && acquireCount > 0) src.configure(names, maxHz);
}

/** 当前订阅（面板挂载时用来恢复 UI） */
export function getSubscription(): { names: string[]; maxHz: number } {
  return { names: names.slice(), maxHz };
}

/** 面板改订阅 */
export function requestSubscription(nextNames: string[], nextMaxHz: number): void {
  names = nextNames.slice();
  maxHz = nextMaxHz;
  source?.configure(names, maxHz);
}

/**
 * 引用计数：第一块 raw 面板挂载时按当前配置订阅，最后一块卸载时退订。
 * 两块面板同时开着不会互相把对方的数据掐掉。
 */
export function acquireRaw(): () => void {
  acquireCount++;
  if (acquireCount === 1) source?.configure(names, maxHz);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    acquireCount--;
    if (acquireCount === 0) source?.configure([], 0);
  };
}
