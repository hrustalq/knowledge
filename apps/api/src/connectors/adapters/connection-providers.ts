import {
  connectionKindsFor,
  type ConnectionNamespace,
  type ConnectionProvider,
  type ConnectionResource,
  type ConnectorKind,
} from '@knowledge/contracts';
import { connectorFetch, ConnectorRequestError, type ConnectorContext } from './connector.types.js';
import { FIGMA_API } from './figma.js';
import { parseServiceAccountKey } from './google-drive.adapter.js';
import { jiraHeaders } from './jira.adapter.js';
import { githubHeaders, gitlabHeaders } from './repo-archive.js';

/**
 * What a connection can say about itself and reach upstream (#564): the
 * account behind a token, and the resources and branches the link screen
 * offers. Keyed by provider, not by adapter: one GitHub connection serves two
 * kinds, so these live once per account system rather than once per kind.
 * Auth headers are the adapters' own helpers, so a probe dials exactly as a sync would.
 */

export type ProbeContext = Pick<ConnectorContext, 'credential' | 'debug' | 'allowPrivate' | 'signal'>;

export interface ProviderAccount {
  id: string;
  label: string;
  avatarUrl: string | null;
}

const GITHUB_API = 'https://api.github.com';
const NOTION_API = 'https://api.notion.com/v1';
const NOTION_HEADERS = { 'Notion-Version': '2022-06-28', 'content-type': 'application/json' };
/**
 * The hard stops every listing in this file shares (docs/features/91 § Data and
 * rollback). A picker is searched, not scrolled through ten thousand rows, and a
 * namespace tree is walked one level per request — so both the page count and
 * the group depth have a ceiling the caller cannot raise. Hitting a cap is
 * reported (`truncated`), never silently rounded down to "that is all there is".
 */
export const MAX_NAMESPACE_DEPTH = 6;
export const MAX_PAGES = 10;
export const PER_PAGE = 100;
/**
 * Subgroup probes kept in flight at once, within one level. Each probe is a
 * request of its own, so this is the only thing standing between a page of a
 * hundred groups and a hundred simultaneous calls against one token.
 */
const PROBE_CONCURRENCY = 6;
const GITHUB_WEB = 'https://github.com';

/** One page of a repository listing, with the cap's own verdict about the rest. */
export interface ResourceListing {
  resources: ConnectionResource[];
  page: number;
  /** Another page exists inside the cap: `page + 1` may be asked for. */
  hasMore: boolean;
  /** The page cap — not the end of the listing — stopped a listing that had more. */
  truncated: boolean;
}

/** One level of a provider's namespace tree, plus what the read could not do. */
export interface NamespaceLevel {
  namespaces: ConnectionNamespace[];
  error: string | null;
}

async function jsonPage<T>(
  url: string,
  ctx: ProbeContext,
  headers: Record<string, string>,
  init: RequestInit = {},
): Promise<{ body: T; res: Response }> {
  const res = await connectorFetch(url, { ...init, headers: { accept: 'application/json', ...headers }, signal: ctx.signal }, ctx);
  return { body: (await res.json()) as T, res };
}

async function json<T>(url: string, ctx: ProbeContext, headers: Record<string, string>, init: RequestInit = {}): Promise<T> {
  return (await jsonPage<T>(url, ctx, headers, init)).body;
}

const github = (ctx: ProbeContext) => githubHeaders(ctx as ConnectorContext);
const gitlab = (ctx: ProbeContext) => gitlabHeaders(ctx as ConnectorContext);
const bearer = (ctx: ProbeContext) => ({ authorization: `Bearer ${ctx.credential ?? ''}` });
/** Zendesk's `email:token` becomes `email/token:token` Basic, as the adapter sends it. */
function zendeskAuth(ctx: ProbeContext) {
  const [email, ...rest] = (ctx.credential ?? '').split(':');
  return { authorization: `Basic ${Buffer.from(`${email}/token:${rest.join(':')}`).toString('base64')}` };
}

/**
 * Who `ctx.credential` is upstream. Throws the upstream refusal (a
 * `ConnectorRequestError`) for a token that does not work, so a bad paste is
 * answered before it is stored. A plain git host has no account API: null.
 */
