import { expect, test, type Page } from '@playwright/test'
import type { SkillReviewStatus } from '@knowledge/contracts'
import { WORKSPACE as workspaceId, hydrated } from './fixtures/editor-ai-panel'
import { chooseSkillOption, skillGrants } from './fixtures/skill-library'

const roles = ['handoff-frontend', 'handoff-ui']
const target = { kind: 'personal' }
const installationId = 'guide'
const stamp = '2026-12-23T10:00:00.000Z'
const script = { path: 'scripts/check.sh', executable: true, kind: 'script', size: 20 }
const files = [{ path: 'redacted', size: 20 }, { path: 'redacted', size: 20 }, script]
const version = (versionId: string, reviewStatus: SkillReviewStatus = 'passed') => ({
  versionId, digest: versionId[0].repeat(64), createdAt: stamp, files, reviewStatus, reviewPassed: reviewStatus === 'passed',
  provenance: { source: 'github', locator: 'org/repo', revision: 'a'.repeat(40), root: 'guide' },
})
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const select = (page: Page, id: string) => chooseSkillOption(page, 'Package version', new RegExp('^' + id[0]!.repeat(12)))

async function fixture(page: Page, live = true) {
  await skillGrants(page, 'manager')
  const current = version('active')
  const candidate = version('candidate', 'pending')
  const row = {
    name: 'private-guide', installationId, target: { ...target, workspaceId, ownerId: 'demo' }, taskRoles: roles,
    activeVersionId: live ? 'active' : null, activatedAt: live ? stamp : null, activeDigest: live ? current.digest : null,
    enabled: live, versions: [version('before'), current, candidate],
    history: live ? ['active', 'before'].map(versionId => ({ action: 'activated', versionId, taskRoles: roles, createdAt: stamp })) : [],
  }
  const state = { row, candidate, conflict: false, deny: false, incomplete: false, removed: false, writes: [] as string[], offsets: [] as string[] }
  await page.route('**/v1/skills/**', async route => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname.split('/skills/')[1]
    const params = url.searchParams
    const reply = (json: unknown, status = 200) => route.fulfill({ json, status })
    const body = req.method() === 'POST' ? req.postDataJSON() : null
    expect(body?.workspaceId ?? params.get('workspaceId')).toBe(workspaceId)
    if (body) state.writes.push(path)
    if (path === 'installations' && !body) {
      if (!params.has('view')) return reply({ installations: [] })
      expect(params.get('view')).toBe('management')
      return reply({ installations: state.removed ? [] : [row, { ...row, name: 'foreign', target: { ...row.target, ownerId: 'another' } },
        { ...row, name: 'bundled', target: { kind: 'built-in' } }] })
    }
    if (path === 'installations/guide' && !body) {
      expect(params.get('view')).toBe('management')
      return reply(row)
    }
    const v = row.versions.find(item => path === 'versions/' + item.versionId + '/review')
    if (v && !body) {
      if (state.deny) return reply({}, 403)
      const blocked = v.reviewStatus === 'blocked'
      const checked = { versionId: v.versionId, digest: v.digest, policyVersion: 'policy-1' }
      return reply({ ...checked, status: v.reviewStatus, retryAt: v === candidate && v.reviewStatus === 'inconclusive' ? stamp : null,
        preflight: { ...checked, complete: true, blocked, reportFindings: [],
          entries: [{ manifestIndex: 2, path: script.path, disposition: blocked ? 'block' : 'allow',
            findings: blocked ? [{ rule: 'unsafe-execution', message: 'Unsafe operation' }] : [] }] },
        coverage: { complete: !state.incomplete, planned: [{}], reviewed: [{}], passiveImages: [] },
        findings: blocked ? [{ path: script.path, severity: 'block', reason: 'Unsafe execution' }] : [] })
    }
    if (path === 'versions/candidate/review/retry') {
      expect(body).toEqual({ workspaceId })
      candidate.reviewStatus = 'reviewing'
      return reply({})
    }
    if (path === 'versions/candidate/files/1' && !body) {
      return reply({ file: files[1], text: '&lt;img src=&quot;private&quot;&gt;', truncated: true })
    }
    if (path === 'installations/guide/diff' && !body) {
      const offset = params.get('offset') ?? '0'
      state.offsets.push(offset)
      const fromVersionId = params.get('fromVersionId')
      const toVersionId = params.get('toVersionId')
      expect([fromVersionId, toVersionId]).toEqual(['active', 'candidate'])
      const preview = { file: script, text: 'inert', truncated: true }
      const change = { path: script.path, status: 'changed', before: { ...preview, file: { ...script, executable: false } }, after: preview }
      return reply({ fromVersionId, toVersionId, nextOffset: offset === '0' ? 20 : null,
        changes: offset === '0' ? [change, ...Array.from({ length: 19 }, (_, i) => ({
          ...change, path: 'scripts/' + i, before: null, after: { file: script, text: null },
        }))] : [{ ...change, path: 'scripts/last.sh' }] })
    }
    if (path === 'imports/manual') {
      expect(body).toEqual({ workspaceId, target, form: 'text', taskRoles: roles, text: 'replacement' })
      return reply({ importId: 'job', uploads: [] })
    }
    if (path === 'imports/job/preview') {
      return reply({ importId: 'job', status: 'ready', preview: {
        ...candidate, name: 'private-guide', sizeBytes: 60, warnings: [], scripts: [script.path],
      } })
    }
    if (path === 'imports/job/stage') {
      expect(body).toEqual({ workspaceId, digest: candidate.digest, taskRoles: roles, updateInstallationId: installationId, idempotencyKey: expect.any(String) })
      return reply({ status: 'staged', installationId, versionId: 'candidate' })
    }
    const action = path.split('/')[2]
    expect(path).toBe('installations/guide/' + action)
    const guard = { workspaceId, target, expectedActiveVersionId: row.activeVersionId, expectedActivatedAt: row.activatedAt }
    const selected = action === 'rollback' ? row.versions[0] : action === 'enable' ? current : candidate
    const pin = { versionId: selected.versionId, digest: selected.digest }
    const extra = {
      confirm: { ...pin, taskRoles: roles }, rollback: pin, enable: pin, disable: {}, remove: {},
      roles: { confirmed: true, taskRoles: ['handoff-ui'] },
    }
    expect(Object.keys(extra)).toContain(action)
    expect(body).toEqual({ ...guard, ...extra[action as keyof typeof extra] })
    row.activatedAt = new Date(Date.parse(row.activatedAt || stamp) + 1000).toISOString()
    if (action === 'enable' && current.reviewStatus === 'inconclusive') {
      current.reviewStatus = 'pending'
      return reply({ statusCode: 409, message: 'Review required', code: 'CONFLICT', requestId: 'conflict',
        path, timestamp: stamp, details: { reason: 'review-not-passed' } }, 409)
    }
    if (state.conflict) return reply({}, 409)
    if (action === 'remove') state.removed = true
    else if (action === 'roles') row.taskRoles = body.taskRoles
    else if (action === 'disable') row.enabled = false
    else Object.assign(row, { activeVersionId: selected.versionId, activeDigest: selected.digest, enabled: true })
    return reply(row)
  })
  return state
}

