/**
 * 曲线环形缓冲（S2）。
 *
 * 四条设计约束：
 *
 * 1) **按序列打点**。数据帧是脏字段增量（proto/frames.md §1 规则 1），
 *    同一帧里只有变了的字段才有值。所以每条曲线一条独立缓冲，
 *    记录时刻 = 该序列**被观察到变化**的那一帧。
 *    不能用一个统一采样定时器把所有字段同时记一遍——那样画出来的全是平台段。
 *
 * 2) **容量按时间而不是按点数**。目标是"至少 60 秒"：
 *    CAP 取 6000 点，50 Hz 正好 120 秒，10 Hz 能存 10 分钟。
 *    每个序列 6000×4×2 = 48 KB，10 条曲线 480 KB，可控。
 *
 * 3) **零配合**。缓冲区不进 Svelte 响应式，面板在 rAF 里直接读 Float32Array。
 *
 * 4) **两种数据源共用一个时钟**。序列键有两类（见 studio/series.ts）：
 *    `s:<field_id>` 走二进制遥测帧，`r:<MSG>:<field>` 走 raw JSON 通道。
 *
 *    raw 帧的 `t` 是**服务器 Unix 秒**（proto/raw.md §3），遥测帧的 `t` 是
 *    **服务器单调时钟秒**（proto/frames.md §1）——两者差约 1.8×10⁹ 秒。
 *    直接混在一张图上，raw 曲线会被画到 20 亿秒以外，看上去像"没有数据"。
 *    所以这里统一改用**本地到达时钟**（performance.now）：
 *    两条通道的时间戳都取自"浏览器收到的那一刻"，天然同基准；
 *    代价是服务器到本地的那几十毫秒延迟进了时间轴(串口 115200 下约 20–60 ms)。
 *    在 10–120 秒的窗口上这看不出来，而"两条曲线整体错位 57 年"是没法用的。
 *    如果哪天要严格对齐，正确做法是协议里同时下发两种时基（见 proto/raw.md §3 的 todo）。
 *
 * 值是 f32（与 telemetry 一致），时间也是 f32：本地时钟从页面加载起算，
 * 跑一天是 86400 s，f32 在 1e5 处的 ulp 约 0.008 s —— 对 30 秒窗口仍然足够。
 */

import { addFrameObserver } from '../state/telemetry';
import { addRawObserver, dropWant, setWant, type RawEntry } from './rawFeed';
import { nextRawSampleTime, parseKey, rawFieldValue, vehicleTimeS, type RawClock, type SeriesKey } from './series';

/** 每序列容量（点数）。
 *
 * 为什么是 6000 而不是 3000：3000 @ 50 Hz 正好 60 秒 —— 与默认窗口一样长，
 * 意味着**一点余量都没有**：暂停 4 秒，环形缓冲就会覆盖掉窗口左端 4 秒的数据，
 * 用户会看到"暂停后曲线慢慢消失"。6000 点 = 120 秒 @ 50 Hz，
 * 给 60 秒窗口留了 60 秒余量（暂停/往回拖都不会立刻丢数据）。
 */
export const PLOT_CAPACITY = 6000;

export interface SeriesBuffer {
  readonly key: SeriesKey;
  /** 时间戳（本地到达时钟秒），环形 */
  readonly t: Float32Array;
  /** 值，环形 */
  readonly v: Float32Array;
  head: number;
  count: number;
  lastVal: number;
  lastT: number;
}

/** 已分配的序列缓冲。只为"被订阅"的序列分配 */
const buffers = new Map<SeriesKey, SeriesBuffer>();

/**
 * 缓冲数量上限（条）。
 *
 * 每个缓冲 2×6000×4 B = 48 KB，64 条 ≈ 3 MB。留这么多是因为一个面板最多十几条曲线、
 * 用户来回切配置时**要能立刻拿回上一条的历史**（切走再切回来不该是一条空图）。
 *
 * 为什么需要上限：`unsubscribeSeries` 原来只删订阅、不删缓冲，而 `PlotPanel`
 * 每次加载配置会先全退订再按新配置重订 —— 于是一整天下来，凡是**曾经选过**的字段
 * 都留着 48 KB，这是本模块唯一会随运行时长单调增长的结构。
 * 超上限时淘汰「最早插入、且当前没订阅」的那些（Map 保持插入序）。
 */
const MAX_SERIES_BUFFERS = 64;

