import { expect, test, type Page } from '@playwright/test'
import type { WorkspaceOnboardingContent, WorkspaceOnboardingResponse } from '@knowledge/contracts'

const workspaceId = '5499a01b-4667-4adb-b3b0-1a1633eb8db7'
const routePath = '/acme/settings/onboarding'
const empty = { welcome: { en: '', ru: '' }, resources: [], tasks: [], questions: [] }

async function workspace(page: Page, locale: string, access: 'local' | 'platform' | 'dev' = 'local') {
  const local = access === 'local'
  let draft: WorkspaceOnboardingResponse = {
    revision: null, content: empty, capabilities: ['search', 'file-import'],
    inherited: { version: 2, questions: [{
      prompt: { en: 'Search pages?', ru: 'Искать страницы?' }, audience: 'personal',
      options: [{ en: 'Later', ru: 'Позже' }],
    }] },
  }
  const writes: { revision: string | null; content: WorkspaceOnboardingContent }[] = []
  await page.addInitScript(() => {
    document.addEventListener('readystatechange', () => {
      document.querySelector('#app')?.replaceChildren()
      delete (window as Window & { __PINIA__?: unknown }).__PINIA__
    }, { once: true })
  })
  await page.routeWebSocket('**/v1/events/ws*', () => {})
  await page.route('**/v1/**', route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.split('/v1/')[1]!
    if (path === 'workspaces/' + workspaceId + '/onboarding') {
      if (req.method() === 'PUT') {
        writes.push(req.postDataJSON())
        if (writes.length === 2) {
          draft = { ...draft, revision: 'another', content: { ...empty, welcome: { en: 'New version', ru: 'Новая версия' } } }
          return route.fulfill({ status: 409, json: { statusCode: 409, message: 'Conflict', code: 'CONFLICT' } })
        }
        if (writes.length === 3) return route.fulfill({ status: 404, json: {} })
        draft = { ...draft, content: req.postDataJSON().content, revision: 'saved' }
      }
      return route.fulfill({ json: draft })
    }
    const replies: Record<string, unknown> = {
      'auth/url-ticket': { ticket: 'kt_fixture' },
      me: {
        mode: access === 'dev' ? 'dev' : 'session', isAdmin: !local, userId: 'alex', displayName: 'Alex', emailVerified: true, locale,
        memberships: local ? [{ workspaceId, role: 'admin' }] : [],
      },
      'me/permissions': { 'workspace:admin': true, 'workspace:local-admin': local, 'workspace:view': true },
      workspaces: { workspaces: [{ workspaceId, name: 'Acme', slug: 'acme' }] },
      [`workspaces/${workspaceId}/features`]: { workspaceId, disabled: [], unavailable: [], purposeAsked: true },
      [`workspaces/${workspaceId}/editing-policy`]: { publishMode: { effective: 'review' }, historyAudience: { effective: 'everyone' } },
      projects: { projects: [] }, 'documents/tree': { roots: [] }, 'ai/agents/runs/active': { total: 0, runs: [] },
    }
    return route.fulfill({ json: replies[path] ?? { items: [], documents: [], entries: [], unread: 0 } })
  })
  return writes
}

async function checkQuickNav(page: Page, label: string, allowed: boolean) {
  await page.keyboard.press('Control+p')
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('combobox').fill(label)
  await expect(dialog.getByRole('option', { name: new RegExp(label) })).toHaveCount(allowed ? 1 : 0)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
}

for (const access of ['platform', 'dev'] as const) {
  test(`implicit ${access} access hides onboarding and refuses its direct URL`, async ({ page }) => {
    await workspace(page, 'en', access)
    const reads: string[] = []
    page.on('request', request => {
      if (request.url().includes('/v1/workspaces/' + workspaceId + '/onboarding')) reads.push(request.url())
    })
    await page.goto('/acme/settings/features')
    await expect(page.locator('a[href$="/settings/security"]').first()).toBeVisible()
    await expect(page.locator('a[href$="/settings/onboarding"]')).toHaveCount(0)
    await checkQuickNav(page, 'Onboarding', false)
    await page.goto(routePath)
    await expect(page).toHaveURL(/\/403$/)
    await expect(page.locator('form.onboarding')).toHaveCount(0)
    expect(reads).toEqual([])
  })
}

