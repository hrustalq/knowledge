import { expect, test, type Page } from '@playwright/test'
import { hydrated } from './fixtures/editor-ai-panel'

const workspaceId = '962e7f2c-0dfc-49cc-998e-e4d7ed696132'
const member = { workspaceId, role: 'admin' }
const account = {
  userId: 'owner', email: 'alex@example.com', displayName: 'Alex', mode: 'session', isAdmin: false,
  emailVerified: true, emailVerificationRequired: false, canCreateWorkspace: true, memberships: [] as typeof member[],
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
    if (path === 'auth/signup') {
      state.me = account
      return route.fulfill({ json: { me: state.me } })
    }
    if (path === 'workspaces' && req.method() === 'POST') {
      state.creations++
      expect(req.postDataJSON()).toEqual({ name: 'Acme' })
      state.me = { ...account, memberships: [member] }
      return route.fulfill({ json: { workspaceId, name: 'Acme' } })
    }
    if (path === 'projects' && req.method() === 'POST') {
      expect(req.postDataJSON()).toMatchObject({ workspaceId, name: 'API manuals' })
      return route.fulfill({ json: { project: { projectId: 'manuals', name: 'API manuals' } } })
    }
    if (path === `workspaces/${workspaceId}/purpose` && req.method() === 'PUT') {
      expect(req.postDataJSON()).toMatchObject({ uses: ['engineering-docs'], disabled: expect.arrayContaining(['workflows']) })
      return route.fulfill({ json: { workspaceId, ...req.postDataJSON(), purposeAsked: true } })
    }
    if (path === 'me/permissions' || path?.startsWith('workspaces/') || path === 'projects') state.scopedReads++
    const admin = state.me?.memberships.some(m => m.role === 'admin')
    const replies: Record<string, unknown> = {
      'me/permissions': { 'workspace:admin': admin, 'workspace:contribute': admin, 'workspace:view': true },
      workspaces: { workspaces: [{ workspaceId, name: 'Acme', memberCount: 1 }] },
      [`workspaces/${workspaceId}/features`]: { workspaceId, disabled: [], unavailable: [], purposeAsked: !admin },
      [`workspaces/${workspaceId}/editing-policy`]: { publishMode: { effective: 'review' }, historyAudience: { effective: 'everyone' } },
      'documents/tree': { roots: [] },
      'documents/graph': { nodes: [], edges: [], pageLinks: [] },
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
  expect(await page.evaluate(() => localStorage.getItem('kn_ws'))).toBe(workspaceId)
  await page.getByRole('button', { name: 'Choose from a list instead' }).click()
  await page.locator('#use-engineering-docs').click()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(page).toHaveURL(/\/documents$/)
  await expect(page.getByText('No pages yet')).toBeVisible()
  expect(state.creations).toBe(1)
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
  expect(state.scopedReads).toBe(0)
})

test('readers keep their default workspace and can opt into setup from empty Pages', async ({ page }) => {
  const state = await setup(page, { ...account, memberships: [{ workspaceId, role: 'viewer' }] })
  await page.goto('/documents')
  await hydrated(page)
  await expect(page.getByText('No pages yet')).toBeVisible()
  await page.getByRole('link', { name: 'Create workspace' }).click()
  await expect(page.getByLabel('Workspace name')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByText('No pages yet')).toBeVisible()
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
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)
})
