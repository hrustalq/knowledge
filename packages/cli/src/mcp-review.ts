import { harnessOf, type Os } from '@knowledge/setup/harness';
import type { McpConnectionInfo } from '@knowledge/contracts';
import { gt, valid } from 'semver';
import { ApiClient, normalizeUrl } from './api.js';
import { matchDirectoryBinding, type ConfigFile, type LedgerEntry } from './config.js';
import { describe, clean, type Entry } from './inventory.js';
import { differences, endpoint, expectedServer, fingerprint, record, type Fields } from './mcp-file.js';
import { resolveTarget, validateTarget } from './target.js';
import { CLI_VERSION } from './version.js';

export async function cliRelease(fetcher: typeof fetch) {
  let latest: string | null = null;
  try {
    const res = await fetcher('https://registry.npmjs.org/@hrustalq%2fknowledge-cli/latest', {
      signal: AbortSignal.timeout(3500), redirect: 'error',
    });
    if (res.ok) {
      const data = await res.json() as { version?: string };
      latest = valid(data.version);
    }
  } catch {
    // Offline checks still show independently verified deployment results.
  }
  return { running: CLI_VERSION, latest, status: latest === null ? 'unknown' : gt(latest, CLI_VERSION) ? 'outdated' : 'current' };
}

export interface Proposal {
  entry: Entry;
  ledger: LedgerEntry;
  next: Fields;
  snippet: string;
}

export interface Review {
  row: ReturnType<typeof describe> & { reason?: string; version?: string; fields?: string[];
    deployment?: 'current' | 'behind'; applied?: 'updated' | 'adopted' };
  proposal?: Proposal;
}

function safeAuth(server: Fields) {
  const headers = server.headers;
  if (headers !== undefined) {
    if (!record(headers) || Object.keys(headers).some(k => k !== 'Authorization')) return false;
    if (headers.Authorization !== undefined &&
        !/^Bearer (\$\{(env:)?KNOWLEDGE_API_KEY\}|\$KNOWLEDGE_API_KEY|\{env:KNOWLEDGE_API_KEY\})$/.test(String(headers.Authorization))) return false;
  }
  return !['command', 'args', 'env', 'http_headers', 'env_http_headers', 'token', 'apiKey', 'auth'].some(k => k in server) &&
    ['bearer_token_env_var', 'bearerTokenEnvVar'].every(k => !(k in server) || server[k] === 'KNOWLEDGE_API_KEY');
}

