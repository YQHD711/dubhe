/** 生成「较短说明」的第二批分片（已译条目自动跳过）。
 *  用法：node scripts/extract-docs-todo2.mjs [每片条数=100]
 *  输出：data/i18n/work/docs-assign-bNN.json
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const SIZE = Number(process.argv[2] ?? 100);
const OUT = 'data/i18n/work';
const done = { ...(read('data/i18n/zh/docs.zh.json').docs ?? {}), ...(read('data/i18n/zh/fixes.json').docs ?? {}) };
function read(f) { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; }
const unesc = (s) => s.replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,'&');
const apm = readFileSync('data/apm.pdef.xml', 'utf8');
const px4 = readFileSync('data/px4-parameters.xml', 'utf8');
const docs = new Map();
const add = (doc, fw, param, human, unit) => {
  const k = doc.trim(); if (k === '') return;
  if (!docs.has(k)) docs.set(k, { fw, params: [], humans: [], units: [] });
  const e = docs.get(k);
  if (param && !e.params.includes(param)) e.params.push(param);
  if (human && !e.humans.includes(human)) e.humans.push(human);
  if (unit && !e.units.includes(unit)) e.units.push(unit);
};
for (const m of apm.matchAll(/<param\b([^>]*)>/g)) {
  const a = m[1];
  const n = /\bname="([^"]*)"/.exec(a)?.[1] ?? '';
  const h = unesc(/\bhumanName="([^"]*)"/.exec(a)?.[1] ?? '');
  const d = /\bdocumentation="([^"]*)"/.exec(a)?.[1];
  if (d !== undefined) add(unesc(d), 'ap', n, h, '');
}
for (const m of px4.matchAll(/<parameter\b([^>]*)>([\s\S]*?)<\/parameter>/g)) {
  const n = /\bname="([^"]*)"/.exec(m[1])?.[1] ?? '';
  const h = unesc(/<short_desc>([\s\S]*?)<\/short_desc>/.exec(m[2])?.[1] ?? '').trim();
  const l = /<long_desc>([\s\S]*?)<\/long_desc>/.exec(m[2])?.[1];
  const u = unesc(/<unit>([\s\S]*?)<\/unit>/.exec(m[2])?.[1] ?? '').trim();
  if (l !== undefined) add(unesc(l).replace(/\r/g, ''), 'px4', n, h, u);
}
const HTML = /<\/?[a-z][^>]*>/i;
const skip = (s) => s.trim().length < 8 || HTML.test(s.trim()) || !/[A-Za-z]{2,}/.test(s);
const todo = [];
for (const [en, ctx] of docs) { if (done[en] !== undefined || skip(en)) continue; todo.push({ en, ...ctx }); }
todo.sort((a, b) => b.en.length - a.en.length);
mkdirSync(OUT, { recursive: true });
const shards = [];
for (let i = 0; i < todo.length; i += SIZE) shards.push(todo.slice(i, i + SIZE));
shards.forEach((items, i) => {
  const name = 'docs-assign-b' + String(i + 1).padStart(2, '0') + '.json';
  writeFileSync(OUT + '/' + name, JSON.stringify({ shard: i + 1, of: shards.length, items: items.map(x => ({ en: x.en, fw: x.fw, params: x.params.slice(0, 4), humans: x.humans.slice(0, 3), units: x.units })) }, null, 1));
});
console.log('剩余待译 ' + todo.length + ' 条，分成 ' + shards.length + ' 片（每片 ' + SIZE + '）');
console.log('剩余字符量 ' + todo.reduce((n, x) => n + x.en.length, 0));