/**
 * lint の決まり (全体監査 2026-12-29 の 18。docs/05 §6)。lint/eslint.config.mjs がここを読む (各包みの npm run lint → lint/run.mjs → -c)
 *
 * ★ 最初は「今のコードで 0 件」になる決まりだけ。引っかかる所が多い決まりは切ってある (下の OFF の表。数は 2026-12-30 に数えた)。
 *   切った決まりを入れるときは、その決まりの所を直してから 1 つずつ。
 * ★ 型を使う lint (no-floating-promises など) はしない (重い・包みの typescript 7 には JS の口が無い)。
 *   構文を読むための typescript 6 はこの包み (lint/) にだけ置く (包みの typescript 7 と別)
 */
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';

const ignores = ['**/node_modules/**', '**/dist/**', '**/dev-dist/**', '**/coverage/**', '**/logs/**', '**/work/**', '**/test-results/**', '**/playwright-report/**'];

// 2026-12-30 に今のコードで数えた件数 (server / agent-server / client)。多いので最初は入れない
const OFF = {
  '@typescript-eslint/no-require-imports': 'off',  // 33 / 243 / 0 (jest の requireActual などで意図して使う)
  '@typescript-eslint/no-explicit-any': 'off',     // 9 / 15 / 0
  'no-useless-escape': 'off',                      // 17 / 4 / 0
  'no-empty': 'off',                               // 7 / 9 / 14 (「失敗しても何もしない」の catch {})
  'no-useless-assignment': 'off',                  // 6 / 9 / 2
  'preserve-caught-error': 'off',                  // 1 / 6 / 0
  'no-irregular-whitespace': 'off',                // 2 / 3 / 2 (文字列の中の全角の空白)
  'no-control-regex': 'off',                       // 1 / 2 / 1 (制御文字を落とす正規表現。意図どおり)
  'no-misleading-character-class': 'off',          // 1 / 2 / 0
  'no-regex-spaces': 'off',                        // 1 / 1 / 0
  'prefer-const': 'off',                           // 2 / 0 / 2
  'no-unsafe-finally': 'off',                      // 0 / 1 / 0
  'no-ex-assign': 'off',                           // 0 / 0 / 1
  'no-self-assign': 'off',                         // 0 / 0 / 1
  '@typescript-eslint/ban-ts-comment': 'off',      // 0 / 0 / 1
};

/** @param {{ react?: boolean }} [opts] */
export function config(opts = {}) {
  return tseslint.config(
    { ignores },
    {
      files: ['**/*.{js,mjs,cjs,ts,mts,cts,tsx}'],
      extends: [js.configs.recommended, ...tseslint.configs.recommended],
      languageOptions: { globals: { ...globals.node, ...globals.browser, ...globals.jest } },
      // ★ 決まりを切ってあるので、切った決まりの eslint-disable を「要らない」と言わせない
      linterOptions: { reportUnusedDisableDirectives: 'off' },
      rules: {
        ...OFF,
        // 使っていない import・変数。引数と catch の変数は見ない (形を合わせるために置くことが多い)。_ で始まる名前は見ない
        '@typescript-eslint/no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true, varsIgnorePattern: '^_' }],
      },
    },
    ...(opts.react ? [{
      files: ['**/*.{ts,tsx,js,jsx}'],
      plugins: { 'react-hooks': reactHooks },
      rules: {
        'react-hooks/rules-of-hooks': 'error',
        // ★ exhaustive-deps は入れない (21 件。意図して依存を外した所が多い作り。全体監査 client-verify 4)
        'react-hooks/exhaustive-deps': 'off',
      },
    }] : []),
  );
}
