/**
 * 串口直通 / DShot（BLHeli 4way）直通通道（proto/passthrough.md）。
 *
 * 服务端广播：passthrough.state / passthrough.rx / passthrough.accepted / passthrough.denied，
 * passthrough.error / blheli.state / blheli.reply / blheli.error。
 * 这里只维护快照、接收缓冲与发送封装；扫描逻辑在 PassthroughPanel 里按请求 id 编排。
 */

export interface SerialPassthroughState {
  open: boolean;
  device: number;
  baud: number;
  timeoutMs: number;
  exclusive: boolean;
  txBytes: number;
  rxBytes: number;
  rxFrames: number;
}

export interface BlheliReplyFrame {
  type: 'blheli.reply' | 'blheli.error';
  id: number;
  cmd?: number;
  address?: number;
  payloadHex?: string;
  ack?: number;
  ackText?: string;
  ok?: boolean;
  code?: string;
  message?: string;
}

export interface PassthroughFrame {
  type: string;
  [key: string]: unknown;
}

const MAX_RX = 48 * 1024;
const MAX_TX_LOG = 200;

export const passthroughState = {
  available: false,
  serial: {
    open: false,
    device: 0,
    baud: 0,
    timeoutMs: 0,
    exclusive: true,
    txBytes: 0,
    rxBytes: 0,
    rxFrames: 0
  } as SerialPassthroughState,
  /** 串口直通收到的字节（仅保留最近 MAX_RX 字节） */
  rx: [] as number[],
  /** 最近发送的原始字节（十六进制，最多 MAX_TX_LOG 条） */
  txLog: [] as { at: number; hex: string }[],
  serialError: '',
  serialNotice: '',
  blheli: {
    open: false,
    pending: null as { id: number; cmd: number; address: number } | null
  },
  blheliError: '',
  blheliBusyId: null as number | null,
  lastReply: null as BlheliReplyFrame | null,
  /** 接口查询结果（cmd 0x31/0x32/0x33） */
  blheliInfo: {
    protocolVersion: null as number | null,
    interfaceName: '',
    firmware: ''
  }
};

let transport: ((text: string) => boolean) | null = null;
const listeners = new Set<(frame: PassthroughFrame) => void>();

export function setPassthroughTransport(fn: ((text: string) => boolean) | null): void {
  transport = fn;
}

export function setPassthroughAvailable(v: boolean): void {
  passthroughState.available = v;
}

export function resetPassthroughState(): void {
  passthroughState.serial = {
    open: false,
    device: 0,
    baud: 0,
    timeoutMs: 0,
    exclusive: true,
    txBytes: 0,
    rxBytes: 0,
    rxFrames: 0
  };
  passthroughState.rx = [];
  passthroughState.txLog = [];
  passthroughState.serialError = '';
  passthroughState.serialNotice = '';
  passthroughState.blheli = { open: false, pending: null };
  passthroughState.blheliError = '';
  passthroughState.blheliBusyId = null;
  passthroughState.lastReply = null;
  passthroughState.blheliInfo = { protocolVersion: null, interfaceName: '', firmware: '' };
}

export function onPassthroughFrame(fn: (frame: PassthroughFrame) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function bytesToHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

export function hexToBytes(hex: string): Uint8Array | null {
  const cleaned = hex.replace(/\s+/g, '');
  if (cleaned.length % 2 !== 0) return null;
  if (!/^[0-9a-fA-F]*$/.test(cleaned)) return null;
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function textToBytes(text: string, ending: string): Uint8Array {
  return new TextEncoder().encode(text + ending);
}

export function decodeRxText(bytes: number[]): string {
  const s = new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes));
  // 串口设备可能输出任意二进制：把除换行/制表外的控制字符替换成占位符，避免终端乱码
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0x09 || c === 0x0a || (c >= 0x20 && c !== 0x7f)) out += ch;
    else out += '·';
  }
  return out;
}

