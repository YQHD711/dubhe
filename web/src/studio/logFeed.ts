/**
 * 日志分析通道（proto/log.md）。
 *
 * 数据源是**文件**，不是飞控：所以 --synth / 回放模式下同样可用（§3 规则 5）。
 *
 * 三条实现要点：
 *   1. **一次只缓存一个日志**（§3 规则 2）：打开新文件会替换旧的，这是设计不是缺陷。
 *   2. **服务端已按像素列 min/max 抽稀**（§3 规则 4），拿到的就是 downsampled 之后的点；
 *      绘制端不用再抽稀，只需按像素列聚合（否则 2000 点压在 300 px 上会糊成一团）。
 *   3. truncated_tail 是**正常现象**（末尾掉电截断，PITFALLS A8），UI 要明说，不能当错误报警。
 */

import {
  encodeLogClose,
  encodeLogList,
  encodeLogOpen,
  encodeLogSeries,
  parseControlFrame,
  type ControlFrame,
  type LogDeletedFrame,
  type LogFileInfo,
  type LogMessageInfo,
  type LogOpenedFrame,
  type LogSeriesFrame
  // 显式 .ts 扩展名：这个模块要能被 node 直接 import（验收脚本用 node 驱动它），
  // 而 node 的 ESM 解析不支持省略扩展名。tsconfig 已开 allowImportingTsExtensions。
} from '../lib/decode.ts';

/** 一条已解析的曲线：时间戳（微秒）+ 值 */
export interface LogSeries {
  field: string;
  t: Float64Array;
  v: Float32Array;
  count: number;
  min: number;
  max: number;
}

export const logState = {
  /** 上一次删除成功的条数（给 UI 一句「已删除 N 个」的反馈） */
  lastDeleted: 0,
  /** 通道是否可用（有连接即可；日志分析不需要飞控） */
  available: false,
  files: [] as LogFileInfo[],
  path: '',
  records: 0,
  formats: 0,
  kinds: 0,
  parseMs: 0,
  truncated: false,
  messages: [] as LogMessageInfo[],
  msg: '',
  fields: [] as string[],
  series: [] as LogSeries[],
  downsampled: false,
  loading: false,
  error: '',
  seriesAt: 0,
  seriesMs: 0
};

let transport: ((text: string) => boolean) | null = null;

export function setLogTransport(fn: ((text: string) => boolean) | null): void {
  transport = fn;
  // 面板的 onMount 比 App 的 onMount 早（Svelte 子先于父），所以首次 requestList()
  // 往往发生在 transport 还没设好之前。这里补发一次，否则界面永远显示"没有可用的连接"。
  if (fn !== null && pendingList) {
    pendingList = false;
    requestList();
  }
}

let pendingList = false;

export function setLogAvailable(v: boolean): void {
  logState.available = v;
}

function send(text: string): boolean {
  if (transport === null) {
    logState.error = '没有可用的连接';
    return false;
  }
  const ok = transport(text);
  if (!ok) logState.error = '控制帧发送失败';
  return ok;
}

export function requestList(): void {
  if (transport === null) {
    pendingList = true;
    return;
  }
  logState.error = '';
  if (!send(encodeLogList())) pendingList = true;
}

/** 连接建立后补一次 list：面板首次请求时链路还没 connected，sendControl 会返回 false */
export function onLogLinkReady(): void {
  if (transport === null) return;
  if (pendingList || logState.files.length === 0) {
    pendingList = false;
    logState.error = '';
    send(encodeLogList());
  }
}

export function openFile(path: string): void {
  logState.error = '';
  logState.loading = true;
  send(encodeLogOpen(path));
}

/**
 * 删除一批日志文件。
 *
 * **多一步确认在调用方做**（这里只管发）。删除是不可逆的，
 * 但也没有垃圾桶——所以 UI 上必须让用户看清要删什么、多大。
 */
export function requestDelete(names: string[]): void {
  if (names.length === 0) return;
  logState.error = '';
  send(JSON.stringify({ type: 'log.delete', names }));
}