for (const locale of ['en', 'ru']) {
  for (const width of [320, 1280]) {
    test(`workspace onboarding · ${locale} · ${width}px`, async ({ page, baseURL }) => {
      await page.context().addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
      await page.setViewportSize({ width, height: 780 })
      const writes = await workspace(page, locale)
      await page.goto(routePath)
      const form = page.locator('form.onboarding')
      const button = (name: RegExp) => form.getByRole('button', { name })
      const preview = form.getByRole('region', { name: /Combined preview|Общий предпросмотр/ })
      const save = button(/Save draft|Сохранить черновик/)
      const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      const welcome = form.locator('textarea[lang=en]')
      await expect(welcome).toBeVisible()
      await expect(page.locator('html')).toHaveAttribute('lang', locale)
      await expect(page.getByRole('link', { name: /Onboarding|Адаптация/ }).first()).toBeVisible()
      if (width === 1280) await checkQuickNav(page, locale === 'ru' ? 'Адаптация' : 'Onboarding', true)
      await welcome.fill('Welcome')
      await expect(form.getByRole('status')).toContainText(/missing|переводов нет/)
      await page.keyboard.press('Tab')
      const russian = form.locator('textarea[lang=ru]')
      await expect(russian).toBeFocused()
      expect(await russian.evaluate(el => getComputedStyle(el).outlineStyle)).toBe('solid')
      if (width === 320) expect((await russian.boundingBox())!.y).toBeGreaterThan((await welcome.boundingBox())!.y)
      await russian.fill('Привет')
      await page.keyboard.press('Tab')
      await expect(button(/Add resource|Добавить материал/)).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(form.locator('#resources0' + locale)).toBeFocused()
      await form.locator('#resources0en').fill('Handbook')
      await form.locator('#resources0ru').fill('Справочник')
      const url = form.locator('input[type=url]')
      await url.fill('javascript:alert(1)')
      await save.press('Enter')
      await expect(url).toBeFocused()
      await expect(form.getByRole('alert')).toContainText(/highlighted|выделенные/)
      expect(writes).toHaveLength(0)
      await url.fill('https://example.test/' + 'a'.repeat(140))
      await button(/Add task|Добавить задание/).press('Enter')
      await form.locator('#tasks0en').fill('Import')
      await form.locator('#tasks0ru').fill('Импорт')
      await page.keyboard.press('Tab')
      await page.keyboard.press('End')
      await button(/Add question|Добавить вопрос/).press('Enter')
      await form.locator('#questions0en').fill('Where to start?')
      await form.locator('#questions0ru').fill('С чего начать?')
      await button(/Add question|Добавить вопрос/).press('Enter')
      const spare = form.locator('#questions1' + locale)
      await expect(spare).toBeFocused()
      await save.press('Enter')
      await expect(form.locator('#questions1en')).toHaveAccessibleDescription(/at least one language|хотя бы на одном языке/)
      await button(/Remove|Удалить/).last().press('Enter')
      await expect(button(/Add question|Добавить вопрос/)).toBeFocused()
      await expect(spare).toHaveCount(0)
      await expect(preview.getByRole('heading', { name: /Inherited|От платформы/ })).toBeVisible()
      await expect(preview.getByRole('heading', { name: /Workspace additions|Дополнения пространства/ })).toBeVisible()
      await expect(preview).toContainText(locale === 'ru' ? 'Искать страницы?' : 'Search pages?')
      await expect(preview).toContainText(locale === 'ru' ? 'С чего начать?' : 'Where to start?')
      await expect(preview.getByRole('textbox')).toHaveCount(0)
      await preview.getByRole('combobox').selectOption(locale === 'ru' ? 'en' : 'ru')
      await expect(preview).toContainText(locale === 'ru' ? 'Handbook' : 'Справочник')
      const translatedWelcome = locale === 'ru' ? welcome : russian
      const translatedResource = form.locator(locale === 'ru' ? '#resources0en' : '#resources0ru')
      await translatedWelcome.fill('   ')
      await translatedResource.fill('   ')
      const missing = preview.getByText(locale === 'ru' ? 'Нет перевода' : 'Missing translation', { exact: true })
      await expect(missing).toHaveCount(2)
      await translatedWelcome.fill(locale === 'ru' ? 'Welcome' : 'Привет')
      await translatedResource.fill(locale === 'ru' ? 'Handbook' : 'Справочник')
      await expect(missing).toHaveCount(0)
      await fits()
      await save.press('Enter')
      await expect(form.getByRole('status')).toHaveText(/Draft saved|Черновик сохранён/)
      expect(writes[0]!.content.tasks[0]!.capabilityId).toBe('file-import')
      expect(Object.keys(writes[0]!).sort()).toEqual(['content', 'revision'])
      await page.reload()
      await expect(welcome).toHaveValue('Welcome')
      await expect(form.locator('#questions0ru')).toHaveValue('С чего начать?')
      await expect(save).toBeDisabled()
      await welcome.fill('Unsaved')
      await save.press('Enter')
      await expect(form.getByRole('alert')).toContainText(/Another administrator|Другой администратор/)
      await expect(welcome).toHaveValue('Unsaved')
      await expect(preview).toContainText(/New version|Новая версия/)
      await expect(save).toBeDisabled()
      await fits()
      if (width === 320) {
        await button(/Keep my edits|Оставить мои правки/).press('Enter')
        await expect(welcome).toHaveValue('Unsaved')
      } else {
        await button(/Use saved draft|Взять сохранённый/).press('Enter')
        await expect(welcome).toHaveValue('New version')
        await expect(url).toHaveCount(0)
        await expect(save).toBeDisabled()
        await welcome.fill('New edit')
      }
      await save.press('Enter')
      await expect(form.getByRole('alert')).toContainText(/Sign in|Войдите/)
      expect(writes[2]!.revision).toBe('another')
      await expect(welcome).toHaveCount(0)
      await expect(preview).toHaveCount(0)
    })
  }
}
