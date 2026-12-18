/**
 * 遥测状态：双缓冲 Float32Array + 脏标记。
 *
 * 为什么不用 Svelte 的响应式存遥测（PITFALLS F2）：
 * 30–50 Hz × 60 字段，如果用 $state 包一层，每一帧都会生成代理对象/触发依赖图遍历，
 * 几秒钟就是上千个临时对象，移动端直接掉帧发热。
 * 所以：**解码结果只存在裸类型化数组里**，渲染器直接按索引读；
 * Svelte 只在 5 Hz 的文字面板和链路状态上用。
 *
 * 双缓冲的意义：
 *   values   —— 解码写入端（write side），随时被下一帧覆写
 *   snapshot —— 渲染读取端（read side），只在 commit() 时把**脏槽**拷过去
 * 这样渲染器一帧内读到的永远是同一份一致数据；且拷贝量正比于「变化的字段数」，
 * 不是 60 个字段全拷。
 */

import { FIELD_SLOTS, decodeTelemetryInto, type TelemetryHeader } from '../lib/decode';

/** 写入端：解码直接写这里 */
const values = new Float32Array(FIELD_SLOTS);
/** 读取端：渲染器/面板读这里 */
const snapshot = new Float32Array(FIELD_SLOTS);
/** 脏标记：本帧之后尚未被渲染消费的槽 */
const dirty = new Uint8Array(FIELD_SLOTS);
/** 是否曾经收到过该 id（用来区分「值就是 0」和「根本还没收到」） */
const seen = new Uint8Array(FIELD_SLOTS);

/**
 * 统计信息。**故意是普通对象**：由 5 Hz 的 UI 轮询读，不进响应式系统。
 * 字段全部预声明，避免运行期增删属性导致隐藏类退化。
 */
export const stats = {
  /** 最新帧序号（-1 = 还没收到任何数据帧） */
  seq: -1,
  /** 上一帧 seq，用于丢帧计算 */
  lastSeq: -1,
  /** 服务器单调时钟秒（f32） */
  t: 0,
  /** 累计收到的数据帧数 */
  frames: 0,
  /** 累计坏帧数（magic/kind 不对、截断） */
  badFrames: 0,
  /** 序号回退次数（重连/服务器重启时正常出现，不算丢帧） */
  outOfOrder: 0,
  /** 丢帧计数：sum(seq 跳过的个数) */
  dropFrames: 0,
  /** 收到的字节数 */
  rxBytes: 0,
  /** 最近一次收到数据帧的 performance.now() */
  lastFrameAt: 0,
  /** 接收帧率（Hz），窗口平均 */
  fps: 0,
  /** 已收到过数据的字段个数 */
  seenCount: 0,
  // ---- 链路流量：来自 gcsd 的 1 Hz `stats` 帧（不是页面快照计数）----
  // rx = 飞控→地面（下行），tx = 地面→飞控（上行）；全部 MAVLink 报文，字节是线缆字节。
  linkRxBytesPerS: 0,
  linkRxFramesPerS: 0,
  linkTxBytesPerS: 0,
  linkTxFramesPerS: 0,
  /** 后端是否已经发来流量字段（旧版 gcsd 没有这四项 → 不显示假 0）。 */
  linkRatesKnown: false
};

// fps 用固定窗口计数，不存时间戳数组（零分配）
let fpsWindowStart = 0;
let fpsWindowFrames = 0;
// seenCount 的全量扫描节流时间戳（1 Hz 扫一次就够，UI 只是显示「收到多少个字段」）
let lastSeenScanAt = 0;

/**
 * 帧观察者：数据帧解码成功后立刻回调一次（在 markClean 之前，dirty 里还是"本帧改动"）。
 *
 * 为什么需要这个钩子：曲线面板要按"**该字段真正更新的时刻**"打点，
 * 而数据帧是脏字段增量（proto/frames.md §1 规则 1）——不同字段的更新时刻不一样，
 * 不能拿一个统一的采样定时器把所有字段都记一遍（那样会画出一堆平台段）。
 *
 * 约定：回调里**只读**，不许改 values / dirty；不许 await；不许分配大对象（20–50 Hz）。
 */
export type FrameObserver = (values: Float32Array, dirty: Uint8Array, t: number, seq: number) => void;

const frameObservers: FrameObserver[] = [];

export function addFrameObserver(fn: FrameObserver): () => void {
  frameObservers.push(fn);
  return () => {
    const i = frameObservers.indexOf(fn);
    if (i >= 0) frameObservers.splice(i, 1);
  };
}

/**
 * 喂入一帧原始字节。WebSocket 是**唯一**入口 —— 解码逻辑只有一份。
 */
