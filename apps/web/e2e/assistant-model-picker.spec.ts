import { expect, test, type Page } from '@playwright/test'

const id = '97e594b0-6a50-41e0-8654-325deb635469'
const models = [
  { id: 'local', code: 'shared-model', providerName: null },
  ...Array.from({ length: 30 }, (_, i) => ({ id: String(i), code: `alpha-${i}`, providerName: 'Alpha' })),
  { id: 'remote', code: 'shared-model', providerName: 'Beta' },
]

async function open(page: Page, locale = 'en', modelId: string | null = null) {
  await page.context().addCookies([{ name: 'kn_lang', value: locale, url: test.info().project.use.baseURL! }])
  const thread = { id, title: 'Picker', modelId, documentId: null, level: null, updatedAt: new Date().toISOString() }
  const changes: (string | null)[] = []
  await page.route('**/v1/assistant/threads**', (route) => {
    const request = route.request()
    if (request.method() === 'PATCH') {
      thread.modelId = request.postDataJSON().modelId
      changes.push(thread.modelId)
      return route.fulfill({ json: { thread } })
    }
    const detail = new URL(request.url()).pathname.endsWith('/' + id)
    return route.fulfill({ json: detail ? { thread, messages: [] } : { threads: [thread], nextCursor: null } })
  })
  await page.route('**/v1/ai/models/choices**', (route) => route.fulfill({ json: { models, defaultModel: 'base-model' } }))
  await page.goto('/assistant?thread=' + id)
  return changes
}

test('keyboard navigation scrolls across providers, filters duplicates and clears a pin', async ({ page }) => {
  const changes = await open(page)
  const trigger = page.getByRole('button', { name: 'Model for this conversation' })
  await expect(trigger).toHaveText('base-model')
  await expect(trigger).toHaveAttribute('tabindex', '0')
  await trigger.press('ArrowDown')
  const search = page.getByRole('combobox', { name: 'Search models or providers' })
  await expect(search).toBeFocused()
  const list = page.getByRole('listbox', { name: 'Model for this conversation' })
  const active = list.locator('[data-highlighted]')
  await expect(active).toContainText('Workspace default')
  await expect(search).toHaveAttribute('aria-activedescendant', (await active.getAttribute('id'))!)
  await search.press('PageDown')
  await expect(active).toHaveText(/^alpha-/)
  await expect(active).toBeInViewport()
  await search.press('PageUp')
  await expect(active).toContainText('Workspace default')
  await search.press('End')
  await expect(active).toHaveText('shared-model')
  await expect(active).toBeInViewport()
  await expect(search).toBeInViewport()
  expect((await list.boundingBox())!.height).toBeLessThanOrEqual(320)
  await search.press('ArrowUp')
  await expect(active).toHaveText('alpha-29')
  await search.fill('SHARED')
  await expect(list.getByRole('option')).toHaveCount(2)
  await expect(list.getByText('Alpha')).toBeHidden()
  await search.press('ArrowDown')
  await expect(page.getByRole('group', { name: 'Beta' }).locator('[data-highlighted]')).toBeVisible()
  await search.press('Enter')
  await expect(trigger).toBeFocused()
  await expect(trigger).toHaveText('shared-model')
  expect(changes).toEqual(['remote'])

  await trigger.press('Space')
  await expect(search).toHaveValue('')
  await expect(active).toHaveAttribute('aria-selected', 'true')
  await search.fill('beta')
  await expect(list.getByRole('option')).toHaveCount(1)
  await search.press('Escape')
  await expect(trigger).toBeFocused()
  expect(changes).toEqual(['remote'])
  await trigger.press('ArrowUp')
  await search.fill('alpha')
  await search.press('Shift+Tab')
  await expect(list).toBeHidden()
  await expect(trigger).toBeFocused()
  await trigger.press('ArrowDown')
  await expect(list.getByRole('option')).toHaveCount(models.length + 1)
  await search.press('Escape')
  await trigger.press('Enter')
  await search.press('Home')
  await search.press('Enter')
  await expect(trigger).toHaveText('base-model')
  expect(changes).toEqual(['remote', null])
})

test('Russian search, empty state and fallback fit a narrow screen without submitting the draft', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 })
  const changes = await open(page, 'ru', 'retired')
  const trigger = page.getByRole('button', { name: 'Модель для этого разговора' })
  await expect(trigger).toHaveText('base-model')
  const draft = page.locator('#chat-input')
  await draft.fill('Черновик')
  await trigger.click()
  const search = page.getByRole('combobox', { name: 'Поиск по модели или провайдеру' })
  const list = page.getByRole('listbox', { name: 'Модель для этого разговора' })
  await expect(list.getByRole('option', { selected: true })).toContainText('По умолчанию для пространства')
  const box = (await list.boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(360)
  await search.fill('нет совпадений')
  await expect(list).toHaveText('Модели не найдены', { useInnerText: true })
  await search.press('Enter')
  await expect(draft).toHaveValue('Черновик')
  await search.fill('по умолчанию')
  await expect(list.getByRole('group', { name: 'По умолчанию' })).toBeVisible()
  await search.press('Tab')
  await expect(list).toBeHidden()
  expect(changes).toEqual([])
  await trigger.click()
  await list.getByRole('option', { name: /По умолчанию для пространства/ }).click()
  await expect.poll(() => changes).toEqual([null])
})
