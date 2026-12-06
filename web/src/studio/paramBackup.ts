/**
 * 参数备份 / 恢复（docs/PANEL_DSL.md §8 的"参数备份"面板）。
 *
 * 两个要点：
 *   1. **导入必须串行**（PITFALLS A3）：后端参数写入是逐条请求-应答，
 *      一次发几百条会被服务端直接 failed。这里排队：发一条 → 等 ack → 发下一条。
 *   2. **先预览差异再写**：导入前把"新增/改变/相同"算清楚给用户看，
 *      因为恢复会覆盖飞控上的现值，这是不可逆操作。
 */

import { allKnownValues, onWriteSettled, submitWrite } from './paramsFeed.ts';

export interface BackupFile {
  version: number;
  saved_at: string;
  params: Record<string, number>;
}

export interface ImportDiff {
  added: number;
  changed: number;
  same: number;
  /** 要写进飞控的条目（changed + added） */
  toWrite: { name: string; value: number }[];
  /** 文件里有、但飞控上不存在的参数 */
  unknown: string[];
}

export const backupState = {
  phase: 'idle' as 'idle' | 'preview' | 'writing' | 'done',
  total: 0,
  done: 0,
  failed: 0,
  current: '',
  errors: [] as { name: string; error: string }[],
  userIdle: true,
  /** 导入开始到结束的墙钟耗时 */
  elapsedMs: 0,
  fileName: '',
  /** 当前预览的差异 */
  diff: null as ImportDiff | null
};

/** 导出：只导有值的参数（没值的不该出现在备份里） */
export function buildBackup(): BackupFile {
  const params: Record<string, number> = {};
  for (const kv of allKnownValues()) params[kv.name] = kv.value;
  return { version: 1, saved_at: new Date().toISOString(), params };
}

export function buildBackupText(): string {
  return JSON.stringify(buildBackup(), null, 2);
}

export function parseBackup(text: string): BackupFile | null {
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    if (o === null || typeof o !== 'object') return null;
    const raw = o.params;
    if (raw === null || typeof raw !== 'object') return null;
    const params: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const n = Number(v);
      if (k !== '' && Number.isFinite(n)) params[k] = n;
    }
    return { version: Number(o.version) || 1, saved_at: String(o.saved_at ?? ''), params };
  } catch {
    return null;
  }
}

/** 与当前飞控值比对（不写任何东西） */
export function diffBackup(file: BackupFile): ImportDiff {
  const current = new Map<string, number>();
  for (const kv of allKnownValues()) current.set(kv.name, kv.value);
  const diff: ImportDiff = { added: 0, changed: 0, same: 0, toWrite: [], unknown: [] };
  for (const [name, value] of Object.entries(file.params)) {
    const cur = current.get(name);
    if (cur === undefined) {
      diff.unknown.push(name);
      continue;
    }
    // f32 比较：参数是 REAL32，差 1e-6 以内算相同
    if (Math.abs(cur - value) < 1e-6) {
      diff.same++;
    } else {
      diff.changed++;
      diff.toWrite.push({ name, value });
    }
  }
  return diff;
}

// ---------------------------------------------------------------------------
// 串行写入
// ---------------------------------------------------------------------------

let queue: { name: string; value: number }[] = [];
let startedAt = 0;
let unsubscribe: (() => void) | null = null;

/** 发队列里的下一条；队列空就收尾 */
function pump(): void {
  if (queue.length === 0 || backupState.done + backupState.failed >= backupState.total) {
    finish();
    return;
  }
  const next = queue.shift();
  if (next === undefined) {
    finish();
    return;
  }
  backupState.current = next.name;
  const ok = submitWrite(next.name, next.value);
  if (!ok) {
    // submitWrite 自身失败（没连接 / 上一条没回执）也算一条失败，继续下一条
    backupState.failed++;
    backupState.errors.push({ name: next.name, error: '提交失败' });
    window.setTimeout(pump, 0);
  }
}

function finish(): void {
  if (backupState.phase !== 'writing') return;
  backupState.phase = 'done';
  backupState.current = '';
  backupState.elapsedMs = Math.round(performance.now() - startedAt);
  if (unsubscribe !== null) {
    unsubscribe();
    unsubscribe = null;
  }
}

/** 开始写入：先预览过的文件才会走到这里 */
export function startImport(diff: ImportDiff, fileName: string): void {
  backupState.diff = diff;
  backupState.fileName = fileName;
  backupState.total = diff.toWrite.length;
  backupState.done = 0;
  backupState.failed = 0;
  backupState.errors = [];
  backupState.current = '';
  backupState.phase = 'writing';
  backupState.elapsedMs = 0;
  queue = diff.toWrite.slice();
  startedAt = performance.now();

  if (unsubscribe !== null) unsubscribe();
  // 每落定一条就推下一条 —— 这就是"串行"的全部机制
  unsubscribe = onWriteSettled((name, ok, error) => {
    if (name !== backupState.current) return;
    if (ok) backupState.done++;
    else {
      backupState.failed++;
      backupState.errors.push({ name, error });
    }
    // 下一拍再推：避免在 ack 的同一次回调里重入 submitWrite
    window.setTimeout(pump, 0);
  });

  if (queue.length === 0) {
    finish();
    return;
  }
  pump();
}

export function resetBackup(): void {
  backupState.phase = 'idle';
  backupState.diff = null;
  backupState.errors = [];
  backupState.total = 0;
  backupState.done = 0;
  backupState.failed = 0;
  backupState.current = '';
  queue = [];
  if (unsubscribe !== null) {
    unsubscribe();
    unsubscribe = null;
  }
}
