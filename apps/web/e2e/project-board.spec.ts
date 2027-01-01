import { expect, test, type Locator, type Page } from '@playwright/test'

const api = (process.env.E2E_API_URL ?? 'http://localhost:3000') + '/v1'
const workspaceId = process.env.E2E_WORKSPACE_ID ?? '11111111-1111-4111-8111-111111111111'

// Begin the native drag before scrolling: dragTo scrolls its destination into view
// before the first pointer move, which can move the source out from under the pointer.
async function dragRight(page: Page, card: Locator, status: string) {
  const target = page.locator('[data-status="' + status + '"]')
  await card.scrollIntoViewIfNeeded()
  const source = (await card.boundingBox())!
  const track = (await target.locator('..').boundingBox())!
  const x = source.x + source.width / 2
  const y = source.y + source.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 20, y, { steps: 4 })
  await page.mouse.move(track.x + track.width - 28, track.y + 100, { steps: 8 })
  await page.mouse.move(track.x + track.width - 24, track.y + 100)
  await expect(target).toBeInViewport({ ratio: 0.95 })
  const dest = (await target.boundingBox())!
  await page.mouse.move(dest.x + dest.width / 2, dest.y + 100)
  await page.mouse.move(dest.x + dest.width / 2, dest.y + 101)
  await page.mouse.up()
}

