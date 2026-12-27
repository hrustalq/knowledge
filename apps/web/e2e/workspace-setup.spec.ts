import { expect, test, type Page } from '@playwright/test'
import { hydrated } from './fixtures/editor-ai-panel'

const workspaceId = '962e7f2c-0dfc-49cc-998e-e4d7ed696132'
const member = { workspaceId, role: 'admin' }
const account = {
  userId: 'owner', email: 'alex@example.com', displayName: 'Alex', mode: 'session', isAdmin: false,
  emailVerified: true, emailVerificationRequired: false, notesEnabled: false, canCreateWorkspace: true, memberships: [] as typeof member[],
}

// The regular browser suite runs as the dev principal. Supply a session and
// its memberships here, including on the full reload after a workspace switch.
async function setup(page: Page, initial: typeof account | null) {
  const state = { me: initial, scopedReads: 0, creations: 0 }
  await page.addInitScript(() => {
    // Drop both the dev principal's HTML and its state before Vue mounts.
    document.addEventListener('readystatechange', () => {
      document.querySelector('#app')?.replaceChildren()
      delete (window as Window & { __PINIA__?: unknown }).__PINIA__
    }, { once: true })
  })
  await page.routeWebSocket('**/v1/events/ws*', () => {})
  await page.route('**/v1/**', route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.split('/v1/')[1]
    if (path === 'me') return state.me ? route.fulfill({ json: state.me }) : route.fulfill({ status: 401, json: {} })
    if (path === 'auth/logout') {
      state.me = null
      return route.fulfill({ json: { ok: true } })
    }
    if (path === 'auth/signup') {
      state.me = account
      return route.fulfill({ json: { me: state.me } })
    }
    if (path === 'workspaces' && req.method() === 'POST') {
      state.creations++
      expect(req.postDataJSON()).toEqual({ name: 'Acme' })
      state.me = { ...account, memberships: [member] }
      return route.fulfill({ json: { workspaceId, name: 'Acme', slug: 'acme' } })
    }
    if (path === 'projects' && req.method() === 'POST') {
      expect(req.postDataJSON()).toMatchObject({ workspaceId, name: 'API manuals' })
      return route.fulfill({ json: { project: { projectId: 'manuals', slug: 'api-manuals', name: 'API manuals' } } })
    }
    if (path === `workspaces/${workspaceId}/purpose` && req.method() === 'PUT') {
      expect(req.postDataJSON()).toMatchObject({ uses: ['engineering-docs'], disabled: expect.arrayContaining(['workflows']) })
      return route.fulfill({ json: { workspaceId, ...req.postDataJSON(), purposeAsked: true } })
    }
    if (path === 'me/permissions' || path?.startsWith('workspaces/') || path === 'projects' || path === 'documents/tree' || path === 'me/voice-profile') state.scopedReads++
    const admin = state.me?.memberships.some(m => m.role === 'admin')
    const replies: Record<string, unknown> = {
      'auth/sso/providers': { enabled: false, providers: [], passwordLogin: true, signupEnabled: true, emailVerificationRequired: false },
      notes: { notes: [], nextCursor: null },
      'me/workspace-discovery': { workspaces: [] },
      'me/permissions': { 'workspace:admin': admin, 'workspace:contribute': admin, 'workspace:view': true },
      workspaces: { workspaces: [{ workspaceId, name: 'Acme', slug: 'acme', memberCount: 1 }] },
      [`workspaces/${workspaceId}/features`]: { workspaceId, disabled: [], unavailable: [], purposeAsked: !admin },
      [`workspaces/${workspaceId}/editing-policy`]: { publishMode: { effective: 'review' }, historyAudience: { effective: 'everyone' } },
      projects: { projects: [{ projectId: 'manuals', slug: 'api-manuals', name: 'API manuals', createdAt: '2026-01-01' }] },
      'documents/tree': { roots: [] },
      'documents/graph': { nodes: [], edges: [], pageLinks: [] },
      'mcp/connection': { url: 'https://example.test/v1/mcp', serverName: 'knowledge', authMode: 'none' },
      'auth/url-ticket': { ticket: 'kt_fixture' },
      'ai/agents/runs/active': { total: 0, runs: [], offset: 0 },
    }
    return route.fulfill({ json: replies[path!] ?? { items: [], projects: [], counts: {}, documents: [], threads: [], entries: [], unread: 0 } })
  })
  return state
}

test('signup without a membership creates a first workspace and project, then saves its purpose', async ({ page }) => {
  const state = await setup(page, null)
  await page.goto('/signup')
  await hydrated(page)
  await page.locator('#name').fill(account.displayName)
  await page.locator('#email').fill(account.email)
  await page.locator('#password').fill('TestSignup123')
  await page.locator('#confirm').fill('TestSignup123')
  await page.getByRole('button', { name: 'Sign up' }).click()
  await expect(page.getByRole('heading', { name: 'Welcome, Alex' })).toBeVisible()
  expect(state.scopedReads).toBe(0)
  await page.getByLabel('Workspace name').fill('   ')
  const create = page.getByRole('button', { name: 'Create workspace' })
  await expect(create).toBeDisabled()
  await page.getByLabel('Workspace name').fill(' Acme ')
  await page.getByRole('button', { name: 'Developer' }).click()
  await page.getByText('Language and theme').click()
  await page.getByRole('button', { name: 'Dark', exact: true }).click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await create.click()
  await expect(page.getByLabel('Project name')).toHaveValue('Engineering docs')
  await page.getByLabel('Project name').fill('API manuals')
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page.getByRole('heading', { name: 'What is this workspace for?' })).toBeVisible({ timeout: 15000 })
  await expect(page).toHaveURL(/\/acme\/setup\/purpose/)
  expect(await page.evaluate(() => [localStorage.getItem('kn_ws'), localStorage.getItem('kn_proj')])).toEqual([null, null])
  expect((await page.context().cookies()).filter(c => ['kn_ws', 'kn_proj'].includes(c.name))).toEqual([])
  await page.getByRole('button', { name: 'Choose from a list instead' }).click()
  await page.locator('#use-engineering-docs').click()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(page).toHaveURL('/acme/api-manuals/documents')
  await expect(page.getByText('No pages yet', { exact: true })).toBeVisible()
  expect(state.creations).toBe(1)
})

test('signup waits for policy, retries a failed read and respects the address even with an admin password exception', async ({ page }) => {
  await setup(page, null)
  let probes = 0
  let signups = 0
  const options = { enabled: true, providers: [], passwordLogin: true, signupEnabled: true, emailVerificationRequired: true }
  await page.route('**/v1/auth/sso/providers*', route => {
    if (++probes === 1) return route.fulfill({ status: 503, json: {} })
    return route.fulfill({ json: options })
  })
  await page.route('**/v1/auth/sso/discover', route => {
    const enforced = route.request().postDataJSON().email === account.email
    return route.fulfill({ json: { ...options, method: 'password', enforced, passwordAllowed: true, signupEnabled: !enforced } })
  })
  await page.route('**/v1/auth/signup', route => { signups++; return route.fulfill({ status: 403, json: {} }) })
  await page.goto('/signup')
  await expect(page.getByRole('alert')).toContainText('Couldn’t check')
  await expect(page.locator('#password')).toHaveCount(0)
  await page.getByRole('button', { name: 'Retry' }).press('Enter')
  const email = page.locator('#email')
  await expect(email).toBeFocused()
  await email.fill(account.email)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert')).toContainText('through your organization')
  await expect(page.locator('#password')).toHaveCount(0)
  await page.getByRole('button', { name: 'Use another address' }).press('Enter')
  await email.fill('alex@other.test')
  await page.keyboard.press('Enter')
  await expect(page.locator('#name')).toBeFocused()
  await expect(email).toHaveAttribute('readonly')
  await expect(page.getByText(/Confirm your email before/)).toBeVisible()
  expect(signups).toBe(0)
  await page.locator('#name').fill('Alex')
  await page.locator('#password').fill('TestSignup123')
  await page.locator('#confirm').fill('TestSignup123')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert')).toContainText('Self-registration is closed')
  await expect(page.getByRole('button', { name: 'Sign up' })).toHaveCount(0)
  expect(signups).toBe(1)
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL('/login')
  await expect(page.getByRole('link', { name: 'Create account' })).toBeVisible()
  await email.fill(account.email)
  await page.keyboard.press('Enter')
  await expect(page.locator('#password')).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(page.locator('#password')).toBeFocused()
  await expect(page.getByRole('link', { name: 'Create account' })).toHaveCount(0)
})