export function ingestBinary(src: Uint8Array): void {
  const len = src.byteLength;
  stats.rxBytes += len;
  const h: TelemetryHeader | null = decodeTelemetryInto(src, values, dirty, seen);
  if (h === null) {
    stats.badFrames++;
    return;
  }

  stats.frames++;
  stats.seq = h.seq;
  stats.t = h.t;

  // 丢帧判定：只在序号**前进**时算差；回退说明服务器重启或换了连接，
  // 这时当成新基线，不计丢帧（否则重连一次会弹出几万丢帧，全是噪音）
  if (stats.lastSeq >= 0) {
    if (h.seq > stats.lastSeq) {
      const gap = h.seq - stats.lastSeq - 1;
      if (gap > 0) stats.dropFrames += gap;
    } else if (h.seq < stats.lastSeq) {
      stats.outOfOrder++;
    }
  }
  stats.lastSeq = h.seq;

  const now = performance.now();
  stats.lastFrameAt = now;
  if (fpsWindowStart === 0) fpsWindowStart = now;
  fpsWindowFrames++;
  const dt = now - fpsWindowStart;
  if (dt >= 500) {
    stats.fps = (fpsWindowFrames * 1000) / dt;
    fpsWindowStart = now;
    fpsWindowFrames = 0;
  }

  // 通知观察者（曲线采样等）。放在 seenCount 统计之前，让观察者拿到的是本帧的 dirty。
  for (let i = 0; i < frameObservers.length; i++) frameObservers[i]!(values, dirty, h.t, h.seq);

  // seenCount 变化不频繁，但每次全扫 256 个 u8 也就 256 次加法，集中在 1 Hz 做
  if (now - lastSeenScanAt >= 1000) {
    lastSeenScanAt = now;
    let c = 0;
    for (let i = 1; i < FIELD_SLOTS; i++) if (seen[i] === 1) c++;
    stats.seenCount = c;
  }
}

/**
 * 把脏槽从 values 拷到 snapshot。渲染循环每帧调一次。
 * @returns 本次同步的脏字段数（0 表示没有新数据，可以跳过重绘的软更新部分）
 */
export function commit(): number {
  let n = 0;
  for (let i = 0; i < FIELD_SLOTS; i++) {
    if (dirty[i] === 1) {
      snapshot[i] = values[i];
      n++;
    }
  }
  return n;
}

/** 渲染读取端。**调用方只读，不要写** */
export function get(): Float32Array {
  return snapshot;
}

/** 解码写入端。只给 decode 路径用 */
/**
 * 调试钩子：让 CDP 探针能注入一帧遥测。
 *
 * **为什么需要**：验证「接 PX4 时参数面板显示警告条」这类分支，
 * 要么有 PX4 真机/SITL，要么能伪造一帧 `autopilot=12`。前者我们没有。
 *
 * 与 `__rgcsMap` 同一条约定：只在 window 上挂一个只读引用，
 * 不改变任何生产行为，也不提供写 snapshot 的入口（只能写**写入缓冲**，
 * 和真实解码路径完全一样，所以测到的就是真实路径）。
 */
(globalThis as unknown as Record<string, unknown>).__rgcsTel = {
  getWriteBuffer,
  commit,
  /** 便捷：直接按字段 id 写一个值（探针用，免得手算索引） */
  poke(id: number, value: number): void {
    const b = getWriteBuffer();
    b[id] = value;
    dirty[id] = 1;
    commit();
  }
};

export function getWriteBuffer(): Float32Array {
  return values;
}

export function getDirty(): Uint8Array {
  return dirty;
}

/** 渲染消费完调用：清空脏标记 */
export function markClean(): void {
  dirty.fill(0);
}

/** 该 id 是否曾经收到过（UI 用它决定显示数值还是 '—'） */
export function hasSeen(id: number): boolean {
  return id >= 0 && id < FIELD_SLOTS && seen[id] === 1;
}

/** 清历史状态（换连接 / 重连后主动 snapshot 时可调用） */
export function reset(): void {
  values.fill(0);
  snapshot.fill(0);
  dirty.fill(0);
  seen.fill(0);
  stats.seq = -1;
  stats.lastSeq = -1;
  stats.t = 0;
  stats.frames = 0;
  stats.badFrames = 0;
  stats.outOfOrder = 0;
  stats.dropFrames = 0;
  stats.rxBytes = 0;
  stats.lastFrameAt = 0;
  stats.fps = 0;
  stats.seenCount = 0;
  stats.linkRxBytesPerS = 0;
  stats.linkRxFramesPerS = 0;
  stats.linkTxBytesPerS = 0;
  stats.linkTxFramesPerS = 0;
  stats.linkRatesKnown = false;
  fpsWindowStart = 0;
  fpsWindowFrames = 0;
  lastSeenScanAt = 0;
}
