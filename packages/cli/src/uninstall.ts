import * as fs from 'node:fs';
import type { ConfigFile, LedgerEntry } from './config.js';
import { removeConfigFile, writeConfig } from './config.js';
import { unmergeJsonText, unmergeTomlText } from './fileops.js';
import { excludePath, removeGitExclude } from './git.js';
import { absolutePlannedPath, configPath } from './paths.js';;

export interface UninstallOptions {
  cfg: ConfigFile;
  profileName: string;
  harnessFilter?: string[];
  /** Leave `config.json` in place (the profile survives; the ledger rows go). */
  keepConfig?: boolean;
  env: NodeJS.ProcessEnv;
  configFile?: string;
}

export interface UninstallOutcome {
  removed: string[];
  skipped: { path: string; reason: string }[];
  /** What the config file looks like afterwards: `deleted`, `kept` or `updated`. */
  config: 'deleted' | 'kept' | 'updated';
}

/**
 * Take back exactly what the ledger says the CLI wrote: a file it marked, the
 * entry it merged in, the table it upserted — never a file it did not write,
 * and never the person's other settings in a shared config file.
 */
export function uninstall(opts: UninstallOptions): UninstallOutcome {
  const file = opts.configFile ?? configPath(opts.env);
  const harnesses = opts.harnessFilter && opts.harnessFilter.length > 0 ? new Set(opts.harnessFilter) : null;
  const selected = opts.cfg.installs.filter(
    (e) => e.profile === opts.profileName && (harnesses === null || harnesses.has(e.harness)),
  );
  const removed: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  for (const entry of [...selected].reverse()) {
    const outcome = removeEntry(entry, opts.env);
    if (outcome.removed) removed.push(entry.path);
    else skipped.push({ path: entry.path, reason: outcome.reason });
  }
  cleanExcludes(selected);
  const selectedKeys = new Set(selected.map((e) => `${e.harness}\u0000${e.part}\u0000${e.scope}\u0000${e.path}\u0000${e.repoRoot ?? ''}`));
  opts.cfg.installs = opts.cfg.installs.filter(
    (e) => !selectedKeys.has(`${e.harness}\u0000${e.part}\u0000${e.scope}\u0000${e.path}\u0000${e.repoRoot ?? ''}`),
  );
  let config: UninstallOutcome['config'] = 'kept';
  if (opts.cfg.installs.length === 0 && !opts.keepConfig) {
    removeConfigFile(file);
    config = 'deleted';
  } else if (opts.cfg.installs.length > 0) {
    writeConfig(opts.cfg, file);
    config = 'updated';
  } else if (opts.keepConfig) {
    writeConfig(opts.cfg, file);
    config = 'kept';
  }
  return { removed, skipped, config };
}

function removeEntry(entry: LedgerEntry, env: NodeJS.ProcessEnv): { removed: boolean; reason: string } {
  const abs = absolutePlannedPath(entry.path, { env, repoRoot: entry.repoRoot });
  let text: string;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch {
    return { removed: false, reason: 'missing' };
  }
  if (entry.action === 'write') {
    if (entry.marker && !text.includes(entry.marker)) return { removed: false, reason: 'not-ours' };
    fs.rmSync(abs, { force: true });
    return { removed: true, reason: '' };
  }
  if (!entry.marker) return { removed: false, reason: 'no-marker' };
  if (entry.action === 'merge-json') {
    const result = unmergeJsonText(text, entry.marker);
    if (!result.changed) return { removed: false, reason: 'no-entry' };
    fs.writeFileSync(abs, result.text);
    return { removed: true, reason: '' };
  }
  const result = unmergeTomlText(text, entry.marker);
  if (!result.changed) return { removed: false, reason: 'no-entry' };
  fs.writeFileSync(abs, result.text);
  return { removed: true, reason: '' };
}

/** Clean up a repository's local exclude after an uninstall removed project-scope entries. */
export function cleanExcludes(entries: readonly LedgerEntry[]): void {
  for (const entry of entries) {
    if (
      entry.repoRoot &&
      entry.scope === 'project' &&
      entry.action === 'write' &&
      (entry.part === 'skills' || entry.part === 'hooks' || entry.part === 'memory-hooks')
    ) {
      removeGitExclude(entry.repoRoot, excludePath(entry.part, entry.path));
    }
  }
}
