/**
 * OSD 屏幕通道（osd.* 控制帧）—— 离线编辑/导入导出逻辑 + 在线读写的客户端状态。
 *
 * 后端实现见 `crates/server/src/osd.rs`（数据模型、校验、MAVLink 状态机）。
 * 这里镜像同一套离线格式规则，保证没有服务端/链路时也能编辑、保存 JSON、导入导出 .param。
 *
 * 接线（由 lead 在 App.svelte 完成）：
 *   1. `onControl` 里调用 `ingestOsdFrame(frame)`（未知控制帧由 decode.ts 原样透传）；
 *   2. 可选：`setOsdTransport(text => link.sendControl(text))`；不设时回退到 commandFeed 的
 *      `sendRawFrame`（App 已经给 commandFeed 注入 transport）。
 *   3. 可选：链路状态变化时 `setOsdAvailable(state === 'connected' && datasource !== 'replay')`。
 *      （不接也能工作：面板会低频 `osd.get` 轮询可用性。）
 */
import { sendRawFrame } from './commandFeed';

export type OsdVehicle = 'Plane' | 'Copter' | 'Rover';
export const OSD_VEHICLES: readonly OsdVehicle[] = ['Plane', 'Copter', 'Rover'];
export const OSD_SCREENS: readonly [5, 6] = [5, 6];
export const OSD_SLOTS_PER_SCREEN = 9;

export interface OsdSlot {
  name: string;
  min: string;
  max: string;
  increment: string;
  config_type: number;
  enabled: boolean;
  source: string;
  /** 飞控中的当前值（仅在线读取/写入后有） */
  current?: number;
  /** EN 未读到：该槽位不进入基线，禁止写 */
  en_unknown?: boolean;
}

export type OsdSlotMap = Record<string, OsdSlot>;
/** 元数据条目：[name, low|null, high|null, inc|null] */
export type OsdParamMeta = [string, string | null, string | null, string | null];

export interface OsdIssue {
  key: string;
  field: string;
  message: string;
}

export interface OsdLogLine {
  t: number;
  kind: 'info' | 'success' | 'warning';
  text: string;
}

export interface OsdDiff {
  key: string;
  screen: number;
  index: number;
  kind: 'disable' | 'assign' | 'rename' | 'type' | 'range';
  before: string;
  after: string;
}

