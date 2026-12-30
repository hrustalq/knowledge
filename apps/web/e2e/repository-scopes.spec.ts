import { memberPrefix } from './fixtures/member-path'
import { expect, test, type APIRequestContext, type APIResponse, type BrowserContext, type Locator, type Page } from '@playwright/test'
import type {
  ConnectorRunInfo,
  CreateProjectResponse,
  CreateTokenConnectionRequest,
  CreateWorkspaceResponse,
  DeleteWorkspaceResponse,
  ListConnectorScopesResponse,
  ListConnectorsResponse,
  ListWorkspacesResponse,
} from '@knowledge/contracts'
import { startFakeGitlab, type FakeGitlab } from './fixtures/gitlab'

/*
 * The repository-scope browser gate (#1692, phase 3 of #1664, docs/features/91
 * § Discovery, § A repository scope is not a connector, § What a person sees).
 *
 * The web app, the API and the reconcile worker are the real ones. The only
 * provider is `fixtures/gitlab.ts`, a fake GitLab served on an ephemeral
 * loopback port; the API reaches it through a real `POST /v1/connections`, so
 * the tree's `hasChildren` probes, the paged repository listings, the scope
 * preview/create and the reconciler's own listing all run the shipped code.
 *
 * Two fixtures this file needs, both named in the PR:
 *
 * - **`CONNECTOR_ALLOW_PRIVATE_URLS=true`** on the API and the worker: it is
 *   what lets `assertSafeExternalUrl` and `safeFetch` accept the fake's `http:`
 *   origin. A test fixture, never a product default.
 * - **The fake's host is `gitlab.127.0.0.1.nip.io`, not `127.0.0.1`.** A
 *   repository's provider is derived from its URL host (`gitProviderOf`), and
 *   `ConnectorsService.viaConnection` refuses a repository whose derived
 *   provider or origin differs from the connection's — a bare `127.0.0.1` site
 *   links as a plain `git` repository and a reconcile creates nothing. The
 *   wildcard name resolves to loopback through public DNS, so the fake still
 *   never leaves the machine. `fixtures/gitlab.ts` carries the full reason.
 *
 * **The one stubbed write** is `POST /v1/connectors/:id/sync`: the card's
 * **Sync now** would enqueue three real harvest runs against endpoints this
 * fake does not serve. The route is fulfilled with a contract-shaped `{ run }`,
 * and the case counts the three posts, their bodies and their order. The card's
 * own selection of never-synced children stays real, and the scope reconcile is
 * never stubbed — the worker runs it against this database and Redis.
 *
 * One file, one worker: the cases share one workspace (created here, deleted in
 * `afterAll`) and run in file order — the scope case 3 creates is the one case 4
 * reconciles and case 6 deletes. Cases 7 and 8 give themselves a browser
 * context apiece: a second workspace with a plain `git` connection, and the
 * Russian catalogue.
 */

const API = process.env.E2E_API_URL ?? 'http://localhost:3000'
const RUN = Date.now().toString(36)
const WORKSPACE = `Repo scopes ${RUN}`
const PROJECT = `Platform ${RUN}`
const GIT_WORKSPACE = `Repo scopes git ${RUN}`
const GIT_PROJECT = `Typed ${RUN}`
/** `acme/site` + `acme/platform`'s three + `acme/big`'s 150. */
const FLAT_TOTAL = 154

let fake: FakeGitlab
let workspaceId = ''
let connectionId = ''
let gitWorkspaceId = ''

/**
 * One narrative, one worker: the scope case 3 creates is the one case 4
 * reconciles and case 6 deletes. Serial mode makes that explicit — a retry
 * restarts the whole group in a fresh worker with a fresh workspace, instead of
 * re-running one case that would then find none of its predecessors' state.
 */
test.describe.configure({ mode: 'serial' })

async function ok(res: APIResponse, what: string): Promise<APIResponse> {
  if (!res.ok()) throw new Error(`${what} answered ${res.status()}: ${await res.text()}`)
  return res
}

/**
 * A workspace this run owns, its purpose answered, and a project. A fresh
 * workspace's admin is sent to `/setup/purpose` on every route until it is, and
 * no case here is about onboarding.
 */
