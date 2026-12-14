/**
 * Raw Messages 通道的客户端缓冲（proto/raw.md）。
 *
 * 和遥测/曲线不一样，这条通道是**调试用**，默认**不限流**（面板上次选了限流才限）。
 * 所以这里允许用普通对象 + Svelte 响应式（PITFALLS F2 只约束 20–50 Hz 的
 * 定长二进制数据通路，不约束这条 JSON 通道）。
 *
 * 为什么默认不限：全量 MAVLink 约 68 msg/s、每条几百字节，本机回环上不到 40 KB/s。
 * 「为了省带宽替用户砍一半消息」在调协议的时候是有害的 —— 你要看的那条恰好被丢了，
 * 现象就是「飞控明明发了，地面站没收到」。真要省带宽，用户自己点 20 Hz。
 *
 * 三条纪律：
 *   1. **环形缓冲 + 上限**：只留最近 RAW_CAPACITY 条，DOM 只渲染可见行，
 *      面板开一整天也不会把内存和 DOM 撑爆；
 *   2. **限流统计要显示出来**：丢帧是服务端的预期行为（§4 规则 2），
 *      不告诉用户"你看到的不全"，调试时会被误导；
 *   3. 订阅是**多个消费者的并集**（`setWant` / `dropWant`），不是"最后写的那份说了算"：
 *      曲线要 ATTITUDE、频谱要 RAW_IMU、rc 面板要 RC_CHANNELS，三块面板同时开都必须有数据。
 */

import type { RawFrame } from '../lib/decode';

/**
 * 保留的条数上限。
 *
 * **实测**（PX4 真机，25 种消息、288 帧/s、平均 435 B/帧 JSON）：
 * 一条 entry 在 V8 里约 **920 B**（fields 对象 + 预计算检索串），
 * 20000 条 ≈ **18 MB 堆**，回翻 **约 70 秒**。
 *
 * 这个数字以前估的是「200 B/帧、68 msg/s → 4 MB / 5 分钟」，两处都差 4 倍：
 * 真实链路比估的密，而 JSON 解析出的对象比二进制帧重得多。
 * 结论不变（有上限、不随运行时长增长），但**上限值要按实测报**——
 * 否则用户看到 18 MB 会以为哪里漏了。原来的 2000 条在 50 Hz 下只有 40 秒，
 * 遇到突发故障回头一看已经滚掉了，所以调到了 20000。
 */
export const RAW_CAPACITY = 20000;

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
   * 为什么预计算：关键字过滤每次按键都要跑一遍 20000 条，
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
 */ export interface MsgStat {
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
  /**
   * 最近一条该消息的 fields。曲线面板的「这条消息有哪些字段可画」直接用它：
   * 从环形缓冲里扫一遍是 O(20000)，而这里是一步。
   */
  lastFields: Record<string, unknown> | null;
  /**
   * 最近窗口内的时间戳环形缓冲。
   *
   * 512 而不是 64：不限流后 ATTITUDE 是 50 Hz，5 秒窗口里有 250 条，
   * 只留 64 条会让窗口实际缩短到 1.3 秒，统计表的频率就变成「瞬时抖动」而不是平均。
   */
  recent: number[];
}

const perMsg = new Map<string, MsgStatRaw>();

