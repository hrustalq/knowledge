import * as fs from 'node:fs';
import { parse as parseToml } from 'smol-toml';
import type { McpConnectionInfo } from '@knowledge/contracts';
import { skillHash } from './apply.js';
import { ApiClient, ApiError } from './api.js';
import type { ConfigFile, LedgerEntry, MemoryHookMode, Profile } from './config.js';
import { configMode } from './config.js';
import { memoryDestination, MEMORY_HOOK_MARKER, memoryHookEventNames, memoryRefusalReason } from './hook-install.js';
import { absolutePlannedPath, configPath } from './paths.js';
import { validateTarget, type ResolvedTarget } from './target.js';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';

export interface Check {
  id: string;
  status: CheckStatus;
  message: string;
  details?: Record<string, unknown>;
}

export interface DoctorReport {
  ok: boolean;
  configFile: string;
  profile: string;
  url: string | null;
  checks: Check[];
}

export interface DoctorOptions {
  cfg: ConfigFile;
  target: ResolvedTarget;
  env: NodeJS.ProcessEnv;
  harnessFilter?: string[];
  fetch?: typeof globalThis.fetch;
}

interface LiveState {
  connection?: McpConnectionInfo;
  destination?: Awaited<ReturnType<typeof memoryDestination>>;
}

/** Everything `doctor` looks at: the config file, the server, and what the ledger says is installed. */
export async function runDoctor(opts: DoctorOptions): Promise<DoctorReport> {
  const configFile = configPath(opts.env);
  const checks: Check[] = [];
  const { name, profile, directory, matchedRoot, sources } = opts.target;
  const url = profile.url ?? null;
  checks.push(...checkConfig(configFile), checkProfile(name, profile, configFile));
  if (!url) {
    checks.push({ id: 'server', status: 'fail', message: 'no server URL: pass --url or set KNOWLEDGE_URL' });
    return finish(configFile, name, url, checks);
  }

  // All-workspace installations have no session target. Keep their general diagnostics.
  const verified = profile.workspaceId ? await validateTarget(opts.target, 'read', { fetch: opts.fetch }) : null;
  const api = verified?.ok ? verified.api : new ApiClient({ url, apiKey: profile.apiKey, fetch: opts.fetch, redirect: 'error' });
  const discovered = verified ? verified.connection : await api.connection().catch(() => undefined);
  const connection = discovered?.url === url + '/v1/mcp' && discovered.skill && Array.isArray(discovered.tools) ? discovered : undefined;
  const state: LiveState = { connection };
  checks.push(await checkServer(api));
  checks.push(connection?.memory?.mcpOnly
    ? { id: 'auth', status: 'ok', message: 'authenticated for MCP only' }
    : await checkAuth(api, profile.apiKey ?? null));
  if (verified) {
    const project = profile.projectId ?? 'no project pin';
    const source = sources.profile === 'binding' ? matchedRoot : sources.profile;
    checks.push({
      id: 'target', status: verified.ok ? 'ok' : 'fail',
      message: `${source} → ${profile.workspaceId} / ${project}${verified.ok ? '' : '. ' + verified.error.message}`,
      details: { matchedRoot, sources, workspaceId: profile.workspaceId, projectId: profile.projectId ?? null },
    });
  }
  if (verified && !verified.ok) {
    const reason = memoryRefusalReason({ access: connection?.memory, profileWorkspaceId: profile.workspaceId, mode: profile.defaults?.memory ?? 'nudge' });
    state.destination = { reason: reason ?? verified.error.message };
  } else {
    state.destination = await memoryDestination(api, connection?.memory, profile, directory, verified?.session);
  }
  checks.push(checkConnection(connection), checkKey(state), checkMemory(state, profile), learnedSkillsCheck(connection));
  checks.push(...checkHarnesses(opts, state));
  return finish(configFile, name, url, checks);
}

function finish(configFile: string, profile: string, url: string | null, checks: Check[]): DoctorReport {
  return { ok: checks.every((c) => c.status !== 'fail'), configFile, profile, url, checks };
}

function checkConfig(configFile: string): Check[] {
  const mode = configMode(configFile);
  if (mode === null) {
    return [{ id: 'config', status: 'fail', message: `no config at ${configFile} (run knowledge init)` }];
  }
  if (mode & 0o077) {
    return [
      {
        id: 'config',
        status: 'fail',
        message: `${configFile} is readable by other users (mode ${mode.toString(8)}); run chmod 600`,
        details: { mode: `0${mode.toString(8)}` },
      },
    ];
  }
  return [{ id: 'config', status: 'ok', message: `${configFile} (mode 0${mode.toString(8)})`, details: { mode: `0${mode.toString(8)}` } }];
}

