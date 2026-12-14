/**
 * 曲线的一条序列「是什么」—— 键的构造、解析、显示名。
 *
 * ## 为什么要从 `id: number` 换成字符串键
 *
 * 以前曲线只能画快照里的 78 个字段（`frames.md §3`），因为只有那 78 个数被聚合成一帧定长数组。
 * 但排查问题时真正要画的东西往往**不在**那 78 个里：`SERVO_OUTPUT_RAW.servo1_raw`、
 * `RC_CHANNELS.chan3_raw`、`ESC_STATUS.rpm`、`ACTUATOR_OUTPUT_STATUS.actuator[2]`…
 * QGC 的 Inspector 之所以能画这些，是因为它直接吃每条 MAVLink 消息的全部字段。
 *
 * 所以键分两类：
 *
 *   * `s:<field_id>`          —— 快照字段，走二进制遥测帧（低流量、已归一单位、50 Hz）
 *   * `r:<MSG>:<field>`       —— 任意消息字段，走 raw JSON 通道（按需订阅、**原始单位**）
 *
 * 两者写进同一个环形缓冲，图上就能混画（例如快照的 roll 与 raw 的 servo1_raw 对照）。
 *
 * ## 为什么键里放消息名而不放 msgid
 *
 * raw 通道下发的就是名字（`proto/raw.md §3`）。用 msgid 还得前端维护一份 msgid↔名字表，
 * 而这份表随固件版本变；名字是稳定的外部契约。
 */

import { fieldInfo, fieldName, fieldUnit } from '../lib/fields.ts';
import { fieldLabel, rawFieldLabel } from '../lib/i18n/fieldLabels.ts';
import type { Lang } from '../lib/i18n/display.ts';

export type SeriesKey = string;

export type SeriesSource = { kind: 'snap'; id: number } | { kind: 'raw'; msg: string; field: string };

export function snapKey(id: number): SeriesKey {
  return 's:' + id;
}

export function rawKey(msg: string, field: string): SeriesKey {
  return 'r:' + msg + ':' + field;
}

/** 解析键。认不出的返回 null —— 配置可能来自手写 JSON 或旧版本，不能让它把面板搞崩 */
export function parseKey(key: string): SeriesSource | null {
  if (typeof key !== 'string') return null;
  if (key.startsWith('s:')) {
    const id = Number(key.slice(2));
    return Number.isFinite(id) && id > 0 ? { kind: 'snap', id } : null;
  }
  if (key.startsWith('r:')) {
    // 消息名与字段名都是 [A-Za-z0-9_]，冒号只做分隔符，所以第一次出现的冒号之后全是字段名
    const rest = key.slice(2);
    const i = rest.indexOf(':');
    if (i <= 0 || i === rest.length - 1) return null;
    return { kind: 'raw', msg: rest.slice(0, i), field: rest.slice(i + 1) };
  }
  return null;
}

/**
 * 序列显示名。
 *
 * 快照字段有中文名（fieldLabels.ts），raw 字段是「消息中文名 · 字段原名」——
 * 字段名保留英文，因为它是对得上飞控源码的标识符，译了就再也搜不到。
 */
export function seriesLabel(key: SeriesKey, lang: Lang): string {
  const src = parseKey(key);
  if (src === null) return key;
  if (src.kind === 'snap') return fieldLabel(fieldName(src.id), lang);
  return rawFieldLabel(src.msg, src.field, lang);
}

/**
 * 序列单位。**raw 字段一律返回空串**：raw 通道的约定就是「原始单位、不做归一化」
 * （`proto/raw.md §3`），同一个 `alt` 在不同消息里是毫米、厘米或米。
 * 猜一个单位标在轴上，比不标更糟 —— 用户会拿它做换算。
 */
export function seriesUnit(key: SeriesKey): string {
  const src = parseKey(key);
  if (src === null) return '';
  return src.kind === 'snap' ? fieldUnit(src.id) : '';
}

/** 这个键是不是快照字段（面板据此判断要不要去开 raw 订阅） */
export function isSnapKey(key: SeriesKey): boolean {
  return key.startsWith('s:');
}

/** 该键对应的快照字段 id；raw 键返回 0（表示"不是快照字段"，id 从 1 起） */
export function snapIdOf(key: SeriesKey): number {
  const src = parseKey(key);
  return src !== null && src.kind === 'snap' ? src.id : 0;
}

/** 快照字段是否存在（配置文件里可能留着已删除的字段） */
export function isKnownSnapKey(key: SeriesKey): boolean {
  const src = parseKey(key);
  return src !== null && src.kind === 'snap' && fieldInfo(src.id) !== undefined;
}

/** `name[i]` 形式的字段规格 */
const ARRAY_FIELD = /^([A-Za-z0-9_]+)\[(\d+)\]$/;

/**
 * 从 raw 帧里取一个可画的数。
 *
 * `field` 除了普通字段名，还支持 `voltages[3]` 这种**数组下标**写法 ——
 * 电池单体电压、`ACTUATOR_OUTPUT_STATUS.actuator[]`、`RC_CHANNELS` 之外的
 * 多路量都只能按下标挑，不支持下标这些字段在曲线上就等于不存在。
 *
 * 非数值（字符串、布尔、null、缺字段）一律 NaN —— 调用方据此跳过，不画 0。
 * 布尔**不当 0/1 画**：`fence_status.breach_status` 这类量画成阶跃只会让人误读，
 * 它们该以事件形式出现（见 fields.rs 的 Stat::Flags 注释）。
 */
export function rawFieldValue(fields: Record<string, unknown>, field: string): number {
  const m = ARRAY_FIELD.exec(field);
  if (m !== null) {
    const arr = fields[m[1]!];
    if (!Array.isArray(arr)) return Number.NaN;
    const v = arr[Number(m[2])];
    return typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN;
  }
  const v = fields[field];
  return typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN;
}

/**
 * 一条 raw 帧里**所有可画字段**的清单（下拉用）。
 *
 * 数组展开成 `name[i]`，定长数组（MAVLink 里的 `uint16_t voltages[10]`）会有空槽，
 * 这里按"真的出现过数值"判断，而不是按数组长度 —— 否则电池面板里会出现 10 个格子，
 * 其中 6 个永远是 NaN。
 */
export function plottableRawFields(fields: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k in fields) {
    const v = fields[k];
    if (typeof v === 'number') {
      if (Number.isFinite(v)) out.push(k);
    } else if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        if (typeof v[i] === 'number' && Number.isFinite(v[i])) out.push(k + '[' + i + ']');
      }
    }
  }
  return out;
}
