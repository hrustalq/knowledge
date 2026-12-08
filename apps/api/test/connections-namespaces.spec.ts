import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Namespace discovery (#1671, feature 91 phase 1): the two reads that make a
 * namespace browsable — `GET /v1/connections/:id/namespaces` for one level of a
 * GitLab group tree or a GitHub account list, and
 * `GET /v1/connections/:id/resources?namespace=` for the repositories under one
 * node, paged.
 *
 * The provider is a mocked `fetch`: a three-level GitLab group tree, a group
 * with 12 pages of projects, a 250-repository GitHub org and a token whose
 * `/user/orgs` answers 403. What the cases prove, in the doc's own words
 * (docs/features/91 § Discovery): one level per request; `hasChildren` proved
 * by a real probe rather than guessed; `?parent=` returning direct children and
 * nothing deeper; recursive flattening; the page cap with `truncated` told apart
 * from `hasMore`; archived/fork riding on a GitHub resource; the 403 answered as
 * an envelope rather than a throw; `listable: false` for a kind with no tree;
 * and the flat GitLab URL unchanged to the byte.
 */
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
vi.mock('../src/i18n/t.js', () => ({ t: (key: string, args?: object) => `${key} ${JSON.stringify(args ?? {})}` }));

const { safeFetch } = await import('../src/common/safe-fetch.js');
const { ConnectionsService } = await import('../src/connectors/connections.service.js');
const mockFetch = vi.mocked(safeFetch);

const WS = '11111111-1111-4111-8111-111111111111';
const CONN = '44444444-4444-4444-8444-444444444444';
const GITLAB = 'https://gitlab.com';
const GITHUB = 'https://api.github.com';

interface Answer {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}
type Route = (url: URL) => Answer | undefined;

/** A GitLab group payload: `parent_id` null is a root, anything else a subgroup. */
const group = (full_path: string, id: number, parent_id: number | null, name?: string) => ({
  id,
  full_path,
  name: name ?? full_path.split('/').pop(),
  parent_id,
  web_url: `${GITLAB}/${full_path}`,
});

const project = (path: string, extra: Record<string, unknown> = {}) => ({
  path_with_namespace: path,
  namespace: { full_path: path.split('/').slice(0, -1).join('/') },
  visibility: 'private',
  default_branch: 'main',
  last_activity_at: '2026-01-01T00:00:00.000Z',
  web_url: `${GITLAB}/${path}`,
  archived: false,
  ...extra,
});

const repo = (full_name: string, extra: Record<string, unknown> = {}) => ({
  full_name,
  name: full_name.split('/')[1],
  owner: { login: full_name.split('/')[0], type: 'Organization' },
  private: true,
  description: null,
  default_branch: 'main',
  html_url: `https://github.com/${full_name}`,
  pushed_at: '2026-01-01T00:00:00.000Z',
  archived: false,
  fork: false,
  ...extra,
});

const base = {
  id: CONN,
  workspaceId: WS,
  provider: 'gitlab',
  method: 'token',
  site: GITLAB,
  externalRef: null,
  credentialId: null,
  accountId: '1',
  accountLabel: 'ann',
  accountAvatarUrl: null,
  createdBy: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

/**
 * One service over one connection row. `asked` records every upstream URL in
 * order, which is how the cases assert what was *not* fetched: a probe at the
 * depth cap, or a child listing when only the roots were asked for.
 */
function setup(row: Record<string, unknown>, route: Route, browse: Record<string, unknown> = {}) {
  const connection = { ...base, ...row };
  const asked: string[] = [];
  mockFetch.mockImplementation(async (input: unknown) => {
    const url = new URL(String(input));
    asked.push(url.toString());
    const answer = route(url);
    if (!answer) throw new Error(`unexpected request: ${url}`);
    return new Response(JSON.stringify(answer.body ?? null), {
      status: answer.status ?? 200,
      headers: { 'content-type': 'application/json', ...(answer.headers ?? {}) },
    });
  });
  const prisma = { connection: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (where.id === connection.id ? connection : null)) } };
  const config = { get: (k: string) => (k === 'SETTINGS_ENCRYPTION_KEY' ? randomBytes(32).toString('base64') : false) };
  const service = new ConnectionsService(
    prisma as never,
    config as never,
    {} as never,
    { configured: false } as never,
    { configured: false } as never,
    browse as never,
    {} as never,
  );
  return { service, asked, connection };
}