function bumpStat(msg: string, tMs: number, fields: Record<string, unknown>): void {
  let s = perMsg.get(msg);
  if (s === undefined) {
    s = { count: 0, firstT: tMs, lastT: tMs, recent: [], lastFields: null };
    perMsg.set(msg, s);
  }
  s.count++;
  s.lastT = tMs;
  s.lastFields = fields;
  s.recent.push(tMs);
  if (s.recent.length > 512) s.recent.shift();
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

/**
 * 目前已经收到过的消息名（订阅按钮用）。
 *
 * 以前这里是一份合成源的硬编码名单。合成源删除后改用**链路上真实收到的消息名**：
 * 不同飞控、不同固件发的消息集合本来就不一样，写死一份名单只会让用户看到
 * 一排点了没反应的按钮。没收到任何帧时返回空数组（界面只留「全部」）。
 */
export function seenNames(): string[] {
  return [...perMsg.keys()].sort();
}

/**
 * 某条消息**最近一帧**的字段表（曲线面板据此列出可画字段）。
 *
 * 返回的是收到过的真实字段，不是方言定义里的全集：不同固件版本的同一条消息
 * 字段可以不一样（PX4 与 ArduPilot 的 BATTERY_STATUS 就差着几个），
 * 按真实数据列出来的才不会出现"选了却永远没值"的选项。
 */
export function lastFieldsOf(msg: string): Record<string, unknown> | null {
  return perMsg.get(msg)?.lastFields ?? null;
}

/** 喂一条 raw 帧（WebSocket 唯一入口） */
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
  bumpStat(frame.msg, performance.now(), frame.fields);
  ring[head] = entry;
  head = (head + 1) % RAW_CAPACITY;
  if (count < RAW_CAPACITY) count++;
  rawStats.received++;
  rawStats.buffered = count;
  rawStats.lastT = frame.t;
  // 观察者放在最后：曲线采样器读的是 entry，必须等缓冲与统计都更新完
  if (observers.size > 0) for (const fn of observers) fn(entry, frame);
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
// 订阅：多块面板共用一条 raw 通道，取**并集**
// ---------------------------------------------------------------------------

export interface RawSource {
  /** 订阅变化时调用。names 为空 = 全部消息（§2）；maxHz 见 RawWant */
  configure(names: string[], maxHz: number): void;
  stop(): void;
}

/**
 * 一个消费者的订阅意图。
 *
 * `maxHz`：**-1 = 不限流**（映射到协议里的 `max_hz: 0`），`0` = 退订，
 * `>0` = 每秒条数上限。这三个值的分工见 proto/raw.md §2 的表格。
 */
export interface RawWant {
  /** 消息名清单；**空数组 = 全部消息**（协议里 names 空即全部） */
  names: string[];
  maxHz: number;
}

const wants = new Map<string, RawWant>();
let source: RawSource | null = null;

/**
 * 所有消费者意图的**并集**。
 *
 * 以前这里是三个全局变量（names/maxHz/source），后写的覆盖先写的，
 * 于是「曲线想看 ATTITUDE、频谱想看 RAW_IMU、raw 面板想看 SERVO_OUTPUT_RAW」时
 * 只有最后挂载的那个能收到数据——另外两块面板一片空白，还查不出原因。
 *
 * 并集规则：
 *   * 只要有**一个人**要「全部」，结果就是全部（不能把它裁成别人要的那几条）；
 *   * 否则取名字的并集，排序保证同一组意图永远算出同一个结果（便于比对与去重）；
 *   * 频率取**最大**：要 200 Hz 的消费者决定了服务端推送速率，要 20 Hz 的那位
 *     自己会在面板里降采样显示。取最小值会让高采样率的那块面板永远拿不到数据。
 *   * 有任何一个人要「不限流」（-1），结果就是不限流。
 */
export function effectiveWant(): RawWant {
  if (wants.size === 0) return { names: [], maxHz: 0 };
  let all = false;
  let unlimited = false;
  let hz = 0;
  const set = new Set<string>();
  for (const w of wants.values()) {
    if (w.names.length === 0) all = true;
    else for (const n of w.names) set.add(n);
    if (w.maxHz < 0) unlimited = true;
    else if (w.maxHz > hz) hz = w.maxHz;
  }
  return { names: all ? [] : [...set].sort(), maxHz: unlimited ? -1 : hz };
}

function push(): void {
  if (source === null) return;
  const e = effectiveWant();
  // 没有人要 = 退订。不能发一个空 names 的订阅，那在协议里意味着「全部消息」
  if (wants.size === 0) source.configure([], 0);
  else source.configure(e.names, e.maxHz);
}

export function setRawSource(src: RawSource | null): void {
  source = src;
  push();
}

/** 断线重连后要重新订阅：服务端不保留连接状态（proto/frames.md §4） */
export function repushRaw(): void {
  push();
}

/** 声明/更新一个消费者的订阅意图。id 取固定的面板族名，不要用随机值 */
export function setWant(id: string, names: string[], maxHz: number): void {
  wants.set(id, { names: names.slice(), maxHz });
  push();
}

export function dropWant(id: string): void {
  if (wants.delete(id)) push();
}

/** 读某个消费者当前的意图（面板挂载时恢复 UI 用） */
export function getWant(id: string): RawWant | null {
  const w = wants.get(id);
  return w === undefined ? null : { names: w.names.slice(), maxHz: w.maxHz };
}

// ---------------------------------------------------------------------------
// 帧观察者：曲线缓冲要用"每条消息的每个字段"，但不想自己再开一条通道
// ---------------------------------------------------------------------------

type RawObserver = (entry: RawEntry, frame: RawFrame) => void;

const observers = new Set<RawObserver>();

/**
 * 挂一个逐帧回调（曲线采样器用）。
 *
 * 为什么观察者挂在**入口**而不是让曲线自己轮询环形缓冲：
 * 轮询会按 rAF 频率重复扫同一批帧（10 Hz 面板扫 68 msg/s 的缓冲），
 * 而且会把"两条消息之间"的时间关系压平 —— 时间戳必须来自收到的那一刻。
 */
export function addRawObserver(fn: RawObserver): () => void {
  observers.add(fn);
  return () => {
    observers.delete(fn);
  };
}
