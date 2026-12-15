/** 把分析结果里的参数差异安全地送入 RGCS 现有参数写入通道（串行、可停、逐项回执）。
 *
 * 不绕过现有安全边界：仍然走 `params.set`（服务端校验/回执）；写入前由界面展示差异并要求用户确认，
 * 不自动写。参数通道忙时排队等回执，失败立即停止并汇报已完成数量。
 */
import { getParamValue, isWriteBusy, onWriteSettled, submitWrite, writeStateOf } from '../../paramsFeed';

export interface ParamChange {
  name: string;
  value: number;
  current: number | null;
  changed: boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 把工具结果里的 `{参数名: 数值}` 变成带当前值/差异的列表（保持原顺序；非数值忽略）。 */
export function buildParamChanges(values: Record<string, unknown> | null | undefined): ParamChange[] {
  const out: ParamChange[] = [];
  if (!values) return out;
  for (const [name, raw] of Object.entries(values)) {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
    const current = getParamValue(name);
    out.push({ name, value: raw, current, changed: current === null || Math.abs(current - raw) > 1e-9 });
  }
  return out;
}

export interface WriteOutcome {
  ok: boolean;
  written: number;
  total: number;
  error: string;
}

/**
 * 串行写入一组参数。只写 `changed` 的项；每项等待 `params.ack` 的 done/failed。
 * `onProgress(done, total)` 在每项开始/结束调用；`shouldStop()` 返回 true 时在当前项完成后停止。
 */
export async function writeParamChanges(
  changes: ParamChange[],
  onProgress?: (done: number, total: number) => void,
  shouldStop?: () => boolean
): Promise<WriteOutcome> {
  const todo = changes.filter((c) => c.changed && Number.isFinite(c.value));
  const total = todo.length;
  if (total === 0) return { ok: true, written: 0, total: 0, error: '' };
  let done = 0;
  for (const ch of todo) {
    // 等上一条回执（参数写入是串行的）
    for (let i = 0; i < 150 && isWriteBusy(); i++) await sleep(100);
    if (isWriteBusy()) return { ok: false, written: done, total, error: '参数通道仍在处理上一条写入，已停止' };
    if (shouldStop?.()) return { ok: false, written: done, total, error: '用户停止' };
    onProgress?.(done, total);
    const res = await new Promise<{ ok: boolean; error: string }>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let off: (() => void) | null = null;
      const finish = (ok: boolean, error: string) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        off?.();
        resolve({ ok, error });
      };
      off = onWriteSettled((name, ok, error) => {
        if (name === ch.name) finish(ok, error);
      });
      timer = setTimeout(() => finish(false, '等待写入回执超时（10 秒）'), 10000);
      if (!submitWrite(ch.name, ch.value)) {
        finish(false, writeStateOf(ch.name)?.error ?? '控制帧发送失败');
      }
    });
    if (!res.ok) return { ok: false, written: done, total, error: `${ch.name} 写入失败：${res.error}` };
    done += 1;
    onProgress?.(done, total);
  }
  return { ok: true, written: done, total, error: '' };
}
