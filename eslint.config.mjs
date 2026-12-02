import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import globals from 'globals';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      '**/*.tsbuildinfo',
      // Generated Playwright reports.
      'e2e/playwright-report/**',
      'e2e/perf-report/**',
      'e2e/perf-results/**',
      'e2e/test-results/**',
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ['services/**/*.ts', 'libs/**/*.ts', 'tools/**/*.mjs'],
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      // NestJS decorators rely on parameter metadata, so empty constructors are expected.
      '@typescript-eslint/no-useless-constructor': 'off',
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    languageOptions: {
      globals: { ...globals.browser },
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': 'warn',
    },
  },
  prettier,
);