async function seedWorkspace(
  request: APIRequestContext,
  workspace: string,
  project: string,
  /** Called the moment the id exists and before the next call, so a later throw still leaves a workspace to delete. */
  onCreated: (id: string) => void,
): Promise<{ workspaceId: string; projectId: string }> {
  const created = (await (
    await ok(await request.post(`${API}/v1/workspaces`, { data: { name: workspace } }), 'POST /v1/workspaces')
  ).json()) as CreateWorkspaceResponse
  onCreated(created.workspaceId)
  await ok(
    await request.put(`${API}/v1/workspaces/${created.workspaceId}/purpose`, { data: { uses: [], description: null, disabled: [] } }),
    'PUT /v1/workspaces/:id/purpose',
  )
  const createdProject = (await (
    await ok(await request.post(`${API}/v1/projects`, { data: { workspaceId: created.workspaceId, name: project } }), 'POST /v1/projects')
  ).json()) as CreateProjectResponse
  return { workspaceId: created.workspaceId, projectId: createdProject.project.projectId }
}

test.beforeAll(async ({ request }) => {
  fake = await startFakeGitlab()
  await seedWorkspace(request, WORKSPACE, PROJECT, (id) => {
    workspaceId = id
  })
  // A real token connection: the API's `identify` probes the fake's /api/v4/user,
  // and every read below dials the fake through this row.
  const connection = (await (
    await ok(
      await request.post(`${API}/v1/connections`, {
        data: { workspaceId, provider: 'gitlab', site: fake.site, credential: 'gate-token' } satisfies CreateTokenConnectionRequest,
      }),
      'POST /v1/connections',
    )
  ).json()) as { connection: { id: string } }
  connectionId = connection.connection.id
})

test.afterAll(async ({ request }) => {
  // Every scope this file made goes first, then the workspaces. A scope left
  // behind is a row another run's connection list would read.
  if (connectionId) {
    const scopes = await request.get(`${API}/v1/connections/${connectionId}/scopes`)
    if (scopes.ok()) {
      for (const scope of ((await scopes.json()) as ListConnectorScopesResponse).scopes) {
        await request.delete(`${API}/v1/scopes/${scope.id}`)
      }
    }
  }
  for (const [id, name] of [
    [workspaceId, WORKSPACE],
    [gitWorkspaceId, GIT_WORKSPACE],
  ] as const) {
    if (!id) continue
    const deleted = await ok(await request.delete(`${API}/v1/workspaces/${id}?confirm=${encodeURIComponent(name)}`), 'DELETE /v1/workspaces/:id')
    expect(((await deleted.json()) as DeleteWorkspaceResponse).deletedAt).toBeTruthy()
  }
  // The teardown is the proof: the roster no longer lists either workspace.
  const roster = (await (await ok(await request.get(`${API}/v1/workspaces`), 'GET /v1/workspaces')).json()) as ListWorkspacesResponse
  const ids = roster.workspaces.map((workspace) => workspace.workspaceId)
  expect(ids).not.toContain(workspaceId)
  if (gitWorkspaceId) expect(ids).not.toContain(gitWorkspaceId)
  await fake.close()
})

/** The server render reads the cookie; `getWorkspaceId()` on the client reads localStorage. */
let prefix: string
async function selectWorkspace(context: BrowserContext, baseURL: string, id: string, lang: 'en' | 'ru') {
  await context.addCookies([{ name: 'kn_lang', value: lang, url: baseURL }])
  await context.addInitScript(language => localStorage.setItem('kn_lang', language), lang)
  return memberPrefix(context.request, id)
}

test.beforeEach(async ({ context, baseURL }) => {
  prefix = await selectWorkspace(context, baseURL!, workspaceId, 'en')
})

/**
 * The Connections tab, the connect dialog, and the existing account's **Use**.
 * The gate never pastes a token: the sign-in step offers the workspace's own
 * connection, and the resources step mounts once that connection is chosen.
 * Returns the open dialog.
 */
