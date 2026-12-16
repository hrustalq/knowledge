/**
 * The two merges every installer needs, pure so a plan can be tested without a
 * filesystem (#1780): JSON configs keep every unrelated server and setting,
 * replacing only this server's entry; TOML configs keep every other table,
 * comment and ordering, replacing only our `[table]` block.
 */

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The same merge the setup script's `jq` filter performs: top-level keys of
 * `patch` win, and where both sides hold an object the two objects are
 * combined shallowly (so an `mcpServers` map keeps every other server and
 * replaces `knowledge` whole). Not recursive: a nested entry is replaced.
 */
export function mergeJson(existing: unknown, patch: unknown): unknown {
  if (!isRecord(existing) || !isRecord(patch)) return patch;
  const out: JsonObject = { ...existing };
  for (const [key, value] of Object.entries(patch)) {
    const current = out[key];
    out[key] = isRecord(value) && isRecord(current) ? { ...current, ...value } : value;
  }
  return out;
}

/** Pretty JSON with a trailing newline; an absent or empty file is written from the patch alone. */
export function mergeJsonText(existingText: string | null, patchText: string): string {
  const patch: unknown = JSON.parse(patchText);
  if (existingText === null || existingText.trim() === '') return `${JSON.stringify(patch, null, 2)}\n`;
  let existing: unknown;
  try {
    existing = JSON.parse(existingText);
  } catch {
    throw new Error('existing file is not valid JSON');
  }
  return `${JSON.stringify(mergeJson(existing, patch), null, 2)}\n`;
}

const TABLE_HEADER = /^\s*\[\[?[^\]]+\]\]?\s*(?:#.*)?$/;

function headerOf(line: string): string {
  return line
    .replace(/\s+#.*$/, '')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Insert or replace the TOML table `table` (starting with its `[header]` line)
 * in `source`. Every other line — other tables, keys, comments, blank lines —
 * is kept in order. A re-run produces the same text.
 */
export function upsertTomlTable(source: string | null, table: string): string {
  const nl = source?.includes('\r\n') ? '\r\n' : '\n';
  const tableLines = table.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  const header = tableLines[0]!;
  if (!TABLE_HEADER.test(header)) throw new Error('upsertTomlTable: table must start with a [header] line');
  const wanted = headerOf(header);

  const lines = source === null || source.trim() === '' ? [] : source.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const start = lines.findIndex((line) => TABLE_HEADER.test(line) && headerOf(line) === wanted);
  if (start !== -1) {
    // Our table runs to the next table header or a blank line (never a comment:
    // a comment after our keys belongs to what follows and is kept).
    let end = start + 1;
    while (end < lines.length && lines[end]!.trim() !== '' && !TABLE_HEADER.test(lines[end]!)) end++;
    lines.splice(start, end - start, ...tableLines);
  } else {
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
    if (lines.length > 0) lines.push('');
    lines.push(...tableLines);
  }
  return `${lines.join(nl)}${nl}`;
}