export function formatRxHex(bytes: number[]): string {
  const lines: string[] = [];
  for (let off = 0; off < bytes.length; off += 16) {
    const chunk = bytes.slice(off, off + 16);
    const hex = chunk.map((b) => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = chunk.map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
    lines.push(off.toString(16).padStart(6, '0') + '  ' + hex.padEnd(47, ' ') + '  |' + ascii + '|');
  }
  return lines.join('\n');
}

function parseInterfaceName(payloadHex: string): string {
  const bytes = hexToBytes(payloadHex) ?? new Uint8Array();
  // ArduPilot 返回长度前缀字符串：{len, 'A','R','D','U'}
  const chars = bytes.length > 0 && bytes[0] === bytes.length - 1 ? bytes.slice(1) : bytes;
  return Array.from(chars)
    .map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : `\\x${b.toString(16).padStart(2, '0')}`))
    .join('');
}

export function ingestPassthroughFrame(frame: PassthroughFrame): boolean {
  switch (frame.type) {
    case 'passthrough.state': {
      const wasOpen = passthroughState.serial.open;
      const open = Boolean(frame.open);
      passthroughState.serial = {
        open,
        device: Number(frame.device ?? 0),
        baud: Number(frame.baud ?? 0),
        timeoutMs: Number(frame.timeoutMs ?? 0),
        exclusive: Boolean(frame.exclusive),
        txBytes: Number(frame.txBytes ?? 0),
        rxBytes: Number(frame.rxBytes ?? 0),
        rxFrames: Number(frame.rxFrames ?? 0)
      };
      if (open && !wasOpen) {
        passthroughState.rx = [];
        passthroughState.txLog = [];
        passthroughState.serialError = '';
        passthroughState.serialNotice = '';
      }
      if (!open) passthroughState.serialNotice = '';
      break;
    }
    case 'passthrough.rx': {
      const bytes = hexToBytes(String(frame.hex ?? '')) ?? new Uint8Array();
      for (const b of bytes) passthroughState.rx.push(b);
      if (passthroughState.rx.length > MAX_RX) {
        passthroughState.rx.splice(0, passthroughState.rx.length - MAX_RX);
      }
      passthroughState.serial.txBytes = Number(frame.txBytes ?? passthroughState.serial.txBytes);
      passthroughState.serial.rxBytes = Number(frame.rxBytes ?? passthroughState.serial.rxBytes);
      passthroughState.serial.rxFrames = Number(frame.rxFrames ?? passthroughState.serial.rxFrames);
      break;
    }
    case 'passthrough.accepted': {
      passthroughState.serialNotice = `已排队 ${Number(frame.bytes ?? 0)} 字节（${Number(frame.chunks ?? 0)} 帧）`;
      passthroughState.serialError = '';
      break;
    }
    case 'passthrough.denied':
      passthroughState.serialError = String(frame.message ?? frame.code ?? '发送被拒绝');
      break;
    case 'passthrough.error':
      passthroughState.serialError = String(frame.message ?? frame.code ?? '直通命令失败');
      passthroughState.blheliError = passthroughState.serialError;
      break;
    case 'blheli.state': {
      const wasOpen = passthroughState.blheli.open;
      const open = Boolean(frame.open);
      passthroughState.blheli = {
        open,
        pending: (frame.pending as { id: number; cmd: number; address: number } | null) ?? null
      };
      if (open && !wasOpen) {
        passthroughState.lastReply = null;
        passthroughState.blheliError = '';
        passthroughState.blheliBusyId = null;
        passthroughState.blheliInfo = { protocolVersion: null, interfaceName: '', firmware: '' };
      }
      if (!open) {
        passthroughState.blheliBusyId = null;
        if (frame.reason === 'idle_timeout') {
          passthroughState.blheliError = '空闲超时，已自动发送 InterfaceExit 并退出直通';
        }
      }
      break;
    }
    case 'blheli.reply': {
      const reply: BlheliReplyFrame = {
        type: 'blheli.reply',
        id: Number(frame.id ?? 0),
        cmd: Number(frame.cmd ?? 0),
        address: Number(frame.address ?? 0),
        payloadHex: String(frame.payloadHex ?? ''),
        ack: Number(frame.ack ?? 0),
        ackText: String(frame.ackText ?? ''),
        ok: Boolean(frame.ok)
      };
      passthroughState.lastReply = reply;
      if (reply.id === passthroughState.blheliBusyId) passthroughState.blheliBusyId = null;
      if (reply.ok) {
        passthroughState.blheliError = '';
        const payload = hexToBytes(reply.payloadHex ?? '') ?? new Uint8Array();
        if (reply.cmd === 0x31 && payload.length >= 1) {
          passthroughState.blheliInfo.protocolVersion = payload[0];
        } else if (reply.cmd === 0x32) {
          passthroughState.blheliInfo.interfaceName = parseInterfaceName(reply.payloadHex ?? '');
        } else if (reply.cmd === 0x33 && payload.length >= 2) {
          passthroughState.blheliInfo.firmware = `${payload[0]}.${String(payload[1]).padStart(2, '0')}`;
        }
      } else {
        passthroughState.blheliError = `电调/接口返回错误：${reply.ackText || 'ACK 0x' + (reply.ack ?? 0).toString(16)}`;
      }
      break;
    }
    case 'blheli.error': {
      const id = Number(frame.id ?? 0);
      passthroughState.blheliError = String(frame.message ?? frame.code ?? 'BLHeli 直通错误');
      if (id !== 0 && id === passthroughState.blheliBusyId) passthroughState.blheliBusyId = null;
      break;
    }
    default:
      return false;
  }
  const typed = frame as PassthroughFrame;
  for (const fn of listeners) fn(typed);
  return true;
}