/** 淘汰多余的空闲缓冲。只在退订时调用，代价是 O(buffers) */
function pruneBuffers(): void {
  if (buffers.size <= MAX_SERIES_BUFFERS) return;
  for (const key of buffers.keys()) {
    if (buffers.size <= MAX_SERIES_BUFFERS) break;
    if (!subscribed.has(key)) buffers.delete(key);
  }
}
/**
 * 当前订阅的序列集合（面板一帧读它，别用 Map.keys() 每次都建迭代器）。
 *
 * 这里刻意用原生 Set 而不是 SvelteSet：这是**纯数据层**，
 * 订阅变化只需要让渲染循环看到（它每帧轮询），完全不需要触发 Svelte 重渲染。
 * 换成 SvelteSet 反而会给 20–50 Hz 的路径引入响应式通知成本。
 */
const subscribed = new Set<SeriesKey>();

/** 快照字段 id 集合：帧回调的快路径，不必每帧解析字符串键 */
const snapSubs = new Set<number>();
/** raw：消息名 → 要采的字段规格（`name` 或 `name[i]`） */
const rawSubs = new Map<string, Set<string>>();

let unsubscribeFrame: (() => void) | null = null;

/** 本地到达时钟（秒）。两种数据源共用，见文件头第 4 条 */
function nowS(): number {
  return performance.now() / 1000;
}

function ensureBuffer(key: SeriesKey): SeriesBuffer {
  let s = buffers.get(key);
  if (s === undefined) {
    s = {
      key,
      t: new Float32Array(PLOT_CAPACITY),
      v: new Float32Array(PLOT_CAPACITY),
      head: 0,
      count: 0,
      lastVal: Number.NaN,
      lastT: Number.NaN
    };
    buffers.set(key, s);
  }
  return s;
}

/** 记一个点。值没变就不记（保持"只记变化"的语义，长平台段不会把缓冲吃光） */
function record(key: SeriesKey, val: number, t: number): void {
  if (!Number.isFinite(val)) return;
  const s = buffers.get(key);
  if (s === undefined) return;
  if (s.count > 0 && val === s.lastVal) return;
  s.t[s.head] = t;
  s.v[s.head] = val;
  s.head = (s.head + 1) % PLOT_CAPACITY;
  if (s.count < PLOT_CAPACITY) s.count++;
  s.lastVal = val;
  s.lastT = t;
}

/**
 * 遥测帧回调：只处理订阅的快照字段。
 * 这里**不用 dirty 判断**而是比较数值：dirty 会在 rAF 里被 markClean 清掉，
 * 若某个 rAF 没跑（标签页隐藏）dirty 会跨帧累积，用它会记错时刻；
 * 比较数值则永远只看"这一帧的值和上一帧不同"，语义与"只推脏字段"一致。
 */
function onFrame(values: Float32Array, dirty: Uint8Array, t: number, seq: number): void {
  // 时间戳不用帧里的 t（服务器单调时钟），用本地到达时钟 —— 见文件头第 4 条。
  // dirty/seq 保留在签名里是为了和 FrameObserver 对齐。
  void dirty;
  void seq;
  void t;
  if (snapSubs.size === 0) return;
  const now = nowS();
  for (const id of snapSubs) {
    record('s:' + id, values[id]!, now);
  }
}

/**
 * raw 帧回调：只采订阅到的（消息, 字段）。
 *
 * 一条 raw 帧里可能有十几个字段，只有用户真选中的那几个会被写进缓冲 ——
 * 这是"字段多到可以画任意消息"之后唯一的性能护栏：
 * 订阅 5 个字段就只做 5 次取值，不随消息字段数增长。
 */
function onRaw(entry: RawEntry): void {
  const fields = rawSubs.get(entry.msg);
  if (fields === undefined || fields.size === 0) return;
  const now = nowS();
  const t = rawSampleTime(entry, now);
  for (const spec of fields) {
    record('r:' + entry.msg + ':' + spec, rawFieldValue(entry.fields, spec), t);
  }
}

/**
 * 每条消息的时间锚（见 PITFALLS F25）。丢订阅时不清：清了下次要重新锚定，
 * 曲线会在重订的那一下出现一段错位。
 */
const rawClocks = new Map<string, RawClock>();

