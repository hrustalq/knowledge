import { expect, test } from '@playwright/test'

const mr = {
  number: 42, mergeRequestId: '44f14687-31d5-4927-b379-23a869c2ed40',
  title: 'Update the review process', status: 'open', isDraft: false, pageCount: 2,
  authorId: '00000000-0000-4000-8000-000000000001', provenance: 'manual',
  documentId: 'guide', sourceBranch: 'review', targetBranch: 'main',
  sourceHeadRevisionId: 'source', targetHeadRevisionId: 'target', mergeBaseRevisionId: 'base',
  mergedRevisionId: null, approvedBy: [], reviewers: [], createdAt: '2026-11-28T10:00:00Z',
  threadStats: { total: 0, unresolved: 0 },
}

test('review split and unified diffs with syntax, precise edits and expandable context', async ({ page }) => {
  const compare = {
    documentId: 'guide', to: { revisionId: 'source' }, summary: { additions: 3, deletions: 2 },
    hunks: [
      { oldStart: 4, newStart: 4, oldLines: 3, newLines: 4, lines: [
        { kind: 'context', old: 4, new: 4, text: 'function start() {' },
        { kind: 'deleted', old: 5, text: '  const services = ["db", "redis"]' },
        { kind: 'added', new: 5, text: '  const services = ["db", "redis", "centrifugo"]' },
        { kind: 'added', new: 6, text: '  console.log(services)' },
        { kind: 'context', old: 6, new: 7, text: '}' },
      ] },
      { oldStart: 32, newStart: 33, oldLines: 1, newLines: 1, trailingContext: 2, lines: [
        { kind: 'deleted', old: 32, text: 'const timeout = 30' },
        { kind: 'added', new: 33, text: 'const timeout = 60' },
      ] },
    ],
  }
  const other = { ...compare, documentId: 'policy', to: { revisionId: 'other' } }
  const requests: string[] = []
  await page.route('**/v1/merge-requests/**', route => {
    const op = new URL(route.request().url()).pathname.split('/').pop()
    const reply = (json: unknown) => route.fulfill({ json })
    if (op === 'threads') return reply({ threads: [] })
    if (op === 'impact' || op === 'conflicts') return reply({ pages: [], hiddenPages: 0, behind: 0 })
    if (op === 'api-changes') return reply({ applicable: false })
    if (op === 'checks') return reply({ checks: [], policy: { effective: 'off' } })
    if (op === 'diff') return reply({
      mergeRequest: mr, compare, hiddenPages: 0,
      pages: [
        { documentId: 'guide', title: 'services.ts', compare },
        { documentId: 'policy', title: 'policy.js', compare: other },
      ],
    })
    return reply({ mergeRequest: mr, permissions: {} })
  })
  await page.route('**/v1/documents/*/diff-context?**', route => {
    const url = new URL(route.request().url())
    const lines = url.searchParams.get('lines')!
    requests.push([url.pathname.split('/').at(-2), url.searchParams.get('revision'), lines].join(':'))
    if (requests.length === 1) return route.fulfill({ status: 404, json: { message: 'Unavailable' } })
    const [start, end] = lines.split('-').map(Number) as [number, number]
    return route.fulfill({ json: { lines: Array.from({ length: end - start + 1 }, (_, i) => `// Context ${start + i}`) } })
  })
  await page.goto('/merge-requests/42?tab=changes')
  const section = page.locator('#mr-page-guide')
  const click = (name: string) => section.getByRole('button', { name, exact: true }).click()
  await expect(page.getByRole('button', { name: 'Unified' })).toHaveAttribute('aria-pressed', 'true')
  await expect(section.locator('.hljs-keyword').first()).toHaveText('function')
  await expect(section.locator('[data-kind="added"] .edit').last()).toHaveText('60')
  await expect(section.locator('[data-kind="deleted"] .edit').last()).toHaveText('30')
  await page.getByRole('button', { name: 'Split', exact: true }).click()
  const old = section.locator('[data-kind="deleted"]').first()
  const added = section.locator('[data-kind="added"]').first()
  await expect(added.locator('.edit')).toContainText(['centrifugo'])
  expect((await old.boundingBox())!.y).toEqual((await added.boundingBox())!.y)
  expect((await old.boundingBox())!.x).toBeLessThan((await added.boundingBox())!.x)
  await expect(section.getByRole('button', { name: 'Comment on line 4', exact: true })).toHaveCount(1)
  expect(requests).toEqual([])
  await click('Show 3 lines above')
  await expect(section.getByRole('alert')).toContainText('Couldn’t load lines')
  await click('Show 3 lines above')
  await expect(section.getByRole('alert')).toHaveCount(0)
  await click('Show 20 lines below')
  await click('Show 5 hidden lines')
  await click('Show 2 lines below')
  await expect(section.getByText('// Context 35', { exact: true })).toHaveCount(2)
  await expect(section.getByRole('button', { name: 'Comment on line 35' })).toHaveCount(1)
  await expect(section.getByRole('button', { name: /^Show .*lines/ })).toHaveCount(0)
  expect(requests).toEqual(['guide:source:1-3', 'guide:source:1-3', 'guide:source:8-27', 'guide:source:28-32', 'guide:source:34-35'])
  await expect(page.locator('#mr-page-policy').getByRole('button', { name: 'Show 3 lines above' })).toBeVisible()
  await page.getByRole('button', { name: 'Unified' }).click()
  await expect(section.getByText('// Context 35', { exact: true })).toHaveCount(1)
  await section.getByRole('combobox', { name: 'Syntax highlighting' }).selectOption('plaintext')
  await expect(section.locator('.hljs-keyword')).toHaveCount(0)
  await expect(section.locator('[data-kind="added"] .edit').last()).toHaveText('60')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: 'Split', exact: true }).click()
  expect(await section.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientWidth <= window.innerWidth)).toBe(true)
})
