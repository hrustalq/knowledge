import { expect, test, type Page } from '@playwright/test'

const mr = {
  number: 42, mergeRequestId: '44f14687-31d5-4927-b379-23a869c2ed40',
  title: 'Update the review process', status: 'open', isDraft: false, pageCount: 2,
  authorId: '00000000-0000-4000-8000-000000000001', provenance: 'manual',
  documentId: 'guide', sourceBranch: 'review', targetBranch: 'main',
  sourceHeadRevisionId: 'source', targetHeadRevisionId: 'target', mergeBaseRevisionId: 'base',
  mergedRevisionId: null, approvedBy: [], reviewers: [], createdAt: '2026-11-28T10:00:00Z',
  threadStats: { total: 0, unresolved: 0 },
}

const block = (a: string, b: string) => `<<<<<<< main\n${a}\n=======\n${b}\n>>>>>>> review\n`
const hunk = (start: number) => {
  const range = { start, count: 1 }
  return { base: range, target: range, source: range }
}

async function openConflicts(page: Page, hiddenPages = 0) {
  const pages = [
    {
      documentId: 'guide', title: 'Review guidelines', targetHeadRevisionId: 'target', sourceHeadRevisionId: 'source',
      hunks: [hunk(2), hunk(4)],
      text: '# Guide\n' + block('One approval', 'Two approvals') + 'Timing\n' + block('Today', 'Tomorrow') + 'End',
    },
    {
      documentId: 'policy', title: 'Release checklist', targetHeadRevisionId: 'target-2', sourceHeadRevisionId: 'source-2',
      hunks: [hunk(1)], text: block('Test', 'Publish'),
    },
  ]
  const writes: unknown[] = []
  await page.route('**/v1/merge-requests/**', route => {
    const op = new URL(route.request().url()).pathname.split('/').pop()
    const reply = (json: unknown) => route.fulfill({ json })
    if (op === 'threads') return reply({ threads: [] })
    if (op === 'impact') return reply({ pages: [] })
    if (op === 'api-changes') return reply({ applicable: false })
    if (op === 'checks') return reply({ checks: [], policy: { effective: 'off' } })
    if (op === 'conflicts') return reply({ pages, behind: pages.length + hiddenPages, hiddenPages })
    if (op === 'update-branch') {
      writes.push(route.request().postDataJSON())
      return reply({ mergeRequest: mr, updated: pages.length })
    }
    return reply({ mergeRequest: mr, permissions: { 'merge-request:contribute': true } })
  })
  await page.goto('/merge-requests/42')
  await page.getByRole('button', { name: 'Resolve conflicts' }).click()
  const dialog = page.getByRole('dialog', { name: 'Resolve conflicts' })
  const click = (name: string) => dialog.getByRole('button', { name, exact: true }).click()
  return { dialog, click, writes, pages }
}

test('choose, combine and edit conflicts across pages before updating both pinned heads', async ({ page }) => {
  const { click, dialog, writes } = await openConflicts(page)
  const result = dialog.getByRole('textbox', { name: 'Result' })
  await expect(dialog.getByRole('status')).toHaveText('3 conflicts left')
  await click('Use source')
  await expect(result).toHaveValue('Two approvals\n')
  await click('Next unresolved')
  await click('Use target')
  await expect(result).toHaveValue('Today\n')
  await result.fill('Within 24 hours')
  await click('Use source')
  await click('Restore edit')
  await click('Full page')
  await expect(dialog.getByRole('textbox')).toHaveValue('# Guide\nTwo approvals\nTiming\nWithin 24 hours\nEnd')
  await click('Back to conflicts')
  await click('Next unresolved')
  await expect(dialog.getByRole('button', { name: 'Update branch' })).toBeDisabled()
  await click('Keep both')
  await expect(result).toHaveValue('Test\nPublish\n')
  await click('Reset')
  await expect(dialog.getByRole('button', { name: 'Update branch' })).toBeDisabled()
  await click('Keep both')
  await click('Full page')
  const editor = dialog.getByRole('textbox')
  await editor.fill('Test\nPublish\n>>>>>>> review')
  await expect(dialog.getByRole('button', { name: 'Update branch' })).toBeDisabled()
  await editor.fill('Test and publish')
  await click('Update branch')
  await expect(dialog).toBeHidden()
  expect(writes).toEqual([{ resolutions: [
    { documentId: 'guide', targetHeadRevisionId: 'target', sourceHeadRevisionId: 'source',
      content: '# Guide\nTwo approvals\nTiming\nWithin 24 hours\nEnd' },
    { documentId: 'policy', targetHeadRevisionId: 'target-2', sourceHeadRevisionId: 'source-2', content: 'Test and publish' },
  ] }])
})

