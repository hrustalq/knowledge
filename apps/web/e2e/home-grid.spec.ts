import { expect, test, type Page } from '@playwright/test'

const widget = (page: Page, name: string) => page.locator(`[data-home-widget="${name}"]`)
const grip = (page: Page, name: string) => widget(page, name).locator('[data-grip]')
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const order = (page: Page) => page.locator('[data-home-widget]').evaluateAll((els) => els.map((el) => el.getAttribute('data-home-widget')))

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
})

test('personal grid swaps across sizes, saves on this device and resets without an admin write', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 980 })
  const writes: string[] = []
  page.on('request', (req) => {
    if (req.url().includes('/home/layout')) writes.push(req.method())
  })
  await page.goto('/')
  await button(page, 'Customize').click()
  await expect(page.locator('.kn-trail [aria-current=page]')).toHaveText('Home')
  await expect(page).toHaveTitle('Home · Knowledge')
  const original = await order(page)
  const first = widget(page, 'needs-you')
  const recent = widget(page, 'recent')
  const starred = widget(page, 'starred')
  expect((await first.boundingBox())!.width).toBeGreaterThan((await starred.boundingBox())!.width * 2)
  expect((await recent.boundingBox())!.height).toBeGreaterThan((await starred.boundingBox())!.height * 2)
  await grip(page, 'needs-you').dragTo(starred)
  const changed = [...original]
  changed[original.indexOf('starred')] = 'needs-you'
  changed[original.indexOf('needs-you')] = 'starred'
  await expect.poll(() => order(page)).toEqual(changed)
  await expect(grip(page, 'needs-you')).toHaveAttribute('aria-pressed', 'false')
  await recent.getByRole('button', { name: 'Compact' }).click()
  await button(page, 'Hide Activity').click()
  await button(page, 'Show Running agents').click()
  await button(page, 'Save').click()
  await page.reload()
  await expect(recent).toHaveAttribute('data-size', 'compact')
  await expect(widget(page, 'activity')).toHaveCount(0)
  await expect(widget(page, 'agents')).toContainText(/running|queued/i)
  expect(await order(page)).toEqual([...changed.filter((w) => w !== 'activity'), 'agents'])
  await button(page, 'Customize').click()
  await button(page, 'Reset to default').click()
  await button(page, 'Cancel').click()
  await expect(recent).toHaveAttribute('data-size', 'compact')
  await button(page, 'Customize').click()
  await button(page, 'Reset to default').click()
  await button(page, 'Save').click()
  await page.reload()
  await expect(button(page, 'Customize')).toBeVisible()
  expect(await order(page)).toEqual(original)
  expect(writes).toEqual([])
})

test('Enter swaps two grips and Escape cancels a pick on a narrow grid', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 })
  await page.goto('/')
  await button(page, 'Customize').click()
  const first = grip(page, 'needs-you')
  await first.press('Enter')
  await expect(first).toHaveAttribute('aria-pressed', 'true')
  await first.press('Escape')
  await expect(first).toHaveAttribute('aria-pressed', 'false')
  await first.press('Space')
  await grip(page, 'recent').press('Enter')
  await expect(first).toBeFocused()
  expect((await order(page)).slice(0, 2)).toEqual(['recent', 'needs-you'])
  await button(page, 'Cancel').click()
  expect((await order(page)).slice(0, 2)).toEqual(['needs-you', 'recent'])
  expect(await page.locator('main').evaluate((main) => main.scrollWidth <= main.clientWidth)).toBe(true)
})

test('stars resolve against the accessible page index and survive a reload', async ({ page }) => {
  const title = 'Home grid test page'
  const documentId = 'c01990f1-0ef4-4823-a209-40c535d9b346'
  await page.route('**/v1/documents/nav?*', (route) => route.fulfill({ json: { pages: [{ documentId, title }] } }))
  await page.goto('/')
  const starred = widget(page, 'starred')
  await starred.getByRole('searchbox').fill('Home grid')
  await button(page, `Star ${title}`).click()
  await page.reload()
  await expect(starred.getByRole('link', { name: title })).toHaveAttribute('href', `/documents/${documentId}`)
  await button(page, `Unstar ${title}`).click()
  await expect(starred.getByRole('link', { name: title })).toHaveCount(0)
  await expect(starred.getByRole('searchbox')).toBeFocused()
})

test('activity keeps its subject link and time when the feed narrows', async ({ page }) => {
  const title = 'Review the revised publication policy'
  const documentId = 'c01990f1-0ef4-4823-a209-40c535d9b346'
  const createdAt = '2026-01-02T03:04:05.000Z'
  await page.route('**/v1/activity?*', (route) => route.fulfill({
    json: {
      entries: [{ id: 'evt', actor: 'dev', action: 'document.updated', documentId, documentTitle: title, metadata: {}, createdAt }],
      nextCursor: null,
    },
  }))
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/settings/activity')
  const link = page.getByRole('link', { name: title })
  const time = page.locator('main [role=listitem] time').first()
  await expect(link).toHaveAttribute('href', `/documents/${documentId}`)
  await expect(time).toHaveAttribute('datetime', createdAt)
  const subjectRow = () => link.evaluate((el) => getComputedStyle(el).gridRowStart)
  await expect.poll(subjectRow).toBe('1')
  await page.setViewportSize({ width: 390, height: 800 })
  await expect.poll(subjectRow).toBe('2')
  await expect(time).toBeVisible()
})
