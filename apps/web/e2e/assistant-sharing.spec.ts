import { expect, test } from '@playwright/test'
import { API, createChat, hydrated, WORKSPACE } from './fixtures/editor-ai-panel'

for (const width of [1280, 390]) {
  test('manage chat access and open each shared mode at ' + width + 'px', async ({ page, request }) => {
    await page.setViewportSize({ width, height: 800 })
    const url = test.info().project.use.baseURL!
    await page.context().addCookies([{ name: 'kn_lang', value: 'en', url }, { name: 'kn_ws', value: WORKSPACE, url }])
    await page.addInitScript(id => localStorage.setItem('kn_ws', id), WORKSPACE)
    const title = 'Sharing ' + crypto.randomUUID()
    const id = await createChat(request, title)
    const first = await createChat(request, 'First ' + title)
    const path = '/v1/assistant/threads/' + id
    const userId = crypto.randomUUID()
    const member = { userId, displayName: 'Alex Taylor', email: 'alex@example.org', role: 'editor' }
    const thread = { id, title, workspaceId: WORKSPACE, createdBy: crypto.randomUUID(), updatedAt: new Date().toISOString() }
    const menu = page.getByRole('button', { name: 'Chat actions', exact: true })
    try {
      await page.route('**/v1/workspaces/' + WORKSPACE + '/members*', route =>
        route.fulfill({ json: { members: [member] } }))
      await page.route('**' + path + '/shares/' + userId, route => {
        const { mode } = route.request().postDataJSON()
        return route.fulfill({ json: { thread: { ...thread, shares: mode ? [{ userId, mode }] : [] } } })
      })
      await page.goto('/assistant?thread=' + id)
      await hydrated(page)
      await expect(menu).toBeVisible()
      await menu.click()
      await page.getByRole('menuitem', { name: 'Share chat' }).click()
      const access = page.getByRole('button', { name: 'Access for Alex Taylor' })
      await expect(access).toHaveText('No access')
      const dialog = page.getByRole('dialog')
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      for (const mode of ['Read-only', 'Cowork', 'Remove access']) {
        await access.click()
        await page.getByRole('menuitem', { name: mode }).click()
        await expect(access).toHaveText(mode === 'Remove access' ? 'No access' : mode)
      }
      for (const sharedMode of ['read-only', 'cowork']) {
        await page.route('**' + path + '?*', route => route.fulfill({ json: {
          thread: { ...thread, sharedMode },
          messages: [{ id: 'm', threadId: id, role: 'user', authorId: userId, content: 'Shared question',
            toolCalls: [], sources: [], uiBlocks: [], prompt: null, citations: [] }],
          nextCursor: null, context: null,
        } }))
        await page.goto('/assistant?thread=' + first)
        await hydrated(page)
        if (width < 1024) await page.getByRole('button', { name: 'Browse chats' }).click()
        await page.getByRole('button', { name: new RegExp('^' + title) }).click()
        await expect(page.getByText('Shared question')).toBeVisible()
        await expect(page.getByText('Alex Taylor')).toBeVisible()
        await expect(menu).toHaveCount(0)
        await expect(page.locator('#chat-input')).toHaveCount(sharedMode === 'cowork' ? 1 : 0)
      }
    } finally {
      for (const chat of [first, id]) await request.delete(API + '/v1/assistant/threads/' + chat)
    }
  })
}