test('login retries a failed probe and keeps a personal destination when an older API omits signup policy', async ({ page }) => {
  const state = await setup(page, null)
  await page.route('**/v1/auth/sso/providers*', route => route.fulfill({ json: { enabled: false, providers: [] } }))
  await page.route('**/v1/auth/sso/providers*', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
  await page.route('**/v1/auth/login', route => {
    state.me = { ...account, notesEnabled: true, canCreateWorkspace: false }
    return route.fulfill({ json: { me: state.me } })
  })
  await page.goto('/notes')
  await expect(page.getByRole('alert')).toContainText('Couldn’t check')
  const signup = page.getByRole('link', { name: 'Create account' })
  await expect(signup).toHaveCount(0)
  await page.getByRole('button', { name: 'Retry' }).press('Enter')
  await expect(page.locator('#email')).toBeFocused()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(signup).toHaveCount(0)
  await page.locator('#email').fill(account.email)
  await page.locator('#password').fill('TestSignup123')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL('/notes')
  await page.getByRole('button', { name: 'New note' }).first().press('Enter')
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(page.locator('#note-create-filing-workspace')).toHaveCount(0)
  expect(state.scopedReads).toBe(0)
})

test('optional verification stays reachable without offering discovery or disabled notes', async ({ page }) => {
  const state = await setup(page, { ...account, canCreateWorkspace: false, emailVerified: false })
  let attempts = 0
  await page.route('**/v1/auth/resend-verification', route => {
    if (++attempts === 1) return route.fulfill({ status: 503, json: { message: 'Try later' } })
    state.me = { ...account, canCreateWorkspace: false }
    return route.fulfill({ json: { alreadyVerified: true } })
  })
  await page.goto('/')
  await expect(page.getByRole('link', { name: 'Confirm your email' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Notes' })).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Find a workspace' })).toHaveCount(0)
  await page.getByRole('link', { name: 'Confirm your email' }).press('Enter')
  const resend = page.getByRole('button', { name: 'Send a new link' })
  await resend.press('Enter')
  await expect(page.getByRole('alert')).toBeVisible()
  await resend.press('Enter')
  await expect(page.getByRole('status')).toContainText('already confirmed')
  await page.getByRole('link', { name: 'Continue' }).press('Enter')
  await expect(page.getByRole('region', { name: 'Find a workspace' })).toBeVisible()
  expect(state.scopedReads).toBe(0)
})

test('closed creation explains who to ask and rechecks access without signing out', async ({ page }) => {
  const email = 'a'.repeat(60) + '@example.com'
  const state = await setup(page, { ...account, email, canCreateWorkspace: false })
  await page.setViewportSize({ width: 360, height: 740 })
  await page.goto('/')
  await hydrated(page)
  await expect(page.getByText(`Ask a platform admin to add ${email}`)).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await expect(page.getByRole('button', { name: 'Create workspace' })).toHaveCount(0)
  const check = page.getByRole('button', { name: 'Check access' })
  await check.click()
  await expect(page.getByRole('status')).toContainText('haven’t been added')
  expect(state.scopedReads).toBe(0)
  state.me = { ...account, memberships: [member] }
  await check.click()
  await expect(page.getByRole('heading', { name: 'What is this workspace for?' })).toBeVisible({ timeout: 15000 })
  expect(state.creations).toBe(0)
})

test('required verification takes precedence over first workspace setup', async ({ page }) => {
  const state = await setup(page, { ...account, emailVerified: false, emailVerificationRequired: true })
  await page.goto('/setup/workspace')
  await hydrated(page)
  await expect(page.getByRole('heading', { name: 'Confirm your email' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Profile' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Send a new link' })).toBeVisible()
  await page.getByRole('button', { name: 'Sign out' }).press('Enter')
  await expect(page).toHaveURL('/login')
  expect(state.scopedReads).toBe(0)
})

test('readers keep their default workspace and can opt into setup from empty Pages', async ({ page }) => {
  const state = await setup(page, { ...account, memberships: [{ workspaceId, role: 'viewer' }] })
  await page.goto('/documents')
  await hydrated(page)
  await expect(page.getByText('No pages yet', { exact: true })).toBeVisible()
  await page.getByRole('link', { name: 'Create workspace' }).click()
  await expect(page.getByLabel('Workspace name')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByText('No pages yet', { exact: true })).toBeVisible()
  expect(state.creations).toBe(0)
})

test('creation errors keep the draft, and a policy change switches to the admin instructions', async ({ page }) => {
  await setup(page, account)
  let attempts = 0
  await page.route('**/v1/workspaces', route => route.fulfill({ status: ++attempts === 1 ? 409 : 403, json: { message: 'Lab' } }))
  await page.goto('/documents')
  await hydrated(page)
  await page.getByLabel('Workspace name').fill('Lab')
  const create = page.getByRole('button', { name: 'Create workspace' })
  await create.click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByLabel('Workspace name')).toHaveValue('Lab')
  await create.click()
  await expect(create).toHaveCount(0)
  await expect(page.getByText(/Ask a platform admin to add/)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Welcome, Alex' })).toBeFocused()
  await expect(page.getByRole('region', { name: 'Your account' })).not.toHaveAttribute('inert', '')
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Personal setup questionnaire' })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: 'Profile' })).toBeFocused()
  await page.keyboard.press('Enter')
  await page.getByRole('link', { name: 'Workspace access' }).press('Enter')
  await expect(page.getByText(/Ask a platform admin to add/)).toBeVisible()
  await expect(create).toHaveCount(0)
  await page.getByRole('button', { name: 'Check access' }).press('Enter')
  await expect(create).toBeVisible()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)
})

test('two tabs keep their projects through a sidebar switch, Back and reload', async ({ context, page }) => {
  const other = await context.newPage()
  const manuals = '/acme/api-manuals/documents'
  const billing = '/acme/billing/documents'
  for (const tab of [page, other]) {
    await setup(tab, { ...account, memberships: [{ workspaceId, role: 'viewer' }] })
    await tab.route('**/v1/projects?*', route => route.fulfill({ json: { projects: [
      { workspaceId, projectId: 'manuals', slug: 'api-manuals', name: 'API manuals' },
      { workspaceId, projectId: 'invoices', slug: 'billing', name: 'Billing' },
    ] } }))
    await tab.goto(manuals)
    await hydrated(tab)
  }
  await page.getByRole('button', { name: /Billing/ }).click()
  await expect(page).toHaveURL(billing)
  await other.reload()
  await hydrated(other)
  await expect(other).toHaveURL(manuals)
  await page.goBack()
  await expect(page).toHaveURL(manuals)
  await page.goForward()
  await expect(page).toHaveURL(billing)
  // Back/Forward can still dispatch a tree from the outgoing document.
  // Start at commit and inspect the very first tree from the reload.
  const tree = page.waitForEvent('framenavigated', frame => frame === page.mainFrame())
    .then(() => page.waitForRequest(req => req.url().includes('/v1/documents/tree?')))
  await page.reload()
  expect(new URL((await tree).url()).searchParams.get('projectId')).toBe('invoices')
  await expect(page).toHaveURL(billing)
})

async function mockThread(page: Page, id: string) {
  const thread = { id, workspaceId, title: 'Release notes', createdBy: 'owner', documentId: null, updatedAt: new Date().toISOString() }
  await page.route('**/v1/assistant/threads**', route => {
    const detail = new URL(route.request().url()).pathname.endsWith('/' + id)
    return route.fulfill({ json: detail ? { thread, messages: [] } : { threads: [thread], nextCursor: null } })
  })
}

