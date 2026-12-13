/**
 * 把翻译数据编译成前端可 import 的 TS 模块。
 *
 * ## 三个数据源，优先级从高到低
 *
 * 1. **data/i18n/zh/fixes.json** —— 审校确认过的修正（人工，权威）
 * 2. **web/src/lib/i18n/{enums,glossary}.ts 里手写的词典** —— 人工撰写
 * 3. **data/i18n/zh/params.zh.json** —— 批量初稿（机器翻译 + 抽检）
 *
 * 前端按 FIXES → 手写 → 批量 的顺序查（见 enums.ts / glossary.ts）。
 * 这样「人工校准」永远压得住「机器初稿」，而审校修正又能压住手写里写错的那几条。
 *
 * ## 为什么 JSON 是事实来源、TS 是产物
 *
 *   * JSON 便于分享与复用（一份纯数据，别的 MAVLink 地面站项目可直接拿走）；
 *   * 后端将来读同一个文件（见 docs/I18N.md 第 7 节），不需要第二份数据；
 *   * 生成物进 git，翻译的 diff 可审。
 *
 * 跑法：node scripts/build-i18n.mjs
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const SRC = 'data/i18n/zh/params.zh.json';
const FIX = 'data/i18n/zh/fixes.json';
// 参数「完整说明」单独一个文件：它比 enums+names 加起来还大（约 250 KB），
// 混在 params.zh.json 里会让那个文件的 diff 再也看不清。
const DOCS = 'data/i18n/zh/docs.zh.json';
const OUT = 'web/src/lib/i18n/zh.generated.ts';

const read = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {});

const main = read(SRC);
const fix = read(FIX);
const docsSrc = read(DOCS);

const enums = main.enums ?? {};
const names = main.names ?? {};
const fixEnums = fix.enums ?? {};
const fixNames = fix.names ?? {};
const docs = docsSrc.docs ?? {};
const fixDocs = fix.docs ?? {};

const banner =
  '// 由 scripts/build-i18n.mjs 生成，**不要手改**。\n' +
  '// 改翻译：编辑 data/i18n/zh/params.zh.json（批量初稿）或 fixes.json（审校修正），\n' +
  '// 然后 node scripts/build-i18n.mjs && node scripts/check-i18n.mjs\n' +
  '// 条目：批次 enums ' +
  Object.keys(enums).length +
  ' / names ' +
  Object.keys(names).length +
  '；审校修正 enums ' +
  Object.keys(fixEnums).length +
  ' / names ' +
  Object.keys(fixNames).length +
  '；说明 docs ' +
  Object.keys(docs).length +
  ' / 修正 ' +
  Object.keys(fixDocs).length +
  '\n';

function emit(obj) {
  return Object.entries(obj)
    .map(([k, v]) => '  ' + JSON.stringify(k) + ': ' + JSON.stringify(v) + ',')
    .join('\n');
}

const ts =
  banner +
  '\n/** 审校确认的修正：优先级最高 */\n' +
  'export const ZH_FIX_ENUMS: Readonly<Record<string, string>> = {\n' +
  emit(fixEnums) +
  '\n};\n\nexport const ZH_FIX_NAMES: Readonly<Record<string, string>> = {\n' +
  emit(fixNames) +
  '\n};\n\n/** 批量初稿（机器翻译 + 抽检） */\n' +
  'export const ZH_ENUMS: Readonly<Record<string, string>> = {\n' +
  emit(enums) +
  '\n};\n\nexport const ZH_NAMES: Readonly<Record<string, string>> = {\n' +
  emit(names) +
  '\n};\n\n/** 审校确认的说明修正：优先级最高 */\n' +
  'export const ZH_FIX_DOCS: Readonly<Record<string, string>> = {\n' +
  emit(fixDocs) +
  '\n};\n\n/** 参数完整说明（整句译文） */\n' +
  'export const ZH_DOCS: Readonly<Record<string, string>> = {\n' +
  emit(docs) +
  '\n};\n';

writeFileSync(OUT, ts);
console.log(
  '已生成 ' +
    OUT +
    '：批量 enums ' +
    Object.keys(enums).length +
    ' / names ' +
    Object.keys(names).length +
    '，审校修正 enums ' +
    Object.keys(fixEnums).length +
    ' / names ' +
    Object.keys(fixNames).length +
    '；说明 docs ' +
    Object.keys(docs).length +
    ' / 修正 ' +
    Object.keys(fixDocs).length
);
