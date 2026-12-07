import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The drift gate for #1651: a controller handler no longer calls
 * `this.access.require*` / `this.permissions.require*`; the rule is a `@Policy`
 * the guard runs before the handler. Two files stay, each for a reason the
 * code already documents, and this spec fails on a third — which is the point:
 * a check written inline is invisible on the route and untested by the guard.
 */

const SRC = new URL('../src/', import.meta.url).pathname;

/** `basename → why the handler must still ask directly`. A stale entry is a failure too. */
const ALLOWLIST: Record<string, string> = {
  'memory-banks.controller.ts':
    'free-text bank id: no @Access source resolves a bank, so the handler asserts requireEnabled() itself',
  'llms-txt.controller.ts':
    'a role probe that filters the hub list, not a route gate: each candidate workspace is asked and refused ones are dropped',
};

/** Any method whose name starts with `require` — not only the four this phase moved. */
const INLINE = /this\.(?:access|permissions)\.require[A-Za-z]*/g;

function controllerFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((file) => file.endsWith('.controller.ts'))
    .map((file) => join(dir, file));
}

describe('controller handlers do not carry ACL checks inline (#1651)', () => {
  const found = new Map<string, string[]>();
  for (const path of controllerFiles(SRC)) {
    const matches = readFileSync(path, 'utf8').match(INLINE);
    if (matches?.length) found.set(path.slice(SRC.length), matches);
  }

  it('finds the two documented exceptions and nothing else', () => {
    expect([...found.keys()].map((file) => basename(file)).sort()).toEqual(Object.keys(ALLOWLIST).sort());
  });

  it('every allowlisted file still needs its exception, so the list cannot rot', () => {
    const byName = new Map([...found.keys()].map((file) => [basename(file), file]));
    for (const [file, reason] of Object.entries(ALLOWLIST)) {
      expect(byName.has(file), `${file} no longer calls a require* method — drop it from the allowlist`).toBe(true);
      expect(reason.length).toBeGreaterThan(20);
    }
  });

  it('the four checks this phase moved appear in no handler at all', () => {
    const moved = /this\.(?:access|permissions)\.(?:requireRole|requireProjectManage|requireLevel|requireCreateUnder)/;
    for (const path of controllerFiles(SRC)) {
      if (basename(path) in ALLOWLIST) continue;
      expect(readFileSync(path, 'utf8'), path.slice(SRC.length)).not.toMatch(moved);
    }
  });
});
