import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import localNoWorkingName from './eslint-rules/no-working-name.js';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**'] },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    plugins: { local: localNoWorkingName },
    rules: {
      'local/no-working-name': 'error',
      'no-console': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['**/*.in-port.ts', '**/*.out-port.ts'],
    rules: {
      '@typescript-eslint/no-empty-object-type': ['error', { allowInterfaces: 'always' }],
    },
  },
);
