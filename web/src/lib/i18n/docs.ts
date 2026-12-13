/**
 * 参数「完整说明」（pdef 的 documentation / PX4 的 long_desc）的中文化。
 *
 * ## 为什么和 nameZh 分开
 *
 * `human_name` 是短名（"Roll channel"），词级替换够用；说明是整句（中位 81–141 字符），
 * 词级替换拼出来是半英半中（实测长句残留 46–75 个英文词），比原文更难读。
 * 所以说明**必须整句译**，这里只做整句查表；词级只给 ≤ 60 字符的短句兜底。
 *
 * ## 查表顺序
 *
 *   1. `ZH_FIX_DOCS` —— 审校修正（人工，最高）
 *   2. `ZH_DOCS`     —— 批量整句译文
 *   3. 短句才试 `nameZh`（词级）
 *   4. 都没有 → 返回原文（调用方可用 `hasDocZh` 判断是否已译）
 *
 * ## 为什么不压缩空白
 *
 * PX4 的 63.6% 说明含 `\n`（多段），压缩空白会把段落合并。这里原样保留，
 * 面板的 `.doc { white-space: pre-wrap }` 负责显示换行。
 */

import { ZH_DOCS, ZH_FIX_DOCS } from './zh.generated.ts';
import { nameZh } from './glossary.ts';

/** 说明里不能被翻译改写的东西：URL、pdef 的 @PARAM 引用、${} 模板 */
const PROTECT = /(https?:\/\/[^\s)）]+|@[A-Z][A-Z0-9_]{2,}|\$\{[^}]+\})/g;

/** 词级兜底只对短句有意义；阈值与 glossary 的「短句」口径一致 */
const SHORT_DOC = 60;

/** 英文说明 → 中文说明（查不到就原样返回） */
export function docZh(en: string): string {
  const key = en.trim();
  if (key === '') return en;
  const fixed = ZH_FIX_DOCS[key];
  if (fixed !== undefined) return fixed;
  const whole = ZH_DOCS[key];
  if (whole !== undefined) return whole;
  if (key.length <= SHORT_DOC) {
    const zh = nameZh(key);
    if (zh !== key) return zh;
  }
  return en;
}

/** 这条说明是否已经有整句译文（词级兜底不算） */
export function hasDocZh(en: string): boolean {
  const key = en.trim();
  return ZH_FIX_DOCS[key] !== undefined || ZH_DOCS[key] !== undefined;
}

export function docCount(): number {
  return Object.keys(ZH_DOCS).length + Object.keys(ZH_FIX_DOCS).length;
}

/**
 * 送译前把受保护片段换成占位符，译后还原。
 *
 * 只给脚本用（`scripts/extract-docs-todo.mjs` 生成待译分片时调用），
 * 运行期不调用 —— 查表命中的译文已经带正确的 URL/参数名。
 */
export function maskProtected(s: string): { text: string; map: string[] } {
  const map: string[] = [];
  const text = s.replace(PROTECT, (m) => '\u0001' + (map.push(m) - 1) + '\u0001');
  return { text, map };
}
