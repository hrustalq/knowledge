// Count a switch once so a flat dispatch table can grow without splitting it.
export default {
  files: ['src/**/*.{ts,vue}'],
  ignores: ['src/**/*.spec.ts', 'src/**/*.d.ts', 'src/**/*.generated.ts'],
  rules: {
    'no-unsafe-optional-chaining': 'error',
    'no-dupe-else-if': 'error',
    'no-unreachable': 'error',
    'no-unneeded-ternary': 'error',
    'no-async-promise-executor': 'error',
    complexity: ['error', { max: 20, variant: 'modified' }],
    'max-depth': ['error', 4],
    'max-nested-callbacks': ['error', 3],
  },
}
