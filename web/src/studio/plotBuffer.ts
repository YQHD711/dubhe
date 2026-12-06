/**
 * 曲线环形缓冲（S2）。
 *
 * 三条设计约束：
 *
 * 1) **按字段打点**。数据帧是脏字段增量（proto/frames.md §1 规则 1），
 *    同一帧里只有变了的字段才有值。所以每个字段一条独立缓冲，
 *    记录时刻 = 该字段**被观察到变化**的那一帧的服务器时间戳 t。
 *    不能用一个统一采样定时器把所有字段同时记一遍——那样 app 画出来的全是平台段。
 *
 * 2) **容量按时间而不是按点数**。目标是"至少 60 秒"：
 *    CAP 取 3000 点，50 Hz 字段正好 60 秒，10 Hz 字段能存 5 分钟。
 *    每个字段 3000×4×2 = 24 KB，10 条曲线 240 KB，可控。
 *    读取时再按时间窗裁，所以"存得比需要多"不会影响显示。
 *
 * 3) **零配合**。缓冲区不进 Svelte 响应式，面板在 rAF 里直接读 Float32Array。
 *
 * 值是 f32（与 telemetry 一致），时间是 f32（服务器单调时钟，60 秒窗口内精度足够：
 * 1000 s 处 f32 的 ulp 约 6e-5 s）。
 */

import { addFrameObserver } from '../state/telemetry';

/**
 * 每字段容量（点数）。
 *
 * 为什么是 6000 而不是 3000：3000 @ 50 Hz 正好 60 秒 —— 与默认窗口一样长，
 * 意味着**一点余量都没有**：暂停 4 秒，环形缓冲就会覆盖掉窗口左端 4 秒的数据，
 * 用户会看到"暂停后曲线慢慢消失"。6000 点 = 120 秒 @ 50 Hz，
 * 给 60 秒窗口留了 60 秒余量（暂停/往回拖都不会立刻丢数据）。
 * 内存 6000×4×2 = 48 KB/字段，10 条曲线 480 KB，仍然可控。
 */
export const PLOT_CAPACITY = 6000;

export interface SeriesBuffer {
  readonly id: number;
  /** 时间戳（服务器单调时钟秒），环形 */
  readonly t: Float32Array;
  /** 值，环形 */
  readonly v: Float32Array;
  head: number;
  count: number;
  lastVal: number;
  lastT: number;
}

/** 已分配的字段缓冲。只为"被订阅"的字段分配，60 个字段全开也不会爆内存，但没必要 */
const buffers = new Map<number, SeriesBuffer>();
/**
 * 当前订阅的字段集合（面板一帧读它，别用 Map.keys() 每次都建迭代器）。
 *
 * 这里刻意用原生 Set 而不是 SvelteSet：这是**纯数据层**，
 * 订阅变化只需要让渲染循环看到（它每帧轮询），完全不需要触发 Svelte 重渲染。
 * 换成 SvelteSet 反而会给 20–50 Hz 的路径引入响应式通知成本。
 */
const subscribed = new Set<number>();

let unsubscribeFrame: (() => void) | null = null;

function ensureBuffer(id: number): SeriesBuffer {
  let s = buffers.get(id);
  if (s === undefined) {
    s = {
      id,
      t: new Float32Array(PLOT_CAPACITY),
      v: new Float32Array(PLOT_CAPACITY),
      head: 0,
      count: 0,
      lastVal: Number.NaN,
      lastT: Number.NaN
    };
    buffers.set(id, s);
  }
  return s;
}

/**
 * 帧回调：只处理订阅字段，只读 values/dirty。
 * 这里**不用 dirty 判断**而是比较数值：dirty 会在 rAF 里被 markClean 清掉，
 * 若某个 rAF 没跑（标签页隐藏）dirty 会跨帧累积，用它会记错时刻；
 * 比较数值则永远只看"这一帧的值和上一帧不同"，语义与"只推脏字段"一致。
 */
function onFrame(values: Float32Array, dirty: Uint8Array, t: number, seq: number): void {
  // 只用 values 与 t。dirty/seq 保留在签名里是为了和 FrameObserver 对齐；
  // 引用一下，免得 lint 把参数报成未使用（关掉规则反而会漏掉真问题）。
  void dirty;
  void seq;
  if (subscribed.size === 0) return;
  for (const id of subscribed) {
    const s = buffers.get(id);
    if (s === undefined) continue;
    const val = values[id];
    if (!Number.isFinite(val)) continue;
    if (s.count > 0 && val === s.lastVal) continue;
    s.t[s.head] = t;
    s.v[s.head] = val;
    s.head = (s.head + 1) % PLOT_CAPACITY;
    if (s.count < PLOT_CAPACITY) s.count++;
    s.lastVal = val;
    s.lastT = t;
  }
}

/** 幂等安装：第一个面板挂载时调用，返回的函数可忽略（全局只装一次） */
export function installPlotSampler(): void {
  if (unsubscribeFrame !== null) return;
  unsubscribeFrame = addFrameObserver(onFrame);
}

export function subscribeField(id: number): void {
  if (subscribed.has(id)) return;
  subscribed.add(id);
  ensureBuffer(id);
}

export function unsubscribeField(id: number): void {
  subscribed.delete(id);
}

export function isSubscribed(id: number): boolean {
  return subscribed.has(id);
}

export function getSeries(id: number): SeriesBuffer | undefined {
  return buffers.get(id);
}

/** 环形缓冲第 i 个元素（0 = 最旧）在数组里的下标 */
/**
 * 把一个字段的环形缓冲导成 CSV。
 *
 * 环形缓冲的物理顺序不等于时间顺序（头在中间），所以要按 count 从最旧读到最新。
 * 列名用 `t`（相对秒）与字段名，方便直接丢进表格软件画图。
 */
export function seriesToCsv(id: number, name: string, t0: number): { t: number[]; v: number[] } | null {
  const b = buffers.get(id);
  if (b === undefined || b.count === 0) return null;
  const ts: number[] = [];
  const vs: number[] = [];
  for (let i = 0; i < b.count; i++) {
    const k = (b.head - b.count + i + PLOT_CAPACITY) % PLOT_CAPACITY;
    ts.push(b.t[k]! - t0);
    vs.push(b.v[k]!);
  }
  void name;
  return { t: ts, v: vs };
}

/** 缓冲里最旧一条的时间戳（用来算相对秒）；空缓冲返回 NaN */
export function oldestTime(id: number): number {
  const b = buffers.get(id);
  if (b === undefined || b.count === 0) return Number.NaN;
  const k = (b.head - b.count + PLOT_CAPACITY) % PLOT_CAPACITY;
  return b.t[k]!;
}

export function indexAt(s: SeriesBuffer, i: number): number {
  return (s.head - s.count + i + PLOT_CAPACITY) % PLOT_CAPACITY;
}

/** 全局最新时间戳（所有字段里最大的 lastT）。没有数据时返回 NaN */
export function latestTime(): number {
  let best = Number.NaN;
  for (const s of buffers.values()) {
    if (s.count > 0 && (!(best >= s.lastT) || Number.isNaN(best))) best = s.lastT;
  }
  return best;
}

/** 清空（换数据源时用；目前没接上，先留着） */
export function clearPlotBuffers(): void {
  for (const s of buffers.values()) {
    s.head = 0;
    s.count = 0;
    s.lastVal = Number.NaN;
    s.lastT = Number.NaN;
  }
}
