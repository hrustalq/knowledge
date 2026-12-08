import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import knowledge from '../packages/eslint-plugin/index.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BASELINE_PATH = join(ROOT, 'scripts/conditional-style-baseline.json')
const RULES = new Set(['no-nested-ternary', 'knowledge/no-complex-conditional'])
const FRONTENDS = ['apps/web', 'apps/admin', 'packages/ui']

const add = (counts, workspace, file, rule) => {
  const files = (counts[workspace] ??= {})
  const rules = (files[file] ??= {})
  rules[rule] = (rules[rule] ?? 0) + 1
}

function apiCounts(counts) {
  const workspace = 'apps/api'
  const cwd = join(ROOT, workspace)
  const result = spawnSync(
    join(cwd, 'node_modules/.bin/oxlint'),
    ['-c', 'oxlint-conditionals.json', '--format', 'json', 'src/', 'test/'],
    { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  if (result.error) throw result.error
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`oxlint failed (${result.status}): ${result.stderr || result.stdout}`)
  }
  let output
  try {
    output = JSON.parse(result.stdout)
  } catch {
    throw new Error(`oxlint did not return JSON (${result.status}): ${result.stderr || result.stdout}`)
  }
  for (const diagnostic of output.diagnostics ?? []) {
    const match = /^([^(]+)\(([^)]+)\)$/.exec(diagnostic.code ?? '')
    if (!match) continue
    const rule = match[1] === 'knowledge' ? `knowledge/${match[2]}` : match[2]
    if (RULES.has(rule)) add(counts, workspace, diagnostic.filename, rule)
  }
}

async function frontendCounts(counts) {
  for (const workspace of FRONTENDS) {
    const cwd = join(ROOT, workspace)
    const { ESLint } = await import(pathToFileURL(join(cwd, 'node_modules/eslint/lib/api.js')))
    const eslint = new ESLint({
      cwd,
      overrideConfigFile: 'eslint.config.js',
      overrideConfig: [{
        files: ['src/**/*.{ts,vue}'],
        plugins: { knowledge },
        rules: {
          'no-nested-ternary': 'error',
          'knowledge/no-complex-conditional': 'error',
        },
      }],
    })
    for (const result of await eslint.lintFiles(['src'])) {
      for (const message of result.messages) {
        if (RULES.has(message.ruleId)) add(counts, workspace, relative(cwd, result.filePath), message.ruleId)
      }
    }
  }
}

export function findGrowth(current, baseline) {
  const growth = []
  for (const [workspace, files] of Object.entries(current)) {
    for (const [file, rules] of Object.entries(files)) {
      for (const [rule, count] of Object.entries(rules)) {
        const allowed = baseline[workspace]?.[file]?.[rule] ?? 0
        if (count > allowed) growth.push({ workspace, file, rule, count, allowed })
      }
    }
  }
  return growth
}

/** Re-record fixed entries only: new files, rules and increased counts never enter the baseline. */
export function shrinkBaseline(current, baseline) {
  const shrunk = {}
  for (const [workspace, files] of Object.entries(baseline)) {
    for (const [file, rules] of Object.entries(files)) {
      for (const [rule, allowed] of Object.entries(rules)) {
        const count = Math.min(allowed, current[workspace]?.[file]?.[rule] ?? 0)
        if (count > 0) {
          const shrunkFiles = (shrunk[workspace] ??= {})
          const shrunkRules = (shrunkFiles[file] ??= {})
          shrunkRules[rule] = count
        }
      }
    }
  }
  return shrunk
}

const total = (counts) =>
  Object.values(counts).reduce((sum, files) =>
    sum + Object.values(files).reduce((inner, rules) =>
      inner + Object.values(rules).reduce((n, count) => n + count, 0), 0), 0)

function sorted(counts) {
  return Object.fromEntries(Object.entries(counts).sort().map(([workspace, files]) => [workspace,
    Object.fromEntries(Object.entries(files).sort().map(([file, rules]) => [file,
      Object.fromEntries(Object.entries(rules).sort())])),
  ]))
}

async function main() {
  const current = {}
  apiCounts(current)
  await frontendCounts(current)
  const previous = existsSync(BASELINE_PATH) ? JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) : null

  if (process.argv.includes('--baseline')) {
    const baseline = sorted(previous ? shrinkBaseline(current, previous) : current)
    writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`)
    console.log(`Conditional-style baseline: ${total(baseline)} known violations (shrink-only).`)
    return
  }

  if (!previous) throw new Error('Missing conditional-style baseline. Run bun run lint:conditionals:baseline first.')
  const growth = findGrowth(current, previous)
  if (growth.length) {
    for (const item of growth) {
      console.error(`${item.workspace}/${item.file}: ${item.rule} grew from ${item.allowed} to ${item.count}`)
    }
    console.error('Fix the new conditional expressions. The legacy baseline is shrink-only; do not add to it.')
    process.exitCode = 1
    return
  }
  console.log(`Conditional style: no growth (${total(current)} legacy violations remain).`)
  if (total(current) < total(previous)) {
    console.log('Shrink the recorded baseline with bun run lint:conditionals:baseline.')
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
