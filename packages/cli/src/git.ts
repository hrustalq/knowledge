import * as fs from 'node:fs';
import * as path from 'node:path';
import type { LedgerPart } from './config.js';

/**
 * Git's local `.git/info/exclude`: where a per-user generated file goes so it
 * is neither committed nor listed in the repository's shared `.gitignore`.
 */

export const EXCLUDE_HEADER = '# knowledge CLI — per-user generated files (not for commit)';

/** What the local exclude names: a skill's folder, or the hook file itself. */
export function excludePath(part: LedgerPart, filePath: string): string {
  if (part !== 'skills') return filePath;
  const segments = filePath.split('/');
  return segments.length > 2 ? `${segments.slice(0, 3).join('/')}/` : filePath;
}

/** The repository root containing `start`, or null outside a work tree. */
export function findRepoRoot(start: string = process.cwd()): string | null {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** `.git/info/exclude` for a work tree whose `.git` may be a file (a linked worktree). */
export function excludeFile(root: string): string | null {
  const dotGit = path.join(root, '.git');
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return path.join(dotGit, 'info', 'exclude');
  const text = fs.readFileSync(dotGit, 'utf8');
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  if (!match) return null;
  const gitDir = path.resolve(root, match[1]!.trim());
  return path.join(gitDir, 'info', 'exclude');
}

function readLines(file: string): string[] | null {
  try {
    return fs.readFileSync(file, 'utf8').split('\n');
  } catch {
    return null;
  }
}

/** Add `relPath` to the local exclude file; false when it was already there (or there is no `.git`). */
export function addGitExclude(root: string, relPath: string): boolean {
  const file = excludeFile(root);
  if (!file) return false;
  const lines = readLines(file);
  if (lines && lines.some((line) => line.trim() === relPath)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const current = lines === null ? [] : lines;
  while (current.length > 0 && current[current.length - 1]!.trim() === '') current.pop();
  if (current.length > 0) current.push('');
  if (!current.includes(EXCLUDE_HEADER)) {
    if (current.length > 1) current.push('');
    current.push(EXCLUDE_HEADER);
  }
  current.push(relPath);
  fs.writeFileSync(file, `${current.join('\n')}\n`);
  return true;
}

/** Take `relPath` back out; the header goes when it was the last line under it. */
export function removeGitExclude(root: string, relPath: string): boolean {
  const file = excludeFile(root);
  if (!file) return false;
  const lines = readLines(file);
  if (!lines) return false;
  let changed = false;
  const kept: string[] = [];
  for (const line of lines) {
    if (line.trim() === relPath) {
      changed = true;
      continue;
    }
    kept.push(line);
  }
  if (!changed) return false;
  const headerAt = kept.indexOf(EXCLUDE_HEADER);
  if (headerAt !== -1 && !kept.slice(headerAt + 1).some((line) => line.trim() !== '')) {
    kept.splice(headerAt, 1);
    while (kept.length > 0 && kept[kept.length - 1]!.trim() === '') kept.pop();
  }
  fs.writeFileSync(file, kept.length > 0 ? `${kept.join('\n').replace(/\n+$/, '')}\n` : '');
  return true;
}
