import { expect, test, type Page } from '@playwright/test'
import { hydrated, WORKSPACE as workspaceId } from './fixtures/editor-ai-panel'
import { chooseSkillOption, skillGrants } from './fixtures/skill-library'

const installationId = crypto.randomUUID()
const path = 'scripts/a&b.py'
const file = { path: 'scripts/a&amp;b.py', kind: 'script', size: 37, executable: false, sha256: 'a'.repeat(64), mediaType: 'text/x-python' }
const agents = ['Writer', 'Editor'].map(name => ({ name, id: crypto.randomUUID() }))
const connections = [{ name: 'Desktop', id: crypto.randomUUID() }]
const title = 'Atlas release notes for the mobile application and desktop editor'
const privateAudience = { kind: 'private' }
const writer = { kind: 'agent', agentId: agents[0]!.id }
const mcp = { kind: 'mcp', connectionId: connections[0]!.id }

test.beforeEach(async ({ page }) => {
  page.on('request', request => {
    expect(request.postData() ?? '').not.toContain('skillScript')
    expect(request.url()).not.toMatch(/\/scripts\/(run|execute|invoke)/)
  })
})

async function library(page: Page, actor: 'admin' | 'member' | 'manager', personal = false, locale = 'en') {
  await page.context().addCookies([{ name: 'kn_lang', value: locale, url: test.info().project.use.baseURL! }])
  await skillGrants(page, actor)
  const target = personal ? { kind: 'personal', workspaceId, ownerId: 'demo' } :
    actor === 'manager' ? { kind: 'project', workspaceId, projectId: 'p0' } : { kind: 'workspace', workspaceId }
  const stamp = { workspaceId, activeVersionId: crypto.randomUUID(), activatedAt: '2026-12-23T12:00:00.000Z',
    activeDigest: 'b'.repeat(64), ...('projectId' in target && { projectId: target.projectId }) }
  const entry = () => ({ ...stamp, installationId, enabled: true, name: 'Chart guide', target, taskRoles: ['documentation'] })
  const state = {
    operatorEnabled: true, workspaceEnabled: true, revision: crypto.randomUUID() as string | null, entryEnabled: false,
    interpreter: 'python3' as string | null, stale: false, writes: [] as object[], inspections: 0, dispatches: 0,
    delay: Promise.resolve(), grants: new Set<string>(), stamp,
  }
  const capability = () => ({
    operatorEnabled: state.operatorEnabled, workspaceEnabled: state.workspaceEnabled,
    effective: state.operatorEnabled && state.workspaceEnabled, revision: state.revision,
    reason: !state.operatorEnabled ? 'operator-disabled' : state.workspaceEnabled ? null : 'workspace-disabled',
  })
  await page.route('**/v1/documents/nav?*', route => route.fulfill({ json: { pages: [
    { projectId: 'p0', documentId: 'doc0', title }, { projectId: 'p0', documentId: 'doc2', title },
    { projectId: 'p1', documentId: 'doc1', title: 'Orbit page' },
  ] } }))
  await page.route('**/v1/skills/**', async route => {
    const req = route.request()
    const { pathname, searchParams } = new URL(req.url())
    const body = req.postDataJSON()
    const send = (json: object) => route.fulfill({ json })
    if (pathname.endsWith('/installations')) return send({ installations: [entry()] })
    if (pathname.endsWith('/' + installationId)) return send({ ...entry(), files: [{ ...file, sha256: 'f'.repeat(64) }, file] })
    if (pathname.endsWith('/files/1')) {
      expect(searchParams.get('activeVersionId')).toBe(stamp.activeVersionId)
      expect(searchParams.get('activatedAt')).toBe(stamp.activatedAt)
      expect(searchParams.get('projectId')).toBe(stamp.projectId ?? null)
      return send({ file, text: '# &lt;img id="unsafe"&gt; inert source', truncated: false })
    }
    if (pathname.endsWith('/policy') && req.method() === 'GET') return send(capability())
    if (pathname.endsWith('/inspect/1')) {
      state.inspections++
      expect(body).toEqual(stamp)
      return send({ ...capability(), path, sha256: file.sha256, agents, connections, entryEnabled: state.entryEnabled,
        interpreter: state.interpreter, runnerConfigured: false })
    }
    const key = JSON.stringify([body?.grantee, body?.audience])
    if (pathname.endsWith('/status')) {
      expect(body).toMatchObject({ ...stamp, path })
      const granted = state.grants.has(key)
      await state.delay
      return send({ ...capability(), entryEnabled: state.entryEnabled, granted, denial: granted ? null : 'grant-required' })
    }
    if (!/\/(policy|entry|grant)$/.test(pathname)) {
      state.dispatches++
      return route.abort()
    }
    expect(req.method()).toBe('PUT')
    state.writes.push(body)
    expect(body.expectedRevision).toBe(state.revision)
    state.revision = crypto.randomUUID()
    if (state.stale) {
      state.stale = false
      return route.fulfill({ status: 409, json: { reason: 'stale-selection' } })
    }
    if (pathname.endsWith('/policy')) state.workspaceEnabled = body.enabled
    else if (pathname.endsWith('/entry')) state.entryEnabled = body.enabled
    else if (body.enabled) state.grants.add(key)
    else state.grants.delete(key)
    return send(capability())
  })
  await page.goto('/settings/ai/skills?tab=library')
  await hydrated(page)
  return state
}