beforeEach(() => {
  mockFetch.mockReset();
});

describe('GitLab namespaces (#1671)', () => {
  it('lists top-level groups only, and proves hasChildren instead of guessing it', async () => {
    const { service, asked } = setup({}, (url) => {
      if (url.pathname === '/api/v4/groups') return { body: [group('acme', 1, null), group('empty', 2, null)] };
      // The one probe per node: a leaf answers nothing, a parent answers one row.
      if (url.pathname === '/api/v4/groups/acme/subgroups' && url.searchParams.get('per_page') === '1') {
        return { body: [group('acme/platform', 11, 1)] };
      }
      if (url.pathname === '/api/v4/groups/empty/subgroups' && url.searchParams.get('per_page') === '1') return { body: [] };
    });

    const res = await service.namespaces(CONN, 'codebase', '', '', 'u1');
    expect(res.listable).toBe(true);
    expect(res.error).toBeNull();
    expect(res.namespaces.map((n) => [n.id, n.type, n.hasChildren, n.projectCount])).toEqual([
      ['acme', 'group', true, null],
      ['empty', 'group', false, null],
    ]);
    // One level per request: the roots are one call, and no child's repositories
    // were read on the way.
    expect(asked.filter((u) => u.includes('/api/v4/groups?'))).toEqual([
      `${GITLAB}/api/v4/groups?top_level_only=true&min_access_level=10&per_page=100&page=1`,
    ]);
    expect(asked.some((u) => u.includes('/subgroups?per_page=100'))).toBe(false);
    // The leaf is proved too: false has to come from an empty probe, not from a
    // missing one, and a probe is the only way this level can say `false`.
    expect(asked).toContain(`${GITLAB}/api/v4/groups/empty/subgroups?per_page=1`);
  });

  it('answers ?parent= with its direct children and nothing deeper', async () => {
    const { service, asked } = setup({}, (url) => {
      if (url.pathname === '/api/v4/groups/acme/subgroups' && url.searchParams.get('per_page') === '100') {
        return { body: [group('acme/platform', 11, 1), group('acme/docs', 12, 1)] };
      }
      // The grandchild exists upstream — it must simply not be in this answer.
      if (url.pathname === '/api/v4/groups/acme%2Fplatform/subgroups' && url.searchParams.get('per_page') === '1') {
        return { body: [group('acme/platform/api', 111, 11)] };
      }
      if (url.pathname === '/api/v4/groups/acme%2Fdocs/subgroups' && url.searchParams.get('per_page') === '1') return { body: [] };
    });

    const res = await service.namespaces(CONN, 'codebase', 'acme', '', 'u1');
    expect(res.namespaces.map((n) => [n.id, n.type, n.hasChildren])).toEqual([
      ['acme/platform', 'subgroup', true],
      ['acme/docs', 'subgroup', false],
    ]);
    expect(res.namespaces.map((n) => n.id)).not.toContain('acme/platform/api');
    // Only the parent's own level was read — never the roots, never the grandchildren.
    expect(asked.some((u) => u.includes('top_level_only'))).toBe(false);
    expect(asked.some((u) => u.includes('/subgroups?per_page=100'))).toBe(true);
  });

  it('narrows a level with a case-insensitive substring over id and label, in process', async () => {
    const { service, asked } = setup({}, (url) => {
      if (url.pathname === '/api/v4/groups') {
        return { body: [group('acme', 1, null, 'Acme Platform'), group('zeta', 2, null, 'Delta Team')] };
      }
      if (url.pathname.endsWith('/subgroups') && url.searchParams.get('per_page') === '1') return { body: [] };
    });

    // Matches `acme`'s label, not its id.
    const byLabel = await service.namespaces(CONN, 'codebase', '', 'PLATFORM', 'u1');
    expect(byLabel.namespaces.map((n) => n.id)).toEqual(['acme']);

    // Matches `zeta`'s id, not its label ('Delta Team' has no `zet`).
    const byId = await service.namespaces(CONN, 'codebase', '', 'zet', 'u1');
    expect(byId.namespaces.map((n) => n.id)).toEqual(['zeta']);

    // Nothing is filtered upstream, on either read: the roots call carries no search parameter.
    expect(asked.every((u) => !u.includes('search='))).toBe(true);
  });

  it('answers a parent already at the depth cap with an empty level and a sentence, without a request', async () => {
    const { service } = setup({}, () => undefined);
    const res = await service.namespaces(CONN, 'codebase', 'a/b/c/d/e/f', '', 'u1');
    expect(res.listable).toBe(true);
    expect(res.namespaces).toEqual([]);
    expect(res.error).toMatch(/6 levels/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('reports a node at the depth cap as a leaf without probing it', async () => {
    const { service, asked } = setup({}, (url) => {
      if (url.pathname === '/api/v4/groups/a%2Fb%2Fc%2Fd%2Fe/subgroups' && url.searchParams.get('per_page') === '100') {
        return { body: [group('a/b/c/d/e/f', 61, 60)] };
      }
    });

    const res = await service.namespaces(CONN, 'codebase', 'a/b/c/d/e', '', 'u1');
    expect(res.namespaces.map((n) => [n.id, n.hasChildren])).toEqual([['a/b/c/d/e/f', false]]);
    // The sixth level is the last one reachable, so nothing below it is asked about.
    expect(asked.some((u) => /[?&]per_page=1(&|$)/.test(u))).toBe(false);
  });

  it('treats a failed subgroup probe as a leaf rather than throwing or drawing an expander', async () => {
    const { service } = setup({}, (url) => {
      if (url.pathname === '/api/v4/groups') return { body: [group('acme', 1, null), group('beta', 2, null)] };
      if (url.pathname === '/api/v4/groups/acme/subgroups') return { status: 500, body: { message: 'boom' } };
      if (url.pathname === '/api/v4/groups/beta/subgroups') return { body: [] };
    });

    const res = await service.namespaces(CONN, 'codebase', '', '', 'u1');
    expect(res.listable).toBe(true);
    expect(res.namespaces.map((n) => [n.id, n.hasChildren])).toEqual([
      ['acme', false],
      ['beta', false],
    ]);
  });
});

describe('GitLab repositories under a namespace (#1671)', () => {
  const tree = (url: URL): Answer | undefined => {
    if (url.pathname === '/api/v4/groups/acme/projects') {
      const recursive = url.searchParams.get('include_subgroups') === 'true';
      return {
        body: recursive
          ? [project('acme/site'), project('acme/platform/core'), project('acme/platform/api/client')]
          : [project('acme/site')],
      };
    }
  };

  it('flattens the group and every descendant subgroup when recursive, and only the group when not', async () => {
    const { service, asked } = setup({}, tree);
    const groupOnly = `${GITLAB}/api/v4/groups/acme/projects?archived=false&with_shared=false&simple=true&order_by=last_activity_at&per_page=100&page=1`;

    // The wire always sends a boolean, so both ways of saying "not recursive"
    // must produce the same URL: an explicit false and an absent option.
    const flat = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'acme', recursive: false });
    expect(flat.listable).toBe(true);
    expect(flat.resources.map((r) => r.id)).toEqual(['acme/site']);
    expect(asked[0]).toBe(groupOnly);

    const absent = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'acme' });
    expect(absent.resources.map((r) => r.id)).toEqual(['acme/site']);
    expect(asked[1]).toBe(groupOnly);

    const deep = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'acme', recursive: true });
    expect(deep.resources.map((r) => r.id)).toEqual(['acme/site', 'acme/platform/core', 'acme/platform/api/client']);
    expect(asked[2]).toBe(
      `${GITLAB}/api/v4/groups/acme/projects?include_subgroups=true&archived=false&with_shared=false&simple=true&order_by=last_activity_at&per_page=100&page=1`,
    );
    expect(deep).toMatchObject({ page: 1, hasMore: false, truncated: false });
  });

  it('pages at 100, reports hasMore inside the cap and truncated only at it', async () => {
    const { service, asked } = setup({}, (url) => {
      if (url.pathname !== '/api/v4/groups/big/projects') return undefined;
      const page = Number(url.searchParams.get('page'));
      const total = 12;
      return {
        body: Array.from({ length: 100 }, (_, i) => project(`big/repo-${page}-${i}`)),
        headers: { 'x-next-page': String(page + 1), 'x-total-pages': String(total) },
      };
    });

    const third = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'big', page: 3 });
    expect(third).toMatchObject({ page: 3, hasMore: true, truncated: false });
    expect(third.resources).toHaveLength(100);
    // The page asked for is the page read, not page 1 relabelled.
    expect(asked[0]).toContain('page=3');
    expect(third.resources[0]?.id).toBe('big/repo-3-0');

    const last = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'big', page: 10 });
    expect(last).toMatchObject({ page: 10, hasMore: false, truncated: true });
    expect(last.resources).toHaveLength(100);
    expect(asked[1]).toContain('page=10');
    expect(last.resources[0]?.id).toBe('big/repo-10-0');

    // 12 upstream pages exist but the cap is 10: asking for 99 is asking for page 10.
    const clamped = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'big', page: 99 });
    expect(clamped.page).toBe(10);
    expect(asked.at(-1)).toContain('page=10');

    const first = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'big', page: 0 });
    expect(first.page).toBe(1);
  });

  it('reads a short page as the end of the listing, with neither hasMore nor truncated', async () => {
    const { service } = setup({}, (url) =>
      url.pathname === '/api/v4/groups/small/projects'
        ? { body: [project('small/one')], headers: { 'x-next-page': '', 'x-total-pages': '1' } }
        : undefined,
    );
    const res = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'small' });
    expect(res).toMatchObject({ page: 1, hasMore: false, truncated: false });
    expect(res.resources).toHaveLength(1);
  });
});

