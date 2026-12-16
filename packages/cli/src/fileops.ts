import { parse as parseToml } from 'smol-toml';
import { mergeJsonText, upsertTomlTable } from '@knowledge/setup/merge';

/**
 * The filesystem half of an install: how a desired file (or a merge patch)
 * compares with what is already on disk, and how a write is taken back out
 * again on `uninstall`. Pure except for the one write helper.
 */
type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Stable JSON text (keys sorted) so two parsed documents compare without caring about key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const TABLE_LINE = /^\s*\[\[?[^\]]+\]\]?\s*(?:#.*)?$/;

/** The key path of a TOML table header: `[mcp_servers."knowledge"]` → `['mcp_servers', 'knowledge']`. */
export function headerPath(line: string): string[] {
  const inner = line.replace(/\s+#.*$/, '').trim().replace(/^\[+/, '').replace(/\]+$/, '');
  return inner
    .split('.')
    .map((part) => part.trim().replace(/^"|"$/g, '').replace(/^'|'$/g, ''))
    .filter(Boolean);
}

function atPath(value: unknown, path: readonly string[]): unknown {
  let cursor: unknown = value;
  for (const segment of path) {
    if (!isRecord(cursor)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

export type MergeOutcome =
  | { kind: 'add' | 'replace' | 'unchanged'; desired: string }
  | { kind: 'skipped'; reason: 'unreadable-json' | 'unreadable-toml' };

/**
 * What merging `patchText` into `existingText` does: `add` when there is no
 * file, `unchanged` when the resulting document already equals what is on
 * disk (formatting differences alone do not rewrite a person's file), and
 * `replace` otherwise with the text to write.
 */
export function planJsonMerge(existingText: string | null, patchText: string): MergeOutcome {
  if (existingText === null || existingText.trim() === '') {
    return { kind: 'add', desired: mergeJsonText(null, patchText) };
  }
  let existing: unknown;
  try {
    existing = JSON.parse(existingText);
  } catch {
    return { kind: 'skipped', reason: 'unreadable-json' };
  }
  const desired = mergeJsonText(existingText, patchText);
  const merged = JSON.parse(desired) as unknown;
  if (canonicalJson(merged) === canonicalJson(existing)) return { kind: 'unchanged', desired: existingText };
  return { kind: 'replace', desired };
}

/** The same for a TOML table: our table's values already there means a no-op. */
export function planTomlTable(existingText: string | null, tableText: string): MergeOutcome {
  if (existingText === null || existingText.trim() === '') {
    return { kind: 'add', desired: upsertTomlTable(null, tableText) };
  }
  let existing: unknown;
  let wanted: unknown;
  try {
    existing = parseToml(existingText);
    wanted = parseToml(tableText);
  } catch {
    return { kind: 'skipped', reason: 'unreadable-toml' };
  }
  const path = headerPath(tableText.split('\n')[0] ?? '');
  const current = atPath(existing, path);
  const target = atPath(wanted, path);
  if (current !== undefined && canonicalJson(current) === canonicalJson(target)) {
    return { kind: 'unchanged', desired: existingText };
  }
  return { kind: 'replace', desired: upsertTomlTable(existingText, tableText) };
}

/**
 * Remove what a merge added: the entry named `marker` (an MCP server name),
 * or, when `marker` is a hook script name, every hook entry that runs it.
 */
export function unmergeJsonText(existingText: string, marker: string): { changed: boolean; text: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(existingText);
  } catch {
    return { changed: false, text: existingText };
  }
  const pruned = prune(parsed, marker, 3);
  if (!pruned.changed) return { changed: false, text: existingText };
  return { changed: true, text: `${JSON.stringify(pruned.value, null, 2)}\n` };
}

function prune(value: unknown, marker: string, depth: number): { changed: boolean; value: unknown } {
  if (Array.isArray(value)) {
    const kept = value.filter((item) => !JSON.stringify(item).includes(marker));
    return { changed: kept.length !== value.length, value: kept };
  }
  if (!isRecord(value) || depth < 0) return { changed: false, value };
  const out: JsonObject = { ...value };
  let changed = false;
  for (const [key, inner] of Object.entries(out)) {
    if (key === marker) {
      delete out[key];
      changed = true;
      continue;
    }
    const next = prune(inner, marker, depth - 1);
    if (next.changed) {
      out[key] = next.value;
      changed = true;
    }
  }
  return { changed, value: out };
}

/** Remove our `[table]` block (the one whose last key segment is `marker`) from TOML text. */
export function unmergeTomlText(existingText: string, marker: string): { changed: boolean; text: string } {
  const nl = existingText.includes('\r\n') ? '\r\n' : '\n';
  const lines = existingText.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const out: string[] = [];
  let skip = false;
  let changed = false;
  for (const line of lines) {
    if (TABLE_LINE.test(line)) {
      const path = headerPath(line);
      skip = path[path.length - 1] === marker;
      if (skip) {
        changed = true;
        continue;
      }
    } else if (skip) {
      if (line.trim() === '') skip = false;
      continue;
    }
    out.push(line);
  }
  if (!changed) return { changed: false, text: existingText };
  while (out.length > 0 && out[out.length - 1]!.trim() === '') out.pop();
  return { changed: true, text: out.length ? `${out.join(nl)}${nl}` : '' };
}