async function open(page: Page) {
  await page.goto('/settings/ai/skills?tab=library')
  await hydrated(page)
  await button(page, 'Manage packages').press('Enter')
  await chooseSkillOption(page, 'Scope', 'Personal')
  await expect(page.getByText('foreign')).toHaveCount(0)
  await expect(page.getByText('bundled')).toHaveCount(0)
  await page.getByRole('button', { name: /private-guide/ }).click()
  await expect(page.getByRole('combobox', { name: 'Package version' })).toContainText('Choose a version')
}

async function decide(page: Page, action: string) {
  await button(page, action).click()
  await button(page, 'Confirm change').click()
}

test.beforeEach(async ({ baseURL, context }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
})

test('personal review survives navigation, waits through outage and needs a separate first activation', async ({ page }) => {
  const state = await fixture(page, false)
  await open(page)
  await select(page, 'candidate')
  await expect(page.getByText(/Waiting for the workspace/)).toBeVisible()
  state.candidate.reviewStatus = 'inconclusive'
  await open(page)
  await select(page, 'candidate')
  await button(page, 'Retry review').click()
  await expect(page.getByRole('status').filter({ hasText: 'Review in progress' })).toBeVisible()
  Object.assign(state.candidate, version('candidate'))
  state.incomplete = true
  await button(page, 'Refresh status').click()
  await expect(page.getByText(/Coverage incomplete/)).toBeVisible()
  await expect(button(page, 'Activate version')).toHaveCount(0)
  state.incomplete = false
  await button(page, 'Refresh status').click()
  await expect(button(page, 'Activate version')).toBeVisible()
  expect(state.writes).toEqual(['versions/candidate/review/retry'])
  await decide(page, 'Activate version')
  await expect(page.getByText(/already active/)).toBeVisible()
  expect(state.writes.at(-1)).toBe('installations/guide/confirm')
})