export function requestSeries(msg: string, fields: string[], maxPoints = 2000): void {
  if (msg === '' || fields.length === 0) {
    logState.series = [];
    return;
  }
  logState.error = '';
  logState.seriesAt = performance.now();
  logState.msg = msg;
  logState.fields = fields.slice();
  send(encodeLogSeries(msg, fields, maxPoints));
}

export function closeLog(): void {
  send(encodeLogClose());
  logState.path = '';
  logState.messages = [];
  logState.series = [];
  logState.msg = '';
  logState.fields = [];
}

/** 默认选前 3 个数值字段：TimeUS 是 X 轴，不选它 */
export function defaultFields(msg: string): string[] {
  const m = logState.messages.find((x) => x.name === msg);
  if (m === undefined) return [];
  const out: string[] = [];
  for (const f of m.fields) {
    if (f === 'TimeUS' || f === 'TimeMS') continue;
    out.push(f);
    if (out.length >= 3) break;
  }
  return out;
}

function toSeries(item: { field: string; points: [number, number][] }): LogSeries {
  const n = item.points.length;
  const t = new Float64Array(n);
  const v = new Float32Array(n);
  let mn = Number.POSITIVE_INFINITY;
  let mx = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < n; i++) {
    const p = item.points[i]!;
    t[i] = p[0];
    v[i] = p[1];
    if (p[1] < mn) mn = p[1];
    if (p[1] > mx) mx = p[1];
  }
  return { field: item.field, t, v, count: n, min: n > 0 ? mn : 0, max: n > 0 ? mx : 0 };
}

export function ingestLogFrame(frame: ControlFrame): boolean {
  switch (frame.type) {
    case 'log.files':
      logState.files = frame.files;
      logState.error = '';
      return true;
    case 'log.deleted': {
      const f = frame as LogDeletedFrame;
      // 部分失败要说出来：删 100 个成功 99 个时，那 1 个的原因才是用户要看的
      if (f.failed.length > 0) {
        logState.error =
          '有 ' +
          f.failed.length +
          ' 个没删掉：' +
          f.failed
            .slice(0, 3)
            .map((x: { name: string; reason: string }) => x.name + '（' + x.reason + '）')
            .join('；') +
          (f.failed.length > 3 ? ' 等' : '');
      } else {
        logState.error = '';
      }
      logState.lastDeleted = f.removed.length;
      // 删完重新列一次，别让界面留着已经不存在的文件
      requestList();
      return true;
    }
    case 'log.opened': {
      const f = frame as LogOpenedFrame;
      logState.loading = false;
      logState.path = f.path;
      logState.records = f.records;
      logState.formats = f.formats;
      logState.kinds = f.kinds;
      logState.parseMs = f.parse_ms;
      logState.truncated = f.truncated_tail;
      // 按条数降序：用户最想看的通常是量最大的那几类
      logState.messages = f.messages.slice().sort((a, b) => b.count - a.count);
      logState.error = '';
      const first = logState.messages[0];
      if (first !== undefined) requestSeries(first.name, defaultFields(first.name));
      return true;
    }
    case 'log.series.data': {
      const f = frame as LogSeriesFrame;
      logState.series = f.series.map(toSeries);
      logState.downsampled = f.downsampled;
      logState.seriesMs = logState.seriesAt > 0 ? +(performance.now() - logState.seriesAt).toFixed(1) : 0;
      return true;
    }
    case 'log.error':
      logState.loading = false;
      logState.error = frame.code + (frame.message ? '：' + frame.message : '');
      return true;
    default:
      return false;
  }
}

/** 离线自检用：直接喂 JSON 文本 */
export function ingestLogJson(text: string): void {
  const f = parseControlFrame(text);
  if (f !== null) ingestLogFrame(f);
}

/** 时间轴单位：开机微秒 → 秒或分钟（自动选） */
export function timeUnit(spanUs: number): { div: number; label: string } {
  if (spanUs / 1e6 >= 120) return { div: 60e6, label: 'min' };
  return { div: 1e6, label: 's' };
}

export function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}