function checkProfile(name: string, profile: Profile, configFile: string): Check {
  if (!profile.url) {
    return { id: 'profile', status: 'fail', message: `profile "${name}" has no url (set it with knowledge config set url <url>)` };
  }
  const extra = profile.workspaceId ? ` workspace ${profile.workspaceId}` : ' all workspaces';
  return { id: 'profile', status: 'ok', message: `profile "${name}" → ${profile.url}${extra}`, details: { profile: name, url: profile.url, configFile } };
}

async function checkServer(api: ApiClient): Promise<Check> {
  const ok = await api.health();
  return ok
    ? { id: 'server', status: 'ok', message: `${api.base} answers /healthz` }
    : { id: 'server', status: 'fail', message: `cannot reach ${api.base}` };
}

async function checkAuth(api: ApiClient, apiKey: string | null): Promise<Check> {
  try {
    const me = await api.whoami();
    return {
      id: 'auth',
      status: 'ok',
      message: `authenticated as ${me.displayName} <${me.email}> (${me.mode})`,
      details: { mode: me.mode, userId: me.userId, workspaces: me.memberships.length },
    };
  } catch (err) {
    const hint =
      apiKey === null
        ? 'no key was used: set KNOWLEDGE_API_KEY or run knowledge init'
        : err instanceof ApiError && err.status === 401
          ? 'the key was refused (401); mint a new one or run knowledge init'
          : 'could not verify the key. Check the server URL and access.';
    return { id: 'auth', status: 'fail', message: hint, details: { status: err instanceof ApiError ? err.status : 0 } };
  }
}

function checkConnection(connection?: McpConnectionInfo): Check {
  if (!connection) return { id: 'connection', status: 'fail', message: 'could not verify the MCP connection. Check the server URL and key.' };
  return {
    id: 'connection',
    status: 'ok',
    message: `${connection.serverName} → ${connection.url} (auth ${connection.authMode}, server ${connection.version}, ${connection.tools.length} tools)`,
    details: {
      serverName: connection.serverName,
      url: connection.url,
      authMode: connection.authMode,
      oauth: connection.oauth,
      version: connection.version,
      skillStamp: connection.skill.stamp,
      kitVersion: connection.skill.kitVersion,
      tools: connection.tools.length,
    },
  };
}

export function learnedSkillsCheck(connection?: McpConnectionInfo): Check {
  const id = 'learned-skills';
  if (!connection) return { id, status: 'skip', message: 'Could not verify access. Learned skills require a live MCP connection.' };
  const offered = ['knowledge_list_skills', 'knowledge_load_skill'].every(name => connection.tools.some(tool => tool.name === name));
  return offered
    ? { id, status: 'ok', message: 'MCP offers learned skills on demand. The platform playbook contains no learned procedures.' }
    : { id, status: 'warn', message: 'Learned skills unavailable. Check the server version and the key’s agents toolset.' };
}

function checkKey({ connection }: LiveState): Check {
  if (connection?.authMode === 'none') return { id: 'key', status: 'skip', message: 'development server' };
  const key = connection?.memory;
  if (!key?.scope) return { id: 'key', status: 'warn', message: 'could not verify the current key' };
  const { scope, workspaceId, mcpOnly } = key;
  const pin = workspaceId ? `pinned to workspace ${workspaceId}` : 'not pinned to a workspace';
  return { id: 'key', status: workspaceId ? 'ok' : 'warn', message: `${scope}, ${pin}${mcpOnly ? ', MCP only' : ''}`, details: { scope, workspaceId, mcpOnly } };
}

function checkMemory({ connection, destination }: LiveState, profile: Profile): Check {
  const access = connection?.memory;
  const reason = destination?.reason ?? memoryRefusalReason({ access, profileWorkspaceId: profile.workspaceId ?? null, mode: 'auto' });
  const direct = access?.access ? `MCP bank access: ${access.access}` : 'MCP bank access unavailable';
  const message = [direct, destination?.message, reason].filter(Boolean).join(' ');
  const details = {
    scope: access?.scope, workspaceId: access?.workspaceId, mcpOnly: access?.mcpOnly,
    access: access?.access, reason: access?.reason, auto: access?.auto, destination,
  };
  return { id: 'memory', status: reason ? 'warn' : 'ok', message, details };
}

function checkHarnesses(opts: DoctorOptions, state: LiveState): Check[] {
  const checks: Check[] = [];
  const entries = opts.cfg.installs.filter((e) => e.profile === opts.target.name);
  const harnesses = new Set<string>(opts.harnessFilter ?? []);
  for (const e of entries) harnesses.add(e.harness);
  for (const harness of harnesses) {
    const mine = entries.filter((e) => e.harness === harness);
    if (mine.length === 0) {
      checks.push({ id: `harness:${harness}`, status: 'warn', message: 'not installed (run knowledge install --harness ' + harness + ')' });
      continue;
    }
    checks.push(...checkHarness(harness, mine, state, opts.env, opts.target.profile));
  }
  return checks;
}

