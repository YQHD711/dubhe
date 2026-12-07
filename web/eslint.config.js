import js from '@eslint/js';
import ts from 'typescript-eslint';
import svelte from 'eslint-plugin-svelte';
import globals from 'globals';

export default [
  { ignores: ['dist/**', 'node_modules/**'] },
  js.configs.recommended,
  ...ts.configs.recommended,
  ...svelte.configs.recommended,
  { languageOptions: { globals: { ...globals.browser, ...globals.node } } },
  { files: ['**/*.svelte'], languageOptions: { parserOptions: { parser: ts.parser } } },
  //
  // Svelte 5 的 runes 模块（`*.svelte.ts`）里会出现 `$state(...)` 这种**宏**，
  // 它们不是合法表达式——ts.parser 会报 `Unexpected token :`。
  // 这些文件由 svelte-check 校验（它认识 runes），eslint 就别重复解析了。
  { ignores: ['**/*.svelte.ts', '**/*.svelte.js'] }
];