export function reviewer(cfg: ConfigFile, os: Os, env: NodeJS.ProcessEnv, fetcher: typeof fetch, selected?: string) {
  const verified = new Map<string, Promise<McpConnectionInfo | null>>();

  return async function review(entry: Entry): Promise<Review> {
    const row: Review['row'] = describe(entry);
    function finish(status: string, reason?: string): Review {
      return { row: { ...row, status, reason } };
    }
    const owner = entry.owners.at(0);
    const server = entry.server;
    if (!server) return finish('missing', 'Restore this file or reinstall the client');
    if (entry.owners.length > 1) return finish('conflict', 'Multiple ledger owners');
    const url = endpoint(server);
    const profiles = Object.entries(cfg.profiles).filter(([, p]) => p.url && url === normalizeUrl(p.url) + '/v1/mcp');
    if (!owner && !profiles.length) return finish('unmanaged', 'No matching Knowledge profile');
    if (!entry.writable) return finish('manual', 'This client location is read-only');
    if (!url || !profiles.length) return finish('conflict', 'Endpoint or transport changed');
    const binding = entry.repoRoot ? matchDirectoryBinding(cfg.bindings, entry.repoRoot) : null;
    if (binding && binding.kind !== 'matched' && binding.kind !== 'unmatched') return finish('conflict', 'Repair the directory binding');
    const bound = binding?.kind === 'matched' ? binding.binding : undefined;
    const name = owner?.profile ?? selected ?? bound?.profile ?? (profiles.length === 1 ? profiles[0]![0] : undefined);
    if (!name || !profiles.some(([n]) => n === name) || (bound && bound.profile !== name))
      return finish('conflict', 'Choose a unique profile matching the endpoint and binding');
    row.profile = clean(name);
    try {
      // Always isolate profiles. An environment credential belongs only to its designated profile.
      const overrides: NodeJS.ProcessEnv = {};
      if (name === (env.KNOWLEDGE_PROFILE || cfg.activeProfile)) {
        if (env.KNOWLEDGE_URL && normalizeUrl(env.KNOWLEDGE_URL) + '/v1/mcp' !== url)
          return finish('conflict', 'The environment selects another server');
        overrides.KNOWLEDGE_API_KEY = env.KNOWLEDGE_API_KEY;
      }
      const local = bound ? cfg : { ...cfg, bindings: [], activeProfile: name };
      const target = resolveTarget(local, entry.root, {}, overrides);
      const { profile } = target;
      if (!profile.url || profile.url + '/v1/mcp' !== url || (owner?.mcp && owner.mcp.origin !== profile.url))
        return finish('conflict', 'Profile origin changed');
      const cacheKey = JSON.stringify([name, profile.workspaceId, profile.projectId, bound?.root]);
      let pending = verified.get(cacheKey);
      if (!pending) {
        pending = profile.workspaceId
          ? validateTarget(target, 'read', { fetch: fetcher }).then(r => r.ok ? r.connection : null)
          : new ApiClient({ url: profile.url, apiKey: profile.apiKey, fetch: fetcher, redirect: 'error' }).connection();
        verified.set(cacheKey, pending);
      }
      const connection = await pending;
      if (!connection || connection.url !== url || !connection.serverName || !['api-key', 'none'].includes(connection.authMode))
        return finish('unknown', 'Verify profile access with knowledge doctor');
      row.version = valid(connection.version) ?? undefined;
      const signIn = owner?.mcp?.signIn ?? profile.defaults?.signIn ?? 'key';
      const expected = expectedServer(entry, connection, os, signIn, profile.apiKey);
      if (!expected) return finish('manual', 'No automatic installer for this client');
      const fields = differences(server, expected.server);
      row.fields = fields;

      if (owner?.mcp && owner.mcp.hash !== fingerprint(server)) return finish('conflict', 'Entry was edited locally');
      if (owner && owner.marker !== connection.serverName && !owner.mcp?.adopted)
        return finish('conflict', 'Server name changed');
      if (owner && !fields.length) return finish('current');
      if (!safeAuth(server) || harnessOf(entry.harness)?.mcp.keyInline)
        return finish('manual', 'Review credentials or custom transport. Remove and rotate exposed keys.');
      if (row.disabled || fields.some(key => !['type', 'headers', 'bearer_token_env_var', 'bearerTokenEnvVar', 'oauth'].includes(key)) ||
          (server.type && server.type !== expected.server.type) || (server.oauth !== undefined && fields.includes('oauth')))
        return finish('conflict', 'Custom options or disabled entry');
      if (!owner && (!/^[\w.-]+$/.test(entry.name) || ['__proto__', 'constructor', 'prototype'].includes(entry.name))) return finish('manual', 'Custom entry name');
      if (entry.harness === 'codex' && (entry.name !== connection.serverName ||
          Object.keys(server).some(k => !['url', 'bearer_token_env_var'].includes(k)))) return finish('manual', 'Custom TOML table');
      const next = { ...server };
      for (const field of fields) {
        if (Object.hasOwn(expected.server, field)) next[field] = expected.server[field];
        else delete next[field];
      }
      const originalTable = entry.harness === 'codex' ? '[mcp_servers.' + entry.name + ']\n' +
        Object.entries(server).map(([k, v]) => k + ' = ' + JSON.stringify(v)).join('\n') : undefined;
      // Preserve only the generated fields we replaced. Never import arbitrary client settings.
      const adopted = owner?.mcp?.adopted;
      const restoreFields = [...new Set([...(adopted?.fields ?? []), ...fields])];
      const previous = { ...adopted?.previous };
      for (const field of fields) {
        if (!adopted?.fields.includes(field) && Object.hasOwn(server, field)) previous[field] = server[field];
      }
      const ledger: LedgerEntry = {
        ...owner, profile: name, harness: entry.harness, scope: entry.scope, path: entry.path, repoRoot: entry.repoRoot,
        action: entry.harness === 'codex' ? 'upsert-toml' : 'merge-json', marker: entry.name, part: 'mcp',
        skillStamp: null, kitVersion: null, cliVersion: CLI_VERSION, writtenAt: new Date().toISOString(),
        mcp: { ...owner?.mcp, origin: profile.url, signIn, hash: fingerprint(next),
          ...((!owner || adopted) && { adopted: { fields: restoreFields, previous }, originalTable: owner?.mcp?.originalTable ?? originalTable }) },
      };
      row.status = owner ? 'outdated' : 'adoptable';
      return { row, proposal: { entry, ledger, next, snippet: expected.snippet } };
    } catch {
      return finish('unknown', 'Cannot verify the configured target. Run knowledge doctor.');
    }
  };
}