export interface OsdValidationResult {
  ok: boolean;
  errors: OsdIssue[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// 槽位键 / 标签
// ---------------------------------------------------------------------------

export function slotKey(screen: number, index: number): string {
  return screen + ':' + index;
}

export function allSlotKeys(): string[] {
  const out: string[] = [];
  for (const screen of OSD_SCREENS) for (let i = 1; i <= OSD_SLOTS_PER_SCREEN; i++) out.push(slotKey(screen, i));
  return out;
}

export function screenSlotKeys(screen: number): string[] {
  const out: string[] = [];
  for (let i = 1; i <= OSD_SLOTS_PER_SCREEN; i++) out.push(slotKey(screen, i));
  return out;
}

export function isOsdVehicle(v: unknown): v is OsdVehicle {
  return v === 'Plane' || v === 'Copter' || v === 'Rover';
}

export function configTypeLabel(t: number): string {
  switch (t) {
    case 0:
      return '普通数值';
    case 1:
      return '串口协议';
    case 2:
      return '舵机功能';
    case 3:
      return '辅助功能';
    case 4:
      return '飞行模式';
    case 5:
      return '失控保护动作';
    case 6:
      return '失控保护动作 1';
    case 7:
      return '失控保护动作 2';
    default:
      return '未知类型';
  }
}

export function sourceLabel(source: string): string {
  switch (source) {
    case 'Offline':
      return '离线';
    case 'Edited':
      return '已编辑';
    case 'Cleared':
      return '已清空';
    case 'JSON file':
      return 'JSON 文件';
    case 'FC read':
      return '飞控读取';
    case 'FC read (unassigned)':
      return '飞控未分配';
    case 'FC read (EN unknown)':
      return 'EN 未读到';
    default:
      return source || '离线';
  }
}

// ---------------------------------------------------------------------------
// 离线模型 / 校验（与 Rust 侧同一套规则）
// ---------------------------------------------------------------------------

export function emptySlot(source = 'Offline'): OsdSlot {
  return { name: '', min: '', max: '', increment: '', config_type: 0, enabled: false, source };
}

export function newOsdSlots(source = 'Offline'): OsdSlotMap {
  const out: OsdSlotMap = {};
  for (const key of allSlotKeys()) out[key] = emptySlot(source);
  return out;
}

export function cloneSlot(s: OsdSlot): OsdSlot {
  const out: OsdSlot = {
    name: s.name,
    min: s.min,
    max: s.max,
    increment: s.increment,
    config_type: s.config_type,
    enabled: s.enabled,
    source: s.source
  };
  if (s.current !== undefined) out.current = s.current;
  if (s.en_unknown) out.en_unknown = true;
  return out;
}

export function cloneSlots(slots: OsdSlotMap): OsdSlotMap {
  const out: OsdSlotMap = {};
  for (const key of allSlotKeys()) out[key] = cloneSlot(slots[key] ?? emptySlot());
  return out;
}

const DECIMAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseNum(s: string): number | null {
  const t = (s ?? '').trim();
  if (t === '' || !DECIMAL_RE.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** JS Number() 宽容语义（空串=0），只用于 f32 近似比较。 */
function jsNumber(s: string): number | null {
  const t = (s ?? '').trim();
  if (t === '') return 0;
  if (!DECIMAL_RE.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function sameNumber(a: string, b: string): boolean {
  const x = jsNumber(a);
  const y = jsNumber(b);
  if (x === null || y === null) return false;
  const fx = Math.fround(x);
  const fy = Math.fround(y);
  if (!Number.isFinite(fx) || !Number.isFinite(fy)) return false;
  if (fx === fy) return true;
  return Math.abs(fx - fy) <= Math.max(Math.abs(fx), Math.abs(fy)) * Math.pow(2, -23);
}

export function slotChanged(desired: OsdSlot, original: OsdSlot): boolean {
  if (desired.enabled !== original.enabled) return true;
  if (!desired.enabled) return false;
  if (desired.name.trim().toUpperCase() !== original.name.trim().toUpperCase()) return true;
  if (Number(desired.config_type || 0) !== Number(original.config_type || 0)) return true;
  return (
    !sameNumber(desired.min, original.min) ||
    !sameNumber(desired.max, original.max) ||
    !sameNumber(desired.increment, original.increment)
  );
}

export function validateSlots(slots: OsdSlotMap): OsdIssue[] {
  const out: OsdIssue[] = [];
  const push = (key: string, field: string, message: string): void => {
    out.push({ key, field, message });
  };
  for (const key of allSlotKeys()) {
    const s = slots[key];
    if (!s || !s.enabled) continue;
    if (s.name.trim() === '') push(key, 'name', '已启用但未选择参数名（清空名称应同时取消启用）');
    const lo = parseNum(s.min);
    const hi = parseNum(s.max);
    const inc = parseNum(s.increment);
    if (lo === null) push(key, 'min', '最小值必须是非空有限数字');
    if (hi === null) push(key, 'max', '最大值必须是非空有限数字');
    if (inc === null) push(key, 'increment', '步进必须是非空有限数字');
    if (lo !== null && hi !== null && lo > hi) push(key, 'min', '最小值不能大于最大值');
    if (inc !== null && inc <= 0) push(key, 'increment', '已启用槽位的步进必须大于 0');
    if (s.config_type > 7) push(key, 'config_type', '槽位类型必须是 0..7');
  }
  return out;
}

export function metaToMap(entries: readonly OsdParamMeta[] | undefined): Map<string, OsdParamMeta> {
  const m = new Map<string, OsdParamMeta>();
  if (entries) for (const e of entries) if (Array.isArray(e) && typeof e[0] === 'string') m.set(e[0], e);
  return m;
}

/** 只填空的 min/max/increment；返回填充字段数。会原地修改 slots。 */
export function fillMissingRanges(slots: OsdSlotMap, meta: ReadonlyMap<string, OsdParamMeta>): number {
  let count = 0;
  for (const key of allSlotKeys()) {
    const s = slots[key];
    if (!s || !s.name) continue;
    const m = meta.get(s.name);
    if (!m) continue;
    const fields: Array<['min' | 'max' | 'increment', number]> = [
      ['min', 1],
      ['max', 2],
      ['increment', 3]
    ];
    for (const [field, idx] of fields) {
      const v = m[idx];
      if (s[field] === '' && v !== null && v !== undefined && v !== '') {
        s[field] = v;
        count++;
      }
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// JSON 项目 / .param
// ---------------------------------------------------------------------------

function valueText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return false;
  return true;
}

/** 一个 JSON 槽位对象 → OsdSlot（与上游 loadJson 语义一致）。 */
export function slotFromRaw(raw: Record<string, unknown>, defaultSource = 'JSON file'): OsdSlot {
  const name = valueText(raw.name).toUpperCase();
  const enabled = raw.enabled === undefined ? name !== '' : truthy(raw.enabled);
  const ctRaw = Number(raw.config_type);
  const config_type = Number.isFinite(ctRaw) ? Math.min(255, Math.max(0, Math.trunc(ctRaw))) : 0;
  const source = typeof raw.source === 'string' && raw.source !== '' ? raw.source : defaultSource;
  return {
    name,
    min: valueText(raw.min),
    max: valueText(raw.max),
    increment: valueText(raw.increment),
    config_type,
    enabled,
    source
  };
}

export interface ParsedProject {
  vehicle: OsdVehicle;
  slots: OsdSlotMap;
  warnings: string[];
}

export function parseProject(
  text: string,
  fallbackVehicle: OsdVehicle
): { ok: true; project: ParsedProject } | { ok: false; error: string } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: 'JSON 解析失败：' + (e instanceof Error ? e.message : String(e)) };
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data))
    return { ok: false, error: 'JSON 顶层必须是对象' };
  const obj = data as Record<string, unknown>;
  const rawSlots = obj.slots;
  if (rawSlots === null || typeof rawSlots !== 'object' || Array.isArray(rawSlots)) {
    return { ok: false, error: 'Missing slots object' };
  }
  const slots = newOsdSlots();
  const src = rawSlots as Record<string, unknown>;
  for (const key of allSlotKeys()) {
    const raw = src[key];
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      slots[key] = slotFromRaw(raw as Record<string, unknown>, 'JSON file');
    }
  }
  const vehicle: OsdVehicle = isOsdVehicle(obj.vehicle) ? obj.vehicle : fallbackVehicle;
  return { ok: true, project: { vehicle, slots, warnings: [] } };
}

export function serializeProject(slots: OsdSlotMap, vehicle: OsdVehicle): string {
  const outSlots: Record<string, unknown> = {};
  for (const key of allSlotKeys()) {
    const s = slots[key] ?? emptySlot();
    outSlots[key] = {
      name: s.name,
      min: s.min,
      max: s.max,
      increment: s.increment,
      config_type: s.config_type || 0,
      enabled: s.enabled === true,
      source: s.source
    };
  }
  return JSON.stringify({ format: 1, vehicle, slots: outSlots }, null, 2) + '\n';
}

export function importParamText(
  slots: OsdSlotMap,
  text: string
): { slots: OsdSlotMap; count: number; warnings: string[] } {
  const next = cloneSlots(slots);
  const warnings: string[] = [];
  let count = 0;
  const re = /^OSD([56])_PARAM([1-9])_(MIN|MAX|INCR|EN)$/;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const parts = line.split(/[\s,=]+/).filter((p) => p !== '');
    if (parts.length < 2) continue;
    const m = re.exec(parts[0]);
    if (!m) continue;
    const key = m[1] + ':' + m[2];
    const s = next[key];
    if (!s) continue;
    const value = parts[1];
    if (m[3] === 'EN') {
      const n = parseNum(value);
      if (n === null) {
        warnings.push(key + ': ' + parts[0] + ' 的值 "' + value + '" 不是数字，已忽略');
        continue;
      }
      s.enabled = n !== 0;
      count++;
    } else {
      const field = m[3] === 'MIN' ? 'min' : m[3] === 'MAX' ? 'max' : 'increment';
      s[field] = value;
      count++;
    }
  }
  return { slots: next, count, warnings };
}

export function exportParamText(slots: OsdSlotMap): { ok: true; text: string } | { ok: false; error: string } {
  const lines: string[] = [
    '# RGCS OSD screen: numeric slot settings ONLY',
    '# WARNING: This file does not set OSD slot parameter names (KEY/IDX/GRP).',
    '# Verify all assignments on the FC before using these settings.'
  ];
  for (const screen of OSD_SCREENS) {
    for (let index = 1; index <= OSD_SLOTS_PER_SCREEN; index++) {
      const key = slotKey(screen, index);
      const s = slots[key] ?? emptySlot();
      const prefix = 'OSD' + screen + '_PARAM' + index + '_';
      lines.push(prefix + 'EN,' + (s.enabled ? 1 : 0));
      const fields: Array<['min' | 'max' | 'increment', string]> = [
        ['min', 'MIN'],
        ['max', 'MAX'],
        ['increment', 'INCR']
      ];
      for (const [field, suffix] of fields) {
        const value = (s[field] ?? '').trim();
        if (value === '') continue;
        if (parseNum(value) === null) {
          return {
            ok: false,
            error: 'OSD' + screen + ' 槽位 ' + index + ': ' + suffix + ' 不是有效数字（' + value + '），已取消导出'
          };
        }
        lines.push(prefix + suffix + ',' + value);
      }
    }
  }
  return { ok: true, text: lines.join('\n') + '\n' };
}

/** 对比编辑器与上次飞控基线，产出写入确认对话框用的差异列表（服务端会再独立计算一次）。 */
export function diffSlots(desired: OsdSlotMap, baseline: OsdSlotMap | null): OsdDiff[] {
  const out: OsdDiff[] = [];
  if (!baseline) return out;
  for (const key of allSlotKeys()) {
    const b = baseline[key];
    const d = desired[key];
    if (!b || !d || !slotChanged(d, b)) continue;
    const [scr, idx] = key.split(':');
    const screen = Number(scr);
    const index = Number(idx);
    const rangeText = (s: OsdSlot): string => s.min + '..' + s.max + ' 步进 ' + s.increment;
    const baseDesc = b.name ? (b.enabled ? b.name + '（' + rangeText(b) + '）' : '已禁用（' + b.name + '）') : '未分配';
    if (!d.enabled) {
      out.push({ key, screen, index, kind: 'disable', before: baseDesc, after: '禁用（只写 EN=0，飞控保留原分配）' });
    } else if (!b.enabled) {
      out.push({ key, screen, index, kind: 'assign', before: baseDesc, after: d.name + '（' + rangeText(d) + '）' });
    } else if (d.name.trim().toUpperCase() !== b.name.trim().toUpperCase()) {
      out.push({ key, screen, index, kind: 'rename', before: b.name, after: d.name });
    } else if (Number(d.config_type || 0) !== Number(b.config_type || 0)) {
      out.push({
        key,
        screen,
        index,
        kind: 'type',
        before: configTypeLabel(Number(b.config_type || 0)),
        after: configTypeLabel(Number(d.config_type || 0))
      });
    } else {
      out.push({ key, screen, index, kind: 'range', before: rangeText(b), after: rangeText(d) });
    }
  }
  return out;
}

export function formatCurrent(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '—';
  return String(Number(v.toPrecision(7)));
}

// ---------------------------------------------------------------------------
// 在线状态（osd.* 帧）
// ---------------------------------------------------------------------------

export interface OsdFeedSnapshot {
  available: boolean;
  busy: boolean;
  op: '' | 'read' | 'write' | 'set';
  stage: string;
  done: number;
  total: number;
  reqId: string;
  error: string;
  warnings: string[];
  readId: string | null;
  baselineReady: boolean;
  baselineSlots: OsdSlotMap | null;
  baselineSeq: number;
  vehicle: OsdVehicle | null;
  /** 自上次 read/write.result 后的槽位快照 */
  slots: OsdSlotMap | null;
  resultSeq: number;
  /** osd.get 返回的状态快照（用于面板首次挂载） */
  stateSlots: OsdSlotMap | null;
  stateSeq: number;
  fcParamCount: number;
  meta: Partial<Record<OsdVehicle, OsdParamMeta[]>>;
  metaSeq: number;
  metaPending: '' | OsdVehicle;
  validation: OsdValidationResult | null;
  validationSeq: number;
  log: OsdLogLine[];
}

export const osdFeed: OsdFeedSnapshot = {
  available: false,
  busy: false,
  op: '',
  stage: '',
  done: 0,
  total: 0,
  reqId: '',
  error: '',
  warnings: [],
  readId: null,
  baselineReady: false,
  baselineSlots: null,
  baselineSeq: 0,
  vehicle: null,
  slots: null,
  resultSeq: 0,
  stateSlots: null,
  stateSeq: 0,
  fcParamCount: 0,
  meta: {},
  metaSeq: 0,
  metaPending: '',
  validation: null,
  validationSeq: 0,
  log: []
};

let transport: ((text: string) => boolean) | null = null;

export function setOsdTransport(fn: ((text: string) => boolean) | null): void {
  transport = fn;
}

function sendFrame(obj: Record<string, unknown>): boolean {
  try {
    if (transport !== null) return transport(JSON.stringify(obj));
    return sendRawFrame(obj);
  } catch {
    return false;
  }
}

function addLog(kind: OsdLogLine['kind'], text: string): void {
  osdFeed.log = [...osdFeed.log.slice(-199), { t: Date.now(), kind, text }];
}

export function clearOsdLog(): void {
  osdFeed.log = [];
}

/** 面板层（导入/导出/自动填充等）追加活动日志。 */
export function addOsdLog(kind: OsdLogLine['kind'], text: string): void {
  addLog(kind, text);
}

function setBaseline(slots: OsdSlotMap | null, readId: string | null, ready: boolean): void {
  osdFeed.baselineSlots = slots;
  osdFeed.readId = readId;
  osdFeed.baselineReady = ready;
  osdFeed.baselineSeq++;
}

function baselineFrom(slots: OsdSlotMap | null, keys: string[], ready: boolean): OsdSlotMap | null {
  if (!ready || !slots) return null;
  const out: OsdSlotMap = {};
  for (const key of allSlotKeys()) {
    if (keys.includes(key) && slots[key]) out[key] = cloneSlot(slots[key]);
  }
  return out;
}

/** 可选的链路状态接线；不接时面板靠 osd.get 轮询得知 available。 */
export function setOsdAvailable(v: boolean): void {
  if (osdFeed.available === v) return;
  osdFeed.available = v;
  if (!v) {
    if (osdFeed.busy) {
      osdFeed.busy = false;
      osdFeed.op = '';
      osdFeed.stage = '';
      addLog('warning', '链路已断开，OSD 操作中止');
    }
    setBaseline(null, null, false);
  }
}

export function requestOsdGet(): boolean {
  return sendFrame({ type: 'osd.get' });
}

export function requestOsdMeta(vehicle: OsdVehicle): boolean {
  if (osdFeed.meta[vehicle]) return true;
  if (osdFeed.metaPending === vehicle) return true;
  osdFeed.metaPending = vehicle;
  const ok = sendFrame({ type: 'osd.meta', vehicle });
  if (!ok) {
    osdFeed.metaPending = '';
    addLog('warning', '无法请求 ' + vehicle + ' 参数元数据：连接不可用（可手动输入参数名/范围）');
  }
  return ok;
}

export function requestOsdRead(reqId: string): boolean {
  if (osdFeed.busy) return false;
  osdFeed.error = '';
  osdFeed.warnings = [];
  if (!sendFrame({ type: 'osd.read', req_id: reqId })) {
    osdFeed.error = '连接不可用：OSD 读取请求未发送';
    return false;
  }
  osdFeed.busy = true;
  osdFeed.op = 'read';
  osdFeed.stage = 'queued';
  osdFeed.done = 0;
  osdFeed.total = 0;
  osdFeed.reqId = reqId;
  addLog('info', '请求从飞控读取 18 个 OSD 槽位（先拉参数表，再逐槽 SHOW_CONFIG）…');
  return true;
}

export function requestOsdWrite(reqId: string, readId: string, slots: OsdSlotMap): boolean {
  if (osdFeed.busy) return false;
  osdFeed.error = '';
  osdFeed.warnings = [];
  const wire: Record<string, unknown> = {};
  for (const key of allSlotKeys()) {
    const s = slots[key] ?? emptySlot();
    wire[key] = {
      name: s.name,
      min: s.min,
      max: s.max,
      increment: s.increment,
      config_type: s.config_type || 0,
      enabled: s.enabled === true,
      source: s.source
    };
  }
  if (!sendFrame({ type: 'osd.write', req_id: reqId, read_id: readId, confirm: true, slots: wire })) {
    osdFeed.error = '连接不可用：OSD 写入请求未发送';
    return false;
  }
  osdFeed.busy = true;
  osdFeed.op = 'write';
  osdFeed.stage = 'queued';
  osdFeed.done = 0;
  osdFeed.total = 0;
  osdFeed.reqId = reqId;
  addLog('info', '用户已确认写入：提交差异槽位（仅写与基线不同的槽位，逐槽回读校验）…');
  return true;
}

/** 离线校验（osd.set）：不写飞控、不改链路状态，只让服务端规范化并校验当前工程。 */
export function requestOsdSet(vehicle: OsdVehicle, slots: OsdSlotMap): boolean {
  const project: Record<string, unknown> = { format: 1, vehicle, slots: {} };
  const out: Record<string, unknown> = {};
  for (const key of allSlotKeys()) {
    const s = slots[key] ?? emptySlot();
    out[key] = {
      name: s.name,
      min: s.min,
      max: s.max,
      increment: s.increment,
      config_type: s.config_type || 0,
      enabled: s.enabled === true,
      source: s.source
    };
  }
  project.slots = out;
  if (!sendFrame({ type: 'osd.set', project })) {
    addLog('warning', '连接不可用：无法请求服务端校验（离线校验仍可用）');
    return false;
  }
  osdFeed.op = 'set';
  return true;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function parseStateSlots(raw: unknown): OsdSlotMap | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const out: OsdSlotMap = {};
  for (const key of allSlotKeys()) {
    const r = asRecord(obj[key]);
    if (!r) {
      out[key] = emptySlot();
      continue;
    }
    const s = slotFromRaw(r, 'Offline');
    if (typeof r.current === 'number' && Number.isFinite(r.current)) s.current = r.current;
    if (r.en_unknown === true) s.en_unknown = true;
    out[key] = s;
  }
  return out;
}

function parseKeys(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string' && allSlotKeys().includes(k)) : [];
}

function progressText(stage: string, op: string, done: number, total: number): string {
  if (stage === 'params') return '正在读取飞控参数列表（用于校验参数名与 EN）…';
  if (stage === 'slots') return '正在读取 OSD 槽位：' + done + '/' + total;
  if (stage === 'writing') return '正在写入并回读 OSD 槽位：' + done + '/' + total;
  if (stage === 'queued') return op === 'write' ? '写入请求已入队…' : '读取请求已入队…';
  return 'OSD 操作进行中…';
}

/** 消费一帧 osd.* 控制帧；返回 true 表示已处理。 */
export function ingestOsdFrame(frame: { type: string } & Record<string, unknown>): boolean {
  switch (frame.type) {
    case 'osd.state': {
      const available = frame.available === true;
      osdFeed.available = available;
      if (!available) {
        setBaseline(null, null, false);
        return true;
      }
      const slots = parseStateSlots(frame.slots);
      const ready = frame.baseline_ready === true;
      const readId = typeof frame.read_id === 'string' ? frame.read_id : null;
      const keys = parseKeys(frame.baseline_keys);
      if (slots) {
        osdFeed.stateSlots = slots;
        osdFeed.stateSeq++;
        osdFeed.baselineSlots = baselineFrom(slots, keys, ready && readId !== null);
        osdFeed.readId = ready ? readId : null;
        osdFeed.baselineReady = ready && readId !== null;
        osdFeed.baselineSeq++;
      }
      if (isOsdVehicle(frame.vehicle)) osdFeed.vehicle = frame.vehicle;
      if (typeof frame.fc_param_count === 'number') osdFeed.fcParamCount = frame.fc_param_count;
      return true;
    }
    case 'osd.meta': {
      const vehicle = isOsdVehicle(frame.vehicle) ? frame.vehicle : null;
      if (!vehicle || !Array.isArray(frame.params)) return true;
      const entries = frame.params.filter((e): e is OsdParamMeta => Array.isArray(e) && typeof e[0] === 'string');
      osdFeed.meta = { ...osdFeed.meta, [vehicle]: entries };
      if (osdFeed.metaPending === vehicle) osdFeed.metaPending = '';
      osdFeed.metaSeq++;
      return true;
    }
    case 'osd.queued': {
      if (typeof frame.op === 'string') osdFeed.op = frame.op === 'write' ? 'write' : 'read';
      osdFeed.busy = true;
      osdFeed.stage = 'queued';
      if (typeof frame.req_id === 'string') osdFeed.reqId = frame.req_id;
      return true;
    }
    case 'osd.progress': {
      if (typeof frame.req_id === 'string' && osdFeed.reqId !== '' && frame.req_id !== osdFeed.reqId) return true;
      const op = frame.op === 'write' ? 'write' : 'read';
      const stage = typeof frame.stage === 'string' ? frame.stage : '';
      const prevStage = osdFeed.stage;
      osdFeed.busy = true;
      osdFeed.op = op;
      osdFeed.stage = stage;
      osdFeed.done = typeof frame.done === 'number' ? frame.done : 0;
      osdFeed.total = typeof frame.total === 'number' ? frame.total : 0;
      if (stage !== prevStage) addLog('info', progressText(stage, op, osdFeed.done, osdFeed.total));
      return true;
    }
    case 'osd.read.result': {
      osdFeed.busy = false;
      osdFeed.op = '';
      osdFeed.stage = 'done';
      osdFeed.error = '';
      osdFeed.available = true;
      const warnings = Array.isArray(frame.warnings)
        ? frame.warnings.filter((w): w is string => typeof w === 'string')
        : [];
      osdFeed.warnings = warnings;
      const slots = parseStateSlots(frame.slots);
      const ready = frame.baseline_ready === true;
      const readId = typeof frame.read_id === 'string' ? frame.read_id : null;
      const keys = parseKeys(frame.baseline_keys);
      if (isOsdVehicle(frame.vehicle)) osdFeed.vehicle = frame.vehicle;
      if (typeof frame.fc_param_count === 'number') osdFeed.fcParamCount = frame.fc_param_count;
      if (slots) {
        osdFeed.slots = slots;
        osdFeed.stateSlots = slots;
        osdFeed.resultSeq++;
        osdFeed.baselineSlots = baselineFrom(slots, keys, ready && readId !== null);
      }
      osdFeed.readId = ready ? readId : null;
      osdFeed.baselineReady = ready && readId !== null;
      osdFeed.baselineSeq++;
      const n = Object.values(slots ?? {}).filter((s) => s.name !== '' || s.enabled).length;
      addLog(
        ready ? 'success' : 'warning',
        ready
          ? '读取完成：' + n + ' 个已分配槽位，已建立写入基线（' + (readId ?? '') + '）'
          : '读取完成，但未能建立可写基线：' + (warnings[warnings.length - 1] ?? '请检查提示后重新读取')
      );
      for (const w of warnings) addLog('warning', w);
      return true;
    }
    case 'osd.write.result': {
      osdFeed.busy = false;
      osdFeed.op = '';
      osdFeed.stage = 'done';
      osdFeed.error = '';
      osdFeed.available = true;
      const written = Array.isArray(frame.written)
        ? frame.written.filter((k): k is string => typeof k === 'string')
        : [];
      const warnings = Array.isArray(frame.warnings)
        ? frame.warnings.filter((w): w is string => typeof w === 'string')
        : [];
      osdFeed.warnings = warnings;
      const slots = parseStateSlots(frame.slots);
      const readId = typeof frame.read_id === 'string' ? frame.read_id : null;
      const keys = parseKeys(frame.baseline_keys);
      const ready = readId !== null;
      if (slots) {
        osdFeed.slots = slots;
        osdFeed.stateSlots = slots;
        osdFeed.resultSeq++;
        osdFeed.baselineSlots = baselineFrom(slots, keys, ready);
      }
      osdFeed.readId = readId;
      osdFeed.baselineReady = ready;
      osdFeed.baselineSeq++;
      addLog(
        'success',
        written.length > 0
          ? '写入完成：' + written.length + ' 个槽位已回读校验（' + written.join(', ') + '）；基线已更新'
          : '没有槽位需要写入（与基线一致）'
      );
      for (const w of warnings) addLog('warning', w);
      return true;
    }
    case 'osd.error': {
      const op = frame.op === 'write' ? 'write' : frame.op === 'read' ? 'read' : '';
      const code = typeof frame.code === 'string' ? frame.code : 'error';
      const message = typeof frame.message === 'string' ? frame.message : 'OSD 操作失败';
      osdFeed.busy = false;
      osdFeed.op = '';
      osdFeed.stage = 'failed';
      osdFeed.error = message;
      if (code === 'not_supported') osdFeed.available = false;
      // 读失败/写失败/断链：服务端基线已作废（或尚未建立），必须重新读取。
      const invalidates =
        op === 'read' || code === 'write_failed' || code === 'disconnected' || code === 'not_read' || code === 'stale';
      if (invalidates) setBaseline(null, null, false);
      addLog('warning', (op === 'write' ? '写入失败：' : op === 'read' ? '读取失败：' : 'OSD：') + message);
      return true;
    }
    case 'osd.project': {
      if (osdFeed.op === 'set') osdFeed.op = '';
      const errors = Array.isArray(frame.errors) ? (frame.errors as OsdIssue[]) : [];
      const warnings = Array.isArray(frame.warnings)
        ? frame.warnings.filter((w): w is string => typeof w === 'string')
        : [];
      osdFeed.validation = { ok: frame.ok === true, errors, warnings };
      osdFeed.validationSeq++;
      addLog(
        frame.ok === true ? 'success' : 'warning',
        frame.ok === true ? '服务端校验通过：当前工程可保存/导出' : '服务端校验发现 ' + errors.length + ' 个问题'
      );
      for (const e of errors) addLog('warning', (e.key ? e.key + ' ' : '') + e.message);
      return true;
    }
    default:
      return false;
  }
}