async function preview(page: Page) {
  await page.getByRole('button', { name: /Chart guide/ }).press('Enter')
  await page.getByRole('button', { name: file.path.replace('&amp;', '&') }).last().press('Enter')
  await expect(page.locator('pre')).toContainText('<img id="unsafe">')
  await expect(page.locator('#unsafe')).toHaveCount(0)
}

test('member reads inert text without access or recipient metadata', async ({ page }) => {
  const state = await library(page, 'member')
  await preview(page)
  await expect(page.getByText(/Only a skill manager/)).toBeVisible()
  await expect(page.getByText('Workspace script settings')).toHaveCount(0)
  expect(state.inspections + state.dispatches + state.writes.length).toBe(0)
})

test('operator ceiling blocks opt-in and admin confirms workspace changes explicitly', async ({ page }) => {
  const state = await library(page, 'admin')
  state.operatorEnabled = state.workspaceEnabled = false
  state.revision = null
  const open = page.getByRole('button', { name: 'Workspace script settings' })
  await open.press('Enter')
  await expect(page.getByText(/operator has disabled/)).toBeVisible()
  const allow = page.getByRole('button', { name: 'Allow script approvals' })
  await expect(allow).toHaveCount(0)
  await open.click()
  state.operatorEnabled = true
  await open.click()
  await allow.press('Enter')
  await expect.poll(() => state.writes).toEqual([{ workspaceId, enabled: true, expectedRevision: null }])
  await expect(open).toHaveAttribute('aria-expanded', 'false')
  await open.click()
  await expect(page.getByText(/clears all enabled scripts/)).toBeVisible()
  await page.getByRole('button', { name: 'Disable and clear access' }).click()
  await expect.poll(() => state.workspaceEnabled).toBe(false)
  expect(state.dispatches).toBe(0)
})

for (const [locale, width] of [['en', 1280], ['ru', 375]] as const) {
  test('owner grants one agent then one exact MCP connection and revokes ' + locale, async ({ page }) => {
    await page.setViewportSize({ width, height: 830 })
    const state = await library(page, 'member', true, locale)
    await preview(page)
    await expect(page.getByText(/Runner disabled|Запуск отключён/)).toBeVisible()
    const expectedRevision = state.revision
    await page.getByRole('button', { name: /^(Enable script|Включить скрипт)$/ }).press('Enter')
    const recipient = page.getByRole('combobox', { name: /Recipient|Получатель/ })
    await chooseSkillOption(page, recipient, /Writer/)
    await expect(page.getByRole('combobox', { name: /Audience|Аудитория/ })).toHaveCount(0)
    const grant = page.getByRole('button', { name: /^(Grant access|Предоставить доступ)$/ })
    const revoke = page.getByRole('button', { name: /^(Revoke access|Отозвать доступ)$/ })
    await grant.press('Enter')
    await expect(revoke).toBeVisible()
    expect(state.writes[0]).toEqual({ ...state.stamp, path, enabled: true, expectedRevision })
    expect(state.writes[1]).toMatchObject({ ...state.stamp, path, enabled: true, grantee: writer, audience: privateAudience })
    await chooseSkillOption(page, recipient, /Editor/)
    await expect(grant).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await chooseSkillOption(page, recipient, /Desktop/)
    await grant.click()
    await revoke.click()
    await expect(grant).toBeVisible()
    expect(state.writes.slice(2)).toEqual([true, false].map(enabled => ({
      ...state.stamp, path, enabled, grantee: mcp, audience: privateAudience, expectedRevision: expect.any(String),
    })))
    expect(state.dispatches).toBe(0)
  })
}

