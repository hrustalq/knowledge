import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SkillLearningMode } from '@knowledge/contracts';
import type { HarnessScope, Os } from '@knowledge/setup/harness';
import { normalizeUrl } from './api.js';
import { CliError } from './errors.js';
import { canonicalDirectory, configPath } from './paths.js';

/**
 * `~/.config/knowledge/config.json` (0600): profiles, directory bindings
 * and the ledger of what the CLI wrote where. The ledger is what makes
 * `uninstall` trustworthy and `doctor` able to name what drifted.
 */
export const CONFIG_VERSION = 2;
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

export interface ClientScopes {
  mcp?: HarnessScope | null;
  skills?: HarnessScope | null;
}

export interface InstallDefaults {
  clients?: Record<string, ClientScopes>;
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
  /** REST API base, including any deployment prefix (no trailing slash). */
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
  /** A managed server can be restored to its pre-adoption state on uninstall. */
  mcp?: {
    hash: string;
    signIn: 'key' | 'oauth';
    origin: string;
    adopted?: { fields: string[]; previous: Record<string, unknown> };
    originalTable?: string;
  };
}

export interface DirectoryBinding {
  root: string;
  profile: string;
  workspaceId: string;
  projectId: string;
}

export type DirectoryMatch =
  | { kind: 'matched'; binding: DirectoryBinding }
  | { kind: 'stale'; binding: DirectoryBinding }
  | { kind: 'invalid-directory' }
  | { kind: 'unmatched' };

export function isStaleBinding({ root }: DirectoryBinding): boolean {
  const real = canonicalDirectory(root);
  return real === null || path.relative(root, real) !== '';
}

function ancestors(directory: string): string[] {
  const dirs = [directory];
  for (;;) {
    const parent = path.dirname(directory);
    if (parent === directory) return dirs;
    dirs.push(parent);
    directory = parent;
  }
}

export function matchDirectoryBinding(bindings: readonly DirectoryBinding[], directory: string): DirectoryMatch {
  if (!path.isAbsolute(directory)) return { kind: 'invalid-directory' };
  const real = canonicalDirectory(directory);
  const at = (dir: string) => bindings.find(({ root }) => path.relative(root, dir) === '');

  // A single realpath can skip a stale root in the middle of a chain of aliases.
  // Check each spelling before following its first link. Only the final path can select a target.
  let route = directory;
  for (let hops = 0; bindings.length && route !== real; hops++) {
    const dirs = ancestors(route);
    for (const dir of dirs) {
      const binding = at(dir);
      if (binding && isStaleBinding(binding)) return { kind: 'stale', binding };
    }
    // Bound the walk even if links form a cycle or change during lookup.
    if (hops >= 40) return { kind: 'invalid-directory' };
    try {
      const link = dirs.reverse().find(dir => fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink());
      if (!link) break;
      route = path.resolve(path.dirname(link), fs.readlinkSync(link), path.relative(link, route));
    } catch {
      return { kind: 'invalid-directory' };
    }
  }
  if (!real) return { kind: 'invalid-directory' };
  for (const dir of ancestors(real)) {
    const binding = at(dir);
    if (binding) return { kind: isStaleBinding(binding) ? 'stale' : 'matched', binding };
  }
  return { kind: 'unmatched' };
}

export interface ConfigFile {
  version: number;
  activeProfile: string;
  profiles: Record<string, Profile>;
  installs: LedgerEntry[];
  bindings: DirectoryBinding[];
  scanRoots?: string[];
}

export function emptyConfig(): ConfigFile {
  return { version: 1, activeProfile: DEFAULT_PROFILE, profiles: {}, installs: [], bindings: [] };
}

/** Reject invalid children before they can expose a parent. Never re-resolve a stored root on save. */
function checkBindings(bindings: DirectoryBinding[], file: string): void {
  if (!Array.isArray(bindings)) throw new CliError(`${file}: bindings must be an array`);
  const fields = ['root', 'profile', 'workspaceId', 'projectId'] as const;
  const roots = new Map<string, number>();
  for (const [index, binding] of bindings.entries()) {
    const location = `${file}: bindings[${index}]`;
    for (const field of fields) {
      const value = binding?.[field];
      if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
        throw new CliError(`${location} needs a non-empty ${field} string`);
      }
    }
    if (Object.keys(binding).length !== fields.length) throw new CliError(`${location} has unexpected fields`);
    const { root } = binding;
    if (!path.isAbsolute(root) || path.resolve(root) !== root) {
      throw new CliError(`${location} needs a normalized absolute root`);
    }
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    const previous = roots.get(key);
    if (previous !== undefined) throw new CliError(`${location} has a duplicate root with bindings[${previous}]`);
    roots.set(key, index);
  }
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
  const { bindings = [] } = raw;
  checkBindings(bindings, file);
  if (raw.scanRoots !== undefined && (!Array.isArray(raw.scanRoots) || raw.scanRoots.some(root =>
    typeof root !== 'string' || !path.isAbsolute(root) || root !== path.normalize(root)))) {
    throw new CliError('Invalid saved scan folders');
  }
  return {
    ...raw,
    version: raw.version ?? 1,
    activeProfile: typeof raw.activeProfile === 'string' && raw.activeProfile ? raw.activeProfile : DEFAULT_PROFILE,
    profiles: typeof raw.profiles === 'object' && raw.profiles !== null ? raw.profiles : {},
    installs: Array.isArray(raw.installs) ? raw.installs : [],
    bindings,
  };
}

/** Written 0600 in a 0700 directory: the file holds the API key. */
export function writeConfig(cfg: ConfigFile, file: string = configPath()): void {
  checkBindings(cfg.bindings, file);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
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
    const url = normalizeUrl(value);
    if (profile.apiKey && (!profile.url || normalizeUrl(profile.url) !== url)) {
      throw new CliError('Use a separate profile or clear the stored API key before changing servers.');
    }
    profile.url = url;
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
