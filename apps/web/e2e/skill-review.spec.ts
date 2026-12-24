import { expect, test, type Page } from '@playwright/test'
import type { SkillProposalSummary } from '@knowledge/contracts'
import { hydrated } from './fixtures/editor-ai-panel'
import { asMember } from './fixtures/notes'

// The API's PostgreSQL skill-proposals suite exercises publication and access.
// Control the worker's timing and the caller's grants at the browser boundary.
const base = '2026-12-01T10:00:00Z'
const current = '2026-12-02T10:00:00Z'
const draft: SkillProposalSummary = {
  id: 'draft', operationId: 'operation', ownerId: null, projectId: null, createdBy: 'author',
  agentKey: 'reviewer', createdAt: current, name: 'Import guide', action: 'patch', targetId: 'guide',
  baseRevision: base, before: 'Import the file', instructions: 'Check the file before import',
  rationale: 'The last import lost two columns.', bankId: 'bank', evidenceIds: ['fact'],
  mode: 'propose', canReview: true, canApprove: true, stale: false, edit: 2, editedBy: null,
  status: 'pending', decidedBy: null, decidedAt: null, skillId: null,
}

async function queue(page: Page, row: SkillProposalSummary) {
  await page.route('**/v1/ai/skill-proposals?*', route => route.fulfill({ json: { proposals: [row] } }))
  await page.goto('/settings/ai/skills')
  await hydrated(page)
  await page.getByRole('tab', { name: 'Proposals' }).click()
  await expect(page.getByRole('tabpanel')).toContainText(row.name)
}

test.beforeEach(async ({ baseURL, context, page }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
  await page.route('**/v1/ai/skills?*', route => route.fulfill({ json: { skills: [] } }))
})

