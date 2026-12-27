import type { CaptureKitResponse, McpConnectionInfo } from '@knowledge/contracts';
import type { HarnessScope, Os } from '@knowledge/setup/harness';
import { ApiClient, ApiError } from './api.js';
import { applyChange, entryKey, mergeLedger, planChange, readIfPresent, type ChangeResult } from './apply.js';
import { writeConfig, type ConfigFile, type ClientScopes, type MemoryHookMode, type Profile } from './config.js';
import { readServer } from './mcp-file.js';
import { CliError } from './errors.js';
import { excludeFile } from './git.js';
import { configPath, homeDir, safeFile } from './paths.js';
import { planHarness, type ContentProvider, type HarnessPlan, type Refusal } from './plan.js';

export interface InstallInput {
  cfg: ConfigFile;
  profileName: string;
  /** Effective profile (environment overrides applied) — what the requests use. */
  profile: Profile;
  env: NodeJS.ProcessEnv;
  cliVersion: string;
  os: Os;
  harnesses: string[];
  clients?: Record<string, ClientScopes>;
  mcpScope: HarnessScope | null;
  skillsScope: HarnessScope | null;
  hooksScope: HarnessScope | null;
  /** The verified bytes for a single harness, never fetched again during planning. */
  lockedFiles?: { path: string; content: string }[];
  skillForm: 'stack' | 'single';
  kit: boolean;
  /** Memory hooks (#1783); `off` installs none. */
  memory: MemoryHookMode;
  repoRoot: string | null;
  confirm?: (report: InstallReport) => Promise<boolean>;
  force: boolean;
  dryRun: boolean;
  api: ApiClient;
  connection: McpConnectionInfo;
}

export interface HarnessReport {
  harness: string;
  changes: ChangeResult[];
  notes: string[];
  refused: Refusal[];
}

export interface InstallReport {
  profile: string;
  url: string;
  os: Os;
  dryRun: boolean;
  server: McpConnectionInfo | null;
  harnesses: HarnessReport[];
  counts: { add: number; replace: number; unchanged: number; skipped: number };
}

/** Load the skill and kit renders once per content kind, however many harnesses share them. */
function contentProvider(api: ApiClient, locked?: InstallInput['lockedFiles']): ContentProvider {
  const stacks = new Map<'claude' | 'agents', Promise<{ path: string; content: string }[]>>();
  let single: Promise<string> | null = null;
  const kits = new Map<string, Promise<CaptureKitResponse>>();
  return {
    async skillStack(dir) {
      if (locked) return locked;
      let pending = stacks.get(dir);
      if (!pending) {
        pending = api.skills(dir).then((stack) => stack.files.map((f) => ({ path: f.path, content: f.content })));
        stacks.set(dir, pending);
      }
      return pending;
    },
    skill() {
      single ??= api.skill();
      return single;
    },
    captureKit(client) {
      let pending = kits.get(client);
      if (!pending) {
        pending = api.captureKit(client);
        kits.set(client, pending);
      }
      return pending;
    },
  };
}

/**
 * The whole install: fetch the connection and the per-caller renders, plan
 * each harness through the shared engine, diff every file against what is on
 * disk, write what changed (unless `--dry-run`) and record the ledger.
 */
