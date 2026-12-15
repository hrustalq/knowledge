// The package's half of apps/web/eslint.config.js. No string catalogue yet:
// every word a surface shows is written by the agent into the surface's data
// model, so there is nothing here for vue-i18n to check. What is checked is
// what the kit also checks — nothing formats a date or a number by the host's
// locale; a component takes the formatted text or a locale from its caller.
import { functionQuality } from '../eslint-plugin/index.mjs'
import tseslint from 'typescript-eslint'
import vueParser from 'vue-eslint-parser'

const LOCALE_FORMATTING = [
  'error',
  {
    selector: 'CallExpression[callee.property.name=/^toLocale(String|DateString|TimeString)$/]',
    message: 'Take the formatted text (or a locale) as a prop: a locale-less toLocale*() is a hydration mismatch.',
  },
  {
    selector: "NewExpression[callee.object.name='Intl']",
    message: 'Format through @knowledge/a2ui `@call` functions, which take an explicit locale.',
  },
]

export default [
  functionQuality,
  {
    files: ['src/components/**/*.vue'],
    languageOptions: {
      parser: vueParser,
      parserOptions: { parser: tseslint.parser, sourceType: 'module', extraFileExtensions: ['.vue'] },
    },
    rules: { 'no-restricted-syntax': LOCALE_FORMATTING },
  },
  {
    files: ['src/components/**/*.ts'],
    ignores: ['src/**/*.spec.ts'],
    languageOptions: { parser: tseslint.parser, sourceType: 'module' },
    rules: { 'no-restricted-syntax': LOCALE_FORMATTING },
  },
  {
    files: ['src/core/**/*.ts'],
    ignores: ['src/**/*.spec.ts'],
    languageOptions: { parser: tseslint.parser, sourceType: 'module' },
  },
]