export async function identify(provider: ConnectionProvider, site: string | null, ctx: ProbeContext): Promise<ProviderAccount | null> {
  switch (provider) {
    case 'github': {
      const me = await json<{ id: number; login: string; avatar_url?: string }>(`${GITHUB_API}/user`, ctx, github(ctx));
      return { id: String(me.id), label: me.login, avatarUrl: me.avatar_url ?? null };
    }
    case 'gitlab': {
      const me = await json<{ id: number; username: string; avatar_url?: string }>(`${site}/api/v4/user`, ctx, gitlab(ctx));
      return { id: String(me.id), label: me.username, avatarUrl: me.avatar_url ?? null };
    }
    case 'atlassian': {
      const me = await json<{ accountId: string; displayName?: string; emailAddress?: string; avatarUrls?: Record<string, string> }>(
        `${site}/rest/api/3/myself`,
        ctx,
        jiraHeaders(ctx),
      );
      return { id: me.accountId, label: me.emailAddress ?? me.displayName ?? me.accountId, avatarUrl: me.avatarUrls?.['48x48'] ?? null };
    }
    case 'confluence-server': {
      const me = await json<{ userKey?: string; username?: string; displayName?: string }>(`${site}/rest/api/user/current`, ctx, bearer(ctx));
      const id = me.userKey ?? me.username ?? '';
      // An unauthenticated call answers 200 as the anonymous user.
      if (!id) throw new Error('Confluence answered as the anonymous user: the token was not accepted');
      return { id, label: me.username ?? me.displayName ?? id, avatarUrl: null };
    }
    case 'notion': {
      const me = await json<{ id: string; name?: string; avatar_url?: string | null }>(`${NOTION_API}/users/me`, ctx, {
        ...bearer(ctx),
        ...NOTION_HEADERS,
      });
      return { id: me.id, label: me.name ?? me.id, avatarUrl: me.avatar_url ?? null };
    }
    case 'google': {
      // A service account key names its account; nothing to dial.
      const key = parseServiceAccountKey(ctx.credential);
      return { id: key.clientEmail, label: key.clientEmail, avatarUrl: null };
    }
    case 'linear': {
      const body = await json<{ data?: { viewer?: { id: string; name?: string; email?: string; avatarUrl?: string } } }>(
        'https://api.linear.app/graphql',
        ctx,
        { authorization: ctx.credential ?? '', 'content-type': 'application/json' },
        { method: 'POST', body: JSON.stringify({ query: '{ viewer { id name email avatarUrl } }' }) },
      );
      const me = body.data?.viewer;
      if (!me) throw new Error('Linear did not say who this key belongs to');
      return { id: me.id, label: me.email ?? me.name ?? me.id, avatarUrl: me.avatarUrl ?? null };
    }
    case 'zendesk': {
      const { user } = await json<{ user?: { id: number; email?: string; name?: string; photo?: { content_url?: string } | null } }>(
        `${site}/api/v2/users/me.json`,
        ctx,
        zendeskAuth(ctx),
      );
      // Zendesk answers an unauthenticated call with an anonymous user, id null.
      if (!user?.id) throw new Error('Zendesk answered as an anonymous user: the token was not accepted');
      return { id: String(user.id), label: user.email ?? user.name ?? String(user.id), avatarUrl: user.photo?.content_url ?? null };
    }
    case 'intercom': {
      const me = await json<{ id: string; email?: string; name?: string; app?: { name?: string } }>(`${site}/me`, ctx, {
        ...bearer(ctx),
        'intercom-version': '2.11',
      });
      return { id: me.id, label: me.app?.name ?? me.email ?? me.name ?? me.id, avatarUrl: null };
    }
    case 'figma': {
      const me = await json<{ id: string; handle?: string; email?: string; img_url?: string }>(`${FIGMA_API}/v1/me`, ctx, {
        'X-Figma-Token': ctx.credential ?? '',
      });
      return { id: me.id, label: me.handle ?? me.email ?? me.id, avatarUrl: me.img_url ?? null };
    }
    case 'git':
    // A web host's token (#674) has no account to ask about.
    case 'web':
      return null;
  }
}

