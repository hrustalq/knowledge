import { expect, test, type Page } from '@playwright/test'
import type { AssistantThreadContext } from '@knowledge/contracts'

const id = 'dc5f79ad-0b41-4b56-a470-48f5743571c9'
const measured: AssistantThreadContext = {
  model: 'test-model',
  usedTokens: 50_000,
  limitTokens: 100_000,
  estimated: false,
  breakdown: {
    documents: 20_000, tools: 10_099, web: 6_901, chat: 6_000, system: 3_000,
    output: 2_000, attachments: 1_000, skills: 800, memory: 200,
  },
}

async function open(page: Page, context: AssistantThreadContext, language = 'en') {
  await page.context().addCookies([{ name: 'kn_lang', value: language, url: test.info().project.use.baseURL! }])
  const thread = { id, title: 'Usage', modelId: null, documentId: null, level: null, updatedAt: new Date().toISOString() }
  await page.route('**/v1/assistant/threads**', (route) => {
    const detail = new URL(route.request().url()).pathname.endsWith('/' + id)
    return route.fulfill({ json: detail ? { thread, messages: [], context } : { threads: [thread], nextCursor: null } })
  })
  await page.goto('/assistant?thread=' + id)
}

test('the context control reveals ranked sources and whole counts by keyboard and hover', async ({ page }) => {
  await open(page, measured)
  const trigger = page.getByRole('button', { name: /Context window, 50k of 100k tokens, 50%/ })
  await expect(trigger).toHaveText('50k', { useInnerText: true })
  await trigger.focus()
  await page.keyboard.press('Enter')
  const panel = page.getByRole('dialog', { name: 'Context window' })
  await expect(panel.getByText('50k tokens left')).toBeVisible()
  await expect(panel.locator('dt')).toHaveText([
    'Documents', 'Tools', 'Web search', 'Chat', 'Instructions', 'Model output', 'Attachments', 'Skills', 'Memory',
  ])
  await expect(panel.locator('dd').first()).toContainText('20k')
  await expect(panel.locator('dd').first()).toContainText('40%')
  await expect(panel.locator('dd').nth(1)).toContainText('11k')
  await expect(panel.locator('dd').last()).toContainText('200')
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await expect(trigger).toBeFocused()
  await trigger.hover()
  await expect(panel).toBeVisible()
})

test('an older reply with an unknown window still has a useful total', async ({ page }) => {
  await open(page, { model: 'local', usedTokens: 839, limitTokens: null, estimated: true })
  await page.getByRole('button', { name: /839 tokens used/ }).click()
  const panel = page.getByRole('dialog', { name: 'Context window' })
  await expect(panel).toContainText('Window size unknown')
  await expect(panel).toContainText('no breakdown')
  await expect(panel.locator('dt')).toHaveCount(0)
})

test.describe('narrow touch screen', () => {
  test.use({ hasTouch: true, viewport: { width: 360, height: 640 } })
  test('the Russian panel fits and scrolls to the warning', async ({ page }) => {
    await open(page, { ...measured, limitTokens: 50_000 }, 'ru')
    const trigger = page.getByRole('button', { name: /Окно контекста/ })
    await expect(trigger).toHaveText('', { useInnerText: true })
    const send = page.locator('form:has(#chat-input) button[type=submit]')
    const button = (await trigger.boundingBox())!
    const ring = (await trigger.locator('svg').boundingBox())!
    const sendIcon = (await send.locator('svg').boundingBox())!
    expect(button).toMatchObject({ width: 32, height: 32 })
    expect(ring).toMatchObject({ width: sendIcon.width, height: sendIcon.height, y: sendIcon.y })
    expect(ring.x + ring.width / 2).toBeCloseTo(button.x + button.width / 2)
    await trigger.tap()
    const panel = page.getByRole('dialog', { name: 'Окно контекста' })
    await expect(panel).toBeVisible()
    await expect(panel.locator('dd').last()).toContainText('200')
    const hint = panel.getByText(/Окно контекста заполнено/)
    await hint.scrollIntoViewIfNeeded()
    await expect(hint).toBeInViewport()
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    const box = (await panel.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(360)
  })
})
