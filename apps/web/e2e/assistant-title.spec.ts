import { expect, test, type Page } from '@playwright/test'
import { API, hydrated, WORKSPACE } from './fixtures/editor-ai-panel'

async function rename(page: Page, name: string) {
  await page.getByRole('button', { name: 'Chat actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  const dialog = page.getByRole('dialog', { name: 'Rename chat' })
  const input = dialog.getByRole('textbox', { name: 'Chat name' })
  await expect(input).toBeFocused()
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await input.fill(name)
  await input.press('Enter')
  await expect(dialog).toBeHidden()
}

test('two clients keep a rename through delayed stream delivery, clear, navigation and reload', async ({ context, page, request, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }, { name: 'kn_ws', value: WORKSPACE, url: baseURL! }])
  await context.addInitScript(id => localStorage.setItem('kn_ws', id), WORKSPACE)
  const mobile = await context.newPage()
  await mobile.setViewportSize({ width: 360, height: 740 })
  const created = await request.post(API + '/v1/assistant/threads', { data: { workspaceId: WORKSPACE } })
  expect(created.ok()).toBe(true)
  const { thread } = await created.json()
  const url = '/assistant?thread=' + thread.id
  const path = API + '/v1/assistant/threads/' + thread.id
  const heading = (client: Page) => client.locator('header h1')
  const row = page.locator('li button[aria-current="true"]').filter({ hasText: /Hello|Billing/ })
  const saved = async () => (await (await request.get(path)).json()).thread.title
  let deliver!: () => void
  const renamed = new Promise<void>(resolve => { deliver = resolve })
  try {
    for (const client of [page, mobile]) {
      await client.goto(url)
      await hydrated(client)
    }
    // Hold only the delivery. Both the turn and the renames go to the live API.
    await page.route('**/messages/stream', async route => {
      const response = await route.fetch()
      await renamed
      await route.fulfill({ response })
    }, { times: 1 })
    await page.locator('#chat-input').fill('Hello there!')
    await page.getByRole('button', { name: 'Send message' }).click()
    await expect.poll(saved).toBe('Hello there!')
    await expect(heading(page)).toHaveText('Hello there!')
    await rename(page, 'Billing review')
    await expect.poll(saved).toBe('Billing review')
    deliver()
    await expect(heading(page)).toHaveText('Billing review')
    await expect(row).toContainText('Billing review')
    await expect(heading(mobile)).toHaveText('Billing review')
    await rename(mobile, '')
    await expect.poll(saved).toBe('Hello there!')
    await expect(heading(page)).toHaveText('Hello there!')
    await expect(row).toContainText('Hello there!')
    await page.locator('#chat-input').fill('Review the billing API changes')
    await page.getByRole('button', { name: 'Send message' }).click()
    await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible()
    await page.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
    await page.locator('li button').filter({ hasText: 'Hello there!' }).first().click()
    await expect(page).toHaveURL(url)
    await page.reload()
    await hydrated(page)
    await expect(heading(page)).toHaveText('Hello there!')
    await expect(row).toContainText('Hello there!')
    expect(await saved()).toBe('Hello there!')
  } finally {
    deliver()
    await request.delete(path)
  }
})
