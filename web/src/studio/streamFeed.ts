/**
 * 数据流表（我们在请求哪些消息、期望多少 Hz）。
 *
 * **来源是 `hello.streams`，不是 `SRn_*` 参数。**
 * 理由：ArduCopter 4.6+ 移除了 `SRn_*` 参数流控（实测 4.7.2 里 `SRn_*` 一个都没有），
 * 后端本来就用 `MAV_CMD_SET_MESSAGE_INTERVAL` 逐条请求，
 * 所以「目标频率」的真值是后端那张 `STREAM_RATES` 表，不是飞控参数。
 *
 * 与 `rawFeed.msgStats()` 配合就是「目标 vs 实际」：
 * 目标告诉我们请求了多少，msgStats 告诉我们真收到多少。
 */

export interface StreamRow {
  id: number;
  name: string;
  /** 我们请求的频率 */
  hz: number;
}

export const streamState = {
  rows: [] as StreamRow[],
  /** 是否已经从 hello 拿到过 */
  loaded: false
};

export function setStreams(rows: StreamRow[]): void {
  streamState.rows = rows;
  streamState.loaded = true;
}

/** 请求频率总和：判断「链路有没有被我们自己打满」时，这个数是分母 */
export function totalRequestedHz(): number {
  return streamState.rows.reduce((s, r) => s + r.hz, 0);
}
