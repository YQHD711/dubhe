/**
 * 文案选择（纯函数版）。
 *
 * 抽出来的理由：语言状态要用 Svelte runes（`$state`），而 runes 只在 `.svelte.ts`
 * 与组件里能编译，`node --test` 直接跑不了。把"给语言、取文案"这段纯逻辑放这里，
 * 就能被单测覆盖；`lang.svelte.ts` 只负责持有状态并调用它。
 */

export type Lang = 'zh' | 'en';

/** 参数说明（human_name）：英文模式取原文，取不到退回当前值 */
export function pickName(
  m: { human_name?: string; human_name_en?: string } | null | undefined,
  lang: Lang,
  fallback = ''
): string {
  if (m === null || m === undefined) return fallback;
  if (lang === 'en') return m.human_name_en ?? m.human_name ?? fallback;
  return m.human_name ?? fallback;
}

/** 枚举 / 位掩码文字 */
export function pickEnum(v: { text: string; text_en?: string }, lang: Lang): string {
  return lang === 'en' ? (v.text_en ?? v.text) : v.text;
}

/** 枚举的「中文（原文）」形式；英文模式不重复显示原文 */
export function pickEnumPair(v: { text: string; text_en?: string }, lang: Lang): string {
  if (lang === 'en') return v.text_en ?? v.text;
  const en = v.text_en;
  return en === undefined ? v.text : v.text + '（' + en + '）';
}

/**
 * 参数「完整说明」（documentation）。
 *
 * 与 pickName 的区别：说明可能很长且带换行，取不到中文时**回退原文**而不是空串 ——
 * 现场排查时英文说明仍然有用，空白没用。
 */
export function pickDoc(
  m: { documentation?: string; documentation_en?: string } | null | undefined,
  lang: Lang,
  fallback = ''
): string {
  if (m === null || m === undefined) return fallback;
  if (lang === 'en') return m.documentation_en ?? m.documentation ?? fallback;
  return m.documentation ?? m.documentation_en ?? fallback;
}