test('blocked script leaves the live version alone and access loss clears private report and bytes', async ({ page }) => {
  const state = await fixture(page)
  state.candidate.reviewStatus = 'blocked'
  await open(page)
  await select(page, 'candidate')
  await expect(page.getByText(/Unsafe execution/)).toBeVisible()
  await expect(page.getByText(/dangerous execution primitive/)).toBeVisible()
  await expect(button(page, 'Activate version')).toHaveCount(0)
  await chooseSkillOption(page, page.getByRole('combobox', { name: /Select a file/ }), /^2 · redacted/)
  await expect(page.locator('pre')).toHaveText('<img src="private">')
  await expect(page.locator('img[src=private]')).toHaveCount(0)
  state.deny = true
  await button(page, 'Refresh status').click()
  await expect(page.getByText(/Access or the active version/)).toBeVisible()
  await expect(page.getByText(/Unsafe execution/)).toHaveCount(0)
  await expect(page.locator('pre')).toHaveCount(0)
  expect(state.writes).toEqual([])
})

test('explicit replacement, script-only paged comparison and stale upgrade', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 980 })
  const state = await fixture(page)
  await open(page)
  await button(page, 'Check for update or replace').click()
  await expect(page.getByLabel('GitHub repository URL')).toHaveValue('org/repo')
  await chooseSkillOption(page, 'Source', 'Manual import')
  await page.getByRole('textbox').fill('replacement')
  await button(page, 'Preview package').click()
  await button(page, 'Stage for review').click()
  await expect(page.getByRole('combobox', { name: 'Package version' })).toContainText('c'.repeat(12))
  Object.assign(state.candidate, version('candidate'))
  await button(page, 'Refresh status').click()
  await expect(page.getByText('a'.repeat(64), { exact: true })).toBeVisible()
  await expect(page.getByText('c'.repeat(64), { exact: true })).toBeVisible()
  await page.getByText('Compare with current version').click()
  await expect(page.getByText('scripts/last.sh')).toBeVisible()
  await expect(page.getByText(/Not executable/).first()).toBeVisible()
  await expect(page.getByText(/no text preview/).first()).toBeVisible()
  await expect(page.getByText(/Only the beginning/).first()).toBeVisible()
  expect(state.offsets).toEqual(['0', '20'])
  await page.getByText('Compare with current version').click()
  state.conflict = true
  await decide(page, 'Activate version')
  await expect(page.getByText(/activation time changed/)).toBeVisible()
  await expect(button(page, 'Confirm change')).toHaveCount(0)
  expect(state.row.activeVersionId).toBe('active')
  state.conflict = false
  await decide(page, 'Activate version')
  await expect(page.getByText(/already active/)).toBeVisible()
})