/**
 * 这一帧的采样时刻：优先用机载时间差接力，没有机载时间才用到达时刻。
 *
 * 到达时刻不能用在这里：raw 帧在链路上是**成批**到的（实测 70% 的帧间隔 <1 ms），
 * 一批样本会挤进同一个像素列，画出来就是曲线上挂着一排竖毛刺 —— 见 series.ts 的注释。
 */
function rawSampleTime(entry: RawEntry, now: number): number {
  const r = nextRawSampleTime(rawClocks.get(entry.msg), vehicleTimeS(entry.fields), now);
  if (r.clock === null) rawClocks.delete(entry.msg);
  else rawClocks.set(entry.msg, r.clock);
  return r.t;
}

/** 幂等安装：第一个面板挂载时调用，返回的函数可忽略（全局只装一次） */
export function installPlotSampler(): void {
  if (unsubscribeFrame !== null) return;
  unsubscribeFrame = addFrameObserver(onFrame);
  addRawObserver(onRaw);
}

/**
 * 把「要哪些 raw 消息」推给 raw 通道（并集订阅，别的面板要的不会被挤掉）。
 *
 * 不限流（-1）：曲线要的是"每一条" —— 限流丢掉的恰好是高频消息的中间点，
 * 而那正是曲线要画的东西。raw 通道全量约 40 KB/s，本机回环完全吃得下。
 */
function syncRawWant(): void {
  if (rawSubs.size === 0) dropWant('plot');
  else setWant('plot', [...rawSubs.keys()], -1);
}

export function subscribeSeries(key: SeriesKey): void {
  if (subscribed.has(key)) return;
  const src = parseKey(key);
  if (src === null) return;
  subscribed.add(key);
  ensureBuffer(key);
  if (src.kind === 'snap') {
    snapSubs.add(src.id);
  } else {
    let set = rawSubs.get(src.msg);
    if (set === undefined) {
      set = new Set<string>();
      rawSubs.set(src.msg, set);
    }
    set.add(src.field);
    syncRawWant();
  }
}

export function unsubscribeSeries(key: SeriesKey): void {
  if (!subscribed.delete(key)) return;
  const src = parseKey(key);
  if (src === null) return;
  if (src.kind === 'snap') {
    snapSubs.delete(src.id);
  } else {
    const set = rawSubs.get(src.msg);
    if (set !== undefined) {
      set.delete(src.field);
      if (set.size === 0) rawSubs.delete(src.msg);
    }
    syncRawWant();
  }
  // 缓冲故意不立刻删：切走再切回来要能看到刚才那段历史。
  // 但必须有个上限，否则「曾经选过多少字段」就决定了内存占用（见 MAX_SERIES_BUFFERS）。
  pruneBuffers();
}

export function isSubscribed(key: SeriesKey): boolean {
  return subscribed.has(key);
}

export function getSeries(key: SeriesKey): SeriesBuffer | undefined {
  return buffers.get(key);
}

/**
 * 把一个序列的环形缓冲导成 CSV。
 *
 * 环形缓冲的物理顺序不等于时间顺序（头在中间），所以要按 count 从最旧读到最新。
 * 列名用 `t`（相对秒）与序列名，方便直接丢进表格软件画图。
 */
export function seriesToCsv(key: SeriesKey, t0: number): { t: number[]; v: number[] } | null {
  const b = buffers.get(key);
  if (b === undefined || b.count === 0) return null;
  const ts: number[] = [];
  const vs: number[] = [];
  for (let i = 0; i < b.count; i++) {
    const k = (b.head - b.count + i + PLOT_CAPACITY) % PLOT_CAPACITY;
    ts.push(b.t[k]! - t0);
    vs.push(b.v[k]!);
  }
  return { t: ts, v: vs };
}

/** 缓冲里最旧一条的时间戳（用来算相对秒）；空缓冲返回 NaN */
export function oldestTime(key: SeriesKey): number {
  const b = buffers.get(key);
  if (b === undefined || b.count === 0) return Number.NaN;
  const k = (b.head - b.count + PLOT_CAPACITY) % PLOT_CAPACITY;
  return b.t[k]!;
}

/** 环形缓冲第 i 个元素（0 = 最旧）在数组里的下标 */
export function indexAt(s: SeriesBuffer, i: number): number {
  return (s.head - s.count + i + PLOT_CAPACITY) % PLOT_CAPACITY;
}

/** 全局最新时间戳（所有序列里最大的 lastT）。没有数据时返回 NaN */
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
