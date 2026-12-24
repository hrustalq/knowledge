import { normalizeUrl } from './api.js';
import type { Flags } from './args.js';
import { matchDirectoryBinding, type ConfigFile, type Profile } from './config.js';
import { CliError } from './errors.js';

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

/** Local selection only. The server must still verify the entire candidate before use. */
export function resolveTarget(
  cfg: ConfigFile,
  directory: string,
  flags: Pick<Flags, 'profile' | 'workspace' | 'project' | 'url' | 'apiKey'> = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTarget {
  const match = matchDirectoryBinding(cfg.bindings, directory);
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