export async function runInstall(input: InstallInput): Promise<InstallReport> {
  const url = input.profile.url;
  if (!url) throw new CliError('no server URL in this profile: pass --url or run knowledge init');
  if (input.harnesses.length === 0) throw new CliError('no harness chosen: pass --harness <id> or run knowledge init');
  const { api, connection } = input;
  const locked = input.lockedFiles;
  const provider = contentProvider(api, locked);
  const harnesses: HarnessReport[] = [];
  const results: ChangeResult[] = [];
  const options = { force: input.force, dryRun: input.dryRun, cliVersion: input.cliVersion, profile: input.profileName };
  const initial = new Map<string, string | null>();
  const planned = new Map<string, string>();
  const hashes = new Map(input.cfg.installs.filter(e => e.profile === input.profileName).map(e => [entryKey(e), e.skillHash]));
  for (const harness of input.harnesses) {
    const scopes = input.clients?.[harness];
    const plan: HarnessPlan = await planHarness({
      harness,
      os: input.os,
      connection,
      signIn: input.profile.defaults?.signIn ?? 'key',
      apiKey: input.profile.apiKey ?? null,
      provider,
      mcp: scopes?.mcp === undefined ? input.mcpScope : scopes.mcp,
      skills: scopes?.skills === undefined ? input.skillsScope : scopes.skills,
      hooks: input.hooksScope,
      skill: input.skillForm,
      kit: input.kit,
      memory: input.memory,
      profileWorkspaceId: input.profile.workspaceId ?? null,
      repoRoot: input.repoRoot,
      env: input.env,
    });
    if (locked) {
      if (plan.refused.length || plan.changes.length !== locked.length) throw new CliError('unsupported skill lock target');
      if (input.skillsScope === 'project' && input.repoRoot) {
        const exclude = excludeFile(input.repoRoot);
        if (!exclude || !safeFile(input.repoRoot, exclude)) throw new CliError('unsafe Git exclude path');
      }
    }
    // Compose shared files in memory so the confirmation and the writes see the same plan.
    const changes = plan.changes.map(change => {
      if ((locked || change.part === 'mcp') && !safeFile(change.repoRoot ?? homeDir(input.env), change.absPath)) {
        throw new CliError(`unsafe ${locked ? "skill" : "MCP"} path: ${change.path}`);
      }
      const file = change.absPath;
      if (!initial.has(file)) initial.set(file, readIfPresent(file));
      const existing = planned.get(file) ?? initial.get(file)!;
      if (change.part === 'mcp' && change.marker) {
        const owned = input.cfg.installs.filter(e => entryKey(e) === entryKey(change));
        if (owned.some(e => e.profile !== input.profileName || e.mcp)) {
          return { ...change, kind: 'skipped' as const, reason: 'managed-use-mcp-update' };
        }
        if (!owned.length && existing) {
          try {
            if (readServer(existing, harness, change.marker)) {
              return { ...change, kind: 'skipped' as const, reason: 'unmanaged-use-migrate' };
            }
          } catch {
            return { ...change, kind: 'skipped' as const, reason: 'unreadable-config' };
          }
        }
      }
      const result = planChange(change, input.force, hashes.get(entryKey(change)), Boolean(locked), existing);
      if (result.desired !== undefined) planned.set(file, result.desired);
      return result;
    });
    results.push(...changes);
    harnesses.push({ harness, changes, notes: plan.notes, refused: plan.refused });
  }
  const counts = { add: 0, replace: 0, unchanged: 0, skipped: 0 };
  for (const result of results) counts[result.kind] += 1;
  const report = { profile: input.profileName, url, os: input.os, dryRun: input.dryRun, server: connection, harnesses, counts };
  const writes = locked ? results.filter(r => r.kind === 'add' || r.kind === 'replace') : results;
  if (!input.dryRun && (!locked || writes.length)) {
    if (input.confirm && !await input.confirm(report)) throw new CliError('cancelled', 130);
    for (const [file, original] of initial) {
      if (readIfPresent(file) !== original) throw new CliError('File changed during setup. Please retry.');
    }
    for (const result of writes) applyChange(result, options);
    input.cfg.installs = mergeLedger(input.cfg.installs, writes, options);
    writeConfig(input.cfg, configPath(input.env));
  }
  return report;
}

export async function connectionOf(api: ApiClient): Promise<McpConnectionInfo> {
  try {
    return await api.connection();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      throw new CliError(
        'the server refused the API key (401). Set KNOWLEDGE_API_KEY, pass --api-key, or run `knowledge init --auth browser`.',
      );
    }
    if (err instanceof ApiError && err.status === 200) {
      throw new CliError('Unexpected discovery response. Check --api-base including any REST prefix such as /api.');
    }
    throw new CliError('Could not verify the MCP connection. Check the server URL and key with knowledge doctor.');
  }
}