describe('GitHub namespaces (#1671)', () => {
  const github = (row: Record<string, unknown>, route: Route) => setup({ provider: 'github', site: null, ...row }, route);

  it("lists the caller's orgs plus their own login, every one a leaf", async () => {
    const { service } = github({}, (url) => {
      if (url.pathname === '/user') return { body: { login: 'ann' } };
      if (url.pathname === '/user/orgs') return { body: [{ login: 'beta' }, { login: 'acme' }] };
    });

    const res = await service.namespaces(CONN, 'codebase', '', '', 'u1');
    expect(res).toMatchObject({ listable: true, error: null });
    expect(res.namespaces.map((n) => [n.id, n.type, n.hasChildren, n.url])).toEqual([
      ['acme', 'org', false, 'https://github.com/acme'],
      ['beta', 'org', false, 'https://github.com/beta'],
      ['ann', 'user', false, 'https://github.com/ann'],
    ]);
    // Orgs are flat by construction: a `parent` asks for a level that cannot exist.
    const deeper = await service.namespaces(CONN, 'codebase', 'acme', '', 'u1');
    expect(deeper).toEqual({ listable: true, namespaces: [], error: null });
  });

  it('answers a token without read:org with a partial level and a non-fatal error', async () => {
    const { service } = github({}, (url) => {
      if (url.pathname === '/user') return { body: { login: 'ann' } };
      if (url.pathname === '/user/orgs') return { status: 403, body: { message: 'You need admin access' } };
      if (url.pathname === '/user/repos') {
        return {
          body: [
            repo('acme/api', { owner: { login: 'acme', type: 'Organization' } }),
            repo('ann/dotfiles', { owner: { login: 'ann', type: 'User' } }),
          ],
        };
      }
    });

    const res = await service.namespaces(CONN, 'codebase', '', '', 'u1');
    expect(res.listable).toBe(true);
    expect(res.namespaces.map((n) => [n.id, n.type])).toEqual([
      ['acme', 'org'],
      ['ann', 'user'],
    ]);
    expect(res.error).toMatch(/read:org/);
  });

  it('lists an org\'s repositories with archived and fork flagged, and an org that is a person on the user path', async () => {
    const { service, asked } = github({}, (url) => {
      if (url.pathname === '/orgs/acme/repos') {
        return {
          body: [
            repo('acme/api'),
            repo('acme/legacy', { archived: true }),
            repo('acme/forked', { fork: true }),
          ],
        };
      }
    });

    const res = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'acme' });
    expect(res.resources.map((r) => [r.id, r.archived, r.fork])).toEqual([
      ['acme/api', false, false],
      ['acme/legacy', true, false],
      ['acme/forked', false, true],
    ]);
    // One org read: the user path is the answer to a 404, never a second request.
    expect(asked).toEqual([`${GITHUB}/orgs/acme/repos?type=all&sort=pushed&per_page=100&page=1`]);
  });

  it('reads a personal login on the user path when GitHub has no such org', async () => {
    const { service, asked } = github({}, (url) => {
      if (url.pathname === '/orgs/ann/repos') return { status: 404, body: { message: 'Not Found' } };
      if (url.pathname === '/users/ann/repos') return { body: [repo('ann/dotfiles', { owner: { login: 'ann', type: 'User' } })] };
    });

    const res = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'ann' });
    expect(res.listable).toBe(true);
    expect(res.resources.map((r) => r.id)).toEqual(['ann/dotfiles']);
    expect(asked).toEqual([
      `${GITHUB}/orgs/ann/repos?type=all&sort=pushed&per_page=100&page=1`,
      `${GITHUB}/users/ann/repos?type=owner&sort=pushed&per_page=100&page=1`,
    ]);
  });
});