test('chat upgrades a bookmark and uses project skills only when chosen', async ({ page }) => {
  await setup(page, { ...account, memberships: [{ workspaceId, role: 'viewer' }] })
  const id = 'ed43bb8b-031b-4109-a21a-ec11d20430c7'
  await mockThread(page, id)
  const key = 'kn_assistant:' + workspaceId + ':owner:' + id
  await page.addInitScript(key => localStorage.setItem(key, JSON.stringify({ skillProjectId: 'manuals' })), key)
  const choices: (string | null)[] = []
  await page.route('**/v1/assistant/skill-choices?*', route => {
    choices.push(new URL(route.request().url()).searchParams.get('skillProjectId'))
    return route.fulfill({ json: { skills: [], installations: [], shared: false } })
  })
  await page.goto('/assistant?thread=' + id)
  await hydrated(page)
  await expect(page).toHaveURL('/acme/assistant/' + id)
  await expect.poll(() => choices.at(-1)).toBeNull()
  const picker = page.getByRole('button', { name: /Apply skills to this message/ })
  await picker.click()
  const project = page.getByRole('combobox', { name: 'Project skills' })
  await project.selectOption('manuals')
  await expect.poll(() => choices.at(-1)).toBe('manuals')
  expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), key)).not.toHaveProperty('skillProjectId')
  await page.reload()
  await hydrated(page)
  await expect.poll(() => choices.at(-1)).toBeNull()
  await expect(page).toHaveURL('/acme/assistant/' + id)
})

// Observe the actual Chrome snapshots. A second navigation can interrupt the
// first between capture and cleanup, so check the name on both sides.
async function observeTransitions(page: Page) {
  await page.addInitScript(() => {
    const start = document.startViewTransition.bind(document)
    const pane = () => Array.from(document.querySelectorAll<HTMLElement>('[data-kn-pane]'))
      .find(el => getComputedStyle(el).viewTransitionName === 'kn-page')?.dataset.knPane
    document.startViewTransition = (update) => {
      performance.mark('transition-start')
      const before = pane()
      const transition = start(update)
      void transition.ready.then(() => {
        const old = getComputedStyle(document.documentElement, '::view-transition-old(kn-page)')
        performance.mark('old-position', { detail: old.objectPosition })
        performance.mark('transition-ready', { detail: [before, pane(), document.documentElement.dataset.navDir] })
      }, () => {})
      return transition
    }
  })
  return () => page.evaluate(() => performance.getEntriesByName('transition-ready').map(e => (e as PerformanceMark).detail))
}

test('project settings reuse the rails and reverse just the detail on Back', async ({ page }) => {
  await setup(page, { ...account, memberships: [{ workspaceId, role: 'viewer' }] })
  const moves = await observeTransitions(page)
  const roster = '/acme/settings/projects'
  const detail = '/acme/api-manuals/settings'
  await page.goto(roster)
  await hydrated(page)
  const project = page.locator(`main a[href="${detail}"]`)
  await expect(project).toBeVisible()
  expect(await page.evaluate(() => performance.getEntriesByName('transition-start').length)).toBe(0)
  // Keep the first animation alive while Back starts the next one.
  await page.addStyleTag({ content: ':root { --pane-duration: 5s }' })
  await project.click()
  await expect.poll(moves).toEqual([['3', '3', 'push']])
  await expect(page.locator(`main a[href="${roster}"]`)).toHaveAttribute('aria-current', 'location')
  await page.goBack()
  await expect.poll(moves).toEqual([['3', '3', 'push'], ['3', '3', 'pop']])
})

test('phone settings keep the selected section visible on a scoped URL', async ({ page }) => {
  await setup(page, { ...account, memberships: [{ workspaceId, role: 'viewer' }] })
  await page.setViewportSize({ width: 390, height: 800 })
  await page.goto('/acme/settings/docs')
  await hydrated(page)
  await expect(page.locator('.kn-subrail a[href="/acme/settings/docs"]')).toBeInViewport()
})

test('resuming a chat and starting a blank chat leave the assistant frame still', async ({ page }) => {
  await setup(page, { ...account, memberships: [{ workspaceId, role: 'viewer' }] })
  const id = crypto.randomUUID()
  await mockThread(page, id)
  await observeTransitions(page)
  await page.goto('/acme/assistant')
  await hydrated(page)
  await expect(page).toHaveURL('/acme/assistant/' + id)
  await page.getByRole('button', { name: 'New chat', exact: true }).first().click()
  await expect(page).toHaveURL('/acme/assistant')
  expect(await page.evaluate(() => performance.getEntriesByName('transition-start').length)).toBe(0)
})

test('scrolled settings keep the outgoing view aligned and distinguish repeated history entries', async ({ page }) => {
  await setup(page, { ...account, memberships: [{ workspaceId, role: 'viewer' }] })
  const moves = await observeTransitions(page)
  await page.setViewportSize({ width: 1360, height: 660 })
  await page.goto('/acme/settings/docs')
  await hydrated(page)
  const docs = page.locator('.kn-subrail a[href="/acme/settings/docs"]')
  await expect(docs).toBeInViewport()
  await page.locator('main').evaluate(el => { el.scrollTop = 200 })
  await page.locator('.kn-subrail a[href="/acme/settings/projects"]').click()
  await expect.poll(moves).toEqual([['2', '2', 'push']])
  expect(await page.evaluate(() => (performance.getEntriesByName('old-position')[0] as PerformanceMark).detail)).toContain('-200px')
  await docs.click()
  await expect.poll(moves).toHaveLength(2)
  await page.goBack()
  await expect.poll(moves).toHaveLength(3)
  await page.goBack()
  await expect.poll(moves).toHaveLength(4)
  await page.goForward()
  await expect.poll(moves).toEqual([
    ['2', '2', 'push'], ['2', '2', 'push'], ['2', '2', 'pop'], ['2', '2', 'pop'], ['2', '2', 'push'],
  ])
})

test('closing a full-screen task brings the replacement shell back into view', async ({ page }) => {
  await setup(page, { ...account, memberships: [{ workspaceId, role: 'viewer' }] })
  const moves = await observeTransitions(page)
  await page.goto('/acme/setup/connect?next=/settings/docs')
  await hydrated(page)
  await page.keyboard.press('Escape')
  await expect(page).toHaveURL('/acme/settings/docs')
  await expect.poll(moves).toEqual([['1', '1', 'pop']])
})

function holdResponse() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

