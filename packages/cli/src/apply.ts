import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { LedgerEntry } from './config.js';
import { CliError } from './errors.js';
import { planJsonMerge, planTomlTable } from './fileops.js';
import { addGitExclude, excludePath } from './git.js';
import type { PlannedChange } from './plan.js';

/** What happens to one planned file: created, updated, already right, or left alone with a reason. */
export type ChangeKind = 'add' | 'replace' | 'unchanged' | 'skipped';

export interface ChangeResult extends PlannedChange {
  kind: ChangeKind;
  reason?: string;
  /** The text written for this change (the merged document for a merge). */
  desired?: string;
}

export interface ApplyOptions {
  force: boolean;
  dryRun: boolean;
  cliVersion: string;
  profile: string;
  now?: () => string;
}

export function readIfPresent(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new CliError(`cannot read ${file}: ${(err as Error).message}`);
  }
}

export function skillHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Compare one planned change with the filesystem, without writing anything. */
export function planChange(change: PlannedChange, force: boolean, previousHash?: string, locked = false, existing = readIfPresent(change.absPath)): ChangeResult {
  if (change.action === 'write') {
    if (existing === null) {
      const folder = path.dirname(change.absPath);
      if (locked && !previousHash && fs.existsSync(folder) && fs.readdirSync(folder).length) {
        return { ...change, kind: 'skipped', reason: 'exists-not-ours' };
      }
      return { ...change, kind: 'add', desired: change.content };
    }
    // A matching download alone cannot give uninstall ownership of an existing skill.
    if (existing === change.content && (!locked || previousHash === skillHash(existing))) {
      return { ...change, kind: 'unchanged', desired: change.content };
    }
    if (change.marker && !existing.includes(change.marker) && !force) {
      return { ...change, kind: 'skipped', reason: 'exists-not-ours' };
    }
    if (change.part === 'skills' && !force && previousHash !== skillHash(existing)) {
      return { ...change, kind: 'skipped', reason: previousHash ? 'locally-edited' : 'unverified-skill' };
    }
    return { ...change, kind: 'replace', desired: change.content };
  }
  const outcome = change.action === 'merge-json' ? planJsonMerge(existing, change.content) : planTomlTable(existing, change.content);
  if (outcome.kind === 'skipped') return { ...change, kind: 'skipped', reason: outcome.reason };
  return { ...change, kind: outcome.kind, desired: outcome.desired };
}

function writeFile(change: PlannedChange, text: string): void {
  fs.mkdirSync(path.dirname(change.absPath), { recursive: true });
  let mode: number | undefined;
  try {
    mode = fs.statSync(change.absPath).mode & 0o777;
  } catch {
    mode = undefined;
  }
  fs.writeFileSync(change.absPath, text, mode === undefined ? { mode: change.executable ? 0o755 : 0o644 } : { mode });
  if (change.executable) fs.chmodSync(change.absPath, mode === undefined ? 0o755 : mode | 0o111);
}

/** Apply a planned change (a no-op when unchanged or skipped, and never in `--dry-run`). */
export function applyChange(result: ChangeResult, opts: ApplyOptions): void {
  if (opts.dryRun || result.kind === 'skipped') return;
  if (result.kind === 'add' || result.kind === 'replace') writeFile(result, result.desired ?? result.content);
  if (!result.repoRoot) return;
  // Per-user generated files inside a repository stay out of `git status` and out of `.gitignore`.
  // A merged settings file is shared and committable; only a file we wrote whole is per-user.
  if (
    result.action === 'write' &&
    result.scope === 'project' &&
    (result.part === 'skills' || result.part === 'hooks' || result.part === 'memory-hooks')
  ) {
    addGitExclude(result.repoRoot, excludePath(result.part, result.path));
  }
}

/** The ledger row for a change that is actually on disk after this run. */
export function ledgerEntry(result: ChangeResult, opts: ApplyOptions): LedgerEntry | null {
  if (result.kind === 'skipped') return null;
  return {
    profile: opts.profile,
    harness: result.harness,
    part: result.part,
    scope: result.scope,
    path: result.path,
    repoRoot: result.repoRoot,
    action: result.action,
    marker: result.marker,
    skillStamp: result.skillStamp,
    ...(result.part === 'skills' && { skillHash: skillHash(result.content) }),
    kitVersion: result.kitVersion,
    cliVersion: opts.cliVersion,
    writtenAt: (opts.now ?? (() => new Date().toISOString()))(),
  };
}

/** Replace the ledger rows of this profile for the files this run owns. */
export function mergeLedger(existing: readonly LedgerEntry[], results: readonly ChangeResult[], opts: ApplyOptions): LedgerEntry[] {
  const owned = new Set(results.filter((r) => r.kind !== 'skipped').map(entryKey));
  const kept = existing.filter((e) => e.profile !== opts.profile || !owned.has(entryKey(e)));
  const added = results.map((r) => ledgerEntry(r, opts)).filter((e): e is LedgerEntry => e !== null);
  return [...kept, ...added];
}

export function entryKey(entry: LedgerEntry | PlannedChange): string {
  const marker = entry.part === 'mcp' ? entry.marker ?? '' : '';
  return `${marker}\u0000${entry.harness}\u0000${entry.part}\u0000${entry.scope}\u0000${entry.path}\u0000${entry.repoRoot ?? ''}`;
}
