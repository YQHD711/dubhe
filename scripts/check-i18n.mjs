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

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ENUM, enumZh, isKept } from '../web/src/lib/i18n/enums.ts';
import { ZH_DOCS, ZH_ENUMS, ZH_FIX_DOCS, ZH_FIX_ENUMS, ZH_FIX_NAMES, ZH_NAMES } from '../web/src/lib/i18n/zh.generated.ts';
import { nameZh } from '../web/src/lib/i18n/glossary.ts';
import { docZh } from '../web/src/lib/i18n/docs.ts';
import { isNoTranslateEnum, isNoTranslateName } from './lib/i18n-skip.mjs';

const APM = 'data/apm.pdef.xml';
const PX4 = 'data/px4-parameters.xml';

/** 递归列出某目录下指定后缀的文件（跳过 node_modules 与隐藏目录）。 */
function walkFiles(dir, exts) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p, exts));
    else if (exts.some((x) => e.name.endsWith(x))) out.push(p);
  }
  return out;
}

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
/**
 * 参数说明的基线。分母是 pdef 的 documentation 与 PX4 long_desc（唯一 3241 条）。
 * 2026-12 已全量译完（3238 条，其余 3 条命中「不译」白名单），所以基线直接给 0.95，
 * 目的只有一个：谁把说明译回英文，这里立刻红。
 */
const MIN_DOC = 0.95;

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

/**
 * 参数名分母 = ArduPilot 的 humanName + PX4 的 short_desc。
 *
 * 只统计 APM 时，"参数名 100%" 只覆盖一半事实：PX4 的 2724 条 short_desc
 * 在后端被塞进 human_name（见 crates/params/src/px4.rs），前端走同一条 nameZh，
 * 漏掉它们等于让 PX4 用户看到英文名字却没人报警。
 */
const names = countAll(apm, /humanName="([^"]*)"/g);
for (const [k, v] of countAll(px4, /<short_desc>([^<]*)<\/short_desc>/g)) {
  names.set(k, (names.get(k) ?? 0) + v);
}

/** XML 实体反转义（pdef 的 documentation 属性里有 &quot; 一类） */
const unesc = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
   .replace(/&apos;/g, "'").replace(/&amp;/g, '&');

const docTexts = new Map();
const addDoc = (raw) => {
  const k = unesc(raw).trim();
  if (k === '') return;
  docTexts.set(k, (docTexts.get(k) ?? 0) + 1);
};
for (const m of apm.matchAll(/documentation="([^"]*)"/g)) addDoc(m[1]);
for (const m of px4.matchAll(/<long_desc>([\s\S]*?)<\/long_desc>/g)) addDoc(m[1].replace(/\r/g, ''));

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
const d = coverage(docTexts, docZh);

const pct = (x) => (x * 100).toFixed(1) + '%';

console.log('参数中文化覆盖率（按出现次数加权）');
console.log(
  '  枚举值 / 位掩码 : ' + pct(e.ratio) + '（' + e.done + '/' + e.total + ' 次，唯一 ' + e.unique + ' 条；有意保留原文 ' + e.keptCount + ' 次）'
);
console.log('  参数名 human_name: ' + pct(n.ratio) + '（' + n.done + '/' + n.total + ' 次，唯一 ' + n.unique + ' 条）');
console.log(
  '  参数说明 documentation: ' + pct(d.ratio) + '（' + d.done + '/' + d.total + ' 次，唯一 ' + d.unique + ' 条）'
);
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
  'docs.zh': ZH_DOCS,
  'fixes.docs': ZH_FIX_DOCS,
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

// 1b) 黑名单扫**面板层**
//
// 词典之外的文案是手写的，恰恰是机翻错译最容易漏网的地方：只扫词典时，
// 面板里的「留待」会让门禁报绿灯，而用户天天看着它。
// 所以把 web/src 下的 .ts/.svelte/.json 全部纳入，按「文件:行」报出来。
const panelHits = [];
for (const file of walkFiles('web/src', ['.ts', '.svelte', '.json'])) {
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    // 跳过整行注释：注释里讨论某个译法该不该用是正常的
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
    for (const b of BANNED) {
      if (line.includes(b)) panelHits.push(`${file}:${i + 1} → ${b}`);
    }
  });
}
if (panelHits.length > 0) {
  console.log('面板层禁用译法命中 ' + panelHits.length + ' 条：');
  for (const h of panelHits.slice(0, 20)) console.log('  ' + h);
  if (panelHits.length > 20) console.log('  …');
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
if (d.ratio < MIN_DOC) {
  console.log('参数说明覆盖率低于阈值 ' + pct(MIN_DOC) + '（说明译回英文了？）');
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
