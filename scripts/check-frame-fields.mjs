/**
 * 字段级契约检查：Rust 的 `frames.rs` 与前端 `decode.ts` 是否在说同一个故事。
 *
 * ## 与 check-proto-types.mjs 的分工
 *
 * `check-proto-types.mjs` 只核**帧名**（"文档说会发 stats，代码里有 stats 这个字符串吗"），
 * grep 级别，看不见字段。而线上真正静默坏掉的是字段这一层：
 *
 *   * 后端把 `endpoint` 写成 `endPoint`：帧名对、字段没了，前端读到 undefined；
 *   * 前端 interface 写了 `mavlink_version` 而后端从来没发过它：类型看起来完整，
 *     运行时永远是 undefined —— `status` 帧就这样漂了很久，最后是这个脚本发现的。
 *
 * 现在 `crates/server/src/frames.rs` 把一部分帧变成了强类型，这里直接拿**类型定义**
 * 当事实来源，与 `web/src/lib/decode.ts` 的 interface 逐字段比对。
 *
 * 规则：
 *   * 后端发的每个字段，前端 interface 必须有（缺了 = 前端会读到 undefined）；
 *   * 前端**必填**字段后端必须有（后端不发 = 类型在撒谎）；
 *   * 前端**可选**字段（`x?: T`）允许后端不发（契约里就是"可能没有"）。
 *
 * 只检查已经类型化的帧；仍用 `json!` 手拼的帧只有 check-proto-types 的帧名粒度。
 *
 * 跑法：`node scripts/check-frame-fields.mjs`
 */

import { readFileSync } from 'node:fs';

const RUST = 'crates/server/src/frames.rs';
const TS = 'web/src/lib/decode.ts';
const NL = String.fromCharCode(10);

// ---- 1) Rust：#[serde(rename = "x")] + Variant { field: T, ... } ----
function parseRust(text) {
  const lines = text.split(NL);
  /** @type {Map<string, Set<string>>} */
  const frames = new Map();
  for (let i = 0; i < lines.length; i++) {
    const m = /#\[serde\(rename = "([^"]+)"\)\]/.exec(lines[i]);
    if (m === null) continue;
    const name = m[1];
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    const head = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*([,{])/.exec(lines[j] ?? '');
    if (head === null) continue;
    const fields = new Set();
    if (head[2] === '{') {
      // 单行变体（Pong { t: f64, server_t: f64 },）与多行变体都要认：
      // 只按多行解析会把 Pong 的字段算到下一个变体头上（第一版就是这个 bug）。
      const rest = lines[j].slice(lines[j].indexOf('{') + 1);
      const close = rest.indexOf('}');
      if (close >= 0) {
        for (const part of rest.slice(0, close).split(',')) {
          const f = /^\s*([a-z_][a-z0-9_]*)\s*:/.exec(part);
          if (f !== null) fields.add(f[1]);
        }
      } else {
        for (let k = j + 1; k < lines.length; k++) {
          const t = lines[k].trim();
          if (t === '},' || t === '}') break;
          if (t.startsWith('//') || t.startsWith('#[')) continue;
          const f = /^([a-z_][a-z0-9_]*)\s*:/.exec(t);
          if (f !== null) fields.add(f[1]);
        }
      }
    }
    frames.set(name, fields);
  }
  return frames;
}

// ---- 2) TS：export interface XxxFrame { type: 'x'; field?: T; ... } ----
function parseTs(text) {
  const lines = text.split(NL);
  /** @type {Map<string, {iface: string, fields: Map<string, boolean>}>} */
  const byType = new Map();
  for (let i = 0; i < lines.length; i++) {
    const open = /^export interface (\w+) \{/.exec(lines[i]);
    if (open === null) continue;
    /** @type {Map<string, boolean>} */
    const fields = new Map();
    let typeName = null;
    for (let k = i + 1; k < lines.length; k++) {
      const t = lines[k].trim();
      if (t === '}') break;
      if (t.startsWith('/**') || t.startsWith('*') || t.startsWith('//')) continue;
      const tm = /^type:\s*'([^']+)'/.exec(t);
      if (tm !== null) typeName = tm[1];
      const f = /^([a-zA-Z_][a-zA-Z0-9_]*)(\?)?:/.exec(t);
      if (f !== null) fields.set(f[1], f[2] === '?');
    }
    if (typeName !== null) byType.set(typeName, { iface: open[1], fields });
  }
  return byType;
}

const rust = parseRust(readFileSync(RUST, 'utf8'));
const ts = parseTs(readFileSync(TS, 'utf8'));

let bad = 0;
console.log('已类型化的帧：' + rust.size + ' 种（来自 ' + RUST + '）');
console.log('');

for (const [name, rustFields] of rust) {
  const front = ts.get(name);
  if (front === undefined) {
    console.log('  x ' + name + '：前端 decode.ts 没有对应 interface');
    bad++;
    continue;
  }
  const missing = [...rustFields].filter((f) => !front.fields.has(f));
  const extra = [...front.fields]
    .filter(([f, optional]) => f !== 'type' && optional !== true && !rustFields.has(f))
    .map(([f]) => f);
  if (missing.length === 0 && extra.length === 0) {
    console.log('  ok ' + name + '（' + front.iface + '，' + rustFields.size + ' 字段）');
    continue;
  }
  bad++;
  console.log('  x ' + name + '（' + front.iface + '）');
  if (missing.length > 0) console.log('      后端发、前端没声明：' + missing.join(', '));
  if (extra.length > 0) console.log('      前端必填、后端不发：' + extra.join(', '));
}

console.log('');
if (bad === 0) {
  console.log('OK: 已类型化的帧，两端字段一致');
  process.exit(0);
}
console.log('失败：' + bad + ' 种帧的字段对不上');
process.exit(1);