test('personal auto-update and owner restore at phone width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const personal = { ...draft, ownerId: 'me', name: 'Private checklist', mode: 'auto', status: 'auto',
    canReview: false, canApprove: false, skillId: 'guide' } as const
  const skill = { ...personal, id: 'guide', source: 'generated', triggers: [], enabled: true }
  await page.route('**/v1/ai/skills?*', route => route.fulfill({ json: { skills: [skill] } }))
  const revisions = [
    { id: 'new', action: 'auto', revision: current, instructions: draft.instructions },
    { id: 'old', action: 'approved', revision: base, instructions: draft.before! },
  ]
  const history = { currentRevision: current, canRollback: true, revisions }
  await page.route('**/v1/ai/skills/guide/history', route => route.fulfill({ json: history }))
  await page.route('**/v1/ai/skills/guide/rollback', route => {
    expect(route.request().postDataJSON()).toEqual({ revisionId: 'old', baseRevision: current })
    history.currentRevision = '2026-12-03T10:00:00Z'
    skill.instructions = draft.before!
    revisions.unshift({ id: 'restored', action: 'rollback', revision: history.currentRevision, instructions: skill.instructions })
    return route.fulfill({ json: history })
  })
  await queue(page, personal)
  await expect(page.getByText('Applied automatically')).toBeVisible()
  await page.getByRole('tab', { name: 'Instructions' }).click()
  await expect(page.getByText('Only you')).toBeVisible()
  await expect(page.getByRole('button', { name: /Delete Private/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'Version history for Private checklist' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('summary').filter({ hasText: 'Approved' }).click()
  await expect(dialog.getByText(draft.before!)).toBeVisible()
  await dialog.getByRole('button', { name: 'Restore this version' }).click()
  await expect(dialog.locator('summary').first()).toContainText(/Restored.*Current/)
  await expect(dialog.locator('summary')).toHaveCount(3)
  await dialog.locator('summary').filter({ hasText: 'Applied automatically' }).click()
  await expect(dialog.getByRole('button', { name: 'Restore this version' })).toHaveCount(1)
  await expect(dialog.locator('details').filter({ hasText: 'Applied automatically' }).getByRole('button')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
})

test('admin reviews evidence, edits a shared patch and approves the saved edit', async ({ page }) => {
  const row = { ...draft }
  await page.route('**/v1/memory/banks/bank/memories/fact', route => route.fulfill({ json: { text: 'Two missing columns' } }))
  await page.route('**/v1/ai/skill-proposals/draft', route => {
    expect(route.request().postDataJSON()).toEqual({ edit: 2, instructions: 'Validate headers' })
    row.instructions = 'Validate headers'
    row.edit++
    return route.fulfill({ json: row })
  })
  await page.route('**/v1/ai/skill-proposals/draft/decision', route => {
    expect(route.request().postDataJSON()).toEqual({ edit: 3, decision: 'approve' })
    row.status = 'approved'
    row.canReview = row.canApprove = false
    return route.fulfill({ json: row })
  })
  await queue(page, row)
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Entire workspace')
  await expect(dialog).toContainText(row.rationale)
  await expect(dialog).toContainText('Two missing columns')
  await expect(dialog.locator('del')).toHaveText(draft.before!)
  await expect(dialog.locator('ins')).toHaveText(draft.instructions)
  await dialog.getByRole('button', { name: 'Edit' }).click()
  await dialog.getByRole('textbox').fill('Validate headers')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.locator('ins')).toHaveText('Validate headers')
  await dialog.getByRole('button', { name: 'Approve' }).click()
  await expect(page.getByRole('tabpanel').getByText('Approved')).toBeVisible()
})

test('stale project patch refreshes after conflict and can only be rejected', async ({ page }) => {
  const row = { ...draft, projectId: 'Onboarding', evidenceIds: [] }
  await page.route('**/v1/ai/skill-proposals/draft/decision', route => {
    if (!row.stale) {
      expect(route.request().postDataJSON()).toEqual({ edit: 2, decision: 'approve' })
      row.stale = true
      row.canApprove = false
      return route.fulfill({ status: 409, json: { statusCode: 409, message: 'Conflict' } })
    }
    expect(route.request().postDataJSON()).toEqual({ edit: 2, decision: 'reject' })
    row.status = 'rejected'
    row.stale = row.canReview = false
    return route.fulfill({ json: row })
  })
  await queue(page, row)
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Project · Onboarding')
  await dialog.getByRole('button', { name: 'Approve' }).click()
  await expect(dialog).toContainText('The target skill has changed')
  await expect(dialog.getByRole('button', { name: 'Approve' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Reject' }).click()
  await expect(page.getByRole('tabpanel').getByText('Rejected')).toBeVisible()
})

test('read-only viewer loses evidence on reopening and cannot act or configure learning', async ({ page }) => {
  await asMember(page)
  let denied = false
  await page.route('**/v1/memory/banks/bank/memories/fact', route => denied
    ? route.fulfill({ status: 404, json: { message: 'Private evidence' } })
    : route.fulfill({ json: { text: 'Visible source' } }))
  await queue(page, { ...draft, action: 'create', before: null, targetId: null, baseRevision: null, canReview: false, canApprove: false })
  const details = page.getByRole('tabpanel').getByRole('button', { name: 'Details' })
  await details.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('New instructions')
  await expect(dialog).toContainText('Visible source')
  await page.keyboard.press('Escape')
  denied = true
  const response = page.waitForResponse(r => r.url().endsWith('/memories/fact') && r.status() === 404)
  await details.click()
  await response
  await expect(dialog).toContainText(draft.name)
  await expect(dialog).not.toContainText(/Visible source|Private evidence|Supporting memories/)
  await expect(dialog.getByRole('button', { name: /Edit|Approve|Reject/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByRole('tab', { name: 'Instructions' }).click()
  await expect(page.getByRole('tabpanel')).not.toContainText('Private checklist')
  await page.getByRole('tab', { name: 'Skill learning' }).click()
  await expect(page.getByText('Only workspace admins can change these settings.')).toBeVisible()
  await expect(page.getByRole('radio')).toHaveCount(0)
})

test('learning-only change takes effect on the next review', async ({ page }) => {
  const row = { ...draft, evidenceIds: [] }
  const agent = { key: 'reviewer', name: 'Reviewer', enabled: true, memoryPolicy: { skillLearning: 'propose', personal: 'off' } }
  await page.route('**/v1/ai/agents?*', route => route.fulfill({ json: { agents: [agent] } }))
  await page.route('**/v1/ai/agents/reviewer', route => {
    expect(route.request().postDataJSON()).toEqual({ workspaceId: expect.any(String), memoryPolicy: { skillLearning: 'off' } })
    agent.memoryPolicy.skillLearning = row.mode = 'off'
    row.canApprove = false
    return route.fulfill({ json: agent })
  })
  await queue(page, row)
  await page.getByRole('tab', { name: 'Skill learning' }).click()
  await expect(page.getByRole('radio', { name: /^Propose/ })).toBeChecked()
  await page.getByRole('radio', { name: /^Off/ }).check()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  await hydrated(page)
  await page.getByRole('tab', { name: 'Proposals' }).click()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await expect(page.getByRole('dialog')).toContainText('Approval is unavailable')
  await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0)
})

for (const width of [390, 1280]) {
  test('reviews evidence and reverses archive at ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    const skill = { ...draft, id: 'guide', source: 'generated', ownerId: 'me', enabled: true, triggers: [], curation: 'stale' }
    const usage = { uses: 3, accepted: 1, failed: 0, unknown: 2, corrections: 1, lastUsed: base }
    const history = { canCurate: true, canRollback: true, currentRevision: current, usage, curation: 'stale', autoArchive: false,
      revisions: [{ ...skill, action: 'auto', revision: current, usage }] }
    await page.route('**/v1/ai/skills?*', route => route.fulfill({ json: { skills: [skill] } }))
    await page.route('**/v1/ai/skills/guide/history', route => route.fulfill({ json: history }))
    await page.route('**/v1/ai/skills/guide/curation', route => {
      const archive = skill.curation === 'stale'
      expect(route.request().postDataJSON()).toEqual({ action: archive ? 'archive' : 'restore', baseRevision: history.currentRevision })
      skill.curation = history.curation = archive ? 'archived' : 'active'
      history.currentRevision = archive ? '2026-12-03T10:00:00Z' : '2026-12-04T10:00:00Z'
      skill.enabled = history.canRollback = !archive
      return route.fulfill({ json: history })
    })
    await page.goto('/settings/ai/skills')
    await page.getByRole('button', { name: 'Version history for Import guide' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('Unknown 2')
    await expect(dialog).toContainText('Corrections 1')
    await expect(dialog.getByRole('button', { name: 'Keep for 90 days' })).toBeVisible()
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await dialog.getByRole('button', { name: 'Archive', exact: true }).click()
    await dialog.getByRole('button', { name: 'Reactivate' }).click()
    await expect(dialog.getByRole('button', { name: 'Pin', exact: true })).toBeVisible()
  })
}
