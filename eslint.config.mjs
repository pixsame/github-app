import { typescript } from '@frsource/eslint-config';
import globals from 'globals';

/** @type {import("eslint").Linter.Config[]} */
export default [
  ...typescript,
  { ignores: ['**/dist', '**/coverage', '**/node_modules'] },
  { languageOptions: { globals: globals.node } },
  // command line tooling prints its progress; some of its functions run inside the browser page
  {
    files: ['scripts/**'],
    languageOptions: { globals: globals.browser },
    rules: { 'no-console': 'off' },
  },
];
