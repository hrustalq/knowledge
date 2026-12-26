import * as fs from 'node:fs';
import { normalizeUrl } from './api.js';
import { editServer, endpoint, fingerprint, readServer } from './mcp-file.js';
import { skillHash } from './apply.js';
import type { ConfigFile, LedgerEntry } from './config.js';
import { removeConfigFile, writeConfig } from './config.js';
import { unmergeJsonText, unmergeTomlText } from './fileops.js';
import { excludePath, removeGitExclude } from './git.js';
import { absolutePlannedPath, configPath, homeDir, safeFile } from './paths.js';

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
  const removedEntries = new Set<LedgerEntry>();
  for (const entry of [...selected].reverse()) {
    const outcome = removeEntry(entry, opts.env, opts.cfg.profiles[entry.profile]?.url);
    if (outcome.removed || entry.part !== 'mcp' || outcome.reason === 'missing') removedEntries.add(entry);
    if (outcome.removed) removed.push(entry.path);
    else skipped.push({ path: entry.path, reason: outcome.reason });
  }
  opts.cfg.installs = opts.cfg.installs.filter(e => !removedEntries.has(e));
  if (opts.cfg.installs.length === 0 && opts.cfg.bindings.length === 0 && !opts.keepConfig) {
    removeConfigFile(file);
    return { removed, skipped, config: 'deleted' };
  }
  writeConfig(opts.cfg, file);
  return { removed, skipped, config: opts.cfg.installs.length > 0 ? 'updated' : 'kept' };
}

function removeEntry(entry: LedgerEntry, env: NodeJS.ProcessEnv, url?: string): { removed: boolean; reason: string } {
  const abs = absolutePlannedPath(entry.path, { env, repoRoot: entry.repoRoot });
  if (entry.part === 'mcp' && !safeFile(entry.repoRoot ?? homeDir(env), abs)) return { removed: false, reason: 'unsafe-path' };
  if (entry.part === 'skills' && !safeFile(entry.repoRoot ?? homeDir(env), abs)) {
    return { removed: false, reason: 'unsafe-skill-path' };
  }
  let text: string;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch {
    return { removed: false, reason: 'missing' };
  }
  if (entry.action === 'write') {
    if (entry.marker && !text.includes(entry.marker)) return { removed: false, reason: 'not-ours' };
    if (entry.part === 'skills' && entry.skillHash !== skillHash(text))
      return { removed: false, reason: entry.skillHash ? 'locally-edited' : 'unverified-skill' };
    fs.rmSync(abs, { force: true });
    if (entry.repoRoot && entry.scope === 'project' &&
        (entry.part === 'skills' || entry.part === 'hooks' || entry.part === 'memory-hooks')) {
      removeGitExclude(entry.repoRoot, excludePath(entry.part, entry.path));
    }
    return { removed: true, reason: '' };
  }
  if (!entry.marker) return { removed: false, reason: 'no-marker' };
  if (entry.part === 'mcp') {
    try {
      const current = readServer(text, entry.harness, entry.marker);
      if (!current) return { removed: false, reason: 'no-entry' };
      if (!entry.mcp && (!url || endpoint(current) !== normalizeUrl(url) + '/v1/mcp'))
        return { removed: false, reason: 'endpoint-changed' };
      if (entry.mcp && fingerprint(current) !== entry.mcp.hash) return { removed: false, reason: 'locally-edited' };
      const adopted = entry.mcp?.adopted;
      const original = adopted && { ...current };
      if (adopted && original) {
        for (const field of adopted.fields) delete original[field];
        Object.assign(original, adopted.previous);
      }
      if (!original || fingerprint(original) !== fingerprint(current)) {
        const next = editServer(text, entry.harness, entry.marker, original, entry.mcp?.originalTable);
        fs.writeFileSync(abs, next);
      }
      return { removed: true, reason: '' };
    } catch {
      return { removed: false, reason: 'unsafe-edit' };
    }
  }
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