/**
 * What a token connection can reach for `kind`. Without `namespace` this is the
 * flat listing — newest activity first, filtered by `q`, exactly the calls it
 * always made. With `namespace` it is one node's repositories: see
 * {@link namespaceResources}. Null for a kind with no listing — the link screen
 * then shows the typed fields it always had. GitHub App connections are listed
 * by `GithubBrowseService`, as the person (doc 30), not here.
 */
export async function listResources(
  provider: ConnectionProvider,
  kind: ConnectorKind,
  site: string | null,
  ctx: ProbeContext,
  q: string,
  options: { namespace?: string; recursive?: boolean; page?: number } = {},
): Promise<ResourceListing | null> {
  if (options.namespace) {
    return namespaceResources(provider, site, ctx, options.namespace, Boolean(options.recursive), options.page ?? 1, q);
  }
  const needle = q.trim().toLowerCase();
  const keep = (r: ConnectionResource) =>
    !needle || r.label.toLowerCase().includes(needle) || (r.description?.toLowerCase().includes(needle) ?? false);
  const newestFirst = (rows: ConnectionResource[]) =>
    rows.filter(keep).sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  // The flat listing reads the same pages it always did, in one answer: there is
  // no page to ask for next, so `hasMore` is false and only the cap can truncate.
  const flat = (rows: ConnectionResource[], truncated: boolean): ResourceListing => ({
    resources: newestFirst(rows),
    page: 1,
    hasMore: false,
    truncated,
  });
  // A kind whose upstream answers in one call has no next page and no cap to hit.
  const single = (rows: ConnectionResource[]): ResourceListing => ({ resources: rows, page: 1, hasMore: false, truncated: false });

  if (provider === 'github') {
    const rows: ConnectionResource[] = [];
    let truncated = false;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const batch = await json<RawGithubRepo[]>(
        `${GITHUB_API}/user/repos?per_page=${PER_PAGE}&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`,
        ctx,
        github(ctx),
      );
      rows.push(...batch.map(githubRepoResource));
      truncated = batch.length >= PER_PAGE && page === MAX_PAGES;
      if (batch.length < PER_PAGE) break;
    }
    return flat(rows, truncated);
  }

  if (provider === 'gitlab') {
    const rows: ConnectionResource[] = [];
    let truncated = false;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const params = new URLSearchParams({
        membership: 'true',
        simple: 'true',
        order_by: 'last_activity_at',
        per_page: String(PER_PAGE),
        page: String(page),
      });
      if (needle) params.set('search', needle);
      const batch = await json<RawGitlabProject[]>(`${site}/api/v4/projects?${params}`, ctx, gitlab(ctx));
      rows.push(...batch.map(gitlabProjectResource));
      truncated = batch.length >= PER_PAGE && page === MAX_PAGES;
      if (batch.length < PER_PAGE) break;
    }
    return flat(rows, truncated);
  }

  if (provider === 'atlassian' && kind === 'confluence') {
    const body = await json<{ results?: Array<{ key: string; name: string; type?: string; _links?: { webui?: string } }> }>(
      `${site}/wiki/api/v2/spaces?limit=250&sort=name`,
      ctx,
      jiraHeaders(ctx),
    );
    return single(
      (body.results ?? [])
        .map((s) => ({
          id: s.key,
          label: `${s.name} (${s.key})`,
          description: null,
          namespace: null,
          private: s.type === 'personal',
          defaultBranch: null,
          updatedAt: null,
          url: s._links?.webui ? `${site}/wiki${s._links.webui}` : null,
          config: { baseUrl: `${site}/wiki`, spaceKey: s.key },
        }))
        .filter(keep),
    );
  }

  if (provider === 'atlassian' && kind === 'jira') {
    const params = new URLSearchParams({ maxResults: '100', orderBy: 'name' });
    if (needle) params.set('query', needle);
    const body = await json<{ values?: Array<{ key: string; name: string; isPrivate?: boolean }> }>(
      `${site}/rest/api/3/project/search?${params}`,
      ctx,
      jiraHeaders(ctx),
    );
    return single(
      (body.values ?? []).map((p) => ({
        id: p.key,
        label: `${p.name} (${p.key})`,
        description: null,
        namespace: null,
        private: Boolean(p.isPrivate),
        defaultBranch: null,
        updatedAt: null,
        url: `${site}/browse/${p.key}`,
        config: { baseUrl: site ?? '', projectKey: p.key, jql: `project = ${p.key}` },
      })),
    );
  }

  if (provider === 'notion') {
    const body = await json<{ results?: RawNotionDatabase[] }>(`${NOTION_API}/search`, ctx, { ...bearer(ctx), ...NOTION_HEADERS }, {
      method: 'POST',
      body: JSON.stringify({ query: q.trim(), filter: { property: 'object', value: 'database' }, page_size: 100 }),
    });
    return {
      resources: newestFirst(
        (body.results ?? []).map((d) => ({
          id: d.id,
          label: d.title?.map((t) => t.plain_text).join('') || d.id,
          description: null,
          namespace: null,
          private: false,
          defaultBranch: null,
          updatedAt: d.last_edited_time ?? null,
          url: d.url ?? null,
          config: { databaseId: d.id },
        })),
      ),
      page: 1,
      hasMore: false,
      truncated: false,
    };
  }

  return null;
}

