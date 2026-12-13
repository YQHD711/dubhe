/**
 * 生成「参数完整说明」的待译分片（给子代理用）。
 *
 * 每条分片都**携带上下文**：参数名、human_name、单位、固件家族 —— 说明里的
 * trim / loiter / Altitude 这类词必须按参数语境译（RC 的 trim 是「中位」，
 * 安装角的 trim 是「配平」），脱离上下文只能译错。
 *
 * 用法：node scripts/extract-docs-todo.mjs [每片条数，默认 40]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const SIZE = Number(process.argv[2] ?? 40);
const OUT_DIR = 'data/i18n/work';
const DOCS = 'data/i18n/zh/docs.zh.json';
const FIX = 'data/i18n/zh/fixes.json';
const read = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {});
const done = { ...(read(DOCS).docs ?? {}), ...(read(FIX).docs ?? {}) };

const unesc = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
   .replace(/&apos;/g, "'").replace(/&amp;/g, '&');

const apm = readFileSync('data/apm.pdef.xml', 'utf8');
const px4 = readFileSync('data/px4-parameters.xml', 'utf8');

/** 唯一说明 -> { fw, params[], humans[], units[] } —— 同一句可能被多个参数共用 */
const docs = new Map();
function addDoc(doc, fw, param, human, unit) {
  const key = doc.trim();
  if (key === '') return;
  if (!docs.has(key)) docs.set(key, { fw, params: [], humans: [], units: [] });
  const e = docs.get(key);
  if (param && !e.params.includes(param)) e.params.push(param);
  if (human && !e.humans.includes(human)) e.humans.push(human);
  if (unit && !e.units.includes(unit)) e.units.push(unit);
}

for (const m of apm.matchAll(/<param\b([^>]*)>/g)) {
  const a = m[1];
  const name = /\bname="([^"]*)"/.exec(a)?.[1] ?? '';
  const human = unesc(/\bhumanName="([^"]*)"/.exec(a)?.[1] ?? '');
  const doc = /\bdocumentation="([^"]*)"/.exec(a)?.[1];
  if (doc !== undefined) addDoc(unesc(doc), 'ap', name, human, '');
}
for (const m of px4.matchAll(/<parameter\b([^>]*)>([\s\S]*?)<\/parameter>/g)) {
  const name = /\bname="([^"]*)"/.exec(m[1])?.[1] ?? '';
  const human = unesc(/<short_desc>([\s\S]*?)<\/short_desc>/.exec(m[2])?.[1] ?? '').trim();
  const long = /<long_desc>([\s\S]*?)<\/long_desc>/.exec(m[2])?.[1];
  const unit = unesc(/<unit>([\s\S]*?)<\/unit>/.exec(m[2])?.[1] ?? '').trim();
  if (long !== undefined) addDoc(unesc(long).replace(/\r/g, ''), 'px4', name, human, unit);
}

/** 不译：纯符号/数字、含 HTML 标签、超短无实义 */
const HTML = /<\/?[a-z][^>]*>/i;
function skip(en) {
  const s = en.trim();
  if (s.length < 8) return true;
  if (HTML.test(s)) return true;
  if (!/[A-Za-z]{2,}/.test(s)) return true;
  return false;
}

const todo = [];
let skippedDone = 0;
let skippedSkip = 0;
for (const [en, ctx] of docs) {
  if (done[en] !== undefined) { skippedDone++; continue; }
  if (skip(en)) { skippedSkip++; continue; }
  todo.push({ en, ...ctx });
}
// 长的先发：先难后易，子代理不会把短句翻完才发现长句堆在最后
todo.sort((a, b) => b.en.length - a.en.length);

mkdirSync(OUT_DIR, { recursive: true });
const shards = [];
for (let i = 0; i < todo.length; i += SIZE) shards.push(todo.slice(i, i + SIZE));
shards.forEach((items, i) => {
  const name = 'docs-assign-' + String(i + 1).padStart(2, '0') + '.json';
  writeFileSync(
    OUT_DIR + '/' + name,
    JSON.stringify(
      {
        shard: i + 1,
        of: shards.length,
        items: items.map((x) => ({
          en: x.en,
          fw: x.fw,
          params: x.params.slice(0, 4),
          humans: x.humans.slice(0, 3),
          units: x.units,
        })),
      },
      null,
      1
    )
  );
});
console.log('唯一说明 ' + docs.size + ' 条；已译 ' + skippedDone + '；不译 ' + skippedSkip + '；待译 ' + todo.length);
console.log('分片 ' + shards.length + ' 个（每片 ' + SIZE + ' 条）-> ' + OUT_DIR + '/docs-assign-*.json');
const lens = todo.map((x) => x.en.length);
console.log('待译字符量 ' + lens.reduce((a, b) => a + b, 0) + '，最长 ' + (lens[0] ?? 0));