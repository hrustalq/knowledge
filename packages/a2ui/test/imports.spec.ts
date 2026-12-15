import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The Node-consumed half (`src/core`) is consumed from source by the API, so
 * its imports are load-bearing in a way `tsc` cannot check (the root
 * `.dependency-cruiser.cjs` says it: the trap fails at runtime only):
 *
 *   - a relative `./x.js` resolves at typecheck and finds nothing in Node,
 *   - a relative `./x.ts` resolves in Node and is rejected by an emitting tsc,
 *   - a self-reference through the package name resolves for both — but only
 *     when `package.json` has an `exports` entry for it.
 *
 * Both halves of that rule are asserted here because dependency-cruiser's
 * `dependencyTypes: ['local']` cannot tell a self-reference from a relative
 * import (it marks both local).
 */
const PACKAGE = join(import.meta.dirname, '..')
const CORE = join(PACKAGE, 'src', 'core')

function coreFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return coreFiles(path)
    return entry.name.endsWith('.ts') ? [path] : []
  })
}

function specifiers(file: string): string[] {
  const source = readFileSync(file, 'utf8')
  return [...source.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((match) => match[1])
}

describe('the core half imports', () => {
  it('names its own modules through the package, never relatively', () => {
    const offenders: string[] = []
    for (const file of coreFiles(CORE)) {
      for (const specifier of specifiers(file)) {
        if (specifier.startsWith('@knowledge/a2ui/') || specifier.startsWith('node:')) continue
        offenders.push(`${relative(CORE, file)}: ${specifier}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('declares an exports entry for every self-reference it makes', () => {
    const manifest: { exports?: Record<string, string> } = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8'))
    const exported = new Set(Object.keys(manifest.exports ?? {}).map((key) => key.replace(/^\.\//, '')))
    const missing: string[] = []
    for (const file of coreFiles(CORE)) {
      for (const specifier of specifiers(file)) {
        if (!specifier.startsWith('@knowledge/a2ui/')) continue
        const entry = specifier.slice('@knowledge/a2ui/'.length)
        if (!exported.has(entry)) missing.push(`${relative(CORE, file)}: ${specifier}`)
      }
    }
    expect(missing).toEqual([])
  })
})