function checkHarness(
  harness: string,
  entries: LedgerEntry[],
  state: LiveState,
  env: NodeJS.ProcessEnv,
  profile: Profile,
): Check[] {
  const out: Check[] = [];
  const connection = state.connection;
  for (const entry of entries.filter((e) => e.part === 'mcp')) {
    out.push(checkMcpEntry(entry, connection, env));
  }
  const skills = entries.filter((e) => e.part === 'skills');
  if (skills.length > 0) out.push(checkSkillsCheck(harness, skills, connection, env));
  const kit = entries.filter((e) => e.part === 'kit');
  if (kit.length > 0) out.push(checkKit(harness, kit, connection, env));
  const memoryHooks = entries.filter((e) => e.part === 'memory-hooks');
  if (memoryHooks.length > 0) {
    const mode = profile.defaults?.memory ?? 'nudge';
    const check = checkMemoryHooks(harness, memoryHooks, mode, env);
    const reason = state.destination?.reason ?? memoryRefusalReason({ access: connection?.memory, profileWorkspaceId: profile.workspaceId ?? null, mode });
    out.push(check.status === 'ok' && reason ? { ...check, status: 'fail', message: reason } : check);
  }
  return out;
}

/** Whether the installed memory hooks are there and match the profile's memory mode (#1783). */
function checkMemoryHooks(harness: string, entries: LedgerEntry[], mode: MemoryHookMode, env: NodeJS.ProcessEnv): Check {
  const id = `memory-hooks:${harness}:${entries[0]!.scope}`;
  for (const entry of entries) {
    if (readText(absOf(entry, env)) === null) {
      return { id, status: 'fail', message: `${entry.path} is missing (run knowledge install)` };
    }
  }
  if (mode === 'off') {
    return {
      id,
      status: 'warn',
      message: `memory hooks are installed but memory mode is off (run knowledge uninstall --harness ${harness})`,
      details: { mode },
    };
  }
  const merge = entries.find((e) => e.action === 'merge-json');
  if (!merge) {
    return { id, status: 'fail', message: `the ledger holds no memory hooks file for ${harness} (run knowledge install)` };
  }
  const text = readText(absOf(merge, env));
  const hooks = hooksObject(text);
  if (hooks === null) {
    return { id, status: 'fail', message: `${merge.path} is not valid JSON (run knowledge install)` };
  }
  const expected = memoryHookEventNames(harness);
  const missing = expected.filter((event) => !JSON.stringify(hooks[event] ?? []).includes(MEMORY_HOOK_MARKER));
  if (missing.length > 0) {
    return {
      id,
      status: 'fail',
      message: `memory hooks missing ${missing.join(', ')} in ${merge.path} (run knowledge install)`,
      details: { missing, mode },
    };
  }
  return { id, status: 'ok', message: `memory hooks (${mode}) in ${merge.path}`, details: { mode, events: expected } };
}

/** The `hooks` object of a harness settings file, or null when the text is not a JSON object. */
function hooksObject(text: string | null): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text ?? '');
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const hooks = (parsed as Record<string, unknown>).hooks;
  return typeof hooks === 'object' && hooks !== null && !Array.isArray(hooks) ? (hooks as Record<string, unknown>) : {};
}

function absOf(entry: LedgerEntry, env: NodeJS.ProcessEnv): string | null {
  try {
    return absolutePlannedPath(entry.path, { env, repoRoot: entry.repoRoot });
  } catch {
    return null;
  }
}