async function openResources(page: Page, use = 'Use', publish = true): Promise<Locator> {
  await page.goto(prefix + '/settings/connectors?tab=connections')
  await expect(page.getByRole('heading', { level: 1, name: use === 'Use' ? 'Connectors' : 'Коннекторы' })).toBeVisible()
  const dialog = page.getByRole('dialog')
  // A click can land before hydration; retry only while the dialog is still closed.
  await expect(async () => {
    await page.getByRole('button', { name: use === 'Use' ? 'Add connection' : 'Добавить подключение', exact: true }).click()
    await expect(dialog).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 15_000 })
  // The tile's name carries its connected count ("GitLab 1 connected"), so the prefix is the anchor.
  await dialog.getByRole('button', { name: /^GitLab/ }).click()
  // The workspace's own accounts, not "your accounts" from other workspaces —
  // the same provider may be connected there too (and is on a dev host that ran
  // this gate before), and each of those rows carries its own Use button.
  const existing = dialog.locator('section').filter({ hasText: /Already connected|Уже подключено/ })
  await existing.getByRole('button', { name: use, exact: true }).click()
  await expect(dialog.getByRole('navigation', { name: use === 'Use' ? 'Namespaces' : 'Пространства имён' })).toBeVisible()
  if (publish) await dialog.getByRole('checkbox', { name: use === 'Use' ? 'Publish pages to a project' : 'Публиковать страницы в проекте' }).click()
  return dialog
}

/** The tree's root level. A Russian page names it differently, so the label travels with the call. */
const tree = (page: Page, label = 'Namespaces') => page.getByRole('navigation', { name: label })
/** The right pane's rows: the only `ul.divide-y` in the link step. */
const resourceRows = (page: Page) => page.locator('ul.divide-y > li')
const rowCheckbox = (page: Page, label: string) => resourceRows(page).filter({ hasText: label }).getByRole('checkbox')
/** The section's card for the scope this file created. */
const scopeCard = (page: Page) =>
  page.getByRole('region', { name: 'Repository scopes' }).getByRole('article').filter({ hasText: 'acme/platform' })

/**
 * Open the Connections tab and wait for the scopes section. It renders only
 * after the accounts read and this connection's scope list both answer, and a
 * cold stack has no five-second guarantee for that pair — so the anchor is the
 * rendered section, not a longer timeout on every following assertion.
 */
