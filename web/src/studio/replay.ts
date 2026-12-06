/**
 * 回放时间轴状态（proto/replay.md）。
 *
 * 核心问题是**时间读数不能直接用 progress 的值**：progress 只有 1 Hz，
 * 直接显示就是每秒跳一次。做法是"锚点 + 外推"：
 *   收到 progress/state 时记下 (position, now)，之后每一帧用
 *   position + (now - 锚点时间) * rate 算当前位置。
 * 这样 UI 上时间是连续走的，而 progress 只负责定期校准（消除漂移）。
 *
 * 另一条容易踩的：**rate 与 position 是服务端全局状态，跨连接保持**（§3 规则 5）。
 * 所以连上来不能假设"从 0 开始"，必须先发 replay.info 问真实状态。
 */

import {
  encodeReplayInfo,
  encodeReplayPause,
  encodeReplayPlay,
  encodeReplayRate,
  encodeReplaySeek,
  type ControlFrame
} from '../lib/decode';

export type DataMode = 'unknown' | 'live' | 'replay';

/**
 * 可变状态对象。**故意用普通对象而不是 $state**：
 * 它的 position 每秒被外推算 10 次，包一层响应式代理没有意义；
 * Timeline 组件用 10 Hz 定时器读 currentPosition() 写进自己的 $state。
 */
export const replay = {
  mode: 'unknown' as DataMode,
  duration: 0,
  frames: 0,
  playing: false,
  rate: 1,
  /** 锚点位置（秒） */
  anchorPos: 0,
  /** 锚点记录时刻（performance.now 口径） */
  anchorAt: 0,
  /** 服务端回过 replay 帧没有（没回过就不显示"未知"的时间） */
  known: false,
  /** 当前数据源描述（status.endpoint 原样） */
  endpoint: ''
};

type Transport = ((text: string) => boolean) | null;
let transport: Transport = null;
/** seek 之后要一次全量快照（见 seekTo 的注释） */
let snapshotter: (() => void) | null = null;

export function setReplayTransport(fn: Transport): void {
  transport = fn;
}

export function setSnapshotRequester(fn: () => void): void {
  snapshotter = fn;
}

function send(text: string): boolean {
  return transport !== null && transport(text);
}

/**
 * 从 status 帧的 endpoint 判断数据源（lead 指定的判据：mcap: 开头就是回放）。
 * 这只是"快速初判"，真正的权威是 replay.info 有没有正常返回。
 */
export function noteEndpoint(endpoint: string): void {
  if (endpoint === '') return;
  replay.endpoint = endpoint;
  const next: DataMode = endpoint.startsWith('mcap:') ? 'replay' : 'live';
  // 已经被 replay.info 确认过的，不要被一条过期 status 改回去
  if (!replay.known) replay.mode = next;
}

/** live 模式下 replay.* 会回 not_replay（proto/replay.md 头） */
export function noteNotReplay(): void {
  replay.mode = 'live';
  replay.known = false;
  replay.duration = 0;
  replay.frames = 0;
  replay.playing = false;
}

/** 把服务端的状态帧吃进来 */
export function ingestReplayFrame(frame: ControlFrame): boolean {
  switch (frame.type) {
    case 'replay.info':
      replay.mode = 'replay';
      replay.known = true;
      replay.duration = frame.duration_s;
      replay.frames = frame.frames;
      replay.playing = frame.playing;
      replay.rate = frame.rate;
      anchor(frame.position_s);
      return true;
    case 'replay.state':
      replay.mode = 'replay';
      replay.known = true;
      replay.playing = frame.playing;
      replay.rate = frame.rate;
      anchor(frame.position_s);
      return true;
    case 'replay.progress':
      replay.mode = 'replay';
      replay.known = true;
      replay.duration = frame.duration_s;
      replay.playing = frame.playing;
      replay.rate = frame.rate;
      anchor(frame.position_s);
      return true;
    default:
      return false;
  }
}

function anchor(positionS: number): void {
  replay.anchorPos = Math.max(0, Math.min(replay.duration > 0 ? replay.duration : positionS, positionS));
  replay.anchorAt = performance.now();
}

/**
 * 当前播放位置（秒），带外推。
 * 暂停时直接返回锚点；播放时按 rate 线性推进，并夹在 [0, duration] 内。
 * 注意：播到末尾服务端会自动暂停（§3 规则 3），这里靠 clamp 表现一致。
 */
export function currentPosition(): number {
  if (!replay.playing) return replay.anchorPos;
  const dt = (performance.now() - replay.anchorAt) / 1000;
  const p = replay.anchorPos + dt * replay.rate;
  return replay.duration > 0 ? Math.min(replay.duration, p) : p;
}

// ---------------------------------------------------------------------------
// 控制（乐观更新 + 等回执校准）
// ---------------------------------------------------------------------------

export function requestInfo(): void {
  send(encodeReplayInfo());
}

export function play(): void {
  if (replay.playing) return;
  // 播到末尾后再 play = 从头重播（§3 规则 3），本地先把位置归零免得读数卡在末尾
  if (replay.duration > 0 && currentPosition() >= replay.duration - 0.001) anchor(0);
  replay.playing = true;
  replay.anchorAt = performance.now();
  send(encodeReplayPlay());
}

export function pause(): void {
  if (!replay.playing) return;
  // 暂停瞬间把当前位置固化进锚点，否则读数会继续往前跑
  anchor(currentPosition());
  replay.playing = false;
  send(encodeReplayPause());
}

export function toggle(): void {
  if (replay.playing) pause();
  else play();
}

export function seekTo(seconds: number): void {
  const t = Math.max(0, Math.min(replay.duration > 0 ? replay.duration : seconds, seconds));
  anchor(t);
  send(encodeReplaySeek(t));

  // seek 之后**必须补一次全量快照**。
  // 原因：数据帧只推脏字段（frames.md §1 规则 1），而回放暂停时服务端不会重新聚合，
  // 只把跳转后那一帧里"有变化"的少数几个字段推下来——画面不会真的跳到那一刻，
  // 未变化的字段还停在上一个位置。实测（probe）：seek 后只收到 4 个字段（全是 HEARTBEAT）。
  // seek 是"下一次循环生效"（replay.md §3 规则 2），所以等 120 ms 再要快照。
  window.setTimeout(() => snapshotter?.(), 120);
}

export function setRate(rate: number): void {
  // 改倍速前先把当前位置固化，否则外推会按新 rate 从头算，读数会跳
  anchor(currentPosition());
  replay.rate = rate;
  send(encodeReplayRate(rate));
}

/** 是否应该显示时间轴（只有确认是回放模式） */
export function isReplayMode(): boolean {
  return replay.mode === 'replay';
}