/**
 * One level of a connection's namespace tree: the roots a token can see when
 * `parent` is empty, that node's **direct** children otherwise. Null for a
 * provider or kind with no tree — Confluence, Jira, Notion, Google, Linear,
 * Zendesk, Intercom, `git`, `web` — which is the same refusal `listResources`
 * gives and leaves the picker on its flat listing.
 *
 * Two rules are not negotiable (docs/features/91 § Discovery). `hasChildren` is
 * *proved*, never guessed: one memoised `subgroups?per_page=1` probe per GitLab
 * node, because the group payload carries no subgroup count and a wrong `true`
 * draws an expander on a leaf. A node at `MAX_NAMESPACE_DEPTH` is a leaf with no
 * probe at all, and a `parent` already at that depth answers an empty level with
 * a sentence rather than a request. `q` narrows the level in process: upstream
 * search semantics differ per provider and would fight paging.
 */
export async function listNamespaces(
  provider: ConnectionProvider,
  kind: ConnectorKind,
  site: string | null,
  ctx: ProbeContext,
  parent: string,
  q: string,
): Promise<NamespaceLevel | null> {
  if (!connectionKindsFor(provider).includes(kind)) return null;
  if (provider !== 'gitlab' && provider !== 'github') return null;

  const needle = q.trim().toLowerCase();
  const matches = (n: ConnectionNamespace) =>
    !needle || n.id.toLowerCase().includes(needle) || n.label.toLowerCase().includes(needle);

  if (provider === 'github') {
    // GitHub accounts are flat by construction — an org is a leaf — so `parent`
    // names a level that cannot exist rather than one worth asking about.
    if (parent) return { namespaces: [], error: null };
    const level = await githubNamespaces(ctx);
    return { namespaces: level.namespaces.filter(matches), error: level.error };
  }

  const depth = parent ? parent.split('/').filter(Boolean).length : 0;
  if (depth >= MAX_NAMESPACE_DEPTH) {
    return {
      namespaces: [],
      error: `That namespace is ${depth} levels deep and this tree reads at most ${MAX_NAMESPACE_DEPTH}; a repository inside it can still be linked by hand.`,
    };
  }
  const base = parent
    ? `${site}/api/v4/groups/${encodeURIComponent(parent)}/subgroups`
    : `${site}/api/v4/groups?top_level_only=true&min_access_level=10`;
  const groups = await pages<RawGitlabGroup>(
    (page) => `${base}${base.includes('?') ? '&' : '?'}per_page=${PER_PAGE}&page=${page}`,
    ctx,
    gitlab(ctx),
  );
  const namespaces = groups.map(gitlabNamespace).filter(matches);
  await proveSubgroups(namespaces, site, ctx, depth, new Map());
  return { namespaces, error: null };
}

/**
 * The repositories under one namespace node, one upstream page at a time.
 * `recursive` walks GitLab's subgroups and is a no-op on GitHub, whose accounts
 * are flat. `page` is 1-based and clamped to the cap.
 *
 * `hasMore` and `truncated` answer two different questions — another page
 * exists inside the cap, and the cap cut a listing that had more — so page 3 of
 * 12 is `hasMore: true, truncated: false` and page 10 of 12 is the reverse.
 * `q` narrows the page in process for the same reason {@link listNamespaces}
 * does; it never reaches upstream here.
 *
 * Null for a provider with no namespaces at all.
 */
