import type { SearchRequest, SearchResponse } from '@knowledge/contracts';
import { UUID_RE } from '@knowledge/contracts/ids';
import { memberProjects, memberQuery, uniqueProject, type MemberQuery } from '@knowledge/contracts/member-path';
import { ApiClient, ApiError, normalizeUrl } from './api.js';
import type { Flags, Parsed } from './args.js';
import { DEFAULT_PROFILE, readConfig } from './config.js';
import { CliError } from './errors.js';
import { clean } from './inventory.js';
import { configPath } from './paths.js';
import type { Reporter } from './report.js';
import { resolveTarget } from './target.js';

export function selectors(flags: Flags) {
  try {
    return memberQuery(flags.workspace, flags.project, flags.path);
  } catch (err) {
    throw new CliError((err as Error).message, 2);
  }
}

export function splitDeployment(flags: Flags) {
  if (!flags.url) return;
  const base = normalizeUrl(flags.url);
  if (!URL.canParse(base)) throw new CliError('Use a deployment origin or a member URL.', 2);
  const url = new URL(base);
  if (url.username || url.password) throw new CliError('Use a deployment URL without credentials.', 2);
  if (base.replace(/^https?:\/\/[^/?#]+/i, '')) {
    if (flags.path) throw new CliError('Supply one member URL.', 2);
    flags.path = base;
  }
  flags.url = url.origin;
}

async function lookup(api: ApiClient, query: MemberQuery, pin?: string | null) {
  if (query.path?.origin && api.base !== query.path.origin) throw new CliError('Member URL belongs to another deployment.');
  try {
    const { workspaces } = await api.workspaces();
    return await memberProjects(workspaces.filter(w => !pin || w.workspaceId === pin), async w => {
      const result = await api.projects(w.workspaceId);
      return result.projects.map(({ projectId, name, slug }) => ({ projectId, name, slug }));
    }, query);
  } catch (err) {
    if (err instanceof ApiError) throw new CliError('Cannot list accessible projects. Check the selected profile and key.');
    throw new CliError((err as Error).message);
  }
}

export async function resolveSelection(api: ApiClient, query: MemberQuery, pin?: string | null) {
  const result = await lookup(api, query, pin);
  const selectingProject = query.path?.project || query.project;
  try {
    const project = selectingProject ? uniqueProject(result.projects) : undefined;
    const workspace = result.workspaces.find(w => !project || w.workspaceId === project.workspaceId);
    if (!workspace || (!project && result.workspaces.length !== 1)) throw new Error('Choose a workspace with --workspace.');
    return {
      workspaceId: workspace.workspaceId, workspaceSlug: workspace.slug, workspaceName: workspace.name,
      projectId: project?.projectId ?? null, projectSlug: project?.slug ?? null, projectName: project?.name ?? null,
      path: result.path, memberPath: project?.memberPath ?? '/' + (workspace.slug ?? workspace.workspaceId),
    };
  } catch (err) {
    throw new CliError((err as Error).message + ' Run knowledge projects to see matching paths.');
  }
}

interface LookupContext {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}

function savedConnection(flags: Flags, ctx: LookupContext) {
  const env = ctx.env ?? process.env;
  const cfg = readConfig(configPath(env));
  if (!cfg.bindings.length && !Object.keys(cfg.profiles).length && cfg.activeProfile === DEFAULT_PROFILE &&
      !flags.profile && !env.KNOWLEDGE_PROFILE && (flags.url || env.KNOWLEDGE_URL)) cfg.profiles[DEFAULT_PROFILE] = {};
  const target = resolveTarget(cfg, ctx.cwd ?? process.cwd(), { ...flags, workspace: undefined, project: undefined }, env);
  const { url, apiKey } = target.profile;
  if (!url) throw new CliError('Configure a Knowledge profile first.');
  const api = new ApiClient({ url, apiKey, fetch: ctx.fetch, redirect: 'error' });
  return { target, api };
}

// Resolve names before the existing binding and memory guards. Those guards still validate IDs and access.
export async function resolveNamedFlags(flags: Flags, ctx: LookupContext) {
  if (!flags.path && (!flags.project || UUID_RE.test(flags.project)) && (!flags.workspace || UUID_RE.test(flags.workspace))) return;
  const { target, api } = savedConnection(flags, ctx);
  const query = selectors(flags);
  if (!query.workspace && !query.path) query.workspace = target.profile.workspaceId;
  const resolved = await resolveSelection(api, query, target.profile.workspaceId);
  flags.workspace = resolved.workspaceId;
  if (resolved.projectId) flags.project = resolved.projectId;
}

export async function projectsCommand({ flags, positionals, command }: Parsed, reporter: Reporter, ctx: LookupContext) {
  splitDeployment(flags);
  const resolve = command === 'resolve';
  const search = command === 'search';
  const words = [...positionals];
  if (!search && !resolve && (words[0] === 'list' || words[0] === 'search')) words.shift();
  if (!search && words.length && (flags.project || flags.query || flags.path)) throw new CliError('Supply a single project selector.', 2);
  const input = search ? flags.project : words.join(' ') || flags.project || flags.query;
  const terms = words.join(' ') || flags.query;
  if (search && !terms?.trim()) throw new CliError('Use knowledge search <query> [--project <name> | --path <URL>].', 2);
  if (resolve && !input && !flags.path && !flags.workspace) throw new CliError('Use knowledge resolve <project name, ID or member URL>.', 2);
  const query = input?.includes('/') && !flags.path && !search
    ? selectors({ ...flags, path: input, project: undefined }) : selectors({ ...flags, project: input });
  const { api, target } = savedConnection(flags, ctx);
  if (query.path?.origin && query.path.origin !== api.base) throw new CliError('Member URL belongs to another deployment.');
  const connection = await api.connection();
  if (connection.url !== api.base + '/v1/mcp') throw new CliError('Cannot verify the configured server.');
  const pin = connection.memory?.workspaceId ?? target.profile.workspaceId;
  if (search) {
    const limit = Number(flags.limit ?? 8);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new CliError('Use a limit from 1 to 100.', 2);
    if (!query.workspace && !query.project && !query.path) {
      query.workspace = pin ?? undefined;
      query.project = target.profile.projectId;
    }
    const selection = await resolveSelection(api, query, pin);
    const body: SearchRequest = {
      workspaceId: selection.workspaceId, query: terms!, limit, groupBy: 'page',
      ...(selection.projectId && { filters: { projectIds: [selection.projectId] } }),
    };
    const response = await api.request<SearchResponse>('POST', '/v1/search', body);
    if (flags.json) reporter.document({ ...response, target: selection });
    else {
      reporter.line('Search in ' + clean(selection.memberPath));
      for (const hit of response.results) reporter.line(clean(hit.title + '  ' + hit.documentId + '\n' + hit.snippet));
      if (!response.results.length) reporter.line('No matches.');
    }
  } else if (resolve) {
    const result = await resolveSelection(api, query, pin);
    if (flags.json) reporter.document(result);
    else reporter.line(clean([result.workspaceName, result.projectName, result.memberPath, result.path,
      result.workspaceId, result.projectId].filter(Boolean).join('  ')));
  } else {
    const result = await lookup(api, { ...query, partial: true }, pin);
    if (flags.json) reporter.document(result);
    else {
      for (const p of result.projects) reporter.line(clean([p.memberPath, p.name, p.projectId].join('  ')));
      if (!result.projects.length) reporter.line('No matching projects.');
    }
  }
  return 0;
}
