import { expect, test, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { hydrated, WORKSPACE as workspaceId } from './fixtures/editor-ai-panel'
import { chooseSkillOption, skillGrants } from './fixtures/skill-library'

const digest = 'b'.repeat(64)
const revision = 'a'.repeat(40)
const files = ['SKILL.md', 'scripts/example.sh'].map((path, i) => ({ path, kind: i ? 'script' : 'skill-md', size: 12 }))
const version = { versionId: 'candidate', digest, files, createdAt: '2026-12-23T10:00:00Z',
  provenance: { source: 'manual' }, reviewStatus: 'pending', reviewPassed: false }
const taskRoles = ['handoff-frontend', 'handoff-ui']
const preview = {
  name: 'guide', digest, files, scripts: [files[1].path], sizeBytes: 24, license: 'MIT', compatibility: 'Git',
  warnings: ['experimental-allowed-tools'], repository: 'org/repo',
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function open(page: Page, source: string, target = 'personal') {
  await skillGrants(page, 'manager')
  const state = { previewError: '', stages: [] as object[], reads: 0, failure: 0, live: false, uploads: [] as string[], forbidden: [] as string[] }
  const response = { importId: 'job', source, taskRoles, status: 'ready',
    preview: { ...preview, provenance: { source, revision, locator: 'org/repo', root: '' } } }
  const scope = target === 'p0' ? { kind: 'project', projectId: 'p0' } : { kind: 'personal' }
  // Chrome omits disk-backed File bytes from intercepted request bodies.
  await page.addInitScript(() => {
    const send = XMLHttpRequest.prototype.send
    XMLHttpRequest.prototype.send = function (body) {
      if (body instanceof File) this.setRequestHeader('x-file', body.webkitRelativePath || body.name)
      return send.call(this, body)
    }
  })
  await page.route('**/mock-put/*', async route => {
    const req = route.request()
    expect(req.method()).toBe('PUT')
    expect(req.headers()['x-upload']).toBe('signed')
    state.uploads.push(req.headers()['x-file'])
    return route.fulfill({ status: state.failure === 410 ? 403 : 200 })
  })
  await page.route('**/v1/skills/**', async route => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname.split('/skills/')[1]
    const body = req.method() === 'POST' ? req.postDataJSON() : null
    expect(body?.workspaceId ?? url.searchParams.get('workspaceId')).toBe(workspaceId)
    const reply = (json: unknown, status = 200) => route.fulfill({ status, json })
    if (path === 'installations' && !body) return reply({ installations: [] })
    if (path === 'imports/preview' || path === 'imports/manual') {
      expect(body.target).toEqual(scope)
      expect(body.taskRoles).toEqual(taskRoles)
      if (source === 'manual') {
        const uploads = (body.files ?? []).map(({ path }: { path: string }, i: number) =>
          ({ path, url: url.origin + '/mock-put/' + i, headers: { 'x-upload': 'signed' } })).reverse()
        return reply({ importId: 'job', uploads })
      }
      expect(body.source).toBe(source)
      if (state.previewError) return reply({ ...response, status: 'failed', errorCode: state.previewError, preview: null })
      if (source === 'github') return reply({ ...response, status: 'queued', preview: null })
      return reply(response)
    }
    if (path === 'imports/job/preview') return reply(response, state.failure === 400 ? 400 : 200)
    if (path === 'imports/job' && !body) {
      state.reads++
      if (source !== 'github' || state.reads > 1) return reply(response)
      return reply({ ...response, status: 'choices', preview: null,
        choices: ['', 'skills/two', 'skills/' + 'a'.repeat(120), ...Array.from({ length: 36 }, (_, i) => 'skills/group/' + i)]
          .map(root => ({ root, revision, repository: 'org/repo', name: root.split('/').at(-1) || 'repo' })) })
    }
    if (path === 'imports/job/select') {
      expect(body).toEqual({ workspaceId, root: '' })
      return reply({ ...response, status: 'selected', preview: null })
    }
    if (path === 'imports/job/stage') {
      state.stages.push(body)
      expect(body).toEqual({ workspaceId, digest, taskRoles, idempotencyKey: expect.stringMatching(/^[\da-f-]{36}$/) })
      if (state.failure) return reply({}, state.failure)
      return reply({ ...response, status: 'staged', installationId: 'install', versionId: version.versionId })
    }
    if (path === 'versions/candidate/review' && !body) {
      return reply({ ...version, status: 'pending', findings: [], policyVersion: 'policy' })
    }
    if (path === 'installations/install' && !body) {
      expect(url.searchParams.get('view')).toBe('management')
      return reply({ name: 'guide', installationId: 'install', target: { ...scope, workspaceId, ownerId: 'demo' },
        activeVersionId: state.live ? version.versionId : null, enabled: state.live, taskRoles,
        versions: [{ ...version, versionId: 'other', digest: 'c'.repeat(64) }, version], history: [] })
    }
    state.forbidden.push(path)
    return reply({}, 403)
  })
  await page.goto('/settings/ai/skills?tab=library')
  await hydrated(page)
  await button(page, 'Import skill').press('Enter')
  await chooseSkillOption(page, 'Install for', target === 'p0' ? 'Atlas' : 'Personal')
  return state
}

async function choose(page: Page, source: string) {
  await chooseSkillOption(page, 'Source', new Map([
    ['github', 'GitHub'], ['skills-sh', 'skills.sh'], ['skills-hub', 'Skills Hub'], ['manual', 'Manual import'],
  ]).get(source)!)
  if (source !== 'github') await expect(button(page, 'Preview package')).toBeDisabled()
  await page.getByRole('checkbox', { name: 'Frontend', exact: true }).check()
  await page.getByRole('checkbox', { name: 'UI', exact: true }).check()
}

test.beforeEach(async ({ baseURL, context }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
})

for (const source of ['github', 'skills-sh', 'skills-hub', 'manual']) {
  test(source + ' stages only the reviewed selection once', async ({ page }, info) => {
    const mobile = source === 'skills-hub'
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1360, height: 980 })
    const state = await open(page, source, source === 'github' ? 'p0' : 'personal')
    await choose(page, source)
    const reservation = page.waitForRequest(r => /imports\/(manual|preview)$/.test(r.url()))
    if (source === 'manual') {
      await chooseSkillOption(page, 'Import method', 'Package folder')
      const dir = info.outputPath('guide')
      await mkdir(dir + '/references', { recursive: true })
      await writeFile(dir + '/SKILL.md', 'text')
      await writeFile(dir + '/references/a.md', 'Я')
      await page.locator('input[type=file]').setInputFiles(dir)
    } else if (source === 'github') {
      await page.getByLabel('GitHub repository URL').fill('https://github.com/org/repo')
    } else {
      await page.getByRole('textbox').first().fill(source === 'skills-hub' ? 'guide' : 'org/repo')
      if (source === 'skills-sh') await page.getByLabel('Skill name').fill('guide')
    }
    if (source !== 'github') await button(page, 'Preview package').click()
    const body = (await reservation).postDataJSON()
    if (source === 'manual') {
      expect(body.files).toEqual(expect.arrayContaining([
        { path: 'guide/SKILL.md', sizeBytes: 4 }, { path: 'guide/references/a.md', sizeBytes: 2 },
      ]))
    }
    if (source === 'skills-sh') expect(body.skill).toBe('guide')
    if (source === 'github') {
      expect(body.locator).toBe('https://github.com/org/repo')
      await expect(page.getByText(revision, { exact: true })).toBeVisible()
      await expect(page.getByLabel('GitHub repository URL')).toBeFocused()
      await expect(page.getByRole('status').filter({ hasText: '39 of 39' })).toBeVisible()
      const search = page.getByRole('searchbox', { name: 'Search folders' })
      await search.fill('GROUP/35')
      await expect(button(page, 'skills/group/35')).toBeVisible()
      await expect(button(page, 'skills/two')).toHaveCount(0)
      await search.fill('none')
      await expect(page.getByText(/No matching folders/)).toBeVisible()
      await search.clear()
      await page.getByRole('button', { name: /Repository root/ }).press('Enter')
    }
    await expect(page.getByText(/ignores the requested/)).toBeVisible()
    await expect(page.getByText('scripts/example.sh')).toBeVisible()
    await expect(page.getByText(/even for personal/)).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(mobile ? 390 : 1360)
    if (source === 'manual') expect(state.uploads).toEqual(body.files.map((f: { path: string }) => f.path).reverse())
    expect(state.stages).toHaveLength(0)
    await button(page, 'Stage for review').evaluate(el => { (el as HTMLElement).click(); (el as HTMLElement).click() })
    await expect(page.getByRole('status').filter({ hasText: 'Awaiting review' })).toBeVisible()
    await expect(page.getByText('candidate', { exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'guide' })).toBeFocused()
    expect(state.stages).toHaveLength(1)
    expect(state.forbidden).toEqual([])
  })
}