for (const [locale, width] of [['en', 1280], ['ru', 1280], ['en', 360], ['ru', 360]] as const) {
  test(`closed signup and personal access by keyboard in ${locale} at ${width}px`, async ({ page, context, baseURL }) => {
    const ru = locale === 'ru'
    await context.addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
    await page.setViewportSize({ width, height: 740 })
    const state = await setup(page, null)
    const signup = page.getByRole('link', { name: ru ? 'Создать учётную запись' : 'Create account' })
    const options = { enabled: false, providers: [], passwordLogin: true, signupEnabled: false }
    await page.route('**/v1/auth/sso/providers*', route => route.fulfill({ json: options }))
    await page.goto('/login')
    await expect(page.getByText(ru ? /регистрация закрыта/ : /Self-registration is closed/)).toBeVisible()
    await expect(signup).toHaveCount(0)
    await page.goto('/signup')
    await expect(page.getByRole('alert')).toContainText(ru ? 'приглашение' : 'invitation')
    await expect(page.locator('form')).toHaveCount(0)
    await page.getByRole('link', { name: ru ? 'Вернуться ко входу' : 'Back to log in' }).press('Enter')
    await expect(page).toHaveURL('/login')
    state.me = { ...account, canCreateWorkspace: false, notesEnabled: true, email: 'a'.repeat(60) + '@example.com' }
    await page.goto('/documents')
    await hydrated(page)
    await expect(page.getByText(ru ? 'Адрес электронной почты подтверждён.' : 'Your email is confirmed.')).toBeVisible()
    await expect(page.getByText(ru ? /Попросите администратора/ : /Ask a platform admin/)).toBeVisible()
    await expect(page.locator('#workspace-name')).toHaveCount(0)
    const profile = page.getByRole('link', { name: ru ? 'Профиль' : 'Profile' })
    const notes = page.getByRole('link', { name: ru ? 'Заметки' : 'Notes' })
    const access = page.getByRole('link', { name: ru ? 'Доступ к пространству' : 'Workspace access' })
    await profile.press('Tab')
    await expect(notes).toBeFocused()
    expect(await notes.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).boxShadow !== 'none')).toBe(true)
    if (width === 360) expect((await notes.boundingBox())!.y).toBeGreaterThan((await profile.boundingBox())!.y)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL('/notes')
    await expect(page.getByRole('button', { name: ru ? 'Новая заметка' : 'New note' }).first()).toBeVisible()
    await expect(page.getByRole('tab')).toHaveCount(0)
    await access.press('Enter')
    await profile.press('Enter')
    await expect(page).toHaveURL('/settings/profile')
    await expect(page.locator('#kn-display-name')).toHaveValue('Alex')
    await access.press('Enter')
    const check = page.getByRole('button', { name: ru ? 'Проверить доступ' : 'Check access' })
    await page.route('**/v1/me', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
    await check.press('Enter')
    await expect(page.getByRole('alert')).toContainText(ru ? 'Не удалось проверить' : 'Couldn’t check')
    await expect(check).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('status')).toContainText(ru ? 'Вас пока не добавили' : 'haven’t been added')
    expect(state.scopedReads).toBe(0)
    await page.route('**/v1/auth/logout', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
    await page.keyboard.press('Tab')
    const logout = page.getByRole('button', { name: ru ? 'Выйти' : 'Sign out' })
    await expect(logout).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('alert')).toContainText(ru ? 'подтвердить выход' : 'confirm you signed out')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL('/login')
    expect(state.me).toBeNull()
  })

  test(`verified discovery, keyboard request, retry and decision in ${locale} at ${width}px`, async ({ page, context, baseURL }) => {
    const ru = locale === 'ru'
    await context.addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
    await page.setViewportSize({ width, height: 800 })
    const state = await setup(page, { ...account, canCreateWorkspace: false })
    const name = 'Acme' + 'x'.repeat(94)
    const candidate = { workspaceId, name, slug: 'acme', kind: 'membership', roles: ['viewer', 'editor'], request: null }
    const request = { id: 'request', requestedRole: 'editor', status: 'pending', reason: null }
    const firstRead = holdResponse()
    const delivered = holdResponse()
    let reads = 0
    let sends = 0
    await page.route('**/v1/me/workspace-discovery', async route => {
      if (++reads === 1) {
        await firstRead.promise
        return route.fulfill({ status: 500, json: {} })
      }
      if (reads === 2) return route.fulfill({ json: { workspaces: [] } })
      if (reads === 3) return route.fulfill({ json: { workspaces: [candidate] } })
      return route.fulfill({ json: { workspaces: [{ ...candidate, request: { ...request, status: 'rejected', reason: 'Contact Sam' } }] } })
    })
    await page.route('**/v1/me/workspace-discovery/*/requests', async route => {
      if (sends === 2) {
        expect(route.request().postDataJSON()).toEqual({ requestedRole: 'viewer', previousRequestId: 'request' })
        return route.fulfill({ status: 404, json: {} })
      }
      expect(route.request().postDataJSON()).toEqual({ requestedRole: 'editor', justification: 'Team handbook' })
      if (++sends === 1) return route.fulfill({ status: 503, json: {} })
      await delivered.promise
      return route.fulfill({ json: request })
    })
    await page.goto('/')
    await hydrated(page)
    const section = page.getByRole('region', { name: ru ? 'Найти пространство' : 'Find a workspace' })
    await expect(section.getByText(ru ? /Загрузка/ : /Loading/)).toBeVisible()
    firstRead.resolve()
    await expect(section.getByRole('alert')).toBeVisible()
    await section.getByRole('button', { name: ru ? 'Повторить' : 'Retry' }).click()
    await expect(section.getByText(ru ? /Пока нет/ : /No workspaces/)).toBeVisible()
    const refresh = section.getByRole('button', { name: ru ? 'Обновить список' : 'Refresh list' })
    await refresh.click()
    const search = section.getByRole('searchbox')
    await search.fill('missing')
    await expect(section.getByText(ru ? /Ничего не найдено/ : /No matching/)).toBeVisible()
    await search.fill('ACME')
    await page.keyboard.press('Tab')
    const open = section.getByRole('button', { name: /Acme/ })
    await expect(open).toBeFocused()
    expect(await open.evaluate(el => el.matches(':focus-visible'))).toBe(true)
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    await page.keyboard.press('ArrowRight')
    await expect(section.getByRole('radio', { name: ru ? 'Редактор' : 'Editor' })).toBeChecked()
    const note = section.getByRole('textbox')
    await note.fill(' Team handbook ')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    const send = section.getByRole('button', { name: ru ? 'Отправить заявку' : 'Send request' })
    await send.click()
    await expect(section.getByRole('alert')).toBeVisible()
    await expect(note).toHaveValue(' Team handbook ')
    await send.press('Enter')
    await expect(section.locator('button[type=submit]')).toBeDisabled()
    await expect(refresh).toBeDisabled()
    delivered.resolve()
    await expect(section.getByRole('status')).toContainText(ru ? 'Заявка отправлена' : 'Request sent')
    await expect(open).toHaveCount(0)
    await refresh.click()
    await expect(section.getByRole('status')).toContainText('Contact Sam')
    await expect(section.getByRole('status')).toContainText(ru ? 'отклонена' : 'Declined')
    expect(sends).toBe(2)
    await open.click()
    await send.click()
    await expect(section.getByRole('alert')).toBeVisible()
    await expect(send).toHaveCount(0)
    await expect(open).toHaveCount(0)
    expect(state.scopedReads).toBe(0)
  })

  test(`workspace admin opts in to verified domains in ${locale} at ${width}px`, async ({ page, context, baseURL }) => {
    const ru = locale === 'ru'
    await context.addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
    await page.setViewportSize({ width, height: 800 })
    await setup(page, { ...account, memberships: [member] })
    await page.route('**/v1/workspaces/*/features', route => route.fulfill({ json: { workspaceId, disabled: [], unavailable: [], purposeAsked: true } }))
    await page.route('**/v1/workspaces/*/discovery', route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { mode: 'private' } })
      expect(route.request().postDataJSON()).toEqual({ mode: 'domain' })
      return route.fulfill({ json: { mode: 'domain' } })
    })
    await page.goto('/acme/settings/general')
    await hydrated(page)
    await expect(page.getByRole('radio', { name: ru ? 'Скрыто из поиска' : 'Private' })).toBeChecked()
    const save = page.locator('form').filter({ has: page.getByRole('radio') }).getByRole('button')
    await expect(save).toBeDisabled()
    await page.getByRole('radio', { name: ru ? /проверенном домене/ : /workspace domain/ }).check()
    await save.click()
    await expect(page.getByText(ru ? 'Настройки видимости сохранены.' : 'Discovery settings saved.')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}

