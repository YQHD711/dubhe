/**
 * 面板类型引用的完整性检查。
 *
 * ## 为什么需要它
 *
 * `PANEL_ALIASES` 与 `panelMigration.ts` 的 `REPLACEMENTS` 都是**手写的字符串表**，
 * 而面板本身会不断被合并、删除。表里留下的死引用不会编译报错，只会在用户打开
 * 旧存档时变成一块**空白面板**（`getPanel` 返回 undefined）。
 *
 * 实测踩过：`def-motor-test → motortest → actuators` 是一条**链**，而 `getPanel`
 * 当时只解一跳，于是 `def-motor-test` 落到一个已经不存在的 `motortest` 上。
 * 这类错误在开发期完全看不出来 —— 只有拿旧存档打开才知道。
 *
 * 挡三类必错项：
 *
 *   1. 别名链的终点不是已注册的面板类型（死引用）；
 *   2. 别名链成环（`a → b → a`），`resolveAlias` 靠环保护才不会死循环，
 *      但环本身就是笔误，必须在门禁里报出来；
 *   3. `REPLACEMENTS` 的候选里**一个**已注册类型都没有（迁移会退化成
 *      `PANELS[0]`，把用户的面板悄悄换成别的）。
 *
 * 跑法：`node scripts/check-panel-aliases.mjs`
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const registrySrc = readFileSync(join(root, 'web/src/studio/registry.ts'), 'utf8');
const migrationSrc = readFileSync(join(root, 'web/src/studio/panelMigration.ts'), 'utf8');

/** 完整面板目录（`ALL_PANELS`，未按发行版过滤）里的所有 `type: 'xxx'`；别名与迁移候选按全量目录校验，避免只为默认发行版通过。 */
function registeredTypes(src) {
  const i = src.indexOf('export const ALL_PANELS') >= 0 ? src.indexOf('export const ALL_PANELS') : src.indexOf('export const PANELS');
  if (i < 0) throw new Error('registry.ts 里找不到 export const ALL_PANELS / PANELS');
  const body = src.slice(i);
  return new Set([...body.matchAll(/^\s{4}type: '([^']+)'/gm)].map((m) => m[1]));
}

/** `PANEL_ALIASES` 表里的 `key: value` 对。 */
function aliasEntries(src) {
  const i = src.indexOf('export const PANEL_ALIASES');
  if (i < 0) throw new Error('registry.ts 里找不到 export const PANEL_ALIASES');
  const open = src.indexOf('{', i);
  const close = src.indexOf('\n};', open);
  const body = src.slice(open, close);
  // 只认行首的 `key: value`（跳过注释行）。键可能带引号也可能不带
  // （`motortest: 'actuators'` 就是不带引号的那种）。
  const out = [];
  for (const line of body.split('\n')) {
    const m = /^\s{2}(?:'([^']+)'|([A-Za-z_$][\w$]*)):\s*'([^']+)'\s*,?\s*$/.exec(line);
    if (m) out.push([m[1] ?? m[2], m[3]]);
  }
  return out;
}

/** `REPLACEMENTS` 表里的 `key: [候选…]`。 */
function replacementEntries(src) {
  const i = src.indexOf('const REPLACEMENTS');
  if (i < 0) throw new Error('panelMigration.ts 里找不到 const REPLACEMENTS');
  const open = src.indexOf('{', i);
  const close = src.indexOf('\n};', open);
  const body = src.slice(open, close);
  const out = [];
  const re = /^\s{2}(?:'([^']+)'|([A-Za-z_$][\w$]*)):\s*\[([^\]]*)\]/gm;
  for (const m of body.matchAll(re)) {
    const cands = [...m[3].matchAll(/'([^']+)'/g)].map((x) => x[1]);
    out.push([m[1] ?? m[2], cands]);
  }
  return out;
}

const types = registeredTypes(registrySrc);
const aliases = aliasEntries(registrySrc);
const replacements = replacementEntries(migrationSrc);

const fail = [];
if (types.size === 0) fail.push('PANELS 解析出 0 个类型 —— 正则与源码结构对不上了，先修脚本');
if (aliases.length === 0) fail.push('PANEL_ALIASES 解析出 0 条 —— 正则与源码结构对不上了，先修脚本');

/** 沿链走到底；返回 { end, cyclic }。 */
function walk(start, table) {
  const seen = new Set([start]);
  let cur = start;
  for (;;) {
    const next = table.get(cur);
    if (next === undefined) return { end: cur, cyclic: false };
    if (seen.has(next)) return { end: cur, cyclic: true };
    seen.add(next);
    cur = next;
  }
}

const aliasTable = new Map(aliases);
for (const [from] of aliases) {
  if (types.has(from)) {
    fail.push(`别名键 '${from}' 同时是一个已注册的面板类型 —— 旧存档会走不到别名上`);
  }
  const { end, cyclic } = walk(from, aliasTable);
  if (cyclic) {
    fail.push(`别名链 '${from}' 成环，resolveAlias 只能靠保护退出 —— 修表`);
  } else if (!types.has(end)) {
    fail.push(`别名 '${from}' 的链终点 '${end}' 不是已注册的面板类型（旧存档会显示空白面板）`);
  }
}

for (const [from, cands] of replacements) {
  if (cands.length === 0) continue; // 空数组 = 有意摘掉这个面板
  const usable = cands.filter((c) => types.has(c));
  if (usable.length === 0) {
    fail.push(
      `REPLACEMENTS['${from}'] 的候选 [${cands.join(', ')}] 里没有一个已注册类型 —— ` +
        `迁移会悄悄退化成 PANELS[0]`
    );
  }
}

if (fail.length > 0) {
  console.error(`面板类型引用检查失败（${fail.length} 条）：`);
  for (const f of fail) console.error(`  [fail] ${f}`);
  process.exit(1);
}

console.log(
  `[ok] 面板类型引用完整：${types.size} 个已注册类型，` +
    `${aliases.length} 条别名全部落到真实面板，${replacements.length} 条迁移规则候选有效`
);
