import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SkillLearningMode } from '@knowledge/contracts';
import type { HarnessScope, Os } from '@knowledge/setup/harness';
import { CliError } from './errors.js';
import { configPath } from './paths.js';

/**
 * `~/.config/knowledge/config.json` (0600): the profiles the CLI connects
 * with and the ledger of what it wrote where. The ledger is what makes
 * `uninstall` trustworthy and `doctor` able to name what drifted.
 */
export const CONFIG_VERSION = 1;
export const DEFAULT_PROFILE = 'default';

export type KnowledgeScope = 'all' | 'workspace' | 'project';

/** How the installed memory hooks behave (#1783): act, nudge the agent, or stay off. */
export const MEMORY_HOOK_MODES = ['auto', 'nudge', 'off'] as const;
export type MemoryHookMode = (typeof MEMORY_HOOK_MODES)[number];

/** The memory hook mode a profile carries; `nudge` when it carries none (#1783). */
export function memoryModeOf(profile: Profile): MemoryHookMode {
  const mode = profile.defaults?.memory;
  return mode && (MEMORY_HOOK_MODES as readonly string[]).includes(mode) ? mode : 'nudge';
}

export interface InstallDefaults {
  os?: Os;
  knowledge?: KnowledgeScope;
  mcp?: HarnessScope;
  hooks?: HarnessScope;
  skills?: HarnessScope;
  skill?: 'stack' | 'single';
  signIn?: 'key' | 'oauth';
  kit?: boolean;
  memory?: MemoryHookMode;
  skillLearning?: SkillLearningMode;
}

export interface Profile {
  /** Deployment root, e.g. `https://knowledge.hrustalq.dev` (no trailing slash). */
  url?: string;
  /** The workspace the key is pinned to, or null for every workspace the person reaches. */
  workspaceId?: string;
  /** Default project for capture/memory filing. */
  projectId?: string;
  agentKey?: string;
  /** Legacy values. Neither is trusted as a destination for session memory. */
  bankId?: string;
  hookBankId?: string;
  apiKey?: string;
  /** The harnesses last installed for, so `install` with no `--harness` re-applies the same set. */
  harnesses?: string[];
  defaults?: InstallDefaults;
}

export type LedgerPart = 'mcp' | 'skills' | 'hooks' | 'kit' | 'memory-hooks';

export interface LedgerEntry {
  profile: string;
  harness: string;
  part: LedgerPart;
  scope: HarnessScope;
  /** Portable spelling (`~/.claude.json` or `.mcp.json`). */
  path: string;
  /** Absolute repository root for a project-scope file, so a run from a subdirectory still finds it. */
  repoRoot: string | null;
  action: 'write' | 'merge-json' | 'upsert-toml';
  /** What proves the file (or the entry in it) is ours: a skill marker, the MCP server name, the hook file name. */
  marker: string | null;
  skillStamp: string | null;
  skillHash?: string;
  kitVersion: number | null;
  cliVersion: string;
  writtenAt: string;
}

export interface ConfigFile {
  version: number;
  activeProfile: string;
  profiles: Record<string, Profile>;
  installs: LedgerEntry[];
}

export function emptyConfig(): ConfigFile {
  return { version: CONFIG_VERSION, activeProfile: DEFAULT_PROFILE, profiles: {}, installs: [] };
}

