import type { CaptureKitResponse, McpConnectionInfo } from '@knowledge/contracts';
import type { HarnessScope, Os } from '@knowledge/setup/harness';
import { ApiClient, ApiError } from './api.js';
import { applyChange, mergeLedger, planChange, type ChangeResult } from './apply.js';
import { writeConfig, type ConfigFile, type MemoryHookMode, type Profile } from './config.js';
import type { MemoryHookKey } from './hook-install.js';
import { CliError } from './errors.js';
import { configPath } from './paths.js';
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
  mcpScope: HarnessScope | null;
  skillsScope: HarnessScope | null;
  hooksScope: HarnessScope | null;
  skillForm: 'stack' | 'single';
  kit: boolean;
  /** Memory hooks (#1783); `off` installs none. */
  memory: MemoryHookMode;
  repoRoot: string | null;
  force: boolean;
  dryRun: boolean;
  api?: ApiClient;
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
function contentProvider(api: ApiClient): ContentProvider {
  const stacks = new Map<'claude' | 'agents', Promise<{ path: string; content: string }[]>>();
  let single: Promise<string> | null = null;
  const kits = new Map<string, Promise<CaptureKitResponse>>();
  return {
    skillStack(dir) {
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
  const api = input.api ?? new ApiClient({ url, apiKey: input.profile.apiKey ?? null });
  const connection = await connectionOf(api);
  const keyInfo = await keyInfoOf(api, input.profile.apiKey ?? null);
  const provider = contentProvider(api);
  const harnesses: HarnessReport[] = [];
  const results: ChangeResult[] = [];
  for (const harness of input.harnesses) {
    const plan: HarnessPlan = await planHarness({
      harness,
      os: input.os,
      connection,
      signIn: input.profile.defaults?.signIn ?? 'key',
      apiKey: input.profile.apiKey ?? null,
      provider,
      mcp: input.mcpScope,
      skills: input.skillsScope,
      hooks: input.hooksScope,
      skill: input.skillForm,
      kit: input.kit,
      memory: input.memory,
      key: keyInfo,
      profileWorkspaceId: input.profile.workspaceId ?? null,
      repoRoot: input.repoRoot,
      env: input.env,
    });
    const changes = plan.changes.map((change) => {
      const result = planChange(change, input.force);
      applyChange(result, {
        force: input.force,
        dryRun: input.dryRun,
        cliVersion: input.cliVersion,
        profile: input.profileName,
      });
      return result;
    });
    results.push(...changes);
    harnesses.push({ harness, changes, notes: plan.notes, refused: plan.refused });
  }
  if (!input.dryRun) {
    input.cfg.installs = mergeLedger(input.cfg.installs, results, {
      force: input.force,
      dryRun: false,
      cliVersion: input.cliVersion,
      profile: input.profileName,
    });
    writeConfig(input.cfg, configPath(input.env));
  }
  const counts = { add: 0, replace: 0, unchanged: 0, skipped: 0 };
  for (const result of results) counts[result.kind] += 1;
  return { profile: input.profileName, url, os: input.os, dryRun: input.dryRun, server: connection, harnesses, counts };
}

/** Which key is in use: whether it is workspace-pinned and whether it is limited to MCP toolsets. */
async function keyInfoOf(api: ApiClient, apiKey: string | null): Promise<MemoryHookKey | null> {
  if (!apiKey) return null;
  try {
    const { keys } = await api.apiKeys();
    const current = keys.find((k) => k.prefix && apiKey.startsWith(k.prefix));
    return current ? { workspaceId: current.workspaceId, toolsets: current.toolsets } : null;
  } catch {
    return null;
  }
}

async function connectionOf(api: ApiClient): Promise<McpConnectionInfo> {
  try {
    return await api.connection();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      throw new CliError(
        'the server refused the API key (401). Set KNOWLEDGE_API_KEY, pass --api-key, or run `knowledge init --auth browser`.',
      );
    }
    throw new CliError(err instanceof Error ? err.message : String(err));
  }
}