async function openScopeSection(page: Page): Promise<Locator> {
  await page.goto(prefix + '/settings/connectors?tab=connections')
  await expect(page.getByRole('heading', { level: 1, name: 'Connectors' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Repository scopes' })).toBeVisible({ timeout: 20_000 })
  return scopeCard(page)
}

/** Press Tab until the expression is true; a keyboard walk is a loop, never a fixed count. */
async function tabUntil(page: Page, expression: string, limit = 80): Promise<void> {
  for (let press = 0; press < limit; press += 1) {
    if (await page.evaluate(expression)) return
    await page.keyboard.press('Tab')
  }
  throw new Error(`Tab never satisfied: ${expression}`)
}

test('the tree reads one level per request and draws an expander only where upstream proved children', async ({ page }) => {
  const levels: URL[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname.endsWith('/namespaces')) levels.push(url)
  })
  await openResources(page)

  const roots = tree(page)
  const acme = roots.getByRole('button', { name: 'acme', exact: true })
  const solo = roots.getByRole('button', { name: 'solo', exact: true })
  await expect(acme).toBeVisible()
  await expect(solo).toBeVisible()
  // The root row means "no filter" and starts selected.
  await expect(roots.getByRole('button', { name: 'All repositories', exact: true })).toHaveAttribute('aria-current', 'true')
  // `hasChildren` is proved upstream by a `per_page=1` probe per node, and a
  // leaf draws no expander at all — not a disabled one.
  // `per_page=1` exactly, not a substring: the level fetch asks for `per_page=100`, and a prefix match would let it stand in for the probe.
  const probed = (group: string) =>
    fake.requests.some((request) => {
      const [path, query = ''] = request.split('?')
      return path === `/api/v4/groups/${group}/subgroups` && new URLSearchParams(query).get('per_page') === '1'
    })
  await expect.poll(() => probed('acme')).toBe(true)
  await expect.poll(() => probed('solo')).toBe(true)
  await expect(acme).toHaveAttribute('aria-expanded', 'false')
  await expect(solo).not.toHaveAttribute('aria-expanded')

  await acme.click()
  await expect(acme).toHaveAttribute('aria-expanded', 'true')
  const platform = roots.getByRole('button', { name: 'acme/platform', exact: true })
  const empty = roots.getByRole('button', { name: 'acme/empty', exact: true })
  await expect(platform).toBeVisible()
  await expect(empty).toBeVisible()
  await expect(roots.getByRole('button', { name: 'acme/big', exact: true })).toBeVisible()
  // One level: the sibling root is not re-listed and no grandchild is drawn.
  await expect(solo).toHaveCount(1)
  await expect(roots.getByRole('button', { name: /^acme\/platform\// })).toHaveCount(0)
  await expect(empty).not.toHaveAttribute('aria-expanded')

  // The request that produced the level names the parent — rendered rows alone
  // could come from anywhere.
  expect(levels.map((url) => url.searchParams.get('parent'))).toEqual([null, 'acme'])
  for (const url of levels) expect(url.searchParams.get('kind')).toBe('codebase')

  await platform.click()
  for (const name of ['acme/platform/repo-a', 'acme/platform/repo-b', 'acme/platform/repo-c']) {
    await expect(page.getByText(name, { exact: true })).toBeVisible()
  }
  await expect(resourceRows(page).getByRole('checkbox')).toHaveCount(3)
  await expect(page.getByRole('navigation', { name: 'Path' })).toContainText('acme/platform')
})

test('index-only links allow a workspace without a project and a second project folder on one repository', async ({ page }) => {
  const sent: Record<string, unknown>[] = []
  await page.route('**/connections/*/code-links', async route => {
    if (route.request().method() === 'POST') sent.push(route.request().postDataJSON())
    await route.fulfill({ json: { links: [] } })
  })
  const dialog = await openResources(page, 'Use', false)
  await tree(page).getByRole('button', { name: 'acme', exact: true }).click()
  await tree(page).getByRole('button', { name: 'acme/platform', exact: true }).click()
  await rowCheckbox(page, 'acme/platform/repo-a').click()
  const submit = dialog.getByRole('button', { name: 'Link and index code' })
  await expect(submit).toBeEnabled()
  await expect(dialog.getByRole('combobox', { name: 'Project' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Add another scope or folder' }).click()
  await dialog.getByRole('combobox', { name: 'Code access' }).last().click()
  await page.getByRole('option', { name: 'Project', exact: true }).click()
  await expect(submit).toBeDisabled()
  await dialog.getByRole('combobox', { name: 'Project' }).click()
  await page.getByRole('option', { name: PROJECT, exact: true }).click()
  await dialog.getByPlaceholder('whole repository').last().fill('apps/web')
  await submit.click()
  await expect(dialog.getByText(/Code links saved/)).toBeVisible()
  expect(sent).toHaveLength(2)
  expect(sent[0]).toMatchObject({ scope: 'workspace', folder: '' })
  expect(sent[0]).not.toHaveProperty('projectId')
  expect(sent[1]).toMatchObject({ scope: 'project', projectId: expect.any(String), folder: 'apps/web', repoUrl: sent[0].repoUrl })
})

test('Load more appends the namespace page and keeps a row picked on page 1', async ({ page }) => {
  const reads: URL[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname.endsWith('/resources')) reads.push(url)
  })
  await openResources(page)
  await tree(page).getByRole('button', { name: 'acme', exact: true }).click()
  await tree(page).getByRole('button', { name: 'acme/big', exact: true }).click()

  const boxes = resourceRows(page).getByRole('checkbox')
  await expect(boxes).toHaveCount(100)
  expect(reads.at(-1)?.searchParams.get('namespace')).toBe('acme/big')
  expect(reads.at(-1)?.searchParams.get('page')).toBe('1')

  await boxes.first().click()
  await expect(boxes.first()).toHaveAttribute('aria-checked', 'true')

  await page.getByRole('button', { name: 'Load more', exact: true }).click()
  await expect(boxes).toHaveCount(150)
  // The pick lives outside the query pages: the second page replacing the first
  // must not drop it.
  await expect(boxes.first()).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByText('acme/big/repo-150', { exact: true })).toBeVisible()
  expect(reads.filter((url) => url.searchParams.get('page') === '2')).toHaveLength(1)
})

test('Preview gates Create, and the created scope replaces the form without losing the hand-picked row', async ({ page, request }) => {
  let previews = 0
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/scopes/preview')) previews += 1
  })
  const dialog = await openResources(page)
  await tree(page).getByRole('button', { name: 'acme', exact: true }).click()
  await tree(page).getByRole('button', { name: 'acme/platform', exact: true }).click()

  // A hand-picked repository, then the whole namespace as a scope.
  await rowCheckbox(page, 'acme/platform/repo-a').click()
  await expect(page.getByRole('heading', { name: 'Where each one goes' })).toBeVisible()
  await page.getByRole('button', { name: 'Link this group/org', exact: true }).click()

  const create = dialog.getByRole('button', { name: 'Create scope', exact: true })
  await expect(create).toBeDisabled()
  await dialog.getByRole('combobox', { name: 'Project' }).click()
  await page.getByRole('option', { name: PROJECT, exact: true }).click()
  await expect(create).toBeDisabled()

  await dialog.getByRole('button', { name: 'Preview', exact: true }).click()
  await expect.poll(() => previews).toBe(1)
  await expect(dialog.getByText('3 of 3 repositories', { exact: true })).toBeVisible()
  for (const name of ['acme/platform/repo-a', 'acme/platform/repo-b', 'acme/platform/repo-c']) {
    await expect(dialog.locator('ul.font-mono li', { hasText: name })).toHaveCount(1)
  }
  await expect(create).toBeEnabled()

  // An edit after the preview invalidates its fingerprint: Create is disabled
  // until a fresh preview answers for exactly these fields.
  await dialog.getByPlaceholder('acme/platform/**').fill('acme/platform/**')
  await expect(create).toBeDisabled()
  await dialog.getByRole('button', { name: 'Preview', exact: true }).click()
  await expect.poll(() => previews).toBe(2)
  await expect(create).toBeEnabled()

  await create.click()
  // The card replaces the form in place, and the dialog stays open (3.2's decision).
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('article')).toBeVisible()
  await expect(dialog.getByText('No connectors', { exact: true })).toBeVisible()
  await expect(dialog.getByText('Never reconciled', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Create scope', exact: true })).toHaveCount(0)

  const scopes = (await (
    await ok(await request.get(`${API}/v1/connections/${connectionId}/scopes`), 'GET /v1/connections/:id/scopes')
  ).json()) as ListConnectorScopesResponse
  expect(scopes.scopes).toHaveLength(1)

  await dialog.getByRole('button', { name: 'Back to repositories', exact: true }).click()
  // Back returns to the tree and the list exactly as they were left.
  await expect(tree(page)).toBeVisible()
  await expect(rowCheckbox(page, 'acme/platform/repo-a')).toHaveAttribute('aria-checked', 'true')
})

/** A contract-shaped answer for the stubbed `Sync now` posts; the card reads nothing from it. */
function syncRun(connectorId: string, index: number, workspace: string): ConnectorRunInfo {
  const now = new Date().toISOString()
  return {
    id: `sync-stub-${index}`,
    connectorId,
    workspaceId: workspace,
    direction: 'pull',
    trigger: 'manual',
    status: 'queued',
    mode: 'auto',
    phase: null,
    stage: null,
    progress: null,
    created: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    conflicts: 0,
    discovered: 0,
    applied: 0,
    reverted: 0,
    awaitingReview: 0,
    warnings: [],
    error: null,
    startedAt: null,
    completedAt: null,
    createdAt: now,
  }
}

test('Reconcile now runs the real worker, and the card reports the three children it created', async ({ page, request }) => {
  const scopes = (await (
    await ok(await request.get(`${API}/v1/connections/${connectionId}/scopes`), 'GET /v1/connections/:id/scopes')
  ).json()) as ListConnectorScopesResponse
  expect(scopes.scopes, 'case 3 created the scope this case reconciles').toHaveLength(1)

  const card = await openScopeSection(page)
  await expect(card).toHaveCount(1)
  await expect(card.getByText('No connectors', { exact: true })).toBeVisible()
  await expect(card.getByText('Never reconciled', { exact: true })).toBeVisible()

  await card.getByRole('button', { name: 'Reconcile now', exact: true }).click()
  // Web-first: the card polls the run while it is queued/running and refetches
  // its families when it settles, so the rendered state is the assertion.
  await expect(card.getByText('Done', { exact: true })).toBeVisible({ timeout: 45_000 })
  await expect(card).toContainText('3 connectors', { timeout: 20_000 })
  // New children start with no `lastSyncedAt` (docs/features/91 § Reconciliation):
  // the card says so, and draws no paused line because that count is zero.
  await expect(card).toContainText('3 never synced', { timeout: 20_000 })
  await expect(card.locator('p').filter({ hasText: 'connectors' })).not.toContainText('paused')
  await expect(card).toContainText('3 added · 0 resumed · 0 paused · 0 unchanged')

  // --- the one stubbed write: Sync now's three harvest posts -----------------
  const syncs: Array<{ start: number; end: number; body: unknown }> = []
  await page.route(
    (url) => /\/v1\/connectors\/[^/]+\/sync$/.test(url.pathname),
    async (route) => {
      const start = Date.now()
      const body = route.request().postDataJSON() as unknown
      const connectorId = new URL(route.request().url()).pathname.split('/').at(-2) ?? ''
      // A held response makes "sequential" observable: a concurrent loop would
      // start the next post while this one is still open.
      await new Promise((resolve) => setTimeout(resolve, 120))
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ run: syncRun(connectorId, syncs.length + 1, workspaceId) }),
      })
      syncs.push({ start, end: Date.now(), body })
    },
  )
  const syncNow = card.getByRole('button', { name: 'Sync now', exact: true })
  await expect(syncNow).toBeEnabled()
  await syncNow.click()
  await expect.poll(() => syncs.length, { timeout: 20_000 }).toBe(3)
  expect(syncs.map((sync) => sync.body)).toEqual([{ direction: 'pull' }, { direction: 'pull' }, { direction: 'pull' }])
  for (let index = 1; index < syncs.length; index += 1) {
    expect(syncs[index]!.start, `post ${index + 1} waited for post ${index}`).toBeGreaterThanOrEqual(syncs[index - 1]!.end)
  }

  // --- the connectors the reconcile created ---------------------------------
  await page.goto(prefix + '/settings/connectors')
  for (const name of ['repo-a', 'repo-b', 'repo-c']) {
    await expect(page.getByRole('link', { name: `acme/platform/${name} · ${PROJECT}`, exact: true })).toBeVisible()
  }
  await expect(page.getByText('Scope', { exact: true })).toHaveCount(3)

  await page.getByRole('link', { name: `acme/platform/repo-a · ${PROJECT}`, exact: true }).click()
  // The rail reads the scope itself: what a reconcile supplies is inherited, not copied.
  await expect(page.getByRole('heading', { level: 2, name: 'Inherited from acme/platform' })).toBeVisible()
})