test('review a checklist, move a child and resolve its blocker on the project board', async ({ page, request, context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
  const { project } = await (await request.post(api + '/projects', { data: { workspaceId, name: 'Board ' + Date.now() } })).json()
  const { projectId } = project
  const { documentId } = await (await request.post(api + '/documents', {
    data: { workspaceId, projectId, title: 'Plan the release' },
  })).json()
  await request.post(api + '/release-tags', {
    data: { workspaceId, projectId, name: 'preview-' + projectId.slice(0, 12) },
  })
  await page.route('**/v1/documents/' + documentId + '/content*', route => route.fulfill({
    json: { markdown: '- [ ] Prepare changelog\n- [x] Audit dependencies\n- [ ] Check rollback' },
  }))
  await page.goto('/projects/' + projectId)
  await page.locator('main').getByRole('link', { name: 'Board', exact: true }).click()
  await page.getByRole('button', { name: 'New task', exact: true }).click()
  const sheet = page.getByRole('dialog')
  await sheet.getByRole('button', { name: /Source documents/ }).click()
  await page.getByRole('option', { name: 'Plan the release' }).click()
  await sheet.getByRole('button', { name: 'Split checklist into epic' }).click()
  await expect(sheet.getByLabel('Add subtasks')).toHaveValue('Prepare changelog\nCheck rollback')
  await sheet.getByLabel('Area').fill('Delivery')
  await sheet.getByLabel('Tags, separated').fill('deploy, release')
  await sheet.getByRole('combobox', { name: 'Pin to release' }).click()
  await page.getByRole('option', { name: /preview-/ }).click()
  await sheet.getByRole('button', { name: 'Create task' }).click()
  const cards = page.locator('[data-task]')
  await expect(cards).toHaveCount(3)
  const blocker = cards.filter({ has: page.getByText('Prepare changelog', { exact: true }) })
  const child = cards.filter({ hasText: 'Check rollback' })
  const id = await blocker.getAttribute('data-task')
  await child.click()
  await expect(sheet.getByRole('heading', { name: 'Check rollback' })).toBeVisible()
  await sheet.getByRole('button', { name: 'Edit task' }).click()
  await sheet.getByRole('button', { name: /Blocked by/ }).click()
  await page.getByRole('option', { name: '#' + id + ' · Prepare changelog' }).click()
  await sheet.getByRole('button', { name: /Related tasks/ }).click()
  await page.getByRole('option', { name: '#' + id + ' · Prepare changelog' }).click()
  await sheet.getByRole('combobox', { name: 'Status' }).click()
  await page.getByRole('option', { name: 'Ready' }).click()
  await sheet.getByRole('button', { name: 'Save', exact: true }).click()
  await child.locator('[data-blocked]').hover()
  await expect(page.getByRole('tooltip')).toContainText('Prepare changelog')
  await page.getByRole('button', { name: 'Blocked', exact: true }).click()
  await expect(cards).toHaveCount(1)
  await page.getByRole('button', { name: 'Clear filters' }).click()
  await dragRight(page, blocker, 'done')
  await expect(child.locator('[data-blocked]')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('[data-status="done"]')).toContainText('Prepare changelog')
  await page.setViewportSize({ width: 390, height: 844 })
  await blocker.click()
  const related = sheet.locator('details').filter({ hasText: 'Related work' })
  await related.locator('summary').click()
  await expect(related.getByText('Blocks', { exact: true })).toBeVisible()
  await expect(related.getByRole('link', { name: /Check rollback/ })).toHaveCount(1)
  await sheet.getByRole('button', { name: 'Edit task' }).click()
  await expect(sheet.getByLabel('Area')).toHaveValue('Delivery')
  await expect(sheet.getByLabel('Pin to release')).toContainText('preview-')
  await expect(sheet.getByRole('button', { name: /^#.*Check rollback/ })).toHaveCount(2)
  await expect(sheet.getByRole('link', { name: 'Plan the release' })).toHaveAttribute('href', /\/documents\/plan-the-release/)
  await sheet.getByRole('button', { name: 'Cancel' }).click()
  await expect(sheet).toHaveCount(0)
  expect(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
})

test('a document skill produces an editable draft and never saves on its own', async ({ page, request, context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
  const { project } = await (await request.post(api + '/projects', { data: { workspaceId, name: 'Proposals ' + Date.now() } })).json()
  const { projectId } = project
  const { documentId } = await (await request.post(api + '/documents', {
    data: { workspaceId, projectId, title: 'Filtering rules' },
  })).json()
  await page.goto('/documents/' + documentId)
  await page.getByRole('button', { name: 'More actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Create task from page' }).click()
  await expect(page).toHaveURL(new RegExp('/board[?]from=' + documentId))
  await page.route('**/v1/assistant/threads', route => route.fulfill({ json: { thread: { id: 'draft' } } }))
  await page.route('**/v1/assistant/threads/draft/messages', route => {
    expect(route.request().postDataJSON()).toMatchObject({ documentId, mode: 'ask', taskRole: 'documentation', skillIds: [expect.any(String)] })
    return route.fulfill({ json: { enabled: true, assistantMessage: { content: '# Filter by date\n\nVerify the range.' } } })
  })
  const sheet = page.getByRole('dialog')
  await sheet.getByRole('button', { name: 'Draft with assistant' }).click()
  await sheet.getByRole('button', { name: 'Use this draft' }).click()
  await expect(sheet.getByLabel('Title', { exact: true })).toHaveValue('Filter by date')
  await expect(sheet.getByLabel('Description and acceptance checks')).toHaveValue('Verify the range.')
  const read = async () => (await (await request.get(api + '/projects/' + projectId + '/board')).json()).tasks
  expect(await read()).toHaveLength(0)
  await sheet.getByLabel('Title', { exact: true }).fill('Filter events by date')
  await sheet.getByRole('button', { name: 'Create task' }).click()
  await expect(page.locator('[data-task]')).toContainText('Filter events by date')
  expect(await read()).toMatchObject([{ title: 'Filter events by date', documentIds: [documentId] }])
})

test('protects a draft on task navigation and transient errors, preserving tags from other clients', async ({ page, request, context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
  const { project } = await (await request.post(api + '/projects', { data: { workspaceId, name: 'Drafts ' + Date.now() } })).json()
  const path = '/projects/' + project.projectId + '/board'
  const { id } = await (await request.post(api + path, { data: {
    title: 'Launch', description: '', status: 'ready', kind: 'epic', documentIds: [], blockedBy: [], related: [],
    tags: ['design, UX'], area: 'Web', children: ['Review navigation'],
  } })).json()
  await page.goto('/projects/' + project.projectId)
  await page.locator('main').getByRole('link', { name: 'Board', exact: true }).click()
  await page.locator('[data-task="' + id + '"]').click()
  const sheet = page.getByRole('dialog')
  await sheet.getByRole('button', { name: 'Edit task' }).click()
  const title = sheet.getByLabel('Title', { exact: true })
  await title.fill('Launch after review')
  await sheet.getByRole('button', { name: /^#.*Review navigation/ }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click()
  await expect(title).toHaveValue('Launch after review')

  const fail = { status: 503, json: { statusCode: 503, message: 'Offline' } }
  await page.route('**/v1' + path + '/' + id, route => route.fulfill(fail), { times: 1 })
  await page.route('**/v1' + path, route => route.fulfill(fail))
  const save = sheet.getByRole('button', { name: 'Save', exact: true })
  await save.click()
  await expect(sheet.getByText(/Could not refresh the board/)).toBeVisible({ timeout: 15000 })
  await expect(title).toHaveValue('Launch after review')
  await page.unroute('**/v1' + path)
  await sheet.getByRole('button', { name: 'Retry' }).click()
  await expect(sheet.getByText(/Could not refresh the board/)).toHaveCount(0)
  await save.click()
  await expect(sheet).toHaveCount(0)
  const { tasks } = await (await request.get(api + path)).json()
  expect(tasks[0]).toMatchObject({ title: 'Launch after review', tags: ['design, UX'] })
})

test('workspace board remembers projects, opens details and protects edits on outside clicks', async ({ page, request, context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
  const stamp = Date.now()
  async function seed(name: string) {
    const { project } = await (await request.post(api + '/projects', { data: { workspaceId, name: name + stamp } })).json()
    const { id } = await (await request.post(api + '/projects/' + project.projectId + '/board', { data: {
      title: name + ' design review', description: 'Review the project milestones', status: 'ready', kind: 'task',
      documentIds: [], blockedBy: [], related: [], tags: ['design'], area: 'Web',
    } })).json()
    return { ...project, card: page.locator('[data-task="' + id + '"]') }
  }
  const a = await seed('Atlas')
  const b = await seed('Mercury')
  await page.goto('/')
  await page.getByRole('link', { name: 'Board', exact: true }).first().click()
  await expect(a.card).toContainText(a.name)
  await expect(b.card).toContainText(b.name)
  async function expectUniformCards() {
    const sizes = await page.locator('[data-task]').evaluateAll(cards => cards.map(card => {
      const { width, height } = card.getBoundingClientRect()
      return [width, height]
    }))
    expect(sizes.length).toBeGreaterThan(1)
    expect(sizes.every(([w, h]) => w === 272 && h === 160)).toBe(true)
  }
  await expectUniformCards()
  const filter = page.getByRole('combobox', { name: 'Project', exact: true })
  await filter.click()
  await page.getByRole('option', { name: a.name }).click()
  await expect(b.card).toHaveCount(0)
  await page.reload()
  await expect(filter).toContainText(a.name)
  await expect(b.card).toHaveCount(0)
  await a.card.click()
  const sheet = page.getByRole('dialog')
  await expect(sheet).toContainText('Review the project milestones')
  await page.mouse.click(30, 300)
  await expect(sheet).toHaveCount(0)
  await a.card.click()
  await sheet.getByRole('button', { name: 'Edit task' }).click()
  const input = sheet.getByLabel('Tags, separated')
  await input.fill('release')
  await input.press('Enter')
  await page.mouse.click(30, 300)
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click()
  await expect(sheet.getByText('release', { exact: true })).toBeVisible()
  await sheet.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(a.card).toContainText('release')
  await filter.click()
  await page.getByRole('option', { name: 'All projects' }).click()
  await expect(b.card).toBeVisible()
  await dragRight(page, b.card, 'review')
  await expect(page.locator('[data-status="review"]').locator(b.card)).toBeVisible()
  await page.getByRole('button', { name: 'New task', exact: true }).click()
  await sheet.getByRole('button', { name: b.name }).click()
  const longTitle = 'New task ' + stamp + ' ' + 'Release planning '.repeat(12).trim()
  await sheet.getByLabel('Title', { exact: true }).fill(longTitle)
  await sheet.getByRole('button', { name: '+ design', exact: true }).click()
  await sheet.getByLabel('Tags, separated').fill('release, milestone, validation, localization')
  await sheet.getByRole('button', { name: 'Create task' }).click()
  const created = page.locator('[data-task]').filter({ hasText: 'New task ' + stamp })
  await expect(created).toContainText(b.name)
  await expect(created).toContainText('design')
  await expect(created).toContainText('+2')
  await created.click()
  await expect(sheet.getByRole('heading', { name: longTitle })).toBeVisible()
  await expect(sheet.getByText('localization', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)
  await expectUniformCards()
  await page.setViewportSize({ width: 390, height: 844 })
  await expectUniformCards()
  await page.getByRole('button', { name: 'Filters', exact: true }).click()
  await expect(page.getByRole('combobox', { name: 'All tags' })).toBeVisible()
  await page.getByRole('button', { name: 'Toggle navigation' }).click()
  await expect(sheet).toBeVisible()
  await page.mouse.click(384, 310)
  await expect(sheet).toHaveCount(0)
})

test('inspect, correct and erase one private agent checkpoint from task details', async ({ page, request, context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
  const { project } = await (await request.post(api + '/projects', { data: { workspaceId, name: 'Checkpoint ' + Date.now() } })).json()
  const board = api + '/projects/' + project.projectId + '/board'
  const { id } = await (await request.post(board, { data: {
    title: 'Checkout retry', description: '', status: 'ready', kind: 'task', area: '',
    documentIds: [], tags: [], blockedBy: [], related: [],
  } })).json()
  const write = await request.put(board + '/' + id + '/checkpoint', { data: {
    audience: 'private', expectedVersion: 0, taskVersion: 1, progress: 'Two tabs reproduced it', nextAction: 'Check order IDs',
  } })
  expect(write.ok()).toBeTruthy()
  expect(await (await request.get(board)).text()).not.toContain('Check order IDs')
  await page.goto('/projects/' + project.projectId)
  await page.locator('main').getByRole('link', { name: 'Board', exact: true }).click()
  await page.locator('[data-task="' + id + '"]').click()
  const sheet = page.getByRole('dialog')
  await sheet.getByText('Agent checkpoint', { exact: true }).click()
  await expect(sheet.getByText('Check order IDs')).toBeVisible()
  await sheet.getByRole('button', { name: 'Project', exact: true }).click()
  await expect(sheet.getByText('No checkpoint saved for this task.')).toBeVisible()
  await sheet.getByRole('button', { name: 'Private', exact: true }).click()
  await sheet.getByRole('button', { name: 'Edit checkpoint' }).click()
  await sheet.getByLabel('Next action').fill('Verify the count')
  await sheet.getByRole('button', { name: 'Save checkpoint' }).click()
  await expect(sheet.getByText('Verify the count')).toBeVisible()
  await sheet.getByRole('button', { name: 'Delete checkpoint' }).click()
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(sheet.getByText('No checkpoint saved for this task.')).toBeVisible()
})
