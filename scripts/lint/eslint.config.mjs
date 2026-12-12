// ESLint for the extension's JS (scripts/test.sh lint runs it from the repo root with this config): correctness rules
// only, no style or line-length rules. Paths are relative to the repo root (basePath).
import js from '@eslint/js';
import globals from 'globals';

export default [
  { basePath: '../..' },
  { ignores: ['**/node_modules/**', 'mcp-server/**', 'native-host/**'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      // `x != null` (null or undefined) is the one loose comparison the code means
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      // `catch {}` / `catch (_) {}`: best-effort cleanup that may fail
      'no-empty': ['error', { allowEmptyCatch: true }],
      // Stub parameters keep their names for readability (`_tabId`); unused catch bindings are fine; `{ ok, ...rest }`
      // drops keys on purpose
      'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'none', ignoreRestSiblings: true }],
    },
  },
  // The service worker and its modules; page.js functions run inside tabs, so the page's globals too
  {
    files: ['extension/src/**/*.js'],
    languageOptions: { globals: { ...globals.serviceworker, ...globals.browser, ...globals.webextensions } },
  },
  // page.js's sources (scripts/gen-page.mjs generates it from them): code that runs inside tabs
  {
    files: ['extension/page-src/**/*.js'],
    languageOptions: { globals: globals.browser },
  },
  // The popup
  {
    files: ['extension/preview.js'],
    languageOptions: { globals: { ...globals.browser, ...globals.webextensions } },
  },
  // Node tests and their helpers: node, plus the chrome.* stubs they install and the page code they evaluate
  {
    files: ['extension/*.mjs', 'extension/*.test.js'],
    languageOptions: { globals: { ...globals.node, ...globals.webextensions, ...globals.browser } },
  },
  { files: ['extension/*.test.js'], languageOptions: { sourceType: 'commonjs' } },
  // This config and the page.js generator
  { files: ['scripts/**/*.mjs'], languageOptions: { globals: globals.node } },
];
