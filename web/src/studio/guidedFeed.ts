/**
 * GUIDED 位置目标的状态（当前在飞向哪里、最后一次错误）。
 *
 * 为什么单独一个模块而不是放在面板里：
 * 地图面板要画目标点，状态栏可能也要显示，而**面板卸载后目标还在飞**——
 * 状态必须活得比面板长。
 *
 * 注意：`ack` 只代表帧已投递到出站队列，**飞控不 ACK 位置目标**。
 * 所以这里没有「已到达」，只有「已发送 / 已取消」。
 */
import type { GuidedAckFrame, GuidedCancelledFrame, GuidedErrorFrame } from '../lib/decode';

export interface GuidedTarget {
  lat: number;
  lon: number;
  /** 相对高度，米 */
  alt: number;
  /** 本地发送时间（performance.now），用来算「已飞了多久」 */
  setAt: number;
}

export const guidedState = {
  /** 当前目标；null = 没有在飞 */
  target: null as GuidedTarget | null,
  /** 最后一次错误（成功后清空） */
  error: '',
  /** 最后一条状态说明，给界面显示 */
  note: ''
};

const listeners = new Set<() => void>();

function fire(): void {
  for (const l of listeners) l();
}

export function onGuided(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function ingestGuidedAck(f: GuidedAckFrame): void {
  guidedState.target = { lat: f.lat, lon: f.lon, alt: f.alt, setAt: performance.now() };
  guidedState.error = '';
  guidedState.note = '已发送：' + f.lat.toFixed(6) + ', ' + f.lon.toFixed(6) + ' @ ' + f.alt + ' m';
  fire();
}

export function ingestGuidedError(f: GuidedErrorFrame): void {
  guidedState.error = f.message !== '' ? f.message : f.code;
  guidedState.note = guidedState.error;
  fire();
}

export function ingestGuidedCancelled(f: GuidedCancelledFrame): void {
  guidedState.target = null;
  guidedState.note =
    f.reason === 'timeout' ? '目标已超时（60 秒未更新），已停止发送' : '已离开 GUIDED 模式，目标已取消';
  fire();
}