describe('an App connection is one flat node (#1671)', () => {
  it('answers the installation itself, and an empty level below it', async () => {
    const installations = vi.fn(async () => ({
      installations: [{ installationId: '42', accountLogin: 'acme', accountType: 'Organization', accountAvatarUrl: null, repositorySelection: 'all', suspended: false }],
      available: [],
    }));
    const { service } = setup({ provider: 'github', site: null, method: 'app', externalRef: '42' }, () => undefined, {
      installations,
    });

    const res = await service.namespaces(CONN, 'codebase', '', '', 'u1');
    expect(res).toEqual({
      listable: true,
      namespaces: [
        { id: 'acme', label: 'acme', type: 'org', hasChildren: false, projectCount: null, url: 'https://github.com/acme' },
      ],
      error: null,
    });
    // No upstream call: the installation is the tree.
    expect(mockFetch).not.toHaveBeenCalled();
    await expect(service.namespaces(CONN, 'codebase', 'acme', '', 'u1')).resolves.toEqual({
      listable: true,
      namespaces: [],
      error: null,
    });
  });

  it('pages the installation listing in process, and says truncated when its window is full', async () => {
    const repository = (i: number) => ({
      fullName: `acme/repo-${i}`,
      name: `repo-${i}`,
      ownerLogin: 'acme',
      private: true,
      description: null,
      defaultBranch: 'main',
      htmlUrl: `https://github.com/acme/repo-${i}`,
      pushedAt: '2026-01-01T00:00:00.000Z',
      language: null,
    });
    const many = vi.fn(async () => ({ ok: true, repositories: Array.from({ length: 1000 }, (_, i) => repository(i)) }));
    const { service } = setup({ provider: 'github', site: null, method: 'app', externalRef: '42' }, () => undefined, {
      repositories: many,
    });

    const third = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'acme', page: 3 });
    expect(third).toMatchObject({ page: 3, hasMore: true, truncated: false });
    expect(third.resources).toHaveLength(100);
    // The rows are the page's own slice, not the first hundred relabelled.
    expect(third.resources[0]?.id).toBe('acme/repo-200');

    // The installation listing is capped at the same 10 x 100 window, so a full
    // one is the only signal there is more: the last page must not claim it read
    // everything.
    const tenth = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'acme', page: 10 });
    expect(tenth).toMatchObject({ page: 10, hasMore: false, truncated: true });
    expect(tenth.resources).toHaveLength(100);
    expect(tenth.resources[0]?.id).toBe('acme/repo-900');
    expect(many).toHaveBeenCalledWith(WS, 'u1', '42', '', 1000);

    // The signal is the raw listing, not the owner's slice: a source cut at the
    // window may hide this owner's rows past it, so the last page still says so
    // even when the owner's own slice ran out long before.
    const mixed = Array.from({ length: 1000 }, (_, i) => ({ ...repository(i), ownerLogin: i < 500 ? 'acme' : 'beta' }));
    many.mockResolvedValue({ ok: true, repositories: mixed } as never);
    const past = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'acme', page: 6 });
    expect(past.resources).toEqual([]);
    expect(past).toMatchObject({ page: 6, hasMore: false, truncated: false });
    const pastLast = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'acme', page: 10 });
    expect(pastLast).toMatchObject({ page: 10, hasMore: false, truncated: true });

    // A listing shorter than one page is served whole and claims nothing.
    many.mockResolvedValue({ ok: true, repositories: [repository(1), repository(2)] } as never);
    const shortFirst = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'acme', page: 1 });
    expect(shortFirst.resources.map((r) => r.id)).toEqual(['acme/repo-1', 'acme/repo-2']);
    expect(shortFirst).toMatchObject({ page: 1, hasMore: false, truncated: false });
    const shortLast = await service.resources(CONN, 'codebase', '', 'u1', { namespace: 'acme', page: 10 });
    expect(shortLast.resources).toEqual([]);
    expect(shortLast).toMatchObject({ page: 10, hasMore: false, truncated: false });
  });
});

