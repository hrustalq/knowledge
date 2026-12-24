import { API_KEY_SCOPES, type ApiKeyScope, type McpConnectionInfo } from '@knowledge/contracts';
import { ApiClient, normalizeUrl, type ApiOptions } from './api.js';
import type { Flags } from './args.js';
import { matchDirectoryBinding, type ConfigFile, type DirectoryMatch, type Profile } from './config.js';
import { CliError } from './errors.js';
import { MemoryApi } from './memory.js';

type ValueSource = 'flag' | 'env' | 'profile' | 'none';
type IdSource = 'flag' | 'binding' | 'profile' | 'none';

export interface ResolvedTarget {
  directory: string;
  matchedRoot: string | null;
  name: string;
  /** Private, effective values for this invocation only. Never print or persist this object. */
  profile: Profile;
  sources: {
    profile: 'flag' | 'env' | 'binding' | 'active';
    workspace: IdSource;
    project: IdSource;
    url: ValueSource;
    apiKey: ValueSource;
  };
}

function valueSource(flag?: string, env?: string, stored?: string): ValueSource {
  if (flag) return 'flag';
  if (env) return 'env';
  return stored ? 'profile' : 'none';
}

function idSource(flag: string | undefined, bound: boolean, stored?: string) {
  if (flag) return 'flag';
  if (bound) return 'binding';
  return stored ? 'profile' : 'none';
}

type TargetFlags = Pick<Flags, 'profile' | 'workspace' | 'project' | 'url' | 'apiKey'>;

/** Unmatched setup can create a profile. A matched directory must use an existing, verifiable connection. */
export function resolveSetupTarget(cfg: ConfigFile, directory: string, flags: Flags, env: NodeJS.ProcessEnv) {
  const match = matchDirectoryBinding(cfg.bindings, directory);
  if (match.kind === 'unmatched') return undefined;
  return selectTarget(cfg, directory, flags, env, match);
}

/** Local selection only. The server must still verify the entire candidate before use. */
export function resolveTarget(
  cfg: ConfigFile,
  directory: string,
  flags: TargetFlags = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTarget {
  return selectTarget(cfg, directory, flags, env, matchDirectoryBinding(cfg.bindings, directory));
}

function selectTarget(cfg: ConfigFile, directory: string, flags: TargetFlags, env: NodeJS.ProcessEnv, match: DirectoryMatch): ResolvedTarget {
  if (match.kind === 'invalid-directory') throw new CliError('Use an existing, readable absolute directory.');
  if (match.kind === 'stale') throw new CliError(`Repair or remove the stale binding at ${match.binding.root}.`);
  const matched = match.kind === 'matched' ? match.binding : undefined;
  const override = flags.profile || env.KNOWLEDGE_PROFILE;
  const profileSource = flags.profile ? 'flag' : 'env';
  const binding = override ? undefined : matched;
  const name = override || (binding?.profile ?? cfg.activeProfile);
  const stored = Object.hasOwn(cfg.profiles, name) && cfg.profiles[name];
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    throw new CliError(`Missing profile "${name}". Configure it with knowledge init or select another --profile.`);
  }

  const { workspaceId: workspace, projectId: project } = binding ?? stored;
  const workspaceId = flags.workspace ?? workspace;
  const projectId = flags.project ?? project;
  if (flags.workspace !== undefined && workspaceId !== workspace && project && !flags.project) {
    throw new CliError('Changing workspace requires an explicit --project for that workspace.');
  }
  if ((binding && (!workspaceId || !projectId)) || (projectId !== undefined && (!projectId.trim() || !workspaceId)) ||
      (workspaceId !== undefined && !workspaceId.trim())) {
    throw new CliError('Supply a valid --workspace and --project together.');
  }

  const storedUrl = stored.url && normalizeUrl(stored.url);
  const envUrl = env.KNOWLEDGE_URL && normalizeUrl(env.KNOWLEDGE_URL);
  const url = flags.url ? normalizeUrl(flags.url) : envUrl || storedUrl;
  if (url !== undefined && (!URL.canParse(url) || new URL(url).origin !== url)) {
    throw new CliError('Use a deployment origin without credentials, path, query or fragment.');
  }
  const apiKey = flags.apiKey || env.KNOWLEDGE_API_KEY || stored.apiKey;
  if (binding && (!storedUrl || url !== storedUrl)) {
    throw new CliError('Use the bound server or select its replacement with --profile.');
  }
  const movedStoredKey = apiKey === stored.apiKey && url !== storedUrl;
  // A flag can replace the environment's profile or URL without replacing its key.
  const envProfile = env.KNOWLEDGE_PROFILE || name;
  const envServer = cfg.profiles[envProfile]?.url;
  const keyServer = envUrl || (envServer && normalizeUrl(envServer));
  const movedEnvKey = apiKey === env.KNOWLEDGE_API_KEY && url !== keyServer;
  if (apiKey && (movedStoredKey || movedEnvKey)) {
    throw new CliError('Server changed. Supply a separate --api-key for this server or select another --profile.');
  }

  const localSource = binding ? 'binding' : 'active';
  return {
    directory,
    matchedRoot: matched?.root ?? null,
    name,
    profile: { ...structuredClone(stored), url, apiKey, workspaceId, projectId },
    sources: {
      profile: override ? profileSource : localSource,
      workspace: idSource(flags.workspace, !!binding, stored.workspaceId),
      project: idSource(flags.project, !!binding, stored.projectId),
      url: valueSource(flags.url, env.KNOWLEDGE_URL, stored.url),
      apiKey: valueSource(flags.apiKey, env.KNOWLEDGE_API_KEY, stored.apiKey),
    },
  };
}