export async function namespaceResources(
  provider: ConnectionProvider,
  site: string | null,
  ctx: ProbeContext,
  namespace: string,
  recursive: boolean,
  page: number,
  q = '',
): Promise<ResourceListing | null> {
  if (provider !== 'github' && provider !== 'gitlab') return null;

  const asked = Math.min(Math.max(Math.trunc(page) || 1, 1), MAX_PAGES);
  const needle = q.trim().toLowerCase();
  const keep = (r: ConnectionResource) =>
    !needle || r.label.toLowerCase().includes(needle) || (r.description?.toLowerCase().includes(needle) ?? false);

  if (provider === 'gitlab') {
    const params = new URLSearchParams();
    if (recursive) params.set('include_subgroups', 'true');
    params.set('archived', 'false');
    params.set('with_shared', 'false');
    params.set('simple', 'true');
    params.set('order_by', 'last_activity_at');
    params.set('per_page', String(PER_PAGE));
    params.set('page', String(asked));
    const { body, res } = await jsonPage<RawGitlabProject[]>(
      `${site}/api/v4/groups/${encodeURIComponent(namespace)}/projects?${params}`,
      ctx,
      gitlab(ctx),
    );
    return listing(body.map(gitlabProjectResource).filter(keep), res, body.length, asked);
  }

  const { body, res } = await githubReposPage(namespace, ctx, asked);
  return listing(body.map(githubRepoResource).filter(keep), res, body.length, asked);
}

/** The page's rows plus upstream's verdict about the rest of the listing. */
function listing(resources: ConnectionResource[], res: Response, batchLength: number, page: number): ResourceListing {
  const more = hasNextPage(res.headers, batchLength, page);
  return { resources, page, hasMore: more && page < MAX_PAGES, truncated: more && page >= MAX_PAGES };
}

/**
 * Whether upstream says another page follows. GitLab answers `X-Next-Page` (an
 * empty string on the last one) and `X-Total-Pages`; GitHub sends only a `Link`;
 * a full batch is the fallback every paged endpoint here shares.
 */
function hasNextPage(headers: Headers, batchLength: number, page: number): boolean {
  const next = headers.get('x-next-page');
  if (next !== null) return next.trim() !== '';
  const total = headers.get('x-total-pages');
  if (total !== null) {
    const pages = Number(total);
    return Number.isFinite(pages) && pages > page;
  }
  const link = headers.get('link');
  if (link !== null) return /rel="next"/.test(link);
  return batchLength >= PER_PAGE;
}

/** Every page of one listing, up to the shared cap. The caller builds the URL, so its own filters stay at its call site. */
async function pages<T>(url: (page: number) => string, ctx: ProbeContext, headers: Record<string, string>): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const { body, res } = await jsonPage<T[]>(url(page), ctx, headers);
    rows.push(...body);
    if (!hasNextPage(res.headers, body.length, page)) break;
  }
  return rows;
}

/**
 * Proves `hasChildren` for one GitLab level, `PROBE_CONCURRENCY` nodes at a
 * time. A node already at the depth cap is a leaf and is not probed at all —
 * nothing below it could be reached. A probe that fails counts as a leaf: an
 * expander on a guess is exactly what the doc forbids, so the level degrades to
 * "no children shown" rather than to a branch that opens onto nothing.
 */
async function proveSubgroups(
  nodes: ConnectionNamespace[],
  site: string | null,
  ctx: ProbeContext,
  depth: number,
  memo: Map<string, boolean>,
): Promise<void> {
  if (depth + 1 >= MAX_NAMESPACE_DEPTH) return;
  let next = 0;
  const probe = async () => {
    while (next < nodes.length) {
      const node = nodes[next];
      next += 1;
      if (!node) return;
      node.hasChildren = await subgroupsExist(node.id, site, ctx, memo);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, nodes.length) }, probe));
}