test('the dialog fits 1280 and 390, and the keyboard reaches the tree rows and the form', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await openResources(page)
  const wide = await page.evaluate(() => {
    const box = document.querySelector('[data-slot="dialog-content"]')!.getBoundingClientRect()
    return { left: box.left, right: box.right, viewport: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }
  })
  expect(wide.left).toBeGreaterThanOrEqual(-1)
  expect(wide.right).toBeLessThanOrEqual(wide.viewport + 1)
  expect(wide.scrollWidth).toBeLessThanOrEqual(wide.viewport + 1)

  // A Tab walk reaches the tree rows; Enter selects the focused one.
  await expect(tree(page).getByRole('button', { name: 'acme', exact: true })).toBeVisible()
  await tabUntil(page, 'document.activeElement instanceof HTMLButtonElement && document.activeElement.textContent.trim() === "acme"')
  expect(await page.evaluate('Boolean(document.activeElement?.matches(":focus-visible"))')).toBe(true)
  await page.keyboard.press('Enter')
  await expect(page.locator('nav[aria-label="Namespaces"] button[aria-current="true"]')).toHaveText('acme')
  await expect(page.locator('nav[aria-label="Namespaces"] button[aria-current="true"]')).toHaveAttribute('aria-expanded', 'true')

  // The form's own controls are reachable too: the include field, then Preview.
  await page.getByRole('button', { name: 'Link this group/org', exact: true }).click()
  await tabUntil(
    page,
    'document.activeElement instanceof HTMLTextAreaElement && document.activeElement.placeholder === "acme/platform/**"',
  )
  expect(await page.evaluate('Boolean(document.activeElement?.matches(":focus-visible"))')).toBe(true)
  await tabUntil(page, 'document.activeElement instanceof HTMLButtonElement && document.activeElement.textContent.trim() === "Preview"')

  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  // A phone: the same dialog fits the viewport, and the section's card does too.
  await page.setViewportSize({ width: 390, height: 844 })
  await openResources(page)
  const narrow = await page.evaluate(() => {
    const box = document.querySelector('[data-slot="dialog-content"]')!.getBoundingClientRect()
    return { left: box.left, right: box.right, viewport: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }
  })
  expect(narrow.left).toBeGreaterThanOrEqual(-1)
  expect(narrow.right).toBeLessThanOrEqual(narrow.viewport + 1)
  expect(narrow.scrollWidth).toBeLessThanOrEqual(narrow.viewport + 1)

  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const card = await openScopeSection(page)
  await expect(card).toBeVisible()
  const box = await card.boundingBox()
  expect(box).not.toBeNull()
  expect(box!.x).toBeGreaterThanOrEqual(-1)
  expect(box!.x + box!.width).toBeLessThanOrEqual(391)
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(391)
})