/** A command can throw the refusal. A hook can discard it without printing server responses. */
function refusal(message: string, connection?: McpConnectionInfo) {
  return { ok: false, connection, error: new CliError(message) } as const;
}

/** Verify once per operation. Only the successful result carries the client used for discovery. */
export async function validateTarget(
  { profile, directory, sources }: ResolvedTarget,
  required: ApiKeyScope,
  { fetch, timeoutMs }: Pick<ApiOptions, 'fetch' | 'timeoutMs'> = {},
) {
  const { url, apiKey, workspaceId, projectId } = profile;
  if (!url || !apiKey || !workspaceId) {
    return refusal('Configure a server and a workspace-pinned API key with knowledge init --knowledge workspace.');
  }
  if (sources.profile === 'binding' && !projectId) {
    return refusal('Repair the directory binding with an explicit project.');
  }

  // Do not relay API errors. Even a failed request can echo a credential in its response.
  const api = new ApiClient({ url, apiKey, fetch, timeoutMs, redirect: 'error' });
  const connection = await api.connection().catch(() => null);
  if (!connection || connection.url !== api.base + '/v1/mcp' || connection.authMode !== 'api-key') {
    return refusal('Cannot verify the selected server. Check the profile URL and API key with knowledge doctor.');
  }
  const key = connection.memory;
  if (!key || key.workspaceId !== workspaceId || key.mcpOnly !== false) {
    return refusal('Choose a REST API key pinned to the selected workspace.', connection);
  }
  const minimum = API_KEY_SCOPES.indexOf(required);
  const permits = (scope: ApiKeyScope | null) => scope && API_KEY_SCOPES.indexOf(scope) >= minimum;
  if (minimum < 0 || key.reason !== null || !permits(key.scope) || !permits(key.access) ||
      (required !== 'read' && key.auto !== true)) {
    return refusal(`Check that the API key and workspace role allow ${required} access to memory.`, connection);
  }

  const session = await new MemoryApi(api).session(profile, directory).catch(() => null);
  if (!session || session.project === undefined || (projectId && !session.project)) {
    return refusal('Cannot verify session memory. Check the workspace and key restrictions or select an accessible --project.', connection);
  }
  return { ok: true, api, connection, session } as const;
}