for (const locale of ['en', 'ru'] as const) {
  test(`phone keyboard distinguishes duplicate discovery recipients in ${locale}`, async ({ page, context, baseURL }) => {
    const ru = locale === 'ru'
    await context.addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
    await page.setViewportSize({ width: 360, height: 800 })
    await setup(page, { ...account, canCreateWorkspace: false })
    const first = { workspaceId, name: 'Acme Docs', slug: 'acme-east', kind: 'membership', roles: ['viewer'], request: null }
    // A workspace name can even contain the label of a different workspace.
    const second = { ...first, workspaceId: crypto.randomUUID(), name: 'Acme  Docs', slug: 'acme-west' }
    const third = { ...second, workspaceId: crypto.randomUUID(), slug: 'acme-north' }
    const mimic = { ...first, workspaceId: crypto.randomUUID(), name: 'Acme Docs (/acme-east)', slug: 'acme-mirror' }
    await page.route('**/v1/me/workspace-discovery', route => route.fulfill({ json: { workspaces: [second, third, first, mimic] } }))
    await page.route('**/v1/me/workspace-discovery/*/requests', route => {
      expect(route.request().url()).toContain(`/workspace-discovery/${workspaceId}/requests`)
      expect(route.request().postDataJSON()).toEqual({ requestedRole: 'viewer', justification: 'East docs' })
      return route.fulfill({ json: { id: 'east', requestedRole: 'viewer', status: 'pending', reason: null } })
    })
    await page.goto('/')
    await hydrated(page)
    const section = page.getByRole('region', { name: ru ? 'Найти пространство' : 'Find a workspace' })
    const action = ru ? 'Запросить доступ' : 'Request access'
    for (const slug of [first.slug, second.slug, third.slug]) {
      await expect(section.getByRole('heading', { name: `Acme Docs (/${slug})`, exact: true })).toBeVisible()
      await expect(section.getByRole('button', { name: `${action} · Acme Docs (/${slug})`, exact: true })).toBeVisible()
    }
    await expect(section.getByRole('heading', { name: 'Acme Docs (/acme-east) (/acme-mirror)', exact: true })).toBeVisible()
    await section.getByRole('searchbox').fill('acme-mirror')
    await expect(section.getByRole('listitem')).toHaveCount(1)
    await section.getByRole('searchbox').fill('acme-east')
    await expect(section.getByRole('listitem')).toHaveCount(2)
    await expect(section.getByRole('heading', { name: 'Acme Docs (/acme-east)', exact: true })).toBeVisible()
    await page.keyboard.press('Tab')
    await expect(section.getByRole('button', { name: `${action} · Acme Docs (/acme-east)`, exact: true })).toBeFocused()
    await page.keyboard.press('Enter')
    await section.getByRole('textbox').fill('East docs')
    await page.keyboard.press('Tab')
    const send = ru ? 'Отправить заявку' : 'Send request'
    await expect(section.getByRole('button', { name: `${send} · Acme Docs (/acme-east)` })).toBeFocused()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.keyboard.press('Enter')
    await expect(section.getByRole('status')).toContainText(ru ? 'Заявка отправлена' : 'Request sent')
  })

  test(`phone admin can restore Private after a lost discovery response in ${locale}`, async ({ page, context, baseURL }) => {
    const ru = locale === 'ru'
    await context.addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
    await page.setViewportSize({ width: 360, height: 800 })
    await setup(page, { ...account, memberships: [member] })
    await page.route('**/v1/workspaces/*/features', route => route.fulfill({ json: { workspaceId, disabled: [], unavailable: [], purposeAsked: true } }))
    let mode = 'private'
    let readFailure = 0
    let reads = 0
    const writes: string[] = []
    await page.route('**/v1/workspaces/*/discovery', route => {
      if (route.request().method() === 'GET') {
        reads++
        if (readFailure) return route.fulfill({ status: readFailure, json: {} })
        return route.fulfill({ json: { mode } })
      }
      const requested = route.request().postDataJSON().mode
      writes.push(requested)
      if (writes.length <= 2) return route.fulfill({ status: 503, json: {} })
      mode = requested
      // Commit the opt-in before dropping its response.
      if (mode === 'verified') return route.abort('connectionreset')
      return route.fulfill({ json: { mode } })
    })
    await page.goto('/acme/settings/general')
    await hydrated(page)
    const privateMode = page.getByRole('radio', { name: ru ? 'Скрыто из поиска' : 'Private' })
    const verified = page.getByRole('radio', { name: ru ? /подтвердил почту/ : /Anyone with a verified/ })
    const form = page.locator('form').filter({ has: privateMode })
    const save = form.getByRole('button', { name: ru ? 'Сохранить' : 'Save', exact: true })
    await expect(privateMode).toBeChecked()
    await privateMode.press('ArrowRight')
    await save.press('Enter')
    await expect(form.getByRole('alert')).toContainText(ru ? 'Не удалось проверить' : 'Couldn’t confirm')
    await expect(verified).toBeChecked()
    await expect(save).toBeEnabled()
    // Even an explicit reload may race the lost write. Choosing Private
    // before reloading must not be mistaken for confirmation of that write.
    await verified.press('ArrowLeft')
    const reload = form.getByRole('button', { name: ru ? 'Загрузить настройки заново' : 'Reload settings' })
    await reload.press('Enter')
    await expect.poll(() => reads).toBe(3)
    await expect(form.getByRole('alert')).toContainText(ru ? 'Не удалось проверить' : 'Couldn’t confirm')
    await expect(privateMode).toBeChecked()
    // A failed corrective write also reads back Private. The original
    // opt-in could still commit, so this is not a confirmation.
    await save.press('Enter')
    await expect.poll(() => reads).toBe(4)
    await expect(save).toBeEnabled()
    readFailure = 403
    await reload.press('Enter')
    await expect(privateMode).toHaveCount(0)
    mode = 'verified'
    readFailure = 0
    await page.getByRole('button', { name: ru ? 'Повторить' : 'Retry', exact: true }).press('Enter')
    await expect(verified).toBeChecked()
    await verified.press('ArrowLeft')
    await expect(save).toBeEnabled()
    await save.press('Enter')
    await expect(save).toBeDisabled()
    expect(mode).toBe('private')
    for (const offline of [false, true]) {
      readFailure = offline ? 503 : 0
      await privateMode.press('ArrowRight')
      await save.press('Enter')
      if (offline) {
        await expect(form.getByRole('alert')).toContainText(ru ? 'Не удалось проверить' : 'Couldn’t confirm')
        await expect(form.getByRole('button', { name: ru ? 'Загрузить настройки заново' : 'Reload settings' })).toBeVisible()
        await expect(save).toBeEnabled()
      } else {
        await expect(form.getByRole('status')).toContainText(ru ? 'Настройки видимости сохранены' : 'Discovery settings saved')
        await expect(save).toBeDisabled()
      }
      expect(reads).toBe(offline ? 8 : 7)
      expect(mode).toBe('verified')
      await verified.press('ArrowLeft')
      await expect(privateMode).toBeChecked()
      await expect(save).toBeEnabled()
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await save.press('Enter')
      await expect(form.getByRole('status')).toContainText(ru ? 'Настройки видимости сохранены' : 'Discovery settings saved')
      await expect(save).toBeDisabled()
      expect(mode).toBe('private')
    }
    expect(writes).toEqual(['verified', 'private', 'private', 'verified', 'private', 'verified', 'private'])
  })
}

test('an unverified account cannot discover even when verification is optional', async ({ page }) => {
  await setup(page, { ...account, emailVerified: false })
  let reads = 0
  await page.route('**/v1/me/workspace-discovery', route => { reads++; return route.abort() })
  await page.goto('/')
  await hydrated(page)
  await expect(page.getByLabel('Workspace name')).toBeVisible()
  await expect(page.getByRole('searchbox')).toHaveCount(0)
  expect(reads).toBe(0)
})

test('a member can ask for a higher role from profile without a justification', async ({ page }) => {
  await setup(page, { ...account, memberships: [{ workspaceId, role: 'editor' }] })
  await page.route('**/v1/me/workspace-discovery', route => route.fulfill({ json: { workspaces: [{
    workspaceId, name: 'Acme', slug: 'acme', kind: 'elevation', roles: ['admin'], request: null,
  }] } }))
  await page.route('**/v1/me/workspace-discovery/*/requests', route => {
    expect(route.request().postDataJSON()).toEqual({ requestedRole: 'admin' })
    return route.fulfill({ json: { id: 'elevation', requestedRole: 'admin', status: 'pending', reason: null } })
  })
  await page.goto('/acme/settings/profile')
  await hydrated(page)
  const section = page.getByRole('region', { name: 'Find a workspace' })
  await section.getByRole('button', { name: /Request a higher role/ }).click()
  await expect(section.getByRole('radio')).toHaveCount(1)
  await section.getByRole('button', { name: 'Send request' }).click()
  await expect(section.getByRole('status')).toContainText('Request sent · Admin')
})

