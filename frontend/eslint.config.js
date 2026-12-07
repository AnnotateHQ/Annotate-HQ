import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  { ignores: ['dist', 'node_modules', 'coverage'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  // The app, its unit tests and the end-to-end specs are linted with type information
  // (tsconfig.app.json, tsconfig.test.json and tsconfig.e2e.json, found through the references in
  // tsconfig.json), so the type-checked rules can see what each value really is.
  {
    files: ['src/**/*.{ts,tsx}', 'e2e/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    // React's own rule set: the rules of hooks, effect dependencies, and the React Compiler checks
    // (state copied in effects, refs read during render, impure calls during render).
    extends: [reactHooks.configs.flat['recommended-latest']],
    plugins: {
      'react-refresh': reactRefresh,
    },
    rules: {
      // Warnings, which still fail `npm run lint` because it runs with --max-warnings 0.
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      // console.warn and console.error report problems; console.log is for local debugging only.
      'no-console': ['error', { allow: ['warn', 'error'] }],
    },
  },
  // Unit tests: two Vitest idioms that the type-checked rules misread.
  {
    files: ['src/**/*.test.{ts,tsx}'],
    rules: {
      // A mock of an async function is written `async () => value` so that it returns a promise.
      '@typescript-eslint/require-await': 'off',
      // Vitest types vi.fn() mocks, their recorded calls and expect's matchers as `any`.
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
    },
  },
  prettier,
);
