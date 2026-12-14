/**
 * MAVLink Console 通道（proto/console.md）。
 *
 * 服务端三档判定：放行 / 需二次确认 / 拒绝。
 * 前端不自己判定，只把服务端的判定原样展示——拒绝原因本来就该说给用户听。
 */
export interface ConsoleState {
  text: string;
  /** 服务端要求二次确认的命令（确认后带 confirm=true 重发） */
  pending: { cmd: string; reason: string } | null;
  /** 被拒绝的命令与原因 */
  denied: { cmd: string; reason: string } | null;
  error: string;
  available: boolean;
}

export const consoleState: ConsoleState = {
  text: '',
  pending: null,
  denied: null,
  error: '',
  available: false
};

const MAX_TEXT = 64 * 1024;

let transport: ((text: string) => boolean) | null = null;

export function setConsoleTransport(fn: ((text: string) => boolean) | null): void {
  transport = fn;
}

export function setConsoleAvailable(v: boolean): void {
  consoleState.available = v;
}

function appendLocal(line: string): void {
  consoleState.text += line;
  if (consoleState.text.length > MAX_TEXT) {
    consoleState.text = consoleState.text.slice(consoleState.text.length - MAX_TEXT);
  }
}

export function ingestConsoleFrame(frame: { type: string } & Record<string, unknown>): boolean {
  switch (frame.type) {
    case 'console.output':
      appendLocal(String(frame.text ?? ''));
      return true;
    case 'console.need_confirm':
      consoleState.pending = { cmd: String(frame.cmd ?? ''), reason: String(frame.reason ?? '') };
      consoleState.denied = null;
      return true;
    case 'console.denied':
      consoleState.pending = null;
      consoleState.denied = { cmd: String(frame.cmd ?? ''), reason: String(frame.reason ?? '') };
      return true;
    case 'console.sent':
      consoleState.pending = null;
      consoleState.denied = null;
      return true;
    case 'console.cleared':
      consoleState.text = '';
      return true;
    case 'console.error':
      consoleState.error = String(frame.message ?? frame.code ?? '控制台错误');
      return true;
    default:
      return false;
  }
}

function send(obj: Record<string, unknown>): boolean {
  if (transport === null) {
    consoleState.error = '未连接：无法发送控制台命令';
    return false;
  }
  consoleState.error = '';
  return transport(JSON.stringify(obj));
}

export function requestConsoleExec(cmd: string, confirm = false): boolean {
  const c = cmd.trim();
  if (c === '') return false;
  if (!confirm) {
    // 本地先回显命令行，输出到达时紧接着显示在下面
    appendLocal('\n> ' + c + '\n');
  }
  return send({ type: 'console.exec', cmd: c, confirm });
}

export function confirmConsolePending(): boolean {
  const p = consoleState.pending;
  if (p === null) return false;
  appendLocal('\n> ' + p.cmd + '  （已确认）\n');
  return send({ type: 'console.exec', cmd: p.cmd, confirm: true });
}

export function dismissConsolePending(): void {
  consoleState.pending = null;
}

export function requestConsoleClear(): void {
  consoleState.text = '';
  send({ type: 'console.clear' });
}
