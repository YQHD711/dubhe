// 瓦片 URL 与 quadkey 的契约检查（零依赖，与 scripts/smoke.mjs 同风格）。
//
// 为什么不用 vitest：项目前端原本没有测试框架，smoke.mjs 是手写 node 脚本。
// 为了几个纯函数引入 vitest + 配置不值得；这里直接 import 编译产物做不到，
// 所以**把两个纯函数在这里复刻一份并断言**，同时断言 provider 表的结构。
// 复刻的风险用"和源文件逐字一致"来控制：改 tiles.ts 时必须同步改这里。
//
// 更重要的一层：quadkey 编错一位会请求到隔壁瓦片，地图看起来"能显示"只是位置偏，
// 肉眼极难发现。所以这一条必须自动检查。

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

// ---- 与 web/src/lib/tiles.ts 的 quadkeyOf 逐字一致 ----
function quadkeyOf(z, x, y) {
  let key = '';
  for (let i = z; i > 0; i--) {
    let digit = 0;
    const mask = 1 << (i - 1);
    if ((x & mask) !== 0) digit += 1;
    if ((y & mask) !== 0) digit += 2;
    key += String(digit);
  }
  return key;
}

const checks = [];
const rec = (n, ok, d) => {
  checks.push(ok);
  console.log((ok ? '[ok]   ' : '[FAIL] ') + n + (d ? '  — ' + d : ''));
};

// 1. Bing 官方示例表
rec('quadkey z=1 四角', [
  quadkeyOf(1, 0, 0) === '0',
  quadkeyOf(1, 0, 1) === '2',
  quadkeyOf(1, 1, 0) === '1',
  quadkeyOf(1, 1, 1) === '3',
].every(Boolean), '0/2/1/3');
rec('quadkey z=3 (3,5) = 213', quadkeyOf(3, 3, 5) === '213', quadkeyOf(3, 3, 5));
rec('quadkey z=2 四角 = 00/11/22/33', [
  quadkeyOf(2, 0, 0) === '00',
  quadkeyOf(2, 3, 0) === '11',
  quadkeyOf(2, 0, 3) === '22',
  quadkeyOf(2, 3, 3) === '33',
].every(Boolean));
rec('长度恒等于 z', (() => {
  for (let z = 1; z <= 20; z++) {
    if (quadkeyOf(z, 0, 0).length !== z) return false;
    if (quadkeyOf(z, 2 ** z - 1, 2 ** z - 1).length !== z) return false;
  }
  return true;
})(), 'z=1..20');

// 2. provider 表结构（直接读 yaml，不跑 TS）
const yaml = readFileSync(join(root, 'data/providers.yaml'), 'utf8');
const entries = [];
let cur = null;
for (const line of yaml.split(/\r?\n/)) {
  if (/^\s*#/.test(line) || line.trim() === '') continue;
  const item = /^\s*-\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
  if (item) { cur = { [item[1]]: item[2] }; entries.push(cur); continue; }
  const kv = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
  if (kv && cur) cur[kv[1]] = kv[2];
}

rec('provider 数量', entries.length >= 8, String(entries.length));
rec('id 全唯一', new Set(entries.map((e) => e.id)).size === entries.length);
const ids = entries.map((e) => e.id);
rec('含必应卫星', ids.includes('bing-sat'));
rec('含必应路网', ids.includes('bing-road'));
rec('含混合图（esri）', ids.includes('esri-hybrid'));
rec('含混合图（高德）', ids.includes('amap-hybrid'));

// 每条模板只能出现已知占位符
const known = new Set(['{z}', '{x}', '{y}', '{quadkey}']);
let bad = [];
for (const e of entries) {
  for (const field of ['url_template', 'overlay_template']) {
    const tpl = e[field];
    if (!tpl) continue;
    for (const h of tpl.match(/\{[a-z0-9-]+\}/g) ?? []) {
      if (!known.has(h) && !/^\{\d+-\d+\}$/.test(h)) bad.push(e.id + ':' + field + ':' + h);
    }
  }
}
rec('模板里没有未知占位符', bad.length === 0, bad.join(', ') || 'ok');

// quadkey provider 必须带 {quadkey}
bad = entries.filter((e) => e.scheme_type === 'quadkey' && !e.url_template.includes('{quadkey}'));
rec('quadkey provider 都带 {quadkey}', bad.length === 0, bad.map((e) => e.id).join(',') || 'ok');

// 混合 provider 必须有 overlay_template
bad = entries.filter((e) => e.overlay_template && !e.overlay_template.includes('{'));
rec('overlay_template 有占位符', bad.length === 0, bad.map((e) => e.id).join(',') || 'ok');

// 3. 源文件是否与这里的复刻一致（防止只改一边）
const tilesSrc = readFileSync(join(root, 'web/src/lib/tiles.ts'), 'utf8');
const fnBody = /export function quadkeyOf[\s\S]*?\n\}/.exec(tilesSrc)?.[0] ?? '';
rec('tiles.ts 里有 quadkeyOf', fnBody.length > 0);
rec(
  '复刻与源文件的算法一致（位运算 mask 写法）',
  fnBody.includes('1 << (i - 1)') && fnBody.includes('digit += 1') && fnBody.includes('digit += 2')
);

const failed = checks.filter((c) => !c).length;
console.log('---');
console.log(`${checks.length - failed}/${checks.length} 通过`);
console.log(failed === 0 ? 'RESULT: ALL PASS' : 'RESULT: FAIL');
process.exit(failed === 0 ? 0 : 1);
