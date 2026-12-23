import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MCP_TOOLSET_KEYS, SKILL_SOURCE_KINDS, SKILL_TARGET_KINDS, SKILL_TASK_ROLES } from '@knowledge/contracts'
import app from './messages/en.json'
import ru from './messages/ru.json'
import reader from './reader/en.json'

/**
 * Every static `t('…')` key in the web source must resolve to a message in
 * `en.json`.
 *
 * `vue-tsc` does not check key strings, and with `missingWarn: false` a typo
 * renders the raw key in front of the user (`t('cancel')` showed "cancel" on a
 * button for both languages — #85). `ru.json` is already typed against
 * `en.json`, so checking against English covers both catalogs.
 *
 * Only string literals are checked: a key built at runtime (template literal,
 * variable) cannot be resolved statically and is the caller's responsibility.
 */
const SRC = join(import.meta.dirname, '../..')
// The shared client reads this app's catalogue too (`errorMessage`, #1236).
const API_CLIENT_SRC = join(SRC, '../../../packages/api-client/src')

// The public reader's catalog is separate (docs/features/43) but resolves the same way.
// Merged per namespace: both carry `search`, `export` and `category` for the components they share.
// The UI kit's catalogue (`ui.*`) is merged into every app instance, but app code reads none
// of it: the kit checks its own keys (packages/ui/src/messages/messages.spec.ts).
const en: Record<string, unknown> = { ...app }
for (const [ns, keys] of Object.entries(reader)) {
  en[ns] = { ...((en[ns] as object | undefined) ?? {}), ...keys }
}

// `t(`, `$t(`, `te(`, `tm(` — but not `emit(`, `split(`, or `x.t(` on some other object.
const CALL = /(?<![\w$.])\$?(?:t|te|tm)\(\s*(['"])([^'"`\n]+?)\1/g

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(path)
    if (!/\.(vue|ts)$/.test(entry.name)) return []
    if (/\.(spec|d)\.ts$/.test(entry.name)) return []
    return [path]
  })
}

function resolves(key: string): boolean {
  let node: unknown = en
  for (const part of key.split('.')) {
    if (node === null || typeof node !== 'object' || !(part in node)) return false
    node = (node as Record<string, unknown>)[part]
  }
  return node !== undefined
}

describe('web i18n message keys', () => {
  it('every static t() key exists in en.json', () => {
    const missing: string[] = []
    let checked = 0
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(CALL)) {
        const key = match[2]!
        checked++
        if (!resolves(key)) {
          const line = text.slice(0, match.index).split('\n').length
          missing.push(`${relative(SRC, file)}:${line}  ${key}`)
        }
      }
    }
    expect(checked).toBeGreaterThan(500)
    expect(missing).toEqual([])
  })

  /**
   * The reverse: every catalog message is reachable from the source, so a
   * removed screen takes its copy with it (#85, finding E).
   *
   * A key counts as referenced when it appears as a quoted literal anywhere —
   * which also covers maps that hold keys (`RUN_STATUS_LABEL`) and
   * `<i18n-t keypath>` — or when it sits under a prefix built at runtime:
   * `` `activity.action.${x}` `` or `labelFor(t, 'category', x)`. An unused key
   * is deleted from both catalogs, never allowlisted here.
   */
  it('every en.json key is referenced from the source', () => {
    const source = [...sourceFiles(SRC), ...sourceFiles(API_CLIENT_SRC)]
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n')
    const literals = new Set(Array.from(source.matchAll(/['"`]([a-zA-Z][\w-]*(?:\.[\w-]+)+)['"`]/g), (m) => m[1]!))
    const prefixes = [
      ...Array.from(source.matchAll(/`([a-zA-Z][\w-]*(?:\.[\w-]+)*\.?)\$\{/g), (m) => m[1]!),
      // `` `notifications.event['${type}']` `` — a quoted segment, for flat keys that hold dots
      ...Array.from(source.matchAll(/`([a-zA-Z][\w-]*(?:\.[\w-]+)*)\['\$\{/g), (m) => `${m[1]!}.`),
      ...Array.from(source.matchAll(/['"]([a-zA-Z][\w-]*(?:\.[\w-]+)*\.)['"]\s*\+/g), (m) => m[1]!),
      ...Array.from(source.matchAll(/labelFor\([^,]*,\s*'([^']+)'/g), (m) => `${m[1]!}.`),
    ]

    const unused = leafKeys(app).filter(
      (key) =>
        !literals.has(key) &&
        !prefixes.some((prefix) => key.startsWith(prefix)) &&
        // `tm('a.b')` / `rt()` read a whole subtree
        !Array.from(literals).some((literal) => key.startsWith(`${literal}.`)),
    )
    expect(unused).toEqual([])
  })

  it('labels every package scope, purpose and source in both languages', () => {
    for (const { skillLibrary } of [app, ru]) {
      expect(Object.keys(skillLibrary.role).sort()).toEqual([...SKILL_TASK_ROLES].sort())
      expect(Object.keys(skillLibrary.scope).sort()).toEqual([...SKILL_TARGET_KINDS].sort())
      expect(Object.keys(skillLibrary.source).sort()).toEqual([...SKILL_SOURCE_KINDS].sort())
    }
  })

  // Read through a runtime key (`connect.toolsets.${key}.label`), so the scan above cannot see a gap (#945).
  it('every MCP toolset has an en and a ru label and description', () => {
    for (const [lang, catalog] of [['en', app], ['ru', ru]] as const) {
      const toolsets = catalog.connect.toolsets as Record<string, { label?: string; description?: string }>
      for (const key of MCP_TOOLSET_KEYS) {
        expect(toolsets[key]?.label, `${lang} ${key} label`).toBeTruthy()
        expect(toolsets[key]?.description, `${lang} ${key} description`).toBeTruthy()
      }
      expect(Object.keys(toolsets).sort()).toEqual([...MCP_TOOLSET_KEYS].sort())
    }
  })
})

function leafKeys(node: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(node).flatMap(([key, value]) =>
    value !== null && typeof value === 'object'
      ? leafKeys(value as Record<string, unknown>, `${prefix}${key}.`)
      : [`${prefix}${key}`],
  )
}