test('a temporary verification outage offers retry without claiming the link expired', async ({ page }) => {
  const state = await setup(page, { ...account, emailVerified: false, emailVerificationRequired: true })
  let attempts = 0
  await page.route('**/v1/auth/verify-email', route => {
    expect(route.request().postDataJSON()).toEqual({ token: 'kv_test' })
    if (++attempts === 1) return route.fulfill({ status: 503, json: {} })
    state.me = account
    return route.fulfill({ json: { ok: true } })
  })
  await page.goto('/verify-email?token=kv_test')
  await expect(page.getByRole('alert')).toContainText('try again')
  await page.getByRole('button', { name: 'Retry' }).press('Enter')
  await expect(page.getByText('Your email is confirmed.')).toBeVisible()
  await page.getByRole('link', { name: 'Continue' }).press('Enter')
  await expect(page).toHaveURL('/setup/workspace')
  expect(attempts).toBe(2)
})

test('a replacement verification link works on the same page after an expired link', async ({ page }) => {
  const state = await setup(page, { ...account, emailVerified: false, emailVerificationRequired: true })
  const tokens: string[] = []
  await page.route('**/v1/auth/verify-email', route => {
    const { token } = route.request().postDataJSON()
    tokens.push(token)
    if (token !== 'kv_new') return route.fulfill({ status: 400, json: {} })
    state.me = account
    return route.fulfill({ json: { ok: true } })
  })
  await page.route('**/v1/auth/resend-verification', route =>
    route.fulfill({ json: { ok: true, alreadyVerified: false, debugToken: 'kv_new' } }))
  await page.goto('/verify-email?token=kv_old')
  await expect(page.getByText(/invalid or has expired/)).toBeVisible()
  await page.getByRole('button', { name: 'Send a new link' }).press('Enter')
  await page.getByRole('link', { name: 'use it now' }).press('Enter')
  await expect(page.getByText('Your email is confirmed.')).toBeVisible()
  expect(tokens).toEqual(['kv_old', 'kv_new'])
})

test('signup keeps a personal destination through required verification', async ({ page }) => {
  const state = await setup(page, null)
  await page.route('**/v1/auth/signup', route => {
    state.me = { ...account, emailVerified: false, emailVerificationRequired: true }
    return route.fulfill({ json: { me: state.me } })
  })
  await page.route('**/v1/auth/resend-verification', route => {
    state.me = { ...account, emailVerificationRequired: true }
    return route.fulfill({ json: { ok: true, alreadyVerified: true } })
  })
  await page.goto('/settings/profile?from=welcome#contact')
  await page.getByRole('link', { name: 'Create account' }).press('Enter')
  await page.locator('#name').fill(account.displayName)
  await page.locator('#email').fill(account.email)
  await page.locator('#password').fill('TestSignup123')
  await page.locator('#confirm').fill('TestSignup123')
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Send a new link' }).press('Enter')
  await page.getByRole('link', { name: 'Continue' }).press('Enter')
  await expect(page).toHaveURL('/settings/profile?from=welcome#contact')
  await expect(page.locator('#kn-display-name')).toHaveValue('Alex')
  expect(state.scopedReads).toBe(0)
})

test('profile keeps the personal shell until the new grant is resolved by navigation', async ({ page }) => {
  const state = await setup(page, { ...account, canCreateWorkspace: false })
  await page.goto('/settings/profile')
  const name = page.locator('#kn-display-name')
  await expect(name).toHaveValue('Alex')
  await page.route('**/v1/me', route => {
    state.me = { ...account, displayName: 'Saved name', memberships: [member] }
    return route.fulfill({ json: state.me })
  }, { times: 1 })
  await name.fill('New name')
  await name.press('Enter')
  await expect(name).toHaveValue('Saved name')
  expect(state.scopedReads).toBe(0)
  await page.getByRole('link', { name: 'Workspace access' }).press('Enter', { timeout: 5000 })
  await expect(page.getByRole('heading', { name: 'What is this workspace for?' })).toBeVisible()
})

