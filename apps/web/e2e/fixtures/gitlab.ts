import http from 'node:http'
import type { AddressInfo } from 'node:net'

/*
 * The fake GitLab the repository-scope browser gate (#1692, docs/features/91
 * § Discovery) dials through the real connection. No provider is contacted: the
 * API and the reconcile worker reach this process on loopback, and the data set
 * below is fixed — a case never mutates it, so every read answers the same
 * shapes.
 *
 * ## Why the advertised host is not `127.0.0.1`
 *
 * A repository's provider is derived from its URL host (`gitProviderOf` in
 * `@knowledge/contracts`: github.com, a host containing "gitlab", or a plain
 * git host), and `ConnectorsService.viaConnection` refuses a repository whose
 * derived provider — or origin — differs from the connection's. A connection
 * pointed at `http://127.0.0.1:<port>` therefore lists its tree fine but cannot
 * bind a single repository: every child the reconciler tries to create answers
 * `error.connector.connectionMismatch`, the run ends with one error per
 * repository and zero children. `*.nip.io` resolves to the address embedded in
 * the name through public DNS, so the server still listens on loopback while
 * its URLs look like a self-hosted GitLab. It is a fixture host, never a
 * product default: the only network it costs is one DNS lookup, and nothing
 * leaves the machine.
 *
 * ## Shapes
 *
 * GitLab's own: group `{ id, name, full_path, parent_id, web_url }` (a root has
 * `parent_id: null`), project `{ id, name, path_with_namespace, description,
 * namespace: { full_path }, visibility, default_branch, last_activity_at,
 * archived, web_url }`. Every paged answer carries `X-Next-Page` (empty on the
 * last page) and `X-Total-Pages`; `hasNextPage()` in
 * `apps/api/src/connectors/adapters/connection-providers.ts` reads them.
 */

/** The account `GET /api/v4/user` answers — the `POST /v1/connections` probe names it. */
export const GATE_ACCOUNT = 'gate'

/**
 * One group's row as the fake serves it. `name` is the full path on purpose:
 * the tree renders `group.name`, and the gate asserts paths, not bare names.
 */
interface FakeGroup {
  id: number
  full_path: string
  parent_id: number | null
}

const GROUPS: FakeGroup[] = [
  { id: 1, full_path: 'acme', parent_id: null },
  { id: 2, full_path: 'acme/platform', parent_id: 1 },
  { id: 3, full_path: 'acme/empty', parent_id: 1 },
  { id: 4, full_path: 'acme/big', parent_id: 1 },
  { id: 5, full_path: 'solo', parent_id: null },
]

/** `acme`'s own repository, then `acme/platform`'s three — the scope's namespace. */
const SMALL_PATHS = ['acme/site', 'acme/platform/repo-a', 'acme/platform/repo-b', 'acme/platform/repo-c']
/** `acme/big` holds this many: page 1 is 100 rows, page 2 the other 50. */
const BIG_COUNT = 150
const BIG_PATHS = Array.from({ length: BIG_COUNT }, (_, i) => `acme/big/repo-${String(i + 1).padStart(3, '0')}`)
/** The flat `/projects` listing: every repository the token can see (154). */
const ALL_PATHS = [...SMALL_PATHS, ...BIG_PATHS]

/** Direct children of `path` — one level, which is what the tree asks for. */
function groupsUnder(path: string): FakeGroup[] {
  const parent = GROUPS.find((group) => group.full_path === path)
  if (!parent) return []
  return GROUPS.filter((group) => group.parent_id === parent.id)
}

/** A node's own repositories, or (recursive) its own plus every descendant's. */
function projectsUnder(path: string, recursive: boolean): string[] {
  return ALL_PATHS.filter((projectPath) => {
    if (projectPath === path) return false
    if (!projectPath.startsWith(`${path}/`)) return false
    return recursive || projectPath.slice(path.length + 1).split('/').length === 1
  })
}

export interface FakeGitlab {
  /** The `site` a connection is created with — `http://gitlab.127.0.0.1.nip.io:<port>`. */
  site: string
  /**
   * Path and query of every request answered, in order. The gate reads the
   * `per_page=1` `hasChildren` probes off it — a leaf that draws no expander
   * because the probe answered empty, not because the client guessed.
   */
  requests: string[]
  close(): Promise<void>
}