test('rollback and uninstall are separate decisions with history', async ({ page }) => {
  const state = await fixture(page)
  await open(page)
  await select(page, 'before')
  await page.getByText('Activation history').click()
  await expect(page.locator('ol').filter({ hasText: 'Frontend handoff · UI handoff' }).first()).toBeVisible()
  await decide(page, 'Roll back')
  await expect(page.getByText(/already active/)).toBeVisible()
  await button(page, 'Uninstall').press('Enter')
  await expect(page.getByRole('heading', { name: /Uninstall/ })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(button(page, 'Confirm change')).toBeFocused()
  await button(page, 'Cancel').press('Enter')
  await expect(button(page, 'Uninstall')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByText(/Audit records remain/)).toBeVisible()
  await button(page, 'Confirm change').click()
  await expect(page.getByText('No packages in this scope.')).toBeVisible()
  expect(state.writes).toEqual(['installations/guide/rollback', 'installations/guide/remove'])
})

test('disable and re-enable only the current pin', async ({ page }) => {
  const state = await fixture(page)
  await open(page)
  await decide(page, 'Disable')
  await expect(page.getByText(/Disabled version digest/)).toBeVisible()
  await select(page, 'active')
  await decide(page, 'Re-enable')
  await expect(page.getByText(/already active/)).toBeVisible()
  expect(state.writes).toEqual(['installations/guide/disable', 'installations/guide/enable'])
})

test('stale role editor must reopen and explicitly narrow Frontend and UI to UI', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const state = await fixture(page)
  await open(page)
  for (const stale of [true, false]) {
    state.conflict = stale
    await button(page, 'Change purposes').click()
    await expect(button(page, 'Confirm change')).toBeDisabled()
    await page.getByRole('checkbox', { name: 'Frontend', exact: true }).uncheck()
    await expect(page.getByText('New purposes · UI handoff')).toBeVisible()
    await expect(page.getByText(/script grants expire/)).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
    await button(page, 'Confirm change').click()
    await expect(page.getByText(stale ? /activation time changed/ : /Change saved/)).toBeVisible()
  }
  expect(state.row.taskRoles).toEqual(['handoff-ui'])
})

test('another administrator cannot open a personal report or manage a built-in', async ({ page }) => {
  await skillGrants(page, 'admin')
  const unexpected: string[] = []
  await page.route('**/v1/skills/**', route => {
    const url = new URL(route.request().url())
    if (!url.pathname.endsWith('/installations') || route.request().method() !== 'GET') {
      unexpected.push(url.pathname)
      return route.fulfill({ status: 403, json: {} })
    }
    const installations = url.searchParams.has('view') ? [
      { installationId, name: 'foreign', target: { ...target, workspaceId, ownerId: 'unrelated-person' } },
      { installationId: 'built', name: 'bundled', target: { kind: 'built-in' } },
    ] : []
    return route.fulfill({ json: { installations } })
  })
  await page.goto('/settings/ai/skills?tab=library')
  await hydrated(page)
  await button(page, 'Manage packages').click()
  await chooseSkillOption(page, 'Scope', 'Personal')
  await expect(page.getByText('No packages in this scope.')).toBeVisible()
  await expect(page.getByText('foreign')).toHaveCount(0)
  await expect(page.getByText('bundled')).toHaveCount(0)
  await expect(button(page, 'Change purposes')).toHaveCount(0)
  expect(unexpected).toEqual([])
})

test('a restore can request a new policy review but a later pass needs a fresh decision', async ({ page }) => {
  const state = await fixture(page)
  state.row.enabled = false
  Object.assign(state.row.versions[1], version('active', 'inconclusive'))
  await open(page)
  await select(page, 'active')
  await expect(page.getByText(/Restoring may request/)).toBeVisible()
  await expect(button(page, 'Retry review')).toHaveCount(0)
  await decide(page, 'Re-enable')
  await expect(page.getByText(/Waiting for the workspace/)).toBeVisible()
  await expect(button(page, 'Re-enable')).toHaveCount(0)
  Object.assign(state.row.versions[1], version('active'))
  await button(page, 'Refresh status').click()
  await expect(button(page, 'Re-enable')).toBeVisible()
  expect(state.row.enabled).toBe(false)
  expect(state.writes).toEqual(['installations/guide/enable'])
})