async function subgroupsExist(
  id: string,
  site: string | null,
  ctx: ProbeContext,
  memo: Map<string, boolean>,
): Promise<boolean> {
  const known = memo.get(id);
  if (known !== undefined) return known;
  try {
    const body = await json<unknown[]>(`${site}/api/v4/groups/${encodeURIComponent(id)}/subgroups?per_page=1`, ctx, gitlab(ctx));
    memo.set(id, body.length > 0);
  } catch {
    memo.set(id, false);
  }
  return memo.get(id) ?? false;
}

function gitlabNamespace(group: RawGitlabGroup): ConnectionNamespace {
  return {
    id: group.full_path,
    label: group.name || group.full_path,
    type: group.parent_id === null || group.parent_id === undefined ? 'group' : 'subgroup',
    hasChildren: false,
    projectCount: null,
    url: group.web_url ?? null,
  };
}

/**
 * The orgs a GitHub token can see, plus the caller's own login as a `user`
 * node. A token without `read:org` answers 403 here; the orgs reachable through
 * `/user/repos` are still derivable, so the level answers in part and carries
 * the missing scope in `error` rather than throwing — never a 500.
 */
async function githubNamespaces(ctx: ProbeContext): Promise<NamespaceLevel> {
  const me = (await json<{ login: string }>(`${GITHUB_API}/user`, ctx, github(ctx))).login;
  let owners: Array<{ login: string; type: string }>;
  let error: string | null = null;
  try {
    const orgs = await pages<{ login: string }>(
      (page) => `${GITHUB_API}/user/orgs?per_page=${PER_PAGE}&page=${page}`,
      ctx,
      github(ctx),
    );
    owners = orgs.map((org) => ({ login: org.login, type: 'Organization' }));
  } catch (err) {
    if (!(err instanceof ConnectorRequestError) || err.status !== 403) throw err;
    owners = await githubOwners(ctx);
    error = 'GitHub refused /user/orgs (403): this token has no read:org scope. The list is built from the repositories it can see; add the scope to browse every organisation.';
  }

  const byLogin = new Map<string, ConnectionNamespace>();
  for (const owner of owners) {
    if (!byLogin.has(owner.login)) byLogin.set(owner.login, githubNamespace(owner.login, owner.type));
  }
  // The caller is always a node of their own, even when no repository names them.
  const mine = byLogin.get(me);
  if (mine) mine.type = 'user';
  else byLogin.set(me, githubNamespace(me, 'User'));
  // Orgs first, alphabetical, then the caller: a picker that re-renders on every
  // expand should not reshuffle itself between two identical reads.
  const namespaces = [...byLogin.values()].sort(
    (a, b) => Number(a.type === 'user') - Number(b.type === 'user') || a.label.localeCompare(b.label),
  );
  return { namespaces, error };
}

/** Every owner `…/user/repos` names — what a 403 on `/user/orgs` leaves to work with. */
async function githubOwners(ctx: ProbeContext): Promise<Array<{ login: string; type: string }>> {
  const repos = await pages<RawGithubRepo>(
    (page) => `${GITHUB_API}/user/repos?per_page=${PER_PAGE}&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`,
    ctx,
    github(ctx),
  );
  return repos.map((repo) => ({ login: repo.owner?.login ?? repo.full_name.split('/')[0] ?? '', type: repo.owner?.type ?? 'User' }));
}

function githubNamespace(login: string, type: string): ConnectionNamespace {
  return {
    id: login,
    label: login,
    type: type === 'Organization' ? 'org' : 'user',
    hasChildren: false,
    projectCount: null,
    url: `${GITHUB_WEB}/${login}`,
  };
}

/**
 * One page of a GitHub account's repositories. A namespace id does not say which
 * kind of account it names, and GitHub answers the org path 404 for a personal
 * login — so the org path is tried first and the user path is the answer to
 * that 404. The user path's `type=owner` keeps a person's list to what they own,
 * matching the org path's `type=all` over the org's own repositories.
 */
