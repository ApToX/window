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
    files: ['services/{state-manager,tcp-commander}/src/**/*.ts'],
    ignores: [
      '**/*.spec.ts',
      '**/*.int-spec.ts',
      'services/*/src/messaging/messaging.module.ts',
      // Relays endpoint reports and connection events: nothing is written before the publish, and
      // a report is acked only after it, so the endpoint resends anything lost.
      'services/tcp-commander/src/connections/endpoint-connections.service.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'CallExpression[callee.property.name=/^publish(Raw)?$/]',
          message:
            'Publish through the outbox: call `enqueue` inside the transaction that writes the data.',
        },
      ],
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
  // A relative path's target depends on the importing file's depth, so each depth gets its own pattern.
  ...[0, 1, 2, 3].map((depth) => ({
    files: [`apps/web/src/features/*/${'*/'.repeat(depth)}*.{ts,tsx}`],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: `^(\\.\\./){${depth + 1}}([^./]|\\.\\./(app|features)(/|$))`,
              message:
                'Import only from shared/ or your own feature; move code several features need into shared/.',
            },
          ],
        },
      ],
    },
  })),
  {
    files: ['services/api-gateway/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@window/database', '@window/database/*'],
              message:
                'api-gateway has no database; proxy reads to state-manager or hash-analyzer through upstream/.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['**/*.spec.ts', '**/*.int-spec.ts', '**/*.test.{ts,tsx}', '**/*.perf.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...[
          'Literal:first-child[value=/no longer|instead of/i]',
          'TemplateLiteral:first-child > TemplateElement[value.raw=/no longer|instead of/i]',
        ].map((title) => ({
          selector: `CallExpression:matches([callee.name=/^(it|test|describe)$/], [callee.object.name=/^(it|test|describe)$/], [callee.object.object.name=/^(it|test|describe)$/], [callee.callee.object.name=/^(it|test|describe)$/]) > ${title}`,
          message: 'Describe current behavior on its own terms, not in contrast to an earlier one.',
        })),
      ],
    },
  },
  {
    files: ['**/*.{ts,tsx,mjs}'],
    rules: {
      'no-warning-comments': [
        'error',
        { terms: ['no longer', 'instead of'], location: 'anywhere' },
      ],
    },
  },
  prettier,
);
