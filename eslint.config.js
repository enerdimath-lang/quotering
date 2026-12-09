import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/**
 * Import boundaries (docs/ARCHITECTURE.md, "Dependency rule"):
 *  - shared imports nothing from the workspace
 *  - core packages never import a vertical, an adapter or an app
 *  - nothing imports an app
 */
const restrict = (patterns, message) => ({
  'no-restricted-imports': ['error', { patterns: [{ group: patterns, message }] }],
});

const VERTICALS = ['@quotering/home-services', '@quotering/home-services/*'];
const ADAPTERS = [
  '@quotering/channels',
  '@quotering/channels/*',
  '@quotering/integrations',
  '@quotering/integrations/*',
];
const APPS = [
  '@quotering/api',
  '@quotering/api/*',
  '@quotering/worker',
  '@quotering/worker/*',
  '@quotering/web',
  '@quotering/web/*',
];

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      'nocode-backend-aaga-main-qa/**',
      'nocode-frontend-aaga-main-qa/**',
      'packages/db/drizzle/**',
      'eslint.config.js',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } },
      ],
      '@typescript-eslint/require-await': 'off',
      'no-console': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
    },
  },
  {
    files: ['packages/shared/**/*.{ts,tsx}'],
    rules: restrict(
      ['@quotering/*'],
      'packages/shared must not depend on other workspace packages.',
    ),
  },
  {
    files: ['packages/{db,core,ui,messaging,ai}/**/*.{ts,tsx}'],
    rules: restrict(
      [...VERTICALS, ...ADAPTERS, ...APPS],
      'Core packages must not import verticals, adapters or apps. Define an interface and let the app wire it.',
    ),
  },
  {
    files: ['packages/home-services/**/*.{ts,tsx}'],
    rules: restrict(
      [...ADAPTERS, ...APPS],
      'The vertical depends on core interfaces, not on adapters or apps.',
    ),
  },
  {
    files: ['packages/{channels,integrations}/**/*.{ts,tsx}'],
    rules: restrict([...VERTICALS, ...APPS], 'Adapters must not import verticals or apps.'),
  },
  {
    files: ['apps/web/**/*.{ts,tsx}', 'packages/ui/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      ...reactHooks.configs.recommended.rules,
      ...restrict(
        [
          '@quotering/db',
          '@quotering/db/*',
          '@quotering/core',
          '@quotering/core/*',
          ...ADAPTERS,
          '@quotering/api',
          '@quotering/worker',
        ],
        'Browser code may import only @quotering/shared and @quotering/ui.',
      ),
    },
  },
  {
    // Command-line entry points report to the terminal.
    files: ['scripts/**/*.ts', 'apps/*/src/main.ts'],
    rules: { 'no-console': 'off' },
  },
  {
    files: ['**/test/**/*.{ts,tsx}', '**/*.config.{ts,js}', 'vitest.*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/unbound-method': 'off',
    },
  },
);
