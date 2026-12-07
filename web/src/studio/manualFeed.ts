/**
 * 手动控制通道（WS 帧 `manual.control` / `manual.error`）。
 *
 * 为什么单独一个模块，而不是复用 commandFeed：
 *   commandFeed 只发 COMMAND_LONG（按命令号 + 参数表），**不接受任意文本帧**；
 *   而手动控制是 20 Hz 的高频帧，走的是另一条语义（不是"一次只允许一条在途"）。
 *   两者混在一起会让"命令在途"的判定被 20 Hz 的杆量帧污染，所以分开放。
 *
 * 分层照抄 commandFeed / logFeed：**面板不持有 WebSocket**。
 * App.svelte 是唯一知道链路的地方，它把 `link.sendControl` 注入进来：
 *
 *     setManualTransport((text) => link.sendControl(text));
 *
 * 面板只调 sendManual()。没注入时 sendManual() 返回 false 并写 manualState.transportError，
 * 面板据此显示"控制通道未接通"——**不会静默丢掉用户的杆量**。
 *
 * 单位（proto/frames.md）：
 *   x = 俯仰 -1000..1000（正 = 抬头）
 *   y = 横滚 -1000..1000（正 = 右滚）
 *   z = 油门     0..1000（0 = 全关，没有负值）
 *   r = 偏航 -1000..1000（正 = 右转）
 *
 * 服务端拒绝时会回 `{ type: 'manual.error', code }`：
 *   not_armed = 未解锁（后端在解锁前一律不把杆量转给飞控）
 *   forbidden = 帧里的数值超范围
 */

export interface ManualAxes {
  x: number;
  y: number;
  z: number;
  r: number;
}

/** 手动控制通道的状态。**普通对象**：它每帧都可能被写，包响应式没有意义。 */
export const manualState = {
  /** 发送口是否已注入（= App 那边有链路对象）。注意它不代表链路当前是 OPEN */
  available: false,
  /**
   * 服务端最近一次拒绝的错误码（'not_armed' / 'forbidden' / ...）。
   * '' = 没有未处理的错误。**收到一次成功帧不清它**，由面板的解锁状态变化来清。
   */
  error: '',
  /** 本地发送失败的原因（没有发送口 / 链路不是 OPEN），'' = 没有 */
  transportError: '',
  /** 成功发出的帧数与最后一帧的时间戳（performance.now 口径），调试用 */
  sent: 0,
  sentAt: 0
};

let transport: ((text: string) => boolean) | null = null;

/**
 * 注入发送口。App.svelte 在建立/拆除链路时调用一次（与 setCommandTransport 同一个位置）。
 * 传 null = 链路没了。
 */
export function setManualTransport(fn: ((text: string) => boolean) | null): void {
  transport = fn;
  manualState.available = fn !== null;
  if (fn === null) {
    // 链路消失时把"上一次的错误"也清掉：那是旧连接的结论，留着只会误导演示
    manualState.transportError = '控制通道未接通';
    manualState.error = '';
  }
}

/** 有符号轴：非有限值按 0 处理（NaN 会让 Math.round 之后变成 NaN 一帧发出去） */
function clampSigned(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(-1000, Math.min(1000, Math.round(v)));
}

/** 油门：只有正向 0..1000。负值在协议里不合法，本地先夹住，省一次 forbidden 往返 */
function clampThrottle(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1000, Math.round(v)));
}

export function clampManualAxes(a: ManualAxes): ManualAxes {
  return { x: clampSigned(a.x), y: clampSigned(a.y), z: clampThrottle(a.z), r: clampSigned(a.r) };
}

/**
 * 发一帧杆量。返回 false = 这一帧没出去（调用方**不要**把本地状态当成已同步）。
 * 调用方负责限频（面板里是 20 Hz），这里不做节流——节流放发送方才能按"值变没变"决定发不发。
 */
export function sendManual(axes: ManualAxes): boolean {
  if (transport === null) {
    manualState.transportError = '控制通道未接通';
    return false;
  }
  const a = clampManualAxes(axes);
  const ok = transport(JSON.stringify({ type: 'manual.control', x: a.x, y: a.y, z: a.z, r: a.r }));
  if (!ok) {
    manualState.transportError = '控制帧发送失败（链路未连接）';
    return false;
  }
  manualState.transportError = '';
  manualState.sent++;
  manualState.sentAt = performance.now();
  return true;
}

/**
 * 吃一条服务端的 manual.error。
 *
 * decode.ts 的 ControlFrame 联合类型里还没有 manual.* —— 在协议补上之前，
 * 这类帧会被解析成 { type:'unknown', unknownType:'manual.error' }，**code 就丢了**。
 * 所以这里按"code + message"收，接线的调用方直接传字段值即可
 * （在 decode.ts / App 的帧分发处加一支 manual.error 时顺手调用它）。
 */
export function ingestManualError(code: string, message = ''): void {
  manualState.error = message === '' ? code : code + '：' + message;
}

/** 清掉错误显示（面板在解锁状态变化、或用户重新推杆时调用） */
export function clearManualError(): void {
  manualState.error = '';
}

/** 错误码 → 人话。不认识的码原样显示，避免把新错误吞掉。 */
export function manualErrorText(code: string): string {
  if (code === 'not_armed') return '飞控未解锁，手动控制被拒绝';
  if (code === 'forbidden') return '杆量超出允许范围，帧被拒绝';
  return code;
}