test('Delete asks with the "connectors stay" sentence and leaves the connectors unbadged', async ({ page, request }) => {
  const before = (await (
    await ok(await request.get(`${API}/v1/connectors?workspaceId=${workspaceId}`), 'GET /v1/connectors')
  ).json()) as ListConnectorsResponse
  expect(before.connectors).toHaveLength(3)

  const card = await openScopeSection(page)
  await expect(card).toHaveCount(1)
  await card.getByRole('button', { name: 'Delete acme/platform', exact: true }).click()

  const ask = page.getByRole('alertdialog')
  await expect(ask).toBeVisible()
  await expect(ask.getByText('Delete this scope?', { exact: true })).toBeVisible()
  await expect(ask).toContainText('Its connectors and pages stay; only the scope link is removed.')
  await ask.getByRole('button', { name: 'Delete', exact: true }).click()

  await expect(scopeCard(page)).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Repository scopes' })).toHaveCount(0)

  // The three connectors survive as ordinary connectors: no Scope badge.
  await page.goto(prefix + '/settings/connectors')
  for (const name of ['repo-a', 'repo-b', 'repo-c']) {
    await expect(page.getByRole('link', { name: `acme/platform/${name} · ${PROJECT}`, exact: true })).toBeVisible()
  }
  await expect(page.getByText('Scope', { exact: true })).toHaveCount(0)

  const after = (await (
    await ok(await request.get(`${API}/v1/connectors?workspaceId=${workspaceId}`), 'GET /v1/connectors')
  ).json()) as ListConnectorsResponse
  expect(after.connectors).toHaveLength(3)
  expect(after.connectors.every((connector) => connector.scopeId === null)).toBe(true)
})