test('login resumes personal Notes after confirmation in another tab, including a failed recheck', async ({ page }) => {
  const state = await setup(page, null)
  await page.route('**/v1/auth/login', route => {
    state.me = { ...account, notesEnabled: true, emailVerified: false, emailVerificationRequired: true }
    return route.fulfill({ json: { me: state.me } })
  })
  await page.goto('/notes')
  await page.locator('#email').fill(account.email)
  await page.locator('#password').fill('TestSignup123')
  await page.keyboard.press('Enter')
  const check = page.getByRole('button', { name: 'Check access' })
  await expect(check).toBeVisible()
  await page.route('**/v1/me', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
  await check.press('Enter')
  await expect(page.getByRole('alert')).toContainText('Couldn’t check')
  await expect(page.getByRole('link', { name: 'Continue' })).toHaveCount(0)
  state.me = { ...account, notesEnabled: true, emailVerificationRequired: true }
  await check.press('Enter')
  await page.getByRole('link', { name: 'Continue' }).press('Enter')
  await expect(page).toHaveURL('/notes')
  await expect(page.getByRole('button', { name: 'New note' }).first()).toBeVisible()
  expect(state.scopedReads).toBe(0)
})

test('retry after a failed account refresh never redeems the verification link twice', async ({ page }) => {
  const state = await setup(page, { ...account, emailVerified: false, emailVerificationRequired: true })
  let redemptions = 0
  await page.route('**/v1/auth/verify-email', async route => {
    redemptions++
    state.me = account
    await page.route('**/v1/me', r => r.fulfill({ status: 503, json: {} }), { times: 1 })
    await route.fulfill({ json: { ok: true } })
  })
  await page.goto('/verify-email?token=kv_once&redirect=/settings/profile')
  await expect(page.getByRole('alert')).toContainText('Couldn’t check your access')
  await expect(page.getByRole('link', { name: 'Continue' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Check access' }).press('Enter')
  await expect(page.getByText('Your email is confirmed.')).toBeVisible()
  await page.getByRole('link', { name: 'Continue' }).press('Enter')
  await expect(page).toHaveURL('/settings/profile')
  expect(redemptions).toBe(1)
})

test('personal links cannot interrupt pending workspace creation', async ({ page }) => {
  await setup(page, { ...account, notesEnabled: true, emailVerified: false })
  const release = holdResponse()
  await page.route('**/v1/workspaces', async route => {
    await release.promise
    await route.fallback()
  })
  await page.goto('/setup/workspace')
  const links = page.getByRole('region', { name: 'Your account' }).getByRole('link')
  await expect(links).toHaveCount(3)
  await page.getByLabel('Workspace name').fill('Acme')
  const sent = page.waitForRequest('**/v1/workspaces')
  await page.getByRole('button', { name: 'Create workspace' }).press('Enter')
  await sent
  try {
    await expect(page.getByRole('region', { name: 'Your account' })).toHaveAttribute('inert', '')
    for (const link of await links.all()) {
      await link.focus()
      await expect(link).not.toBeFocused()
    }
  } finally {
    release.resolve()
  }
  await expect(page.getByLabel('Project name')).toBeVisible()
})

for (const locale of ['en', 'ru']) {
  test(`request creation, withdrawal and all personal outcomes by keyboard, ${locale}`, async ({ page, baseURL }) => {
    const ru = locale === 'ru'
    await page.context().addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
    await page.setViewportSize({ width: 320, height: 800 })
    await setup(page, { ...account, canCreateWorkspace: false })
    await page.route('**/v1/me', route => route.fulfill({ json: { ...account, canCreateWorkspace: false, canRequestWorkspace: true } }))
    const row = {
      id: 'creation', kind: 'workspace-creation', workspaceName: 'New team', status: 'pending', justification: 'Handbook',
      notificationId: 'notice', createdAt: '2026-12-01', expiresAt: '2026-12-31',
    }
    const history = ['expired', 'rejected', 'approved'].map(status => ({
      ...row, status, id: status, notificationId: null, reason: 'Decision ' + status,
    }))
    let submitted = false
    await page.route('**/v1/me/requests', route => route.fulfill({ json: { items: submitted ? [row, ...history] : history } }))
    await page.route('**/v1/platform-requests/workspace-creation', route => {
      expect(route.request().postDataJSON()).toEqual({ name: row.workspaceName, expectedCount: history.length, justification: row.justification })
      submitted = true
      return route.fulfill({ json: row })
    })
    await page.route('**/v1/platform-requests/creation/withdraw', route => {
      row.status = 'withdrawn'
      return route.fulfill({ json: row })
    })
    await page.goto('/')
    await hydrated(page)
    const region = page.getByRole('region', { name: /My access requests|Мои заявки на доступ/ })
    await region.getByRole('button', { name: /History|История/ }).press('Enter')
    await expect(region.getByRole('article')).toHaveCount(3)
    await page.getByText(ru ? 'Запросить пространство' : 'Request a workspace', { exact: true }).press('Enter')
    const form = page.locator('details form')
    await form.locator('input').fill(' New team ')
    await form.locator('textarea').fill(' Handbook ')
    await form.locator('textarea').press('Tab')
    await page.keyboard.press('Enter')
    await expect(region.getByRole('article')).toHaveCount(1)
    await expect(region.getByRole('article')).toContainText(/Pending|На рассмотрении/)
    await page.getByText(ru ? 'Запросить пространство' : 'Request a workspace', { exact: true }).press('Enter')
    await form.locator('input').fill(' New team ')
    await form.locator('textarea').fill('Second draft')
    await expect(form.getByRole('status')).toContainText(/already pending|уже на рассмотрении/)
    await expect(form.locator('button')).toBeDisabled()
    await form.locator('input').press('Enter')
    await expect(form.locator('textarea')).toHaveValue('Second draft')
    const withdraw = region.getByRole('button', { name: /Withdraw request|Отозвать заявку/ })
    await withdraw.press('Enter')
    await expect(region.getByRole('alert')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(withdraw).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(region.getByRole('article')).toHaveCount(4)
    await expect(form.locator('textarea')).toHaveValue('Second draft')
    await expect(form.locator('button')).toBeEnabled()
    await expect(region).toContainText(/Withdrawn|Отозвана/)
    await expect(region).toContainText(/Expired|Срок истёк/)
    await expect(region).toContainText(/Approved|Одобрена/)
    await expect(region).toContainText(/Rejected|Отклонена/)
    await expect(region).toContainText('Decision rejected')
    await expect(withdraw).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  })

  test(`local admin sees only the workspace queue and can reject with a reason, ${locale}`, async ({ page, baseURL }) => {
    await page.context().addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
    await page.setViewportSize({ width: 360, height: 800 })
    await setup(page, { ...account, memberships: [member] })
    const application = {
      id: 'local', workspaceId, kind: 'elevation', requestedRole: 'admin', applicant: 'member@example.test',
      createdAt: '2026-11-05', expiresAt: '2026-12-05', status: 'pending', reason: '', canApprove: true,
    }
    await page.route('**/v1/platform-requests', () => { throw new Error('Platform query in workspace queue') })
    await page.route(`**/v1/workspaces/${workspaceId}/features`, route => route.fulfill({ json: { disabled: [], purposeAsked: true } }))
    await page.route(`**/v1/workspaces/${workspaceId}/members`, route => route.fulfill({ json: { members: [] } }))
    await page.route(`**/v1/workspaces/${workspaceId}/requests`, route => route.fulfill({ json: { items: [application] } }))
    await page.route(`**/v1/workspaces/${workspaceId}/requests/local/decision`, route => {
      expect(route.request().postDataJSON()).toEqual({ decision: 'reject', reason: 'Ask your team lead' })
      application.status = 'rejected'
      application.reason = 'Ask your team lead'
      return route.fulfill({ json: application })
    })
    await page.goto('/acme/settings/access?tab=requests')
    await hydrated(page)
    const region = page.getByRole('region', { name: /Membership and role requests|Вступление и смена роли/ })
    await expect(region).toContainText('member@example.test')
    await region.getByRole('textbox').fill('Ask your team lead')
    await region.getByRole('button', { name: /Reject|Отклонить/ }).press('Enter')
    await expect(region).toContainText('Ask your team lead')
    await expect(region.getByRole('textbox')).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
  })
}

test('registration applications check the address before collecting a password or justification', async ({ page }) => {
  await setup(page, null)
  const options = { enabled: true, providers: [], signupEnabled: false, registrationRequestEnabled: true, emailVerificationRequired: true }
  await page.route('**/v1/auth/sso/providers*', route => route.fulfill({ json: options }))
  await page.route('**/v1/auth/sso/discover', route => {
    const enforced = route.request().postDataJSON().email === account.email
    return route.fulfill({ json: { ...options, method: 'password', enforced, passwordAllowed: true, registrationRequestEnabled: !enforced } })
  })
  await page.goto('/login')
  await page.getByRole('link', { name: 'Apply for registration' }).press('Enter')
  await expect(page.getByRole('heading', { name: 'Apply for registration' })).toBeVisible()
  const email = page.locator('#email')
  await email.fill(account.email)
  await email.press('Enter')
  await expect(page.getByRole('alert')).toContainText('through your organization')
  await expect(page.locator('#password, textarea')).toHaveCount(0)
  await page.getByRole('button', { name: 'Use another address' }).press('Enter')
  await email.fill('applicant@other.test')
  await email.press('Enter')
  await expect(page.locator('#name')).toBeFocused()
  await expect(page.getByRole('button', { name: 'Submit application' })).toBeVisible()
  await expect(page.locator('textarea')).toBeVisible()
})

for (const outcome of ['approved', 'delayed', 'unsent']) {
  test('a lost workspace request reply checks history before retry: ' + outcome, async ({ page }) => {
    await setup(page, { ...account, canCreateWorkspace: false })
    await page.route('**/v1/me', route => route.fulfill({ json: { ...account, canCreateWorkspace: false, canRequestWorkspace: true } }))
    const older = {
      id: 'older', kind: 'workspace-creation', workspaceName: 'Design', status: 'rejected',
      createdAt: '2026-12-01', expiresAt: '2026-12-31', closedAt: '2026-12-02',
    }
    let posts = 0
    let checks = 0
    let unavailable = true
    let committed = outcome === 'approved'
    await page.route('**/v1/me/requests', route => {
      if (unavailable) return route.fulfill({ status: 503, json: {} })
      if (posts && ++checks === 1) return route.fulfill({ status: 503, json: {} })
      const approved = { ...older, id: 'new', status: 'approved', notificationId: 'notice' }
      return route.fulfill({ json: { items: posts && committed ? [approved, older] : [older] } })
    })
    await page.route('**/v1/platform-requests/workspace-creation', route => {
      posts++
      expect(route.request().postDataJSON().expectedCount).toBe(1)
      return route.fulfill({ status: 503, json: {} })
    })
    await page.goto('/')
    await hydrated(page)
    const open = page.getByText('Request a workspace', { exact: true })
    await open.press('Enter')
    const form = page.locator('details form')
    await form.locator('input').fill('Design')
    await form.locator('textarea').fill('Proposal')
    await expect(form.locator('button')).toBeDisabled()
    expect(posts).toBe(0)
    unavailable = false
    const region = page.getByRole('region', { name: 'My access requests' })
    await region.getByRole('button').first().press('Enter')
    await expect(form.locator('button')).toBeEnabled()
    await form.locator('textarea').press('Tab')
    await page.keyboard.press('Enter')
    const check = form.getByRole('button', { name: 'Check my requests' })
    await check.press('Enter')
    await expect(check).toBeEnabled()
    await check.press('Enter')
    await expect(check).toHaveCount(0)
    if (committed) {
      await expect(page.getByRole('article')).toContainText('Approved')
      await expect(form).toBeHidden()
      await open.press('Enter')
      await expect(form.locator('input')).toHaveValue('')
      await expect(form.locator('button')).toBeDisabled()
    } else {
      await expect(form.locator('input')).toHaveValue('Design')
      await expect(form.locator('textarea')).toHaveValue('Proposal')
      await expect(form.locator('button')).toBeEnabled()
    }
    expect(posts).toBe(1)
    if (outcome === 'delayed') {
      // The original commit and approval arrive after reconciliation.
      // An independent refresh must not reset the retry precondition.
      committed = true
      await region.getByRole('button').first().press('Enter')
      await expect(region.getByRole('article')).toContainText('Approved')
      await form.locator('button').press('Enter')
      await check.press('Enter')
      await expect(form).toBeHidden()
      expect(posts).toBe(2)
    }
  })
}

for (const locale of ['en', 'ru']) {
  for (const width of [320, 1280]) {
    test(`approval rechecks the current session and resumes a personal destination, ${locale} at ${width}`, async ({ page, baseURL }) => {
      const state = await setup(page, null)
      await page.context().addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
      await page.setViewportSize({ width, height: 760 })
      let submissions = 0
      let approved = false
      const pending = { ...account, canCreateWorkspace: false }
      await page.route('**/v1/auth/sso/providers*', route => route.fulfill({ json: { enabled: false, registrationRequestEnabled: true } }))
      await page.route('**/v1/auth/registration-requests', route => {
        submissions++
        return route.fulfill({ json: { me: pending, registrationRequestId: 'application' } })
      })
      await page.route('**/v1/platform-requests/application', route => route.fulfill({ json: {
        id: 'application', ownerId: account.userId, emailVerified: true, status: approved ? 'approved' : 'pending',
        currentMemberships: approved ? [] : undefined,
      } }))
      const destination = '/settings/profile?from=approval#contact'
      await page.goto(destination)
      await page.getByRole('link', { name: /Apply for registration|Заявка на регистрацию/ }).press('Enter')
      await page.locator('#name').fill(account.displayName)
      await page.locator('#email').fill(account.email)
      await page.locator('#password').fill('TestSignup123')
      await page.locator('#confirm').fill('TestSignup123')
      await page.keyboard.press('Enter')
      const check = page.getByRole('button', { name: /Check status|Проверить статус/ })
      await expect(check).toBeEnabled()
      await expect(page.getByRole('link')).toHaveCount(0)
      approved = true
      state.me = pending
      await page.route('**/v1/me', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
      await check.press('Enter')
      await expect(page.getByRole('alert')).toBeFocused()
      await expect(page.getByRole('link')).toHaveCount(0)
      await check.press('Enter')
      await expect(page.getByText(/No current workspace memberships|Сейчас нет доступа/)).toBeVisible()
      await expect(page.getByRole('heading', { level: 1 })).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(page.getByRole('link')).toBeFocused()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      await page.keyboard.press('Enter')
      await expect(page).toHaveURL(destination)
      await expect(page.locator('#kn-display-name')).toHaveValue('Alex')
      expect(state.scopedReads).toBe(0)
      expect(submissions).toBe(1)
    })
  }
}

for (const locale of ['en', 'ru']) {
  test(`an applicant login resumes in the granted workspace and ignores an external return, ${locale}`, async ({ page, baseURL }) => {
    const state = await setup(page, null)
    await page.context().addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
    await page.setViewportSize({ width: 320, height: 760 })
    let logins = 0
    await page.route('**/v1/auth/login', route => {
      logins++
      return route.fulfill({ json: { me: { ...account, canCreateWorkspace: false }, registrationRequestId: 'request' } })
    })
    await page.route('**/v1/platform-requests/request', route => route.fulfill({ json: {
      id: 'request', ownerId: account.userId, status: state.me ? 'approved' : 'pending', emailVerified: true,
      currentMemberships: state.me ? [{ workspaceId, name: 'Acme', role: 'editor' }] : undefined,
    } }))
    await page.goto('/login?redirect=//external.example')
    await page.locator('#email').fill(account.email)
    await page.locator('#password').fill('TestSignup123')
    await page.keyboard.press('Enter')
    const check = page.getByRole('button', { name: /Check status|Проверить статус/ })
    await expect(check).toBeEnabled()
    await expect(page).toHaveURL('/auth/registration')
    expect(state.scopedReads).toBe(0)
    state.me = { ...account, memberships: [{ workspaceId, role: 'editor' }] }
    await check.press('Enter')
    await expect(page.getByText(/Acme.*(Editor|Редактор)/)).toBeVisible()
    const link = page.getByRole('link')
    await expect(link).toHaveAttribute('href', '/')
    await link.press('Enter')
    await expect(page).toHaveURL('/acme')
    expect(logins).toBe(1)
    expect(state.creations).toBe(0)
  })
}

for (const open of [true, false]) {
  test(`login offers approval after discovery when signup was initially ${open ? 'open' : 'closed'}`, async ({ page }) => {
    await setup(page, null)
    const options = { enabled: true, providers: [], signupEnabled: open, registrationRequestEnabled: false }
    await page.route('**/v1/auth/sso/providers*', route => route.fulfill({ json: options }))
    await page.route('**/v1/auth/sso/discover', route => route.fulfill({ json: {
      ...options, method: 'password', passwordAllowed: true, signupEnabled: false, registrationRequestEnabled: true,
    } }))
    await page.goto('/login')
    await expect(page.locator('#email')).toBeFocused()
    await expect(page.getByRole('link', { name: 'Create account' })).toHaveCount(open ? 1 : 0)
    await page.locator('#email').fill(account.email)
    await page.keyboard.press('Enter')
    await expect(page.getByRole('link', { name: 'Apply for registration' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Create account' })).toHaveCount(0)
  })
}

for (const path of ['/acme/documents?from=approval#recent', '/other/documents', '/NOTES', '/acme/settings/security', '/acme/workflows']) {
  test('pending registration only resumes an available bookmark: ' + path, async ({ page }) => {
    const state = await setup(page, null)
    await page.route('**/v1/me', route => route.fulfill({ status: 403, json: {
      path: '/v1/me', requestId: 'test', timestamp: '', statusCode: 403, message: 'refused', code: 'FORBIDDEN',
      details: { reason: 'registrationRequired' },
    } }), { times: 1 })
    await page.route('**/v1/platform-requests/*', route => route.fulfill({ json: {
      id: 'request', ownerId: account.userId, status: state.me ? 'approved' : 'pending', emailVerified: true,
    } }))
    if (path === '/acme/workflows') {
      await page.route('**/v1/workspaces/*/features', route => route.fulfill({ json: {
        workspaceId, disabled: ['workflows'], unavailable: [], purposeAsked: true,
      } }))
    }
    await page.goto(path)
    const check = page.getByRole('button', { name: 'Check status' })
    await expect(check).toBeEnabled()
    expect(state.scopedReads).toBe(0)
    state.me = { ...account, memberships: [{ workspaceId, role: 'viewer' }] }
    await check.press('Enter')
    const link = page.getByRole('link')
    const allowed = path.startsWith('/acme/documents')
    await expect(link).toHaveAttribute('href', allowed ? path : '/')
    await link.press('Enter')
    await expect(page).toHaveURL(allowed ? path : '/acme')
  })
}

test('a lost creation reply followed by approval leaves setup on recheck', async ({ page }) => {
  const applicant = { ...account, canCreateWorkspace: false, canRequestWorkspace: true }
  const state = await setup(page, applicant)
  let submissions = 0
  await page.route('**/v1/platform-requests/workspace-creation', route => {
    submissions++
    state.me = { ...applicant, memberships: [member] }
    return route.fulfill({ status: 503, json: {} })
  })
  await page.goto('/')
  await page.getByText('Request a workspace', { exact: true }).press('Enter')
  const form = page.locator('details form')
  await form.locator('input').fill('Acme')
  await form.locator('button').press('Enter')
  await form.getByRole('button', { name: 'Check my requests' }).press('Enter')
  await expect(page).toHaveURL('/acme/setup/purpose?next=/acme')
  expect(submissions).toBe(1)
  expect(state.creations).toBe(0)
})
