import { expect, test, type Page } from '@playwright/test'
import { ASSISTANT_MESSAGE_MAX_CHARS, type AssistantThreadContext } from '@knowledge/contracts'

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

test('the Russian composer keeps Send on the toolbar at medium widths', async ({ page }) => {
  await page.setViewportSize({ width: 696, height: 800 })
  await page.route('**/v1/ai/agents/choices**', route => route.fulfill({ json: { agents: [{ key: 'proofreader', name: 'Proofreader' }] } }))
  const model = 'deepseek-v4.1-flash'
  await page.route('**/v1/ai/models/choices**', route => route.fulfill({ json: { models: [{ id, code: model }], defaultModel: model, defaultEffortLevels: ['low', 'high', 'max'] } }))
  await open(page, measured, 'ru')
  const form = page.locator('form:has(#chat-input)')
  const effort = form.getByRole('combobox', { name: 'Уровень рассуждений' })
  await expect(effort).toBeVisible()
  expect(await effort.boundingBox()).toMatchObject({ width: 32, height: 32 })
  await expect(form.getByText(model, { exact: true })).toBeVisible()
  await expect(form.getByRole('button', { name: 'Агент: По умолчанию' })).toHaveText('', { useInnerText: true })
  await expect(form.getByRole('button', { name: /Окно контекста/ })).toBeVisible()
  await expect(form.getByRole('radio', { name: 'Агент' })).toHaveText('Агент', { useInnerText: true })
  const centers = await form.locator('button:visible').evaluateAll(buttons => buttons.map(button => {
    const box = button.getBoundingClientRect()
    return box.top + box.height / 2
  }))
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1)
  expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
})

test('mode selection follows arrow keys and an oversized draft explains why Send is disabled', async ({ page }) => {
  await open(page, measured)
  const ask = page.getByRole('radio', { name: 'Ask' })
  const agent = page.getByRole('radio', { name: 'Agent' })
  await ask.click()
  await ask.press('ArrowRight')
  await expect(agent).toBeFocused()
  await expect(agent).toBeChecked()
  await expect(ask).toHaveAttribute('tabindex', '-1')
  await agent.press('ArrowLeft')
  await expect(ask).toBeChecked()
  const input = page.locator('#chat-input')
  const send = page.getByRole('button', { name: 'Send message' })
  await input.fill('x'.repeat(ASSISTANT_MESSAGE_MAX_CHARS + 1))
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  await expect(input).toHaveAccessibleDescription(/Shorten the message/)
  await expect(send).toBeDisabled()
  await input.fill('A shorter question')
  await expect(input).not.toHaveAttribute('aria-invalid')
  await expect(send).toBeEnabled()
})

test('the context control reveals ranked sources and whole counts by keyboard and hover', async ({ page }) => {
  await open(page, measured)
  const trigger = page.getByRole('button', { name: /Context window, Last completed call, 50,000 tokens used, 50,000 tokens left, Model limit — 100,000 tokens, 50%/ })
  await expect(trigger).toHaveText('50k', { useInnerText: true })
  await trigger.focus()
  await page.keyboard.press('Enter')
  const panel = page.getByRole('dialog', { name: 'Context window' })
  for (const text of ['Last completed call', '50,000 tokens used', '50,000 tokens left', 'Model limit — 100,000 tokens']) {
    await expect(panel.getByText(text, { exact: true })).toBeVisible()
  }
  await expect(panel).toContainText('Full tool results stay in the previous turn')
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
  await open(page, { model: 'local', measuredModel: 'previous', usedTokens: 839, limitTokens: null, estimated: true })
  const trigger = page.getByRole('button', { name: /Last completed call · estimated, 839 tokens used, Window size unknown, local, Last call used previous/ })
  await expect(trigger).toHaveText('839')
  await trigger.click()
  const panel = page.getByRole('dialog', { name: 'Context window' })
  await expect(panel.getByText('839 tokens used', { exact: true })).toBeVisible()
  await expect(panel).toContainText('Last completed call · estimated')
  await expect(panel).toContainText('Last call used previous.')
  await expect(panel).toContainText('Window size unknown')
  await expect(panel).toContainText('no breakdown')
  await expect(panel.locator('dt')).toHaveCount(0)
})

test.describe('narrow touch screen', () => {
  test.use({ hasTouch: true, viewport: { width: 360, height: 640 } })
  test('the Russian panel fits and scrolls to the warning', async ({ page }) => {
    await open(page, { ...measured, limitTokens: 50_000, estimated: true, measuredModel: 'long-model-name'.repeat(8) }, 'ru')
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
    await expect(trigger).toHaveAccessibleName(/Последний завершённый запрос · оценка/)
    await expect(panel).toContainText('Последний завершённый запрос · оценка')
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