test('All repositories is still the flat listing, and a plain git connection creates through the typed fields', async ({ browser, baseURL, request }) => {
  const main = await browser.newContext({ baseURL })
  try {
    prefix = await selectWorkspace(main, baseURL!, workspaceId, 'en')
    const page = await main.newPage()
    const reads: URL[] = []
    page.on('request', (request) => {
      const url = new URL(request.url())
      if (url.pathname.endsWith('/resources')) reads.push(url)
    })
    await openResources(page)
    await expect(tree(page).getByRole('button', { name: 'All repositories', exact: true })).toHaveAttribute('aria-current', 'true')
    // The flat listing is one page by construction: no namespace, and `page` is
    // only ever sent with one.
    await expect.poll(() => reads.length, { timeout: 15_000 }).toBeGreaterThan(0)
    for (const url of reads) {
      // The flat listing is one page by construction: no namespace, and `page`
      // is only ever sent with one.
      expect(url.searchParams.has('namespace'), 'All repositories never asks for a namespace').toBe(false)
      expect(url.searchParams.has('page'), 'All repositories is one page').toBe(false)
    }
    await expect(resourceRows(page).getByRole('checkbox')).toHaveCount(FLAT_TOTAL)

    // --- a second workspace, a plain git connection, the typed path ----------
    const seeded = await seedWorkspace(request, GIT_WORKSPACE, GIT_PROJECT, (id) => {
      gitWorkspaceId = id
    })
    const connection = (await (
      await ok(
        await request.post(`${API}/v1/connections`, {
          // `git` has no account API: `identify` answers null without a probe, and the site is only stored.
          data: { workspaceId: seeded.workspaceId, provider: 'git', site: 'https://git.example.test', credential: 'gate-token' } satisfies CreateTokenConnectionRequest,
        }),
        'POST /v1/connections',
      )
    ).json()) as { connection: { id: string } }

    const other = await browser.newContext({ baseURL })
    try {
      const otherPrefix = await selectWorkspace(other, baseURL!, seeded.workspaceId, 'en')
      const typed = await other.newPage()
      await typed.goto(otherPrefix + '/settings/connectors?tab=connections')
      await expect(typed.getByRole('heading', { level: 1, name: 'Connectors' })).toBeVisible()
      const dialog = typed.getByRole('dialog')
      await expect(async () => {
        await typed.getByRole('button', { name: 'Add connection', exact: true }).click()
        await expect(dialog).toBeVisible({ timeout: 1_000 })
      }).toPass({ timeout: 15_000 })
      await dialog.getByRole('button', { name: /^Other git host/ }).click()
      await dialog
        .locator('section')
        .filter({ hasText: /Already connected|Уже подключено/ })
        .getByRole('button', { name: 'Use', exact: true })
        .click()
      // A provider with no listing draws the typed fields, one entry to fill in.
      await expect(dialog.getByText('Add another', { exact: true })).toBeVisible()
      await dialog.getByPlaceholder('https://git.example.test/group/repository').fill('https://git.example.test/team/repo')
      await dialog.getByRole('combobox').first().click()
      await typed.getByRole('option', { name: GIT_PROJECT, exact: true }).click()
      const posted = typed.waitForResponse((response) => response.url().includes('/links'))
      await dialog.getByRole('button', { name: 'Create 1 connector', exact: true }).click()
      const answer = await posted
      expect(answer.status()).toBe(201)
      const results = ((await answer.json()) as { results: Array<{ status: string; error: string | null }> }).results
      expect(results.map((result) => result.error)).toEqual([null])
      expect(results.map((result) => result.status)).toEqual(['created'])

      const connectors = (await (
        await ok(await request.get(`${API}/v1/connectors?workspaceId=${seeded.workspaceId}`), 'GET /v1/connectors')
      ).json()) as ListConnectorsResponse
      expect(connectors.connectors).toHaveLength(1)
      expect(connectors.connectors[0]?.config['repoUrl']).toBe('https://git.example.test/team/repo')
      expect(connectors.connectors[0]?.connectionId).toBe(connection.connection.id)
      expect(connectors.connectors[0]?.projectId).toBe(seeded.projectId)
    } finally {
      await other.close()
    }
  } finally {
    await main.close()
  }
})

