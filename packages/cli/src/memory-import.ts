import * as fs from 'node:fs';
import * as path from 'node:path';
import { CliError } from './errors.js';
import type { RetainItemInput } from './memory.js';

/**
 * `knowledge memory import <path>` (#1783): existing local memory sources
 * become a loop of ordinary retains — no new server route.
 *
 * - `*.jsonl` (a mem0-style `memory.jsonl`): one item per line, the text from
 *   `memory`/`text`/`content`, tags from `tags`/`categories`, the source id from
 *   `id`/`document_id` so a re-import replaces the same item.
 * - a local `memories/` or `memory-bank/` folder (any folder): every `.md`/`.txt`
 *   file, one item per file, its path as the document id.
 * - `CLAUDE.md` / `AGENTS.md` (any markdown file): a bounded extract, capped so
 *   a long instruction file never becomes one giant memory.
 */
export const IMPORT_MAX_CHARS = 20_000;
export const IMPORT_MAX_ITEMS = 200;
/** The server's `MEMORY_RETAIN_MAX_ITEMS` default: one retain carries at most this many. */
export const RETAIN_BATCH_ITEMS = 100;

const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.jsonl', '.ndjson']);
const MAX_DEPTH = 3;

export interface ImportOutcome {
  items: RetainItemInput[];
  /** Files read (a JSONL file counts once, whatever its lines). */
  files: number;
  /** Lines or files with nothing to retain. */
  skipped: number;
  /** Files whose text was cut at the cap. */
  truncated: number;
}

export function collectImportItems(source: string, maxChars: number = IMPORT_MAX_CHARS): ImportOutcome {
  const abs = path.resolve(source);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new CliError(`no such path: ${source}`);
  }
  const out: ImportOutcome = { items: [], files: 0, skipped: 0, truncated: 0 };
  if (stat.isDirectory()) {
    for (const file of walkFiles(abs, 0)) {
      if (!TEXT_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
      const rel = path.relative(abs, file).split(path.sep).join('/');
      if (path.extname(file).toLowerCase() === '.jsonl' || file.endsWith('.ndjson')) {
        readJsonl(file, out);
      } else {
        readDocument(file, rel, out, maxChars);
      }
      if (out.items.length >= IMPORT_MAX_ITEMS) break;
    }
  } else if (path.extname(abs).toLowerCase() === '.jsonl' || abs.endsWith('.ndjson')) {
    readJsonl(abs, out);
  } else {
    readDocument(abs, path.basename(abs), out, maxChars);
  }
  if (out.items.length > IMPORT_MAX_ITEMS) {
    out.items = out.items.slice(0, IMPORT_MAX_ITEMS);
  }
  return out;
}

function walkFiles(dir: string, depth: number): string[] {
  if (depth > MAX_DEPTH) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(full, depth + 1));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

function readJsonl(file: string, out: ImportOutcome): void {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    out.skipped += 1;
    return;
  }
  out.files += 1;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (out.items.length >= IMPORT_MAX_ITEMS) break;
    const item = jsonlItem(line);
    if (item) out.items.push(item);
    else out.skipped += 1;
  }
}

/** One line of a `memory.jsonl`: a JSON string, or an object carrying the text under a few known names. */
export function jsonlItem(line: string): RetainItemInput | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed === 'string') return parsed.trim() ? { content: parsed } : null;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const content = firstString(record, ['memory', 'text', 'content', 'sentence']);
  if (!content || !content.trim()) return null;
  const item: RetainItemInput = { content };
  const context = firstString(record, ['context']);
  if (context) item.context = context;
  const id = firstString(record, ['id', 'document_id', 'documentId']);
  if (id) item.documentId = id.slice(0, 500);
  const timestamp = firstString(record, ['created_at', 'createdAt', 'timestamp']);
  if (timestamp) item.timestamp = timestamp;
  const tags = tagList(record.tags) ?? tagList(record.categories);
  if (tags && tags.length > 0) item.tags = tags;
  return item;
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

function tagList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const tags = value.filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
  return tags.length > 0 ? tags : null;
}

function readDocument(file: string, documentId: string, out: ImportOutcome, maxChars: number): void {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    out.skipped += 1;
    return;
  }
  out.files += 1;
  if (!text.trim()) {
    out.skipped += 1;
    return;
  }
  if (text.length > maxChars) {
    out.truncated += 1;
    text = text.slice(0, maxChars);
  }
  out.items.push({ content: text, documentId: documentId.slice(0, 500) });
}

/** Split items into retain-sized batches, never more than the server's per-request cap. */
export function batches<T>(items: readonly T[], size: number = RETAIN_BATCH_ITEMS): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