/**
 * Start the fake on an ephemeral loopback port and answer every call the
 * adapter makes: the account probe, the root and subgroup levels (including the
 * `per_page=1` `hasChildren` probe), a node's repositories (own or recursive),
 * the flat membership listing, and the two reads behind a repository's branch
 * select (`ConnectionBranchSelect` asks as soon as a row is picked).
 */
export async function startFakeGitlab(): Promise<FakeGitlab> {
  const requests: string[] = []
  let site = ''

  const projectRow = (path: string, index: number) => ({
    id: 1000 + index,
    name: path.split('/').pop(),
    path_with_namespace: path,
    description: null,
    namespace: { full_path: path.split('/').slice(0, -1).join('/') },
    visibility: 'private',
    // Newest first, with a distinct instant per row so any order is stable.
    last_activity_at: new Date(Date.UTC(2026, 0, 1) - index * 60_000).toISOString(),
    archived: false,
    default_branch: 'main',
    web_url: `${site}/${path}`,
  })

  const groupRow = (group: FakeGroup) => ({
    id: group.id,
    name: group.full_path,
    full_path: group.full_path,
    parent_id: group.parent_id,
    web_url: `${site}/${group.full_path}`,
  })

  /** One page of `rows` with GitLab's two paging headers. `per_page=1` pages as itself. */
  const paginate = (rows: unknown[], url: URL) => {
    const perPage = Number(url.searchParams.get('per_page') ?? '20') || 20
    const page = Math.max(Number(url.searchParams.get('page') ?? '1') || 1, 1)
    const pages = Math.max(Math.ceil(rows.length / perPage), 1)
    return {
      body: rows.slice((page - 1) * perPage, page * perPage),
      headers: { 'x-next-page': page < pages ? String(page + 1) : '', 'x-total-pages': String(pages) },
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://loopback')
    // `pathname` keeps `%2F`: GitLab's full paths travel encoded inside one segment.
    const path = url.pathname
    requests.push(`${path}${url.search}`)

    const answer = (body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-next-page': '', 'x-total-pages': '1', ...headers })
      res.end(JSON.stringify(body))
    }
    const paged = (rows: unknown[]) => {
      const { body, headers } = paginate(rows, url)
      answer(body, headers)
    }
    const notFound = () => {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: `the fake GitLab does not serve ${path}` }))
    }

    const segment = path.match(/^\/api\/v4\/(groups|projects)\/([^/]+)(\/[a-z/]+)?$/)
    const id = segment ? decodeURIComponent(segment[2] ?? '') : ''

    // The account the token belongs to — `POST /v1/connections` probes it.
    if (path === '/api/v4/user') return answer({ id: 1, username: GATE_ACCOUNT, avatar_url: null })

    // Roots: `top_level_only=true&min_access_level=10`, paged.
    if (path === '/api/v4/groups') {
      return paged(GROUPS.filter((group) => group.parent_id === null).map(groupRow))
    }

    // One level down; `per_page=1` is the hasChildren probe and must stay a level read.
    if (segment?.[1] === 'groups' && segment[3] === '/subgroups') {
      return paged(groupsUnder(id).map(groupRow))
    }

    // A node's repositories. `include_subgroups=true` is the recursive read.
    if (segment?.[1] === 'groups' && segment[3] === '/projects') {
      const recursive = url.searchParams.get('include_subgroups') === 'true'
      return paged(projectsUnder(id, recursive).map((projectPath) => projectRow(projectPath, ALL_PATHS.indexOf(projectPath))))
    }

    // The flat membership listing, optionally narrowed by `search`.
    if (path === '/api/v4/projects') {
      const search = (url.searchParams.get('search') ?? '').trim().toLowerCase()
      const rows = ALL_PATHS.filter((projectPath) => !search || projectPath.toLowerCase().includes(search))
      return paged(rows.map((projectPath) => projectRow(projectPath, ALL_PATHS.indexOf(projectPath))))
    }

    // A repository's open branch, and its branches — what a picked row's select reads.
    if (segment?.[1] === 'projects' && segment[3] === undefined) return answer({ default_branch: 'main' })
    if (segment?.[1] === 'projects' && segment[3] === '/repository/branches') {
      return paged([{ name: 'main' }, { name: 'release' }])
    }

    return notFound()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const { port } = server.address() as AddressInfo
  site = `http://gitlab.127.0.0.1.nip.io:${port}`

  return {
    site,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
