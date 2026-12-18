/** 顶栏/地图 HUD 的链路流量显示口径（与 proto/frames.md `stats` 一致）。 */
export interface LinkTraffic {
  rxBytesPerS: number;
  rxFramesPerS: number;
  txBytesPerS: number;
  txFramesPerS: number;
}

/** 页面内部计数器——只留在悬停详情/诊断面板，不再上顶栏。 */
export interface PageDebugSnapshot {
  fps: number;
  seq: number;
  drop: number;
  seen: number;
}

/** KB/s 用 1024 字节，固定一位小数；null/undefined 表示当前没有可显示的链路数据。 */
export function kbPerSecond(bytesPerSecond: number | null | undefined): string {
  if (bytesPerSecond == null || !Number.isFinite(bytesPerSecond) || bytesPerSecond < 0) return '—';
  const text = (bytesPerSecond / 1024).toFixed(1);
  // 心跳只有 ~17 B/s：四舍五入成 0.0 会像一个没在发数的假 0。显示 <0.1。
  return text === '0.0' && bytesPerSecond > 0 ? '<0.1' : text;
}

/** 帧/s 取整；null/undefined 表示无数据。 */
export function framesPerSecond(framesPerSecond: number | null | undefined): string {
  if (framesPerSecond == null || !Number.isFinite(framesPerSecond) || framesPerSecond < 0) return '—';
  return String(Math.round(framesPerSecond));
}

/** 顶栏 HUD 的悬停详情：先解释上下行口径，再把旧的页面调试数字放这里。 */
export function trafficTooltip(link: LinkTraffic, page: PageDebugSnapshot): string {
  return [
    '最近 1 秒 · 全部 MAVLink 报文 · 流量含帧头/CRC',
    `下行 飞控→地面：${kbPerSecond(link.rxBytesPerS)} KB/s · ${framesPerSecond(link.rxFramesPerS)} 帧/s`,
    `上行 地面→飞控：${kbPerSecond(link.txBytesPerS)} KB/s · ${framesPerSecond(link.txFramesPerS)} 帧/s`,
    '',
    `页面快照刷新：${Math.round(page.fps)} 次/秒 · 快照序号：${page.seq < 0 ? '—' : page.seq}`,
    `页面丢帧：${page.drop} · 已见字段：${page.seen}`
  ].join('\n');
}