test('document consent checks the project and revision, then requires fresh approval after reactivation', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 830 })
  const state = await library(page, 'manager')
  state.entryEnabled = true
  await preview(page)
  const recipient = page.getByRole('combobox', { name: 'Recipient' })
  await chooseSkillOption(page, recipient, /Writer/)
  const audience = page.getByRole('combobox', { name: 'Audience' })
  await chooseSkillOption(page, audience, /doc2/)
  await expect(audience.locator('..').getByText(/doc2/).last()).toBeVisible()
  await chooseSkillOption(page, audience, /doc0/)
  await expect(audience.locator('..').getByText(/doc0/).last()).toHaveText(title + ' · doc0')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await audience.click()
  await expect(page.getByRole('option', { name: /doc0/ })).toBeVisible()
  await expect(page.getByRole('option', { name: /doc1/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
  state.stale = true
  const grant = page.getByRole('button', { name: 'Grant access' })
  await grant.click()
  await expect(page.getByText(/may have changed/)).toBeVisible()
  await expect(grant).toBeVisible()
  expect(state.writes).toHaveLength(1)
  await grant.click()
  await expect(page.getByRole('button', { name: 'Revoke access' })).toBeVisible()
  expect(state.writes[1]).toMatchObject({ ...state.stamp, path, grantee: writer, audience: { kind: 'document', documentId: 'doc0' } })
  state.stamp.activeVersionId = crypto.randomUUID()
  state.stamp.activatedAt = new Date().toISOString()
  state.stamp.activeDigest = 'f'.repeat(64)
  state.entryEnabled = false
  state.grants.clear()
  await page.reload()
  await hydrated(page)
  await preview(page)
  await expect(page.getByText(/Approvals expire/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Enable script' })).toBeVisible()
  await expect(recipient).toHaveCount(0)
  expect(state.writes).toHaveLength(2)
  expect(state.dispatches).toBe(0)
})

test('unsupported source cannot be enabled', async ({ page }) => {
  const state = await library(page, 'admin')
  state.interpreter = null
  await preview(page)
  await expect(page.getByText(/Unsupported script format/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Enable script' })).toHaveCount(0)
  expect(state.dispatches + state.writes.length).toBe(0)
})

test('late consent for one agent cannot enable a grant for another', async ({ page }) => {
  const state = await library(page, 'member', true)
  state.entryEnabled = true
  state.grants.add(JSON.stringify([writer, privateAudience]))
  await preview(page)
  const recipient = page.getByRole('combobox', { name: 'Recipient' })
  let release!: () => void
  state.delay = new Promise(resolve => { release = resolve })
  const reading = page.waitForRequest('**/scripts/status')
  await chooseSkillOption(page, recipient, /Writer/)
  await reading
  state.delay = Promise.resolve()
  await chooseSkillOption(page, recipient, /Editor/)
  const grant = page.getByRole('button', { name: 'Grant access' })
  await expect(grant).toBeVisible()
  release()
  await grant.click()
  await expect.poll(() => state.writes.length).toBe(1)
  expect(state.writes[0]).toMatchObject({ grantee: { kind: 'agent', agentId: agents[1]!.id }, enabled: true })
  expect(state.dispatches).toBe(0)
})

for (const shared of [false, true]) {
  test('private live results are inert and isolated, shared=' + shared, async ({ page }) => {
    await page.context().addCookies([{ name: 'kn_lang', value: 'en', url: test.info().project.use.baseURL! }])
    await skillGrants(page, 'admin')
    const id = crypto.randomUUID()
    const thread = { id, title: 'Review', documentId: null, level: null, workspaceId, updatedAt: new Date().toISOString(),
      shares: shared ? [{ userId: crypto.randomUUID(), mode: 'cowork' }] : [] }
    const text = '<script-result tool="skill_stdout"><img id="leak">[redacted]</script-result>'
    const messages: object[] = []
    let first = true
    await page.route('**/v1/assistant/threads**', route => {
      if (route.request().method() !== 'POST') {
        const detail = new URL(route.request().url()).pathname.endsWith('/' + id)
        return route.fulfill({ json: detail ? { thread, messages } : { threads: [thread], nextCursor: null } })
      }
      const scriptOutcome = first
        ? { status: 'exit', exitCode: 0, stdout: { text, truncated: true }, stderr: { text: 'Warning', truncated: false } }
        : { status: 'unavailable', reason: 'runtime-unavailable' }
      const message = {
        id: crypto.randomUUID(), threadId: id, role: 'assistant', content: first ? 'Read complete' : 'Read failed',
        sources: [], toolCalls: [{ tool: 'run_skill_script', arguments: '', ok: first }], uiBlocks: [], prompt: null,
        citations: [], confidence: null, createdAt: new Date().toISOString(), scriptOutcome,
      }
      messages.push({ ...message, scriptOutcome: undefined })
      first = false
      return route.fulfill({ contentType: 'text/event-stream', body: 'data: ' + JSON.stringify({ type: 'done', message }) + '\n\n' })
    })
    await page.route('**/v1/assistant/skill-choices?*', route => route.fulfill({ json: { shared, skills: [], installations: [] } }))
    await page.goto('/assistant?thread=' + id)
    await hydrated(page)
    const input = page.locator('#chat-input')
    await input.fill('Review')
    await input.press('Enter')
    await expect(page.getByText('Read complete')).toBeVisible()
    const receipt = page.locator('summary').filter({ hasText: 'Script result' })
    if (shared) {
      await expect(receipt).toHaveCount(0)
      await expect(page.getByText(text)).toHaveCount(0)
      return
    }
    await receipt.press('Enter')
    await expect(page.locator('pre[aria-label="stdout"]')).toHaveText(text)
    await expect(page.locator('pre[aria-label="stderr"]')).toHaveText('Warning')
    await expect(page.getByText(/Output shortened/)).toBeVisible()
    await expect(page.locator('#leak')).toHaveCount(0)
    await page.getByRole('button', { name: /Apply skills to/ }).press('Enter')
    await page.getByRole('combobox', { name: 'Project skills' }).selectOption('p1')
    await page.keyboard.press('Escape')
    await expect(receipt).toHaveCount(0)
    await input.fill('Another review')
    await input.press('Enter')
    await expect(receipt).toContainText('Runtime unavailable')
  })
}