function readText(file: string | null): string | null {
  if (!file) return null;
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function checkMcpEntry(entry: LedgerEntry, connection: McpConnectionInfo | undefined, env: NodeJS.ProcessEnv): Check {
  const id = `mcp:${entry.harness}:${entry.scope}`;
  const file = absOf(entry, env);
  const text = readText(file);
  if (text === null) return { id, status: 'fail', message: `${entry.path} is missing` };
  const found = entry.action === 'upsert-toml' ? tomlEntryUrl(text, entry.marker) : jsonEntryUrl(text, entry.marker);
  if (!found) return { id, status: 'fail', message: `no ${entry.marker} entry in ${entry.path}` };
  if (!connection) return { id, status: 'skip', message: `${entry.path} has ${entry.marker} (server unknown)` };
  if (found !== connection.url) {
    return {
      id,
      status: 'fail',
      message: `${entry.path} points at a different server. Expected ${connection.url} (run knowledge install)`,
      details: { server: connection.url, path: entry.path },
    };
  }
  return { id, status: 'ok', message: `${entry.path} → ${found}`, details: { path: entry.path, url: found } };
}

/** The `url`/`serverUrl` of the entry named `marker`, wherever in the JSON object it sits (max depth 3). */
export function jsonEntryUrl(text: string, marker: string | null): string | null {
  if (!marker) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const found = findEntry(parsed, marker, 3);
  if (found === undefined) return null;
  for (const key of ['url', 'serverUrl', 'server_url']) {
    const value = (found as Record<string, unknown>)[key];
    if (typeof value === 'string') return value;
  }
  return '';
}

function findEntry(value: unknown, marker: string, depth: number): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || depth < 0) return undefined;
  const record = value as Record<string, unknown>;
  if (marker in record) return record[marker];
  for (const inner of Object.values(record)) {
    const found = findEntry(inner, marker, depth - 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function tomlEntryUrl(text: string, marker: string | null): string | null {
  if (!marker) return null;
  let parsed: unknown;
  try {
    parsed = parseToml(text);
  } catch {
    return null;
  }
  // The table path ends in the marker: `mcp_servers.knowledge`.
  const stack: [string, unknown][] = [['', parsed]];
  while (stack.length) {
    const [path, node] = stack.pop()!;
    if (typeof node !== 'object' || node === null || Array.isArray(node)) continue;
    const record = node as Record<string, unknown>;
    if (path.split('.').pop() === marker && typeof record.url === 'string') return record.url;
    for (const [k, v] of Object.entries(record)) stack.push([path ? `${path}.${k}` : k, v]);
  }
  return null;
}

const STACK_STAMP = new RegExp('<\\!--\\s*knowledge-skill-stack v\\d+ stamp ([0-9a-f]+):');
const SINGLE_STAMP = /generated with stamp `([0-9a-f]+)`/;

/** The stamp an installed skill file carries, whatever form (stack marker comment or single-skill line). */
export function installedSkillStamp(text: string): string | null {
  return STACK_STAMP.exec(text)?.[1] ?? SINGLE_STAMP.exec(text)?.[1] ?? null;
}

function checkSkillsCheck(harness: string, entries: LedgerEntry[], connection: McpConnectionInfo | undefined, env: NodeJS.ProcessEnv): Check {
  const id = `skills:${harness}:${entries[0]!.scope}`;
  const stamps = new Set<string>();
  for (const entry of entries) {
    const text = readText(absOf(entry, env));
    if (text === null) return { id, status: 'fail', message: `${entry.path} is missing` };
    if (entry.skillHash && entry.skillHash !== skillHash(text))
      return { id, status: 'fail', message: `${entry.path} was edited locally. Back up your edits before replacing the platform playbook.` };
    const stamp = installedSkillStamp(text);
    if (stamp) stamps.add(stamp);
    else return { id, status: 'fail', message: `${entry.path} carries no skill stamp` };
  }
  if (!connection) return { id, status: 'skip', message: 'skill installed (server unknown)' };
  const want = connection.skill.stamp;
  const stale = [...stamps].filter((s) => s !== want);
  if (stale.length > 0) {
    return {
      id,
      status: 'fail',
      message: `skill stamp ${stale.join(', ')} differs from the server's ${want} (review a new skill lock if pinned, otherwise run knowledge install)`,
      details: { installed: [...stamps], server: want },
    };
  }
  return { id, status: 'ok', message: `skill stamp ${want}`, details: { installed: [...stamps], server: want } };
}

const KIT_VERSION = /Knowledge capture kit v(\d+)/;

function checkKit(harness: string, entries: LedgerEntry[], connection: McpConnectionInfo | undefined, env: NodeJS.ProcessEnv): Check {
  const id = `kit:${harness}:${entries[0]!.scope}`;
  for (const entry of entries) {
    const text = readText(absOf(entry, env));
    if (text === null) return { id, status: 'fail', message: `${entry.path} is missing` };
    if (entry.path.endsWith('.sh')) {
      const version = Number(KIT_VERSION.exec(text)?.[1] ?? NaN);
      if (!connection) return { id, status: 'skip', message: `capture kit v${Number.isNaN(version) ? '?' : version} installed (server unknown)` };
      const want = connection.skill.kitVersion;
      if (version !== want) {
        return {
          id,
          status: 'fail',
          message: `capture kit v${Number.isNaN(version) ? '?' : version} installed, the server has v${want} (run knowledge install)`,
          details: { installed: Number.isNaN(version) ? null : version, server: want },
        };
      }
      return { id, status: 'ok', message: `capture kit v${version}`, details: { installed: version, server: want } };
    }
  }
  return { id, status: 'ok', message: 'capture kit files present' };
}