test('editing a GitHub link cancels stale discovery without selecting a folder', async ({ page }) => {
  const state = await open(page, 'github')
  await choose(page, 'github')
  const url = page.getByLabel('GitHub repository URL')
  const requests: string[] = []
  await page.route('**/v1/skills/imports/preview', async route => {
    const { locator } = route.request().postDataJSON()
    requests.push(locator)
    if (locator !== 'org/old') return route.fallback()
    return route.fulfill({ json: { importId: 'old', status: 'queued', source: 'github' } })
  })
  const first = page.waitForResponse(r => r.url().endsWith('/imports/preview'))
  await url.fill('https://github.com/org/')
  await url.fill('org/old')
  await first
  await url.fill('org/new')
  await expect(button(page, 'skills/two')).toBeVisible()
  expect(requests).toEqual(['org/old', 'org/new'])
  expect(state.forbidden).toEqual([])
  expect(state.stages).toEqual([])
})

test('mobile GitHub import explains limits and lets users edit the folder', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const state = await open(page, 'github')
  await choose(page, 'github')
  state.previewError = 'too-many-candidates'
  await page.getByLabel('GitHub repository URL').fill('org/repo')
  await expect(page.getByRole('alert')).toContainText('exact folder path')
  await expect(page.getByLabel('GitHub repository URL')).toHaveValue('org/repo')
  state.previewError = ''
  await button(page, 'Load folders').click()
  const search = page.getByRole('searchbox', { name: 'Search folders' })
  await search.fill('aaa')
  const longPath = button(page, 'skills/' + 'a'.repeat(120))
  await expect(longPath).toBeVisible()
  expect(await longPath.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  await page.getByLabel('Folder path').fill('skills/two')
  await expect(longPath).toHaveCount(0)
  await expect(page.getByLabel('Folder path')).toBeEditable()
})