describe('kinds without a tree, and the flat listing (#1671)', () => {
  it('answers listable: false for a kind with no namespaces, leaving its flat listing exactly as it was', async () => {
    const { service, asked } = setup({ provider: 'atlassian', site: 'https://acme.atlassian.net' }, (url) =>
      url.pathname === '/rest/api/3/project/search'
        ? { body: { values: [{ key: 'ENG', name: 'Engineering' }] } }
        : undefined,
    );

    await expect(service.namespaces(CONN, 'jira', '', '', 'u1')).resolves.toEqual({
      listable: false,
      namespaces: [],
      error: null,
    });
    expect(asked).toEqual([]);

    const flat = await service.resources(CONN, 'jira', '', 'u1');
    expect(flat).toMatchObject({ listable: true, error: null, page: 1, hasMore: false, truncated: false });
    expect(flat.resources.map((r) => r.id)).toEqual(['ENG']);
  });

  it("leaves the flat GitLab call's URL byte-identical, and adds only the page verdict", async () => {
    const { service, asked } = setup({}, (url) =>
      url.pathname === '/api/v4/projects' ? { body: [project('acme/site')] } : undefined,
    );

    const res = await service.resources(CONN, 'codebase', '', 'u1');
    expect(asked).toEqual([
      `${GITLAB}/api/v4/projects?membership=true&simple=true&order_by=last_activity_at&per_page=100&page=1`,
    ]);
    expect(res.resources.map((r) => r.id)).toEqual(['acme/site']);
    expect(res).toMatchObject({ listable: true, page: 1, hasMore: false, truncated: false });

    await service.resources(CONN, 'codebase', 'needle', 'u1');
    expect(asked[1]).toBe(
      `${GITLAB}/api/v4/projects?membership=true&simple=true&order_by=last_activity_at&per_page=100&page=1&search=needle`,
    );
  });
});