export function readConfig(file: string = configPath()): ConfigFile {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyConfig();
    throw new CliError(`cannot read ${file}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliError(`${file} is not valid JSON; fix or remove it and run again`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new CliError(`${file} is not a config object`);
  const raw = parsed as Partial<ConfigFile>;
  if (typeof raw.version === 'number' && raw.version > CONFIG_VERSION) {
    throw new CliError(`${file} was written by a newer CLI (config version ${raw.version}, this CLI understands ${CONFIG_VERSION})`);
  }
  return {
    version: CONFIG_VERSION,
    activeProfile: typeof raw.activeProfile === 'string' && raw.activeProfile ? raw.activeProfile : DEFAULT_PROFILE,
    profiles: typeof raw.profiles === 'object' && raw.profiles !== null ? raw.profiles : {},
    installs: Array.isArray(raw.installs) ? raw.installs : [],
  };
}

/** Written 0600 in a 0700 directory: the file holds the API key. */
export function writeConfig(cfg: ConfigFile, file: string = configPath()): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ ...cfg, version: CONFIG_VERSION }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

export function removeConfigFile(file: string = configPath()): void {
  fs.rmSync(file, { force: true });
  const dir = path.dirname(file);
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {
    // The directory is shared with other tools; leave it when it is not empty or cannot be read.
  }
}

/** The file's permission bits, or null when it does not exist. */
export function configMode(file: string = configPath()): number | null {
  try {
    return fs.statSync(file).mode & 0o777;
  } catch {
    return null;
  }
}

export interface ResolvedProfile {
  name: string;
  /** Effective values: the stored profile with the environment overrides applied. */
  profile: Profile;
  overrides: { url: boolean; apiKey: boolean };
}

/**
 * The profile a command acts for: `--profile`, then `KNOWLEDGE_PROFILE`, then
 * the config's active profile. `KNOWLEDGE_URL` and `KNOWLEDGE_API_KEY`
 * override the stored values without being written back.
 */
export function resolveProfile(
  cfg: ConfigFile,
  env: NodeJS.ProcessEnv = process.env,
  flagProfile?: string,
): ResolvedProfile {
  const name = flagProfile || env.KNOWLEDGE_PROFILE || cfg.activeProfile || DEFAULT_PROFILE;
  const stored = cfg.profiles[name] ?? {};
  const profile: Profile = { ...stored };
  const overrides = { url: false, apiKey: false };
  if (env.KNOWLEDGE_URL) {
    profile.url = env.KNOWLEDGE_URL;
    overrides.url = true;
  }
  if (env.KNOWLEDGE_API_KEY) {
    profile.apiKey = env.KNOWLEDGE_API_KEY;
    overrides.apiKey = true;
  }
  return { name, profile, overrides };
}

/** The profile as stored (no environment overrides) so a save never persists one. */
export function storedProfile(cfg: ConfigFile, name: string): Profile {
  return { ...cfg.profiles[name] };
}

export function putProfile(cfg: ConfigFile, name: string, profile: Profile): void {
  cfg.profiles[name] = profile;
}

/** Read a dotted key of a profile (`defaults.mcp`, `url`, …). */
export function getProfileValue(profile: Profile, key: string): unknown {
  let cursor: unknown = profile;
  for (const part of key.split('.')) {
    if (typeof cursor !== 'object' || cursor === null) return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

/** Set a dotted key of a profile; `null`/`''` clears it. `defaults.*` keeps its value's type. */
export function setProfileValue(profile: Profile, key: string, value: string): void {
  const parts = key.split('.');
  if (key === 'url' || key === 'workspaceId' || key === 'bankId') delete profile.hookBankId;
  if (key === 'url') {
    profile.url = value.replace(/\/+$/, '');
    return;
  }
  if (!['workspaceId', 'projectId', 'agentKey', 'bankId', 'apiKey', 'defaults'].includes(parts[0]!)) {
    throw new CliError(`unknown profile key: ${key} (known: url, workspaceId, projectId, agentKey, bankId, apiKey, defaults.*)`);
  }
  const clear = value === '' || value === 'null';
  if (parts.length === 1) {
    (profile as Record<string, unknown>)[parts[0]!] = clear ? undefined : value;
    return;
  }
  if (parts[0] !== 'defaults' || parts.length !== 2) throw new CliError(`unknown profile key: ${key}`);
  const defaults = (profile.defaults ??= {});
  (defaults as Record<string, unknown>)[parts[1]!] = clear ? undefined : coerceDefault(parts[1]!, value);
}

function coerceDefault(key: string, value: string): unknown {
  if (key === 'kit') return value === 'true' || value === 'yes';
  return value;
}