test('the Russian catalogue drives the tree, the form, the card and the delete sentence', async ({ browser, baseURL, request }) => {
  const context = await browser.newContext({ baseURL })
  try {
    prefix = await selectWorkspace(context, baseURL!, workspaceId, 'ru')
    const page = await context.newPage()
    const dialog = await openResources(page, 'Выбрать')

    const roots = tree(page, 'Пространства имён')
    await expect(roots.getByRole('button', { name: 'Все репозитории', exact: true })).toBeVisible()
    await roots.getByRole('button', { name: 'acme', exact: true }).click()
    // `acme/empty` holds nothing today: the form still creates — it links what appears later.
    await roots.getByRole('button', { name: 'acme/empty', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Связать эту группу/организацию', exact: true })).toBeVisible()

    await page.getByRole('button', { name: 'Связать эту группу/организацию', exact: true }).click()
    await dialog.getByRole('combobox', { name: 'Проект' }).click()
    await page.getByRole('option', { name: PROJECT, exact: true }).click()
    const create = dialog.getByRole('button', { name: 'Создать область', exact: true })
    await expect(create).toBeDisabled()
    await dialog.getByRole('button', { name: 'Предпросмотр', exact: true }).click()
    await expect(dialog.getByText('0 из 0 репозиториев', { exact: true })).toBeVisible()
    await expect(create).toBeEnabled()
    await create.click()

    const card = dialog.getByRole('article')
    await expect(card).toBeVisible()
    await expect(card.getByText('Сверок ещё не было', { exact: true })).toBeVisible()
    await expect(card.getByRole('button', { name: 'Сверить сейчас', exact: true })).toBeVisible()
    await expect(card.getByRole('button', { name: 'Синхронизировать', exact: true })).toBeDisabled()

    await card.getByRole('button', { name: 'Удалить acme/empty', exact: true }).click()
    const ask = page.getByRole('alertdialog')
    await expect(ask).toBeVisible()
    await expect(ask.getByText('Удалить область?', { exact: true })).toBeVisible()
    await expect(ask).toContainText('Коннекторы и страницы останутся; удаляется только связь с областью.')
    await ask.getByRole('button', { name: 'Удалить', exact: true }).click()
    await expect(dialog.getByRole('article')).toHaveCount(0)

    // Nothing of this case is left behind: the scope list answers empty.
    const scopes = (await (
      await ok(await request.get(`${API}/v1/connections/${connectionId}/scopes`), 'GET /v1/connections/:id/scopes')
    ).json()) as ListConnectorScopesResponse
    expect(scopes.scopes).toHaveLength(0)
  } finally {
    await context.close()
  }
})