test('checks status before identical retry and identifies an existing active version', async ({ page }) => {
  const state = await open(page, 'manual')
  await choose(page, 'manual')
  await page.getByRole('textbox').fill('pasted')
  await button(page, 'Preview package').click()
  state.failure = 503
  await button(page, 'Stage for review').click()
  await expect(page.getByRole('alert')).toBeVisible()
  state.failure = 0
  state.live = true
  await button(page, 'Check status and retry').click()
  await expect(page.getByText(/already active/)).toBeVisible()
  expect(state.reads).toBe(1)
  expect(state.stages[0]).toEqual(state.stages[1])
  expect(state.uploads).toEqual([])
  expect(state.forbidden).toEqual([])
})

test('archive refusal and expired upload can restart before a conflicting stage', async ({ page }) => {
  const state = await open(page, 'manual')
  await choose(page, 'manual')
  await chooseSkillOption(page, 'Import method', 'ZIP archive')
  await page.locator('input[type=file]').setInputFiles({ name: 'bad.zip', mimeType: 'application/zip', buffer: Buffer.from('inert') })
  for (const [code, message] of [[400, 'ZIP rejected'], [410, 'expired']] as const) {
    state.failure = code
    await button(page, 'Preview package').click()
    await expect(page.getByRole('alert')).toContainText(message)
  }
  state.failure = 409
  await button(page, 'Preview package').click()
  await button(page, 'Stage for review').click()
  await expect(page.getByRole('alert')).toContainText('source changed')
  await expect(button(page, 'Check status and retry')).toHaveCount(0)
  expect(state.forbidden).toEqual([])
})

test('project listing grants no access and switching target clears private text', async ({ page }) => {
  const state = await open(page, 'manual')
  await choose(page, 'manual')
  await page.getByRole('textbox').fill('private')
  await chooseSkillOption(page, 'Install for', 'Orbit')
  await expect(page.getByText(/need permission/)).toBeVisible()
  await expect(button(page, 'Preview package')).toHaveCount(0)
  await page.getByRole('combobox', { name: 'Install for' }).click()
  await expect(page.getByRole('option', { name: 'Orbit' })).toBeVisible()
  await expect(page.getByRole('option', { name: 'Workspace' })).toHaveCount(0)
  expect(state.stages).toHaveLength(0)
  expect(state.forbidden).toEqual([])
})
