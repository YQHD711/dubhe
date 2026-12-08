/**
 * 提取「还没译」的参数定义，切成分片交给翻译流水线。
 *
 * 输出（都可入库，作为翻译工程的中间产物）：
 *   data/i18n/work/enums-all.json     全部枚举文字 + 出现频次（按频次降序）
 *   data/i18n/work/names-all.json     全部 human_name + 出现频次
 *   data/i18n/work/enums-part-NN.json 待译分片（每片 CAP 条）
 *   data/i18n/work/names-part-NN.json
 *
 * 「已译」的判据与界面上一致：走 enums.ts / glossary.ts 的 enumZh / nameZh，
 * 或命中「有意保留原文」（缩写、硬件专名）。这样不会让人重复翻译已有的词条。
 *
 * 跑法：node scripts/extract-i18n-todo.mjs [每片条数]
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { enumZh, isKept } from '../web/src/lib/i18n/enums.ts';
import { nameZh } from '../web/src/lib/i18n/glossary.ts';

const CAP = Number(process.argv[2] ?? 200);
const OUT = 'data/i18n/work';

function countAll(text, re) {
  const m = new Map();
  for (const hit of text.matchAll(re)) {
    const k = hit[1].trim();
    if (k === '') continue;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

const apm = readFileSync('data/apm.pdef.xml', 'utf8');
const px4 = readFileSync('data/px4-parameters.xml', 'utf8');

const enumTexts = new Map();
for (const [k, v] of countAll(apm, /<value code="[^"]*">([^<]*)<\/value>/g)) {
  enumTexts.set(k, (enumTexts.get(k) ?? 0) + v);
}
for (const [k, v] of countAll(px4, /<value code="[^"]*">([^<]*)<\/value>/g)) {
  enumTexts.set(k, (enumTexts.get(k) ?? 0) + v);
}
// 参数说明的两个人源：
//   * ArduPilot pdef 的 humanName 属性
//   * PX4 parameters.xml 的 <short_desc>（那才是 PX4 的「人类名」位置，
//     与 pdef 的 humanName 对应，见 crates/params/src/px4.rs 的解析）
// 以前只取前者，导致 PX4 参数的说明列整列是英文。
const names = countAll(apm, /humanName="([^"]*)"/g);
for (const [k, v] of countAll(px4, /<short_desc>([^<]*)<\/short_desc>/g)) {
  names.set(k, (names.get(k) ?? 0) + v);
}

const toList = (map) =>
  [...map.entries()]
    .map(([en, count]) => ({ en, count }))
    .sort((a, b) => b.count - a.count || a.en.localeCompare(b.en));

const enumsAll = toList(enumTexts);
const namesAll = toList(names);

// 「不该译」的规则与 check-i18n.mjs 共用一份，避免两边判定不一致
import { isNoTranslateEnum, isNoTranslateName } from './lib/i18n-skip.mjs';

const enumPending = enumsAll.filter(
  (x) => enumZh(x.en) === x.en && !isKept(x.en) && !isNoTranslateEnum(x.en)
);
const namePending = namesAll.filter((x) => nameZh(x.en) === x.en && !isNoTranslateName(x.en));

mkdirSync(OUT, { recursive: true });
writeFileSync('data/i18n/work/enums-all.json', JSON.stringify(enumsAll, null, 1));
writeFileSync('data/i18n/work/names-all.json', JSON.stringify(namesAll, null, 1));

function shard(list, prefix) {
  const files = [];
  for (let i = 0; i < list.length; i += CAP) {
    const name = prefix + String(i / CAP).padStart(2, '0') + '.json';
    writeFileSync('data/i18n/work/' + name, JSON.stringify(list.slice(i, i + CAP), null, 1));
    files.push({ file: name, count: Math.min(CAP, list.length - i) });
  }
  return files;
}

const es = shard(enumPending, 'enums-part-');
const ns = shard(namePending, 'names-part-');

console.log('枚举：全部 ' + enumsAll.length + ' 条唯一 / 待译 ' + enumPending.length + ' 条 → ' + es.length + ' 片');
console.log('参数名：全部 ' + namesAll.length + ' 条唯一 / 待译 ' + namePending.length + ' 条 → ' + ns.length + ' 片');
console.log('');
console.log('分片清单：');
for (const f of es) console.log('  enums  ' + f.file + '  ' + f.count + ' 条');
for (const f of ns) console.log('  names  ' + f.file + '  ' + f.count + ' 条');
console.log('');
console.log('待译 Top 15（枚举）：');
enumPending.slice(0, 15).forEach((x) => console.log('  ' + String(x.count).padStart(4) + '  ' + x.en));
console.log('待译 Top 15（参数名）：');
namePending.slice(0, 15).forEach((x) => console.log('  ' + String(x.count).padStart(4) + '  ' + x.en));