async function githubReposPage(namespace: string, ctx: ProbeContext, page: number): Promise<{ body: RawGithubRepo[]; res: Response }> {
  const orgPath = `${GITHUB_API}/orgs/${encodeURIComponent(namespace)}/repos?type=all&sort=pushed&per_page=${PER_PAGE}&page=${page}`;
  try {
    // `await` matters: a returned promise rejects outside this `try`, and the 404
    // that says "this login is a person, not an org" would escape as a refusal.
    return await jsonPage<RawGithubRepo[]>(orgPath, ctx, github(ctx));
  } catch (err) {
    if (!(err instanceof ConnectorRequestError) || err.status !== 404) throw err;
    const userPath = `${GITHUB_API}/users/${encodeURIComponent(namespace)}/repos?type=owner&sort=pushed&per_page=${PER_PAGE}&page=${page}`;
    return jsonPage<RawGithubRepo[]>(userPath, ctx, github(ctx));
  }
}

/** A repository's branches, default first. `repo` is the resource id (`owner/name`, or GitLab's full path). */
export async function listBranches(
  provider: ConnectionProvider,
  site: string | null,
  ctx: ProbeContext,
  repo: string,
): Promise<Array<{ name: string; isDefault: boolean }>> {
  let defaultBranch = '';
  const names: string[] = [];
  if (provider === 'github') {
    const path = repo.split('/').map(encodeURIComponent).join('/');
    defaultBranch = (await json<{ default_branch?: string }>(`${GITHUB_API}/repos/${path}`, ctx, github(ctx))).default_branch ?? '';
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const batch = await json<Array<{ name: string }>>(`${GITHUB_API}/repos/${path}/branches?per_page=${PER_PAGE}&page=${page}`, ctx, github(ctx));
      names.push(...batch.map((b) => b.name));
      if (batch.length < PER_PAGE) break;
    }
  } else if (provider === 'gitlab') {
    const base = `${site}/api/v4/projects/${encodeURIComponent(repo)}`;
    defaultBranch = (await json<{ default_branch?: string }>(base, ctx, gitlab(ctx))).default_branch ?? '';
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const batch = await json<Array<{ name: string }>>(`${base}/repository/branches?per_page=${PER_PAGE}&page=${page}`, ctx, gitlab(ctx));
      names.push(...batch.map((b) => b.name));
      if (batch.length < PER_PAGE) break;
    }
  }
  return names
    .map((name) => ({ name, isDefault: name === defaultBranch }))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
}

interface RawGithubRepo {
  full_name: string;
  owner?: { login?: string; type?: string } | null;
  private?: boolean;
  description?: string | null;
  default_branch?: string;
  html_url: string;
  pushed_at?: string | null;
  archived?: boolean;
  fork?: boolean;
}
interface RawGitlabProject {
  path_with_namespace: string;
  description?: string | null;
  namespace?: { full_path?: string } | null;
  visibility?: string;
  default_branch?: string | null;
  last_activity_at?: string | null;
  web_url: string;
  archived?: boolean;
}
interface RawGitlabGroup {
  full_path: string;
  name?: string;
  /** Null on a root group; what tells a `group` node from a `subgroup`. */
  parent_id?: number | null;
  web_url?: string;
}
interface RawNotionDatabase {
  id: string;
  title?: Array<{ plain_text: string }>;
  last_edited_time?: string;
  url?: string;
}

/** GitLab's project payload as a resource. `fork` stays unset: the payload carries no such flag. */
export function gitlabProjectResource(p: RawGitlabProject): ConnectionResource {
  return {
    id: p.path_with_namespace,
    label: p.path_with_namespace,
    description: p.description ?? null,
    namespace: p.namespace?.full_path ?? p.path_with_namespace.split('/').slice(0, -1).join('/'),
    private: p.visibility !== 'public',
    defaultBranch: p.default_branch ?? null,
    updatedAt: p.last_activity_at ?? null,
    url: p.web_url,
    config: { repoUrl: p.web_url },
    archived: Boolean(p.archived),
  };
}

export function githubRepoResource(r: RawGithubRepo): ConnectionResource {
  return {
    id: r.full_name,
    label: r.full_name,
    description: r.description ?? null,
    namespace: r.owner?.login ?? r.full_name.split('/')[0],
    private: Boolean(r.private),
    defaultBranch: r.default_branch ?? null,
    updatedAt: r.pushed_at ?? null,
    url: r.html_url,
    config: { repoUrl: r.html_url },
    archived: Boolean(r.archived),
    fork: Boolean(r.fork),
  };
}
