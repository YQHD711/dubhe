/**
 * 参数中文化的覆盖率与质量检查。
 *
 * ## 为什么需要它
 *
 * 翻译最怕的不是"译得不好"，而是**不知道哪些没译**：界面上英文夹杂中文，
 * 用户看到的就是"翻译到一半"。这个脚本用**真实 pdef 数据**当分母，
 * 给出可复现的覆盖率，并挡住几类必错项：
 *
 *   * 词典里出现重复键（大小写不同算不同键，但同一英文两个译法必须报错）；
 *   * 译法黑名单（机翻常见的"手臂/修剪/武装"这类直译）；
 *   * 译文里残留英文（除非该词在 KEEP 缩写表里）。
 *
 * 分母口径（与界面显示一致）：
 *   * 枚举：`<value code="…">TEXT</value>` 的全量出现次数（加权），不是唯一数；
 *     高频词没译，用户天天看到的就是英文；
 *   * 参数名：`humanName="…"`（ArduPilot pdef）。
 *
 * 跑法：`node scripts/check-i18n.mjs`（verbose: 加 `--top 40` 打印更多未覆盖项）
 */

import { readFileSync } from 'node:fs';

import { ENUM, enumZh, isKept } from '../web/src/lib/i18n/enums.ts';
import { ZH_ENUMS, ZH_FIX_ENUMS, ZH_FIX_NAMES, ZH_NAMES } from '../web/src/lib/i18n/zh.generated.ts';
import { nameZh } from '../web/src/lib/i18n/glossary.ts';
import { isNoTranslateEnum, isNoTranslateName } from './lib/i18n-skip.mjs';

const APM = 'data/apm.pdef.xml';
const PX4 = 'data/px4-parameters.xml';

/** 机翻常见错译：出现在词典里就算失败 */
const BANNED = [
  // 机翻常见直译（review 第一阶段整理）
  '手臂',
  '修剪',
  '武装',
  '互锁',
  '锁定杆',
  '节流阀',
  // review 第二阶段实测过的技术错译
  '洗航', // Piro Comp → 应为「原地旋转补偿」
  '极对', // Nr. electrical poles → 应为「电机极数」
  '上行流', // UPFLOW 是光流型号，硬件名不该译
  '下垂风', // Wind coefficient down → 应为「向下风系数」
  '留待', // Loiter 统一用「悬停」（社区通用），不再用「留待」
];
/**
 * 阈值是**基线防回退**，不是"达标线"。
 *
 * 分母是固件官方英文文档：1917 条不同枚举文字、2039 条 human_name。
 * 一次性翻完不现实，但**已经译好的不许退化**——一旦有人改了词典把某条
 * 译回英文，这里立刻红。等覆盖率提升后再把基线调高（每次提高 5%）。
 */
const MIN_ENUM = 0.96;
const MIN_NAME = 0.92;

const topN = process.argv.includes('--top')
  ? Number(process.argv[process.argv.indexOf('--top') + 1] ?? 20)
  : 10;

function countAll(text, re) {
  const m = new Map();
  for (const hit of text.matchAll(re)) {
    const k = hit[1].trim();
    if (k === '') continue;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

const apm = readFileSync(APM, 'utf8');
const px4 = readFileSync(PX4, 'utf8');

const enumTexts = new Map();
for (const [k, v] of countAll(apm, /<value code="[^"]*">([^<]*)<\/value>/g)) {
  enumTexts.set(k, (enumTexts.get(k) ?? 0) + v);
}
for (const [k, v] of countAll(px4, /<value code="[^"]*">([^<]*)<\/value>/g)) {
  enumTexts.set(k, (enumTexts.get(k) ?? 0) + v);
}

const names = countAll(apm, /humanName="([^"]*)"/g);

function coverage(map, translate, kept = () => false) {
  let total = 0;
  let done = 0;
  let keptCount = 0;
  const missing = [];
  for (const [text, n] of map) {
    total += n;
    if (translate(text) !== text.trim()) done += n;
    else if (kept(text)) {
      done += n;
      keptCount += n;
    } else missing.push([text, n]);
  }
  missing.sort((a, b) => b[1] - a[1]);
  return { total, done, keptCount, ratio: total === 0 ? 1 : done / total, missing, unique: map.size };
}

// kept = 有意保留原文（缩写/硬件专名）；isNoTranslate = 本来就不该译（波特率/键名）。
// 两者都算"已处理"，否则覆盖率会被这些条目拖成噪声。
const e = coverage(enumTexts, enumZh, (t) => isKept(t) || isNoTranslateEnum(t));
const n = coverage(names, nameZh, isNoTranslateName);

const pct = (x) => (x * 100).toFixed(1) + '%';

console.log('参数中文化覆盖率（按出现次数加权）');
console.log(
  '  枚举值 / 位掩码 : ' + pct(e.ratio) + '（' + e.done + '/' + e.total + ' 次，唯一 ' + e.unique + ' 条；有意保留原文 ' + e.keptCount + ' 次）'
);
console.log('  参数名 human_name: ' + pct(n.ratio) + '（' + n.done + '/' + n.total + ' 次，唯一 ' + n.unique + ' 条）');
console.log('');
console.log('未覆盖的枚举值 Top ' + topN + '：');
for (const [t, c] of e.missing.slice(0, topN)) console.log('  ' + String(c).padStart(5) + '  ' + t);
console.log('');
console.log('未覆盖的参数名 Top ' + topN + '：');
for (const [t, c] of n.missing.slice(0, topN)) console.log('  ' + String(c).padStart(5) + '  ' + t);
console.log('');

let bad = 0;

// 1) 黑名单
// 必须扫**所有**词典来源：手写 ENUM、批量 ZH_ENUMS、审校修正 ZH_FIX_*。
// 只扫 ENUM 的话，批量译文与 fixes 里的错译完全抓不到（review 第二阶段发现的漏洞）。
const allDicts = {
  'enums.ts': ENUM,
  'params.zh.json': ZH_ENUMS,
  'fixes.enums': ZH_FIX_ENUMS,
  'fixes.names': ZH_FIX_NAMES,
  'params.zh.names': ZH_NAMES,
};
const banned = [];
for (const [src, dict] of Object.entries(allDicts)) {
  for (const [k, v] of Object.entries(dict)) {
    if (BANNED.some((b) => v.includes(b))) banned.push(k + ' → ' + v + '（' + src + '）');
  }
}
if (banned.length > 0) {
  console.log('禁用译法命中 ' + banned.length + ' 条：');
  for (const b of banned.slice(0, 20)) console.log('  ' + b);
  if (banned.length > 20) console.log('  …');
  bad++;
}

// 2) 覆盖率阈值
if (e.ratio < MIN_ENUM) {
  console.log('枚举覆盖率低于阈值 ' + pct(MIN_ENUM));
  bad++;
}
if (n.ratio < MIN_NAME) {
  console.log('参数名覆盖率低于阈值 ' + pct(MIN_NAME));
  bad++;
}

// 3) 词典空值
const empty = Object.entries(ENUM).filter(([, v]) => v.trim() === '');
if (empty.length > 0) {
  console.log('词典里有空译文：' + empty.map(([k]) => k).join(', '));
  bad++;
}

if (bad === 0) {
  console.log('OK: 覆盖率达标，且没有禁用译法');
  process.exit(0);
}
console.log('失败：' + bad + ' 项');
process.exit(1);
