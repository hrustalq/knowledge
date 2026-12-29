import { expect, test } from '@playwright/test'

const api = (process.env.E2E_API_URL ?? 'http://localhost:3000') + '/v1'
const workspaceId = process.env.E2E_WORKSPACE_ID ?? '11111111-1111-4111-8111-111111111111'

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
  const blocker = cards.filter({ hasText: 'Prepare changelog' })
  const child = cards.filter({ hasText: 'Check rollback' })
  const id = await blocker.getAttribute('data-task')
  await child.click()
  await sheet.getByRole('button', { name: /Blocked by/ }).click()
  await page.getByRole('option', { name: '#' + id + ' · Prepare changelog' }).click()
  await sheet.getByRole('button', { name: /Related tasks/ }).click()
  await page.getByRole('option', { name: '#' + id + ' · Prepare changelog' }).click()
  await sheet.getByRole('combobox', { name: 'Status' }).click()
  await page.getByRole('option', { name: 'Ready' }).click()
  await sheet.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(child).toContainText('Blocked')
  await page.getByRole('button', { name: 'Blocked', exact: true }).click()
  await expect(cards).toHaveCount(1)
  await page.getByRole('button', { name: 'Clear filters' }).click()
  await blocker.dragTo(page.locator('[data-status="done"]'))
  await expect(child).not.toContainText('Blocked')
  await page.reload()
  await expect(page.locator('[data-status="done"]')).toContainText('Prepare changelog')
  await page.setViewportSize({ width: 390, height: 844 })
  await blocker.click()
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
