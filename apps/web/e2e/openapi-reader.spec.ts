import { expect, test as base, type Locator, type Page } from '@playwright/test'
import { getOrderKey, patchOrderKey, seedOrders } from './fixtures/openapi-orders'

async function tabTo(page: Page, target: Locator) {
  for (let i = 0; i < 8 && !await target.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press('Tab')
  }
  await expect(target).toBeFocused()
}

async function skipToReader(page: Page, target: Locator) {
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('main')).toBeFocused()
  await tabTo(page, target)
}

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

// Explicit-send cases install their own routes last, so they take precedence.
const test = base.extend({
  page: async ({ page }, use) => {
    const sends: string[] = []
    await page.route(/orders\.example\.test|\/api-specs\/[^/]+\/try(?:\?|$)/, route => {
      sends.push(route.request().url())
      return route.abort()
    })
    await use(page)
    expect(sends).toEqual([])
  },
})

// All cases read the same immutable revisions in isolated browser contexts.
let fixture: Awaited<ReturnType<typeof seedOrders>>
test.beforeAll(async ({ request }) => {
  fixture = await seedOrders(request)
})

for (const locale of ['en', 'ru']) test.describe(locale, () => {
  const ru = locale === 'ru'
  test.beforeEach(async ({ context, baseURL }) => {
    await context.addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
  })

  const operations = ru ? 'Операции' : 'Operations'
  const searchName = ru ? 'Поиск операций' : 'Search operations'
  const mediaName = ru ? 'Тип содержимого ответа' : 'Response media type'

  test('keyboard search, response selection and history keep the operation in focus', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`/documents/${fixture.documentId}`)
    const nav = page.getByRole('navigation', { name: operations, exact: true })
    const search = nav.getByRole('searchbox', { name: searchName })
    const jump = page.getByRole('button', { name: searchName, exact: true })
    const orders = nav.getByRole('button', { name: 'Orders', exact: true })
    const get = nav.getByRole('button', { name: /^GET\s*\/orders\/\{id\}$/i })
    const heading = page.locator('[data-op]').getByRole('heading', { level: 3 })
    await expect(search).toBeVisible({ timeout: 30_000 })
    await skipToReader(page, jump)
    await page.keyboard.press('Enter')
    await expect(search).toBeFocused()
    await page.keyboard.type('Orders')
    await expect(search).toHaveValue('Orders')
    await expect(search).toBeFocused()
    await page.keyboard.press('Tab')
    const current = nav.getByRole('button', { name: ru ? /Текущая операция/ : /Current operation/ })
    await expect(current).toBeFocused()
    await expect(current).toHaveAttribute('aria-current', 'location')
    await page.keyboard.press('Tab')
    await expect(orders).toBeFocused()
    await page.keyboard.press('Space')
    await expect(orders).toHaveAttribute('aria-expanded', 'false')
    await expect(get).toHaveCount(0)
    await page.keyboard.press('Enter')
    await expect(orders).toHaveAttribute('aria-expanded', 'true')
    await page.keyboard.press('Tab')
    await expect(get).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(get).toHaveAttribute('aria-current', 'location')
    await expect(heading).toBeFocused()
    await expect(heading).toBeInViewport({ ratio: 1 })
    await expect(heading).toContainText('/orders/{id}')

    const statuses = page.getByRole('radiogroup', { name: ru ? 'Код ответа' : 'Response status' })
    const ok = statuses.getByRole('radio', { name: '200', checked: true })
    await tabTo(page, ok)
    await expect(statuses.getByText('200', { exact: true })).toBeInViewport({ ratio: 1 })
    const media = page.getByRole('combobox', { name: mediaName })
    await page.keyboard.press('Tab')
    await expect(media).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('option', { name: 'application/json', selected: true })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('option', { name: 'text/plain' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(media).toHaveAttribute('aria-expanded', 'false')
    await expect(media).toBeFocused()
    await expect(media).toHaveText('text/plain')
    await page.keyboard.press('Shift+Tab')
    await expect(ok).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(statuses.getByRole('radio', { name: '204', checked: true })).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(statuses.getByRole('radio', { name: '404', checked: true })).toBeFocused()
    await expect(page.getByText(ru ? 'Пример не указан' : 'No example provided')).toBeVisible()
    await expect(media).toHaveCount(0)

    // Browser chrome owns Back and Forward. All reader interactions use the keyboard.
    await page.goBack()
    await expect(heading).toContainText('/catalog/items/0')
    await expect(heading).toBeFocused()
    await expect(current).toHaveAttribute('aria-current', 'location')
    await page.goForward()
    await expect(get).toHaveAttribute('aria-current', 'location')
    await expect(heading).toBeFocused()
    await expect(heading).toBeInViewport({ ratio: 1 })
    await page.keyboard.press('Shift+Tab')
    await expect(jump).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(search).toBeFocused()
    await expect(search).toHaveValue('Orders')
  })

  test('keyboard drawer traps focus, restores the trigger on cancellation and focuses the chosen request', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/documents/${fixture.documentId}`)
    const trigger = page.getByRole('button', { name: operations, exact: true })
    const drawer = page.getByRole('dialog', { name: operations })
    const search = drawer.getByRole('searchbox', { name: searchName })
    const close = drawer.getByRole('button', { name: ru ? 'Закрыть' : 'Close' })
    await expect(trigger).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('searchbox', { name: searchName })).toHaveCount(0)
    await skipToReader(page, trigger)
    await page.keyboard.press('Enter')
    await expect(drawer).toBeVisible()
    await expect(search).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(close).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(search).toBeFocused()
    await page.keyboard.type('Orders')
    await expect(search).toHaveValue('Orders')
    await page.keyboard.press('Escape')
    await expect(drawer).toBeHidden()
    await expect(trigger).toBeFocused()
    await expect(trigger).toHaveAttribute('aria-expanded', 'false')
    await page.keyboard.press('Space')
    await expect(search).toBeFocused()
    await expect(search).toHaveValue('Orders')
    await tabTo(page, drawer.getByRole('button', { name: /^GET\s*\/orders\/\{id\}$/i }))
    await page.keyboard.press('Enter')
    await expect(drawer).toBeHidden()
    const heading = page.locator('[data-op]').getByRole('heading', { level: 3 })
    await expect(heading).toBeFocused()
    await expect(heading).toBeInViewport({ ratio: 1 })
    await expect(trigger).toHaveAccessibleDescription('GET /orders/{id}')
    await page.keyboard.press('Shift+Tab')
    await expect(trigger).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(search).toBeFocused()
    await expect(drawer.locator('[aria-current="location"]')).toContainText('GET')
    await page.keyboard.press('Shift+Tab')
    await expect(close).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(trigger).toBeFocused()
    await expect(page).toHaveURL(url => url.searchParams.get('op') === getOrderKey)

    await tabTo(page, page.getByRole('radio', { name: '200', checked: true }))
    await expect(page.getByRole('radiogroup').getByText('200', { exact: true })).toBeInViewport({ ratio: 1 })
  })

  test('show the selected request, declared examples and effective authentication', async ({ page }) => {
    await page.goto(`/documents/${fixture.documentId}?op=${encodeURIComponent(getOrderKey)}`)
    const detail = page.locator('[data-op]')
    const rail = page.getByRole('navigation', { name: ru ? 'Операции' : 'Operations', exact: true })
    const path = detail.getByRole('table', { name: ru ? 'Параметры пути' : 'Path parameters' })
    const query = detail.getByRole('table', { name: ru ? 'Параметры запроса' : 'Query parameters' })
    const headers = detail.getByRole('table', { name: ru ? 'Заголовки запроса' : 'Request headers' })
    const body = detail.locator('section').filter({ has: page.getByRole('heading', { name: ru ? /Тело запроса/ : /Request body/ }) })
    const required = ru ? '* обязательный' : '* required'
    await expect(path).toContainText('Order identifier.', { timeout: 30_000 })
    for (const text of ['id', required, 'string', 'ord-42']) await expect(path).toContainText(text)
    for (const text of ['expand', 'Include related records.', 'lines', ru ? 'Необязательно' : 'Optional']) await expect(query).toContainText(text)
    await expect(headers).toContainText('X-Trace')
    await expect(headers).toContainText('<b>trace</b>')
    await expect(headers.locator('b')).toHaveCount(0)
    await expect(body).toHaveCount(0)
    await expect(detail.getByText('bearer', { exact: true })).toBeVisible()

    await rail.getByRole('button', { name: /^PATCH\s*\/orders/i }).click()
    await expect(detail).toHaveAttribute('data-op', patchOrderKey)
    await expect(path).toContainText('ord-42')
    await expect(query).toHaveCount(0)
    await expect(headers).toHaveCount(0)
    await expect(body).toContainText(required)
    await expect(body).toContainText('Changes to apply.')
    await expect(body.locator('pre')).toContainText('<img')
    await expect(body.locator('img')).toHaveCount(0)
    const example = ru ? 'Пример' : 'Example'
    await body.getByRole('combobox', { name: example }).click()
    await page.getByRole('option', { name: 'Minimal' }).click()
    await expect(body.locator('pre')).toContainText('ord-17')
    await body.getByRole('tab', { name: ru ? 'Схема' : 'Schema' }).click()
    await body.getByRole('button', { name: 'lines' }).click()
    await expect(body.getByText('quantity', { exact: true })).toBeVisible()
    await body.getByRole('button', { name: 'previous' }).click()
    await expect(body.getByRole('button', { name: 'previous' })).toHaveCount(2)
    await body.getByRole('combobox', { name: ru ? 'Тип содержимого тела' : 'Body content type' }).click()
    await page.getByRole('option', { name: 'text/plain' }).click()
    await expect(body.getByText('string', { exact: true })).toBeVisible()
    await expect(body.getByText('quantity', { exact: true })).toHaveCount(0)
    await body.getByRole('tab', { name: example }).click()
    await expect(body.locator('pre')).toHaveText('Packed')

    await rail.getByRole('searchbox').fill('/health')
    await rail.getByRole('button', { name: /GET\s*\/health/i }).click()
    await expect(detail.getByText(ru ? 'Не требуется' : 'Not required', { exact: true })).toBeVisible()
    await expect(detail).not.toContainText('bearer')
    await expect(path).toHaveCount(0)
    await expect(body).toHaveCount(0)
  })

  test('compare the selected response schema and declared example without sending a request', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`/documents/${fixture.documentId}?op=${encodeURIComponent(getOrderKey)}`)
    const responses = page.getByRole('region', { name: ru ? 'Ответы' : 'Responses', exact: true })
    const code = responses.locator('pre')
    const media = responses.getByRole('combobox', { name: mediaName })
    const missing = ru ? 'Пример не указан' : 'No example provided'
    const status = (name: string) => responses.getByRole('radio', { name, exact: true })
    await expect(status('200')).toBeChecked({ timeout: 30_000 })
    await expect(responses).toContainText('Order details')
    const headings = responses.getByRole('heading', { level: 5 })
    const sameRow = () => headings.evaluateAll(([schema, example]) => schema.getBoundingClientRect().top === example.getBoundingClientRect().top)
    await expect(headings).toHaveCount(2)
    expect(await sameRow()).toBe(true)
    await expect(media).toHaveText('application/json')
    await expect(code).toContainText('ord-42')
    await responses.getByRole('button', { name: 'lines' }).click()
    await expect(responses.getByText('quantity', { exact: true })).toBeVisible()
    await expect(code).toBeVisible()
    await responses.getByRole('button', { name: 'previous' }).click()
    await expect(responses.getByRole('button', { name: 'previous' })).toHaveCount(2)

    await media.click()
    await page.getByRole('option', { name: 'text/plain' }).click()
    await expect(code).toHaveText('Order summary')
    await expect(responses.getByText('string', { exact: true })).toBeVisible()
    await expect(responses.getByRole('button', { name: 'previous' })).toHaveCount(0)

    await responses.getByText('404', { exact: true }).click()
    await expect(status('404')).toBeChecked()
    await expect(responses).toContainText('Not found')
    await expect(responses).toContainText('application/json')
    await expect(responses).toContainText('message')
    await expect(responses).toContainText(missing)
    await expect(code).toHaveCount(0)
    await expect(media).toHaveCount(0)
    await status('404').press('ArrowLeft')
    await expect(status('204')).toBeChecked()
    await expect(responses).toContainText('No changes')
    await expect(responses).toContainText(ru ? 'Ответ без тела' : 'No response body')
    await expect(responses).not.toContainText(missing)
    await expect(headings).toHaveCount(0)
    await expect(code).toHaveCount(0)

    await responses.getByText('default', { exact: true }).click()
    await expect(responses).toContainText('Other result')
    await expect(code).toHaveText('false')
    for (const [name, value] of [['Zero', '0'], ['Empty', '""'], ['Missing', 'null']]) {
      await responses.getByRole('combobox', { name: ru ? 'Пример' : 'Example' }).click()
      await page.getByRole('option', { name }).click()
      await expect(code).toHaveText(value)
    }
    await responses.getByText('200', { exact: true }).click()
    await expect(media).toHaveText('application/json')
    await expect(code).toContainText('ord-42')
    await expect(responses.getByRole('button', { name: 'lines' })).toHaveAttribute('aria-expanded', 'false')
    await responses.getByText('404', { exact: true }).click()

    const rail = page.getByRole('navigation', { name: ru ? 'Операции' : 'Operations', exact: true })
    await rail.getByRole('button', { name: /^PATCH\s*\/orders/i }).click()
    await expect(status('200')).toBeChecked()
    await expect(media).toHaveText('application/json')
    await expect(code).toContainText('ord-42')
    await responses.getByText('404', { exact: true }).click()
    await expect(code).toContainText('Unknown order')
    await expect(responses).not.toContainText(missing)
    await page.setViewportSize({ width: 390, height: 844 })
    await expect.poll(sameRow).toBe(false)
    await expect(code).toBeVisible()
  })

  test.describe('responsive reader', () => {
    test.use({ hasTouch: true })

    test('inspect Orders by touch and restore the selection through history, reload and revision changes', async ({ page }) => {
      const { documentId, removedRevisionId } = fixture
      await page.setViewportSize({ width: 390, height: 844 })
      await page.goto(`/documents/${documentId}?tab=revisions`)
      const detail = page.locator('[data-op]')
      const drawer = page.getByRole('dialog', { name: operations })
      await expect(detail).toHaveAttribute('data-op', 'op:orders:get-/catalog/items/0', { timeout: 30_000 })
      await page.getByRole('button', { name: operations, exact: true }).tap()
      await drawer.getByRole('searchbox', { name: searchName }).fill('Orders')
      await drawer.getByRole('button', { name: /^GET\s*\/orders/i }).tap()
      await expect(drawer).toBeHidden()
      await expect(detail).toHaveAttribute('data-op', getOrderKey)
      await expect(detail.getByRole('table', { name: ru ? 'Параметры пути' : 'Path parameters' })).toContainText('ord-42')
      const responses = detail.getByRole('region', { name: ru ? 'Ответы' : 'Responses' })
      await expect(responses.getByRole('radio', { name: '200' })).toBeChecked()
      await responses.getByRole('button', { name: 'lines' }).tap()
      await expect(responses.getByText('quantity', { exact: true })).toBeVisible()
      await expect(responses.locator('pre')).toContainText('ord-42')
      await responses.getByText('404', { exact: true }).tap()
      await expect(responses).toContainText(ru ? 'Пример не указан' : 'No example provided')
      await expect(responses.locator('pre')).toHaveCount(0)

      await page.goBack()
      await expect(detail).toHaveAttribute('data-op', 'op:orders:get-/catalog/items/0')
      await page.goForward()
      await expect(detail).toHaveAttribute('data-op', getOrderKey)
      await page.reload()
      await expect(detail).toHaveAttribute('data-op', getOrderKey, { timeout: 20_000 })
      await page.locator(`a[href*="revision=${removedRevisionId}"]:visible`).tap()
      const missing = page.getByRole('status').filter({ hasText: getOrderKey })
      await expect(missing).toContainText(ru ? 'Этой операции нет' : 'This operation is not in')
      await expect(detail).toHaveCount(0)
      await missing.getByRole('button').tap()
      await expect(detail).toHaveAttribute('data-op', 'op:orders:get-/catalog/items/0')
    })

    test('keep one list and its filters across touch selection, dismissal and resizing', async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(`/documents/${fixture.documentId}?op=${encodeURIComponent(getOrderKey)}`)
      const nav = page.getByRole('navigation', { name: operations, exact: true })
      const trigger = page.getByRole('button', { name: operations, exact: true })
      const drawer = page.getByRole('dialog', { name: operations })
      const search = nav.getByRole('searchbox')
      const orders = nav.getByRole('button', { name: 'Orders', exact: true })
      const detail = page.locator('[data-op]')
      const current = nav.locator('[aria-current="location"]')
      await expect(search).toBeVisible({ timeout: 30_000 })
      await expect(trigger).toHaveCount(0)
      await expect(current).toContainText('GET')
      await orders.tap()
      await search.fill('purchase')
      await orders.tap()

      await page.setViewportSize({ width: 1100, height: 800 })
      await expect(nav).toHaveCount(0)
      await trigger.tap()
      await expect(drawer).toBeVisible()
      await expect(page.locator('input[type="search"]')).toHaveCount(1)
      await expect(search).toHaveValue('purchase')
      await expect(orders).toHaveAttribute('aria-expanded', 'false')
      await expect(current).toContainText('GET')
      await drawer.getByRole('button', { name: ru ? 'Закрыть' : 'Close' }).tap()
      await expect(drawer).toBeHidden()
      await expect(detail).toHaveAttribute('data-op', getOrderKey)
      await expect(page).toHaveURL(url => url.searchParams.get('op') === getOrderKey)

      await page.setViewportSize({ width: 390, height: 844 })
      await trigger.tap()
      await expect(search).toHaveValue('purchase')
      await orders.tap()
      await nav.getByRole('button', { name: /^PATCH\s*\/orders/i }).tap()
      await expect(drawer).toBeHidden()
      await expect(detail).toHaveAttribute('data-op', patchOrderKey)
      const heading = detail.getByRole('heading', { level: 3 })
      await expect(heading).toBeInViewport({ ratio: 1 })
      await expect(heading).toBeFocused()
      await trigger.tap()
      await expect(current).toContainText('PATCH')
      await search.clear()
      await expect(orders).toHaveAttribute('aria-expanded', 'false')
      await orders.tap()
      await page.touchscreen.tap(6, 300)
      await expect(drawer).toBeHidden()
      await trigger.tap()
      await expect(current).toBeInViewport({ ratio: 1 })
      await search.fill('orders')
      await page.setViewportSize({ width: 1440, height: 900 })
      await expect(drawer).toHaveCount(0)
      await expect(trigger).toHaveCount(0)
      await expect(search).toHaveValue('orders')
      await expect(current).toContainText('PATCH')
      await expect(detail).toHaveAttribute('data-op', patchOrderKey)
      await page.getByRole('button', { name: ru ? 'Сведения о странице' : 'Page details', exact: true }).tap()
      await expect(nav).toHaveCount(0)
      await trigger.tap()
      await expect(search).toHaveValue('orders')
    })

    test('contain long labels, paths, nested schemas and code in the document column', async ({ page }) => {
      const label = (ru ? 'ИдентификаторЗаказа' : 'PurchaseIdentifier').repeat(6)
      const path = `/orders/${label}`
      await page.route(`**/api-specs/${fixture.documentId}/operations?*`, async route => {
        const response = await route.fetch()
        const json = await response.json()
        const op = json.operations.find((row: { entityKey: string }) => row.entityKey === getOrderKey)
        op.path = path
        op.tags = [label]
        await route.fulfill({ response, json })
      })
      await page.route(`**/api-specs/${fixture.documentId}?*`, async route => {
        const response = await route.fetch()
        const json = await response.json()
        const get = json.document.paths['/orders/{id}'].get
        get.operationId = label
        get.responses[200].content['application/json'].example.id = label
        json.document.components.schemas.Line.properties[label] = { type: 'string' }
        await route.fulfill({ response, json })
      })
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(`/documents/${fixture.documentId}?op=${encodeURIComponent(getOrderKey)}`)
      const detail = page.locator('[data-op]')
      const responses = detail.getByRole('region', { name: ru ? 'Ответы' : 'Responses', exact: true })
      await expect(detail.getByRole('heading', { level: 3 })).toContainText(path, { timeout: 30_000 })
      await responses.getByRole('button', { name: 'previous' }).tap()
      await responses.getByRole('button', { name: 'lines' }).first().tap()
      await expect(responses.getByText(label, { exact: true })).toBeVisible()
      const code = responses.locator('pre')
      await expect(code).toContainText(label)
      for (const width of [1440, 1280, 390]) {
        await page.setViewportSize({ width, height: 844 })
        await expect.poll(() => responses.getByRole('heading', { level: 5 }).evaluateAll(([schema, example]) =>
          schema.getBoundingClientRect().top === example.getBoundingClientRect().top,
        )).toBe(width === 1440)
        expect(await page.locator('html, main, [data-op], .kn-op-body, .kn-op-head, .kn-schema').evaluateAll(nodes =>
          nodes.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className || el.tagName),
        )).toEqual([])
        expect(await code.evaluate(el => el.scrollWidth > el.clientWidth && getComputedStyle(el).overflowX === 'auto')).toBe(true)
      }
      await page.getByRole('button', { name: operations, exact: true }).tap()
      const drawer = page.getByRole('dialog', { name: operations })
      await expect(drawer.getByRole('button', { name: label, exact: true })).toBeVisible()
      await expect(drawer.locator('[aria-current]')).toBeInViewport()
      expect(await drawer.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    })
  })

  test('keep credentials out of all four samples and copied text even when authentication is optional', async ({ page }) => {
    await page.route('**/workspaces/*/api-settings', route => route.fulfill({
      json: { tryProxy: { effective: 'off' }, testRunner: { effective: 'off' } },
    }))
    await page.addInitScript(() => {
      let copied = ''
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async (value: string) => { copied = value },
        readText: async () => copied,
      } })
    })
    await page.route(`**/api-specs/${fixture.documentId}?*`, async route => {
      const response = await route.fetch()
      const json = await response.json()
      json.document.components.securitySchemes.key = { type: 'apiKey', in: 'query', name: 'authKey' }
      const get = json.document.paths['/orders/{id}'].get
      get.security = [{ bearer: [], key: [] }, {}]
      get.parameters.push(
        { name: 'authKey', in: 'query', required: true, example: 'demo-key', schema: { type: 'string' } },
        { name: 'Authorization', in: 'header', required: true, example: 'demo-header', schema: { type: 'string' } },
      )
      await route.fulfill({ response, json })
    })
    await page.goto(`/documents/${fixture.documentId}?op=${encodeURIComponent(getOrderKey)}`)
    const detail = page.locator('[data-op]')
    await expect(detail).toContainText(ru ? 'Необязательно (bearer и key)' : 'Optional (bearer and key)', { timeout: 30_000 })
    await detail.getByRole('button', { name: ru ? 'Попробовать' : 'Try it' }).click()
    await expect(detail.locator('.kn-try').getByRole('radio', { name: ru ? 'Прокси' : 'Proxy' })).toBeDisabled()
    const sample = detail.locator('.kn-code:has(.kn-code-copy)')
    await expect(sample).not.toContainText(/demo-key|demo-header/)
    await expect(detail.getByLabel(/authKey/)).toHaveValue('')
    await detail.getByLabel(/authKey/).fill('query-marker')
    await detail.getByRole('tab', { name: ru ? 'Заголовки' : 'Headers' }).click()
    await expect(detail.getByLabel(/Authorization/)).toHaveValue('')
    await detail.getByLabel(/Authorization/).fill('header-marker')
    await detail.getByRole('tab', { name: ru ? 'Авторизация' : 'Auth' }).click()
    const credentials = detail.locator('input[type="password"]')
    await expect(credentials).toHaveCount(2)
    for (const field of await credentials.all()) {
      await expect(field).toHaveValue('')
      await field.fill('auth-marker')
    }
    for (const name of ['cURL', 'JavaScript', 'Python', 'Go']) {
      await detail.getByRole('tab', { name, exact: true }).click()
      await expect(sample.locator('pre')).toHaveAttribute('aria-label', name)
      const source = await sample.locator('pre').innerText()
      expect(source).toContain('/orders/ord-42')
      expect(source).toContain('TOKEN')
      expect(source).not.toMatch(/marker|demo-key|demo-header/)
      await sample.getByRole('button').click()
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(source)
    }
    await detail.getByRole('button', { name: ru ? 'Забыть учётные данные' : 'Forget credentials' }).click()
    for (const field of await credentials.all()) await expect(field).toHaveValue('')
    await detail.locator('.kn-try [data-tab=headers]').click()
    await expect(detail.getByLabel(/Authorization/)).toHaveValue('')
    await detail.locator('.kn-try [data-tab=params]').click()
    await expect(detail.getByLabel(/authKey/)).toHaveValue('')
  })

  test('isolate explicit browser and proxy sends across history and revisions', async ({ page }) => {
    const { documentId, revisionId, removedRevisionId } = fixture
    const browser = gate()
    const proxy = gate()
    const browserFinished = gate()
    const proxyFinished = gate()
    const direct: Array<Record<string, string>> = []
    const proxied: unknown[] = []
    await page.route('**/workspaces/*/api-settings', route => route.fulfill({
      json: { tryProxy: { effective: 'allowlist' }, testRunner: { effective: 'off' } },
    }))
    await page.route('https://orders.example.test/**', async route => {
      direct.push(route.request().headers())
      if (direct.length === 1) await browser.promise
      if (direct.length === 2) return route.abort()
      await route.fulfill({ json: { result: 'browser-result' } })
      browserFinished.release()
    })
    await page.route(`**/api-specs/${documentId}/try`, async route => {
      proxied.push(route.request().postDataJSON())
      const body = proxied.length === 1 ? 'late-proxy' : 'fresh-proxy'
      if (proxied.length === 1) await proxy.promise
      await route.fulfill({ json: {
        status: 200, statusText: 'OK', headers: [], body, encoding: 'utf8',
        bytes: body.length, truncated: false, durationMs: 1, droppedHeaders: [],
      } })
      proxyFinished.release()
    })
    await page.goto(`/documents/${documentId}?tab=revisions&op=${encodeURIComponent(getOrderKey)}`)
    const detail = page.locator('[data-op]')
    const panel = detail.locator('.kn-try')
    const send = panel.getByRole('button', { name: ru ? 'Отправить запрос' : 'Send request' })
    const viaProxy = panel.getByRole('radio', { name: ru ? 'Прокси' : 'Proxy' })
    const token = panel.getByLabel(ru ? 'Bearer-токен' : 'Bearer token')
    const open = async (key: string) => {
      await expect(detail).toHaveAttribute('data-op', key, { timeout: 30_000 })
      await detail.getByRole('button', { name: ru ? 'Попробовать' : 'Try it' }).click()
      await expect(send).toBeVisible()
      await expect(panel.locator('.kn-try-idle')).toBeVisible()
      await expect(viaProxy).not.toBeChecked()
      await panel.getByRole('tab', { name: ru ? 'Авторизация' : 'Auth' }).click()
      await expect(token).toHaveValue('')
    }
    await open(getOrderKey)
    await token.fill('browser-marker')
    await panel.getByRole('tab', { name: ru ? 'Заголовки' : 'Headers' }).click()
    await panel.getByLabel(/X-Trace/).fill('header-marker')
    expect([direct, proxied]).toEqual([[], []])
    await send.click()
    await expect.poll(() => direct).toEqual([expect.objectContaining({ authorization: 'Bearer browser-marker', 'x-trace': 'header-marker' })])

    const rail = page.getByRole('navigation', { name: ru ? 'Операции' : 'Operations', exact: true })
    await rail.getByRole('button', { name: /^PATCH\s*\/orders/i }).click()
    await open(patchOrderKey)
    browser.release()
    await browserFinished.promise
    await expect(detail).not.toContainText('browser-result')
    await token.fill('proxy-marker')
    await panel.getByRole('tab', { name: ru ? 'Тело' : 'Body' }).click()
    await panel.locator('textarea').fill('body-marker')
    await viaProxy.click()
    await expect(viaProxy).toBeChecked()
    expect(proxied).toHaveLength(0)
    await send.click()
    await expect.poll(() => proxied).toEqual([expect.objectContaining({
      revisionId, entityKey: patchOrderKey, method: 'PATCH', body: 'body-marker',
      headers: expect.arrayContaining([{ name: 'Authorization', value: 'Bearer proxy-marker' }]),
    })])
    expect(JSON.stringify(proxied)).not.toMatch(/browser-marker|header-marker/)

    await page.goBack()
    await open(getOrderKey)
    proxy.release()
    await proxyFinished.promise
    await panel.getByRole('tab', { name: ru ? 'Заголовки' : 'Headers' }).click()
    await expect(panel.getByLabel(/X-Trace/)).toHaveValue('')
    await expect(detail).not.toContainText('late-proxy')
    expect(direct).toHaveLength(1)
    await send.click()
    await expect(panel.getByRole('alert')).toBeVisible()
    expect(direct[1]).not.toHaveProperty('authorization')
    expect(direct[1]).not.toHaveProperty('x-trace')

    await page.goForward()
    await open(patchOrderKey)
    await expect(panel.getByRole('alert')).toHaveCount(0)
    await token.fill('revision-marker')
    await panel.getByRole('tab', { name: ru ? 'Тело' : 'Body' }).click()
    await expect(panel.locator('textarea')).not.toHaveValue('body-marker')
    await panel.locator('textarea').fill('revision-body')
    await viaProxy.click()
    await send.click()
    await expect(panel).toContainText('fresh-proxy')
    expect(JSON.stringify(proxied[1])).not.toContain('proxy-marker')
    await page.locator(`a[href*="revision=${removedRevisionId}"]:visible`).click()
    await open(patchOrderKey)
    await expect(detail).not.toContainText('fresh-proxy')
    await expect(detail).not.toContainText('revision-body')
    await send.click()
    await expect(panel).toContainText('browser-result')
    expect(direct).toHaveLength(3)
    expect(direct[2]).not.toHaveProperty('authorization')
    expect(proxied).toHaveLength(2)
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain('marker')
  })

  test('keep suite credentials separate from Try it', async ({ page }) => {
    const { documentId, revisionId } = fixture
    const server = 'https://orders.example.test'
    const tokens: Array<string | undefined> = []
    await page.route(`${server}/**`, route => {
      tokens.push(route.request().headers().authorization)
      return route.fulfill({ json: {} })
    })
    await page.route(`**/api-specs/${documentId}/test-suite?*`, route => route.fulfill({
      json: { revisionId, generatedAt: '2026-01-01T00:00:00Z', cases: [] },
    }))
    await page.route(`**/api-specs/${documentId}/test-run-plan?*`, route => route.fulfill({ json: {
      documentId, entityKey: getOrderKey, title: 'Orders', setup: [], teardown: [], secrets: ['TOKEN'], inputs: {},
      cases: [{
        id: 'one', name: 'Read order', kind: 'positive', expect: '200', setup: [], teardown: [], captures: [],
        target: { documentId, revisionId, entityKey: getOrderKey, server },
        request: { method: 'GET', url: `${server}/orders/ord-42`, headers: [{ name: 'Authorization', value: 'Bearer {{TOKEN}}' }], body: null },
      }],
    } }))
    await page.goto(`/documents/${documentId}?op=${encodeURIComponent(getOrderKey)}`)
    const detail = page.locator('[data-op]')
    await detail.getByRole('button', { name: ru ? 'Попробовать' : 'Try it' }).click({ timeout: 30_000 })
    await detail.getByRole('tab', { name: ru ? 'Авторизация' : 'Auth' }).click()
    const token = detail.locator('.kn-try input[type=password]')
    await token.fill('try-marker')
    await detail.getByRole('button', { name: ru ? 'Запустить набор' : 'Run suite' }).click()
    const run = detail.locator('.kn-run')
    const secret = run.getByLabel(/TOKEN/)
    await expect(secret).toHaveValue('')
    await secret.fill('suite-marker')
    expect(tokens).toEqual([])
    await run.getByRole('button', { name: ru ? 'Запустить' : 'Start run', exact: true }).click()
    await expect(run.locator('[data-outcome="pass"]')).toBeVisible()
    expect(tokens).toEqual(['Bearer suite-marker'])
    await expect(token).toHaveValue('try-marker')
  })

  test('mount only the requested detail and isolate late links across methods and revisions', async ({ page }) => {
    const { documentId, removedRevisionId } = fixture
    const keys: string[] = []
    const delayed = gate()
    const finished = gate()
    await page.route('**/entities/*/neighbors?*', async route => {
      const url = new URL(route.request().url())
      const key = decodeURIComponent(url.pathname.split('/').at(-2)!)
      keys.push(key)
      const title = ['Late GET', 'PATCH guide', 'Revised guide'][keys.length - 1]
      if (key === getOrderKey) await delayed.promise
      const edge = { entityKey: key, relationType: 'IMPLEMENTS', extractor: 'frontmatter' }
      await route.fulfill({ json: { edges: [
        { ...edge, documentId, documentTitle: 'Spec itself' },
        { ...edge, documentId: 'guide', documentTitle: title },
      ] } })
      if (key === getOrderKey) finished.release()
    })

    // A saved operation URL must still work if the key builder changes.
    await page.goto(`/documents/${documentId}?tab=revisions&op=op%3Aorders%3Aget-%2Forders%2F%7B%7D`)
    const detail = page.locator('[data-op]')
    await expect(detail).toHaveCount(1, { timeout: 30_000 })
    await expect(detail).toHaveAttribute('data-op', getOrderKey)
    await expect(detail.getByRole('heading', { name: /GET.*\/orders.*Look up a purchase/i })).toBeVisible()
    await expect(detail).toContainText('Returns the order and its line items.')
    await expect(detail.getByRole('status')).toContainText(ru ? 'Ищем страницы' : 'Looking for pages')
    const overview = page.locator('header').filter({ hasText: 'Manage purchases and line items.' })
    await expect(overview).toContainText('OpenAPI 3.1.0')
    await expect(overview.getByText('https://orders.example.test', { exact: true })).toBeVisible()
    await expect(overview.getByText(ru ? '303 операции' : '303 operations', { exact: true })).toBeVisible()
    // Only the visible schema can expand all fields. There is no operation-wide toggle.
    const expandAll = ru ? 'Развернуть все' : 'Expand all'
    await expect(page.getByRole('button', { name: expandAll })).toHaveCount(1)
    await expect(detail.getByRole('region', { name: ru ? 'Ответы' : 'Responses' }).getByRole('button', { name: expandAll })).toBeVisible()
    expect(keys).toEqual([getOrderKey])

    const rail = page.getByRole('navigation', { name: ru ? 'Операции' : 'Operations', exact: true })
    await rail.getByRole('button', { name: /^PATCH\s*\/orders/i }).click()
    await expect(detail).toHaveAttribute('data-op', patchOrderKey)
    await expect(detail.getByRole('link', { name: 'PATCH guide' })).toBeVisible()
    delayed.release()
    await finished.promise
    await expect(detail).not.toContainText('Late GET')
    await expect(detail).not.toContainText('Spec itself')
    await page.locator(`a[href*="revision=${removedRevisionId}"]:visible`).click()
    await expect(detail.getByRole('link', { name: 'Revised guide' })).toBeVisible()
    await expect(detail).not.toContainText('PATCH guide')
    await expect(detail).toHaveAttribute('data-op', patchOrderKey)
    expect(keys).toEqual([getOrderKey, patchOrderKey, patchOrderKey])
  })

  test('distinguish loading, indexed empty and failed indexing without requesting links', async ({ page }) => {
    const { documentId, revisionId } = fixture
    const pending = gate()
    const links: string[] = []
    page.on('request', req => { if (req.url().includes('/neighbors?')) links.push(req.url()) })
    let revisionStatus = 'indexed'
    await page.route(`**/api-specs/${documentId}/operations?*`, async route => {
      await pending.promise
      await route.fulfill({ json: { documentId, revisionId, revisionStatus, operations: [] } })
    })
    await page.goto(`/documents/${documentId}`)
    const rail = page.getByRole('navigation', { name: ru ? 'Операции' : 'Operations', exact: true })
    await expect(rail).toContainText(ru ? 'Загрузка…' : 'Loading…', { timeout: 20_000 })
    pending.release()
    await expect(rail).toContainText(ru ? 'В спецификации нет операций.' : 'This spec defines no operations.')
    await expect(page.locator('[data-op]')).toHaveCount(0)
    revisionStatus = 'failed'
    await page.reload()
    await expect(page.getByRole('alert').filter({ hasText: ru ? 'Ошибка индексации' : 'Indexing failed' })).toBeVisible()
    await expect(page.locator('[data-op]')).toHaveCount(0)
    expect(links).toEqual([])
  })

  test('retry a failed linked-page read without losing the operation', async ({ page }) => {
    await page.route('**/entities/*/neighbors?*', route => route.fulfill({ json: { edges: [] } }))
    await page.route('**/entities/*/neighbors?*', route => route.fulfill({ status: 403, json: {} }), { times: 1 })
    await page.goto(`/documents/${fixture.documentId}?op=${encodeURIComponent(getOrderKey)}`)
    const detail = page.locator('[data-op]')
    const error = detail.getByRole('alert')
    await expect(error).toContainText(ru ? 'Не удалось загрузить связанные страницы.' : 'Could not load linked pages.', { timeout: 20_000 })
    await error.getByRole('button').click()
    await expect(detail).toContainText(`target: "${getOrderKey}"`)
    await expect(error).toHaveCount(0)
  })

  test('restore encoded row links and same-path selections through history', async ({ page }) => {
    const { documentId, revisionId } = fixture
    const rowKey = `${getOrderKey} GET`
    await page.goto(`/documents/${documentId}?revision=${revisionId}&keep=a%2Bb&op=${encodeURIComponent(rowKey)}`)
    const rail = page.getByRole('navigation', { name: ru ? 'Операции' : 'Operations', exact: true })
    const get = rail.getByRole('button', { name: /^GET\s*\/orders/i })
    const patch = rail.getByRole('button', { name: /^PATCH\s*\/orders/i })
    const getCard = page.locator(`[data-op="${getOrderKey}"]`)
    const patchCard = page.locator(`[data-op="${patchOrderKey}"]`)
    await expect(getCard).toContainText('expand', { timeout: 30_000 })
    await expect(getCard).toBeInViewport()
    const before = await page.evaluate(() => history.length)
    await get.click()
    await patch.click()
    await expect(patch).toHaveAttribute('aria-current', 'location')
    await patch.click()
    await rail.getByRole('searchbox').fill('unmatched')
    await expect(rail.locator('[aria-current]')).toContainText('PATCH')
    await expect(page).toHaveURL(url => url.searchParams.get('op') === patchOrderKey &&
      url.searchParams.get('revision') === revisionId && url.searchParams.get('keep') === 'a+b')
    expect(await page.evaluate(() => history.length)).toBe(before + 1)

    await page.reload()
    await expect(patchCard).toContainText('Update a purchase', { timeout: 20_000 })
    await expect(patch).toHaveAttribute('aria-current', 'location')
    await page.goBack()
    await expect(page).toHaveURL(url => url.searchParams.get('op') === rowKey)
    await expect(get).toHaveAttribute('aria-current', 'location')
    await expect(getCard).toContainText('Look up a purchase')
    await page.goForward()
    await expect(patch).toHaveAttribute('aria-current', 'location')
    await expect(patchCard).toBeInViewport()
    expect(await page.evaluate(() => history.length)).toBe(before + 1)
  })

  test('wait for indexing and restore preserved or removed operations across revisions', async ({ page }) => {
    const { documentId, removedRevisionId } = fixture
    await page.goto(`/documents/${documentId}?tab=revisions&op=${encodeURIComponent(getOrderKey)}`)
    const get = page.locator(`[data-op="${getOrderKey}"]`)
    const patch = page.locator(`[data-op="${patchOrderKey}"]`)
    await expect(get).toContainText('Look up a purchase', { timeout: 30_000 })
    // Keep real rows in the pending response to catch premature rendering.
    await page.route(`**/api-specs/${documentId}/operations?revisionId=${removedRevisionId}`, async route => {
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...await response.json(), revisionStatus: 'indexing' } })
    }, { times: 1 })
    const revision = page.locator(`a[href*="revision=${removedRevisionId}"]:visible`)
    await revision.click()
    const missing = page.getByRole('status').filter({ hasText: getOrderKey })
    await expect(page.getByText(ru ? 'Ревизия индексируется' : 'Indexing this revision').first()).toBeVisible()
    await expect(missing).toHaveCount(0)
    await expect(get).toHaveCount(0)
    await expect(patch).toHaveCount(0)
    await expect(missing).toBeVisible({ timeout: 12_000 })
    await expect(page.locator('[data-op]')).toHaveCount(0)
    await expect(page).toHaveURL(url => url.searchParams.get('op') === getOrderKey)
    await expect(missing).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(missing.getByRole('button', { name: ru ? /^Открыть / : /^Open / })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(missing).toHaveCount(0)
    await expect(page).toHaveURL(url => url.searchParams.get('revision') === removedRevisionId &&
      url.searchParams.get('op') === 'op:orders:get-/catalog/items/0')
    await expect(page.locator('[data-op="op:orders:get-/catalog/items/0"]')).toHaveAttribute('data-state', 'open')
    await page.goBack()
    await expect(missing).toBeInViewport()
    await expect(missing).toBeFocused()
    await page.goBack()
    await expect(get).toHaveAttribute('data-state', 'open')
    await page.getByRole('navigation', { name: ru ? 'Операции' : 'Operations', exact: true })
      .getByRole('button', { name: /^PATCH\s*\/orders/i }).click()
    await revision.click()
    await expect(get).toHaveCount(0)
    await expect(patch).toContainText('Update a purchase')
    await expect(page).toHaveURL(url => url.searchParams.get('op') === patchOrderKey && url.searchParams.get('revision') === removedRevisionId)
    await page.getByRole('link', { name: ru ? 'К последней ревизии' : 'Back to head' }).click()
    await expect(page).toHaveURL(url => url.searchParams.get('op') === patchOrderKey && !url.searchParams.has('revision'))
    await expect(get).toHaveCount(0)
    await expect(patch).toHaveAttribute('data-state', 'open')
  })

  test('filter and select Orders without losing the current operation', async ({ page }) => {
    const { documentId } = fixture
    await page.goto(`/documents/${documentId}`)
    const rail = page.getByRole('navigation', { name: ru ? 'Операции' : 'Operations', exact: true })
    const search = rail.getByRole('searchbox', { name: ru ? 'Поиск операций' : 'Search operations' })
    await expect(search).toBeVisible({ timeout: 30_000 })
    const orders = rail.getByRole('button', { name: 'Orders', exact: true })
    const get = rail.getByRole('button', { name: /^GET\s*\/orders\/\{id\}$/i })
    const patch = rail.getByRole('button', { name: /^PATCH\s*\/orders\/\{id\}$/i })
    const current = rail.locator('[aria-current="location"]')

    await search.fill('cAtALog 11')
    await expect(rail.getByRole('button', { name: 'Catalog 11', exact: true })).toBeVisible()
    await expect(orders).toHaveCount(0)
    await search.fill('/OrDeRs/')
    await expect(get).toBeVisible()
    await expect(patch).toBeVisible()
    await expect(rail.getByRole('button', { name: 'Catalog 0' })).toHaveCount(0)
    await search.fill('pAtCh')
    await expect(get).toHaveCount(0)
    await patch.click()
    await expect(page.locator(`[data-op="${patchOrderKey}"]`)).toHaveAttribute('data-state', 'open')
    await expect(patch).toHaveAttribute('aria-current', 'location')

    await search.fill('  FULFILLment ')
    await expect(get).toBeVisible()
    await expect(patch).toHaveCount(0)
    await expect(current).toContainText('PATCH')
    await search.fill('LOOK up a purchase')
    await expect(get).toBeVisible()
    await expect(patch).toHaveCount(0)
    await get.press('Enter')
    await expect(page.locator(`[data-op="${getOrderKey}"]`)).toContainText('Look up a purchase')
    await expect(get).toHaveAttribute('aria-current', 'location')

    await search.clear()
    await orders.click()
    await expect(orders).toHaveAttribute('aria-expanded', 'false')
    await expect(get).toHaveCount(0)
    await expect(current).toContainText('GET')
    await search.fill('purchase')
    await expect(orders).toHaveAttribute('aria-expanded', 'true')
    await expect(get).toHaveAttribute('aria-current', 'location')
    await search.fill('/health')
    await expect(rail.getByRole('button', { name: ru ? 'Прочие операции' : 'Other operations' })).toBeVisible()
    await expect(rail.getByRole('button', { name: /GET\s*\/health/i })).toBeVisible()
    await search.fill('missing-endpoint')
    await expect(rail.getByRole('status')).toContainText(ru ? 'Совпадений нет' : 'No matching operations')
    await expect(current).toContainText('/orders/{id}')
    await search.press('Escape')
    await expect(search).toHaveValue('')
    await expect(orders).toBeInViewport()
    await expect(orders).toHaveAttribute('aria-expanded', 'false')
    await orders.press('Space')
    await expect(get).toHaveAttribute('aria-current', 'location')
    await expect(patch).toBeVisible()
    await page.goBack()
    await expect(patch).toHaveAttribute('aria-current', 'location')
    await page.goBack()
    await expect(page).toHaveURL(url => !url.searchParams.has('op'))
    await expect(current).toContainText('/catalog/items/0')
  })

  test('filter platform help by tag and method while preserving endpoint access labels', async ({ page }) => {
    await page.goto('/settings/docs/api-reference')
    const article = page.getByRole('article')
    const filter = article.getByPlaceholder(ru ? 'Фильтр по пути или описанию…' : 'Filter by path or summary…')
    const row = (path: string) => article.getByRole('listitem').filter({ has: page.getByText(path, { exact: true }) })
    const login = row('/v1/auth/login')
    const list = row('/v1/api-specs/{id}/operations')
    const send = row('/v1/api-specs/{id}/try')
    await expect(login).toContainText('public', { timeout: 30_000 })
    await article.getByRole('button', { name: 'api-specs', exact: true }).click()
    await expect(login).toHaveCount(0)
    await expect(list).toContainText('viewer (document)')
    await expect(send).toContainText('editor (document)')
    await filter.fill('POST')
    await expect(list).toHaveCount(0)
    await expect(send).toBeVisible()
    await expect(login).toHaveCount(0)
    await article.getByRole('button', { name: ru ? 'Все' : 'All', exact: true }).click()
    await expect(login).toContainText('public')
    await expect(list).toHaveCount(0)
    await filter.clear()
    await expect(list).toBeVisible()
  })

  test('keep AsyncAPI channel cards, message schemas and index navigation', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`/documents/${fixture.eventsId}`)
    const cards = page.locator('[data-op]')
    const created = cards.filter({ hasText: 'orders/created' })
    const cancelled = cards.filter({ hasText: 'orders/cancelled' })
    await expect(cards).toHaveCount(2, { timeout: 30_000 })
    await expect(created.getByText('OrderCreated')).toBeVisible()
    await expect(cancelled.getByText('OrderCancelled')).toBeVisible()
    await expect(cards.getByRole('button', { name: ru ? 'Попробовать' : 'Try it' })).toHaveCount(0)
    await page.getByRole('button', { name: ru ? 'Свернуть все' : 'Collapse all', exact: true }).click()
    await expect(page.locator('[data-op][data-state="closed"]')).toHaveCount(2)
    const nav = page.getByRole('navigation', { name: operations, exact: true })
    await nav.getByRole('button', { name: /orders\/created/ }).click()
    await expect(created).toHaveAttribute('data-state', 'open')
    await expect(cancelled).toHaveAttribute('data-state', 'closed')
    await page.getByRole('button', { name: ru ? 'Развернуть все' : 'Expand all', exact: true }).click()
    await expect(cancelled.getByText('OrderCancelled')).toBeVisible()
    await created.getByRole('tab', { name: ru ? 'Схема' : 'Schema' }).click()
    await expect(created.getByText('orderId', { exact: true })).toBeVisible()
  })
})