function send(obj: Record<string, unknown>): boolean {
  if (transport === null) {
    passthroughState.serialError = '未连接：无法发送直通命令';
    return false;
  }
  return transport(JSON.stringify(obj));
}

export function requestPassthroughGet(): boolean {
  const a = send({ type: 'passthrough.get' });
  const b = send({ type: 'blheli.get' });
  return a && b;
}

export function requestSerialOpen(device: number, baud: number, timeoutMs: number, exclusive: boolean): boolean {
  passthroughState.serialError = '';
  return send({ type: 'passthrough.open', device, baud, timeoutMs, exclusive });
}

export function requestSerialClose(): boolean {
  return send({ type: 'passthrough.close' });
}

export function requestSerialClear(): boolean {
  passthroughState.rx = [];
  passthroughState.txLog = [];
  passthroughState.serialError = '';
  passthroughState.serialNotice = '';
  return send({ type: 'passthrough.clear' });
}

export function requestSerialSend(bytes: Uint8Array): boolean {
  if (bytes.length === 0) {
    passthroughState.serialError = '没有可发送的数据';
    return false;
  }
  const ok = send({ type: 'passthrough.send', hex: bytesToHex(bytes) });
  if (ok) {
    passthroughState.txLog.push({ at: Date.now(), hex: bytesToHex(bytes) });
    if (passthroughState.txLog.length > MAX_TX_LOG) passthroughState.txLog.shift();
  }
  return ok;
}

export function requestBlheliOpen(): boolean {
  passthroughState.blheliError = '';
  return send({ type: 'blheli.open' });
}

export function requestBlheliClose(): boolean {
  return send({ type: 'blheli.close' });
}

export function requestBlheliRequest(
  id: number,
  cmd: number,
  address: number,
  payloadHex: string,
  timeoutMs: number
): boolean {
  passthroughState.blheliBusyId = id;
  return send({ type: 'blheli.request', id, cmd, address, payloadHex, timeoutMs });
}
