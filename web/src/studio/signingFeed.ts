/**
 * MAVLink v2 消息签名状态通道（proto/signing.md，GAP 5.10）。
 *
 * 服务端通过主 /ws 的 JSON 控制帧下发 `signing.status`（不含密钥），并在收到 `signing.get`
 * 或 hello 后立即给一份当前快照；计数/状态变化时也会广播。本模块是普通对象单例：
 * App.svelte 的 onControl 把控制帧喂给 ingestSigningFrame，界面自行镜像成响应式快照。
 */

export type SigningLinkState = 'disabled' | 'signed' | 'unsigned' | 'rejected' | 'waiting';

export interface SigningState {
  /** 当前链接的签名会话是否启用 */
  enabled: boolean;
  linkId: number;
  allowUnsigned: boolean;
  keySet: boolean;
  rxSigned: number;
  rxUnsigned: number;
  rxBad: number;
  rxRejected: number;
  txSigned: number;
  state: SigningLinkState;
  /** 配置无效等异常说明（已脱敏） */
  error: string;
  /** 是否已收到过服务端状态（区分「未启用」与「还没收到」） */
  received: boolean;
  /** 页面 ↔ gcsd 控制通道是否可用 */
  available: boolean;
}

export const signingState: SigningState = {
  enabled: false,
  linkId: 0,
  allowUnsigned: false,
  keySet: false,
  rxSigned: 0,
  rxUnsigned: 0,
  rxBad: 0,
  rxRejected: 0,
  txSigned: 0,
  state: 'disabled',
  error: '',
  received: false,
  available: false
};

export interface SigningBadge {
  label: string;
  tone: 'ok' | 'warn' | 'bad' | 'muted';
}

const STATES: ReadonlySet<string> = new Set(['disabled', 'signed', 'unsigned', 'rejected', 'waiting']);

let transport: ((text: string) => boolean) | null = null;

export function setSigningTransport(fn: ((text: string) => boolean) | null): void {
  transport = fn;
}

export function setSigningAvailable(v: boolean): void {
  signingState.available = v;
}

function num(o: Record<string, unknown>, k: string, dflt: number): number {
  const v = o[k];
  return typeof v === 'number' && Number.isFinite(v) ? v : dflt;
}

function str(o: Record<string, unknown>, k: string, dflt: string): string {
  const v = o[k];
  return typeof v === 'string' ? v : dflt;
}

/** 计数字段防御式读取：非负整数（截断小数、负数按 0）。 */
function count(o: Record<string, unknown>, k: string): number {
  return Math.max(0, Math.trunc(num(o, k, 0)));
}

/**
 * 吃掉一条签名状态帧；是本模块的帧返回 true，其余返回 false。
 * 只挑已知的数值/布尔字段：即便服务端误带了 key 之类的额外字段，也不会被存进状态。
 */
export function ingestSigningFrame(frame: { type: string } & Record<string, unknown>): boolean {
  if (frame.type !== 'signing.status') return false;
  const rawState = str(frame, 'state', 'disabled');
  const state: SigningLinkState = STATES.has(rawState) ? (rawState as SigningLinkState) : 'disabled';
  signingState.enabled = frame.enabled === true;
  signingState.linkId = Math.min(255, Math.max(0, Math.trunc(num(frame, 'link_id', 0))));
  signingState.allowUnsigned = frame.allow_unsigned === true;
  signingState.keySet = frame.key_set === true;
  signingState.rxSigned = count(frame, 'rx_signed');
  signingState.rxUnsigned = count(frame, 'rx_unsigned');
  signingState.rxBad = count(frame, 'rx_bad');
  signingState.rxRejected = count(frame, 'rx_rejected');
  signingState.txSigned = count(frame, 'tx_signed');
  signingState.state = state;
  signingState.error = str(frame, 'error', '');
  signingState.received = true;
  return true;
}

/** 主动要一次当前签名状态（服务端只回给请求者一条 signing.status）。 */
export function requestSigningGet(): boolean {
  if (transport === null || !signingState.available) return false;
  try {
    return transport(JSON.stringify({ type: 'signing.get' }));
  } catch {
    return false;
  }
}

/** 纯逻辑：校验 64 位十六进制密钥（容忍首尾空白与大小写；全 0 占位密钥拒绝，与后端一致）。 */
export function isValidSigningKeyHex(raw: string): boolean {
  const s = raw.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(s)) return false;
  return !/^0+$/.test(s);
}

/** 纯逻辑：把输入密钥规范化为后端存储形式（trim + 小写）。 */
export function normalizeSigningKeyInput(raw: string): string {
  return raw.trim().toLowerCase();
}

/** 纯逻辑：由签名状态生成界面徽标（中文标签 + 色调）。 */
export function signingBadge(s: SigningState): SigningBadge {
  if (!s.received) return { label: '签名状态未知（等待服务端）', tone: 'muted' };
  if (!s.enabled) {
    return { label: s.keySet ? '未启用（已保存密钥）' : '未启用', tone: 'muted' };
  }
  if (s.error !== '') return { label: '签名配置无效：' + s.error, tone: 'bad' };
  switch (s.state) {
    case 'signed':
      return {
        label: '已启用 · 已收到签名帧 ' + s.rxSigned + ' 条' + (s.rxBad > 0 ? ' · 校验失败 ' + s.rxBad + ' 条' : ''),
        tone: s.rxBad > 0 ? 'warn' : 'ok'
      };
    case 'rejected':
      return {
        label:
          '已启用 · 帧被拒收 ' +
          s.rxRejected +
          ' 条（坏签名/重放 ' +
          s.rxBad +
          '，未签名被拒 ' +
          (s.rxRejected - s.rxBad) +
          '）',
        tone: 'bad'
      };
    case 'unsigned':
      return { label: '已启用 · 飞控未签名（已放行 ' + s.rxUnsigned + ' 条）', tone: 'warn' };
    default:
      return { label: '已启用 · 等待飞控帧', tone: 'muted' };
  }
}