test('phone review preserves choices and blocks updates with inaccessible pages', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { click, dialog } = await openConflicts(page, 1)
  await click('Use target')
  await click('Next unresolved')
  await click('Use source')
  await click('Next unresolved')
  await click('Use source')
  await dialog.getByRole('combobox').click()
  await page.getByRole('option', { name: /Review guidelines/ }).click()
  await expect(dialog.getByRole('textbox')).toHaveValue('One approval\n')
  await expect(dialog.getByRole('button', { name: 'Update branch' })).toBeDisabled()
  await expect(dialog.getByText(/pages you cannot open/)).toBeVisible()
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
})

test('a stale write refreshes only the page with a changed revision', async ({ page }) => {
  const { click, dialog, pages } = await openConflicts(page)
  await click('Use target')
  await click('Next unresolved')
  await click('Use source')
  await click('Next unresolved')
  await click('Keep both')
  await page.route('**/v1/merge-requests/*/update-branch', route => {
    pages[1]!.sourceHeadRevisionId = 'new-head'
    pages[1]!.text = block('Test', 'Publish again')
    return route.fulfill({ status: 409, json: {
      code: 'CONFLICT', statusCode: 409, message: 'Branch moved', details: { reason: 'diverged' },
    } })
  })
  await click('Update branch')
  await expect(dialog.getByText('Publish again', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('status')).toHaveText('1 conflict left')
  await expect(dialog.getByRole('textbox')).toHaveValue('')
  await expect(dialog.getByRole('button', { name: 'Update branch' })).toBeDisabled()
})

test('a title-only proposal displays both page names even with an empty body diff', async ({ page }) => {
  const request = { ...mr, pageCount: 1, provenance: 'agent' }
  const compare = { summary: { additions: 0, deletions: 0 }, hunks: [], to: { revisionId: 'source' } }
  const titleChange = { from: 'Scenario 1 — Setup', to: 'Setup-' + 'x'.repeat(90) }
  await page.route('**/v1/merge-requests/**', route => {
    const op = new URL(route.request().url()).pathname.split('/').pop()
    const reply = (json: unknown) => route.fulfill({ json })
    if (op === 'threads') return reply({ threads: [] })
    if (op === 'impact' || op === 'conflicts') return reply({ pages: [], hiddenPages: 0, behind: 0 })
    if (op === 'api-changes') return reply({ applicable: false })
    if (op === 'checks') return reply({ checks: [], policy: { effective: 'off' } })
    if (op === 'diff') return reply({
      mergeRequest: request, compare, hiddenPages: 0,
      pages: [{ documentId: 'guide', title: titleChange.from, titleChange, compare }],
    })
    return reply({ mergeRequest: request, permissions: {} })
  })
  await page.goto('/merge-requests/42?tab=changes')
  const section = page.locator('#mr-page-guide')
  await expect(section.locator('del')).toHaveText(titleChange.from)
  await expect(section.locator('ins')).toHaveText(titleChange.to)
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await expect.poll(() => section.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientWidth <= window.innerWidth)).toBe(true)
  }
})
