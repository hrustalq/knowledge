import { expect, test, type Page } from '@playwright/test'
import type { App } from 'vue'
import { CAPABILITY_CATALOGUE, CAPABILITY_IDS } from '@knowledge/contracts/capabilities'
import { BUILTIN_QUESTIONNAIRE_V1, evaluateQuestionnaire, type QuestionnaireAttemptResponse } from '@knowledge/contracts/onboarding'
import { BUILTIN_QUESTIONNAIRE_V2 as form } from '@knowledge/contracts/onboarding/builtin'
import { hydrated } from './fixtures/editor-ai-panel'

const workspaceId = '962e7f2c-0dfc-49cc-998e-e4d7ed696132'
const endpoint = 'me/personalization/attempts'

// Exercise the deployed app, including the router and dialog. CI's server uses
// the demo principal. Start from a public document, discard its SSR state and
// let the client resolve a signed-in session before entering a protected page.
async function visit(page: Page, language: 'en' | 'ru', member = false) {
  const destination = member ? '/acme/settings/profile' : '/setup/workspace'
  await page.addInitScript(({ destination, language }) => {
    document.addEventListener('readystatechange', () => {
      document.querySelector('#app')?.replaceChildren()
      delete (window as Window & { __PINIA__?: unknown }).__PINIA__
      document.documentElement.lang = language
      history.replaceState(null, '', destination)
    }, { once: true })
  }, { destination, language })
  const attempt: QuestionnaireAttemptResponse = {
    id: 'personal', revision: 'r0', state: 'not-started', depth: 'guided', draft: {}, cursor: null,
    workspaceId: null, projectId: null, form, updatedAt: '', active: [], missing: [], unavailable: [],
    quick: form.questions.filter(q => q.key === 'goals' || q.type === 'choice').map(q => q.id),
  }
  const writes: string[] = []
  let starts = 0
  let revisions = 0
  const grants = { 'workspace:view': true, 'workspace:contribute': false, 'workspace:admin': false }
  const access = {
    workspaceId: member ? workspaceId : null, projectId: null,
    capabilities: CAPABILITY_IDS.map(capabilityId => {
      const scope = CAPABILITY_CATALOGUE[capabilityId].scope
      const row = { capabilityId, hidden: false, blockedBy: null }
      if (scope !== 'person' && !member) return { ...row, status: 'missing-prerequisite', reason: 'workspace', actions: ['create-workspace'] }
      if (scope === 'project') return { ...row, status: 'missing-prerequisite', reason: 'project', actions: ['create-project'] }
      return { ...row, status: 'enabled', reason: null, actions: ['setup'] }
    }),
  }
  const blueprints = ['construction', 'discovery', 'team'].map(key => ({
    key, version: 1, builtIn: key !== 'team', enabled: true,
    blueprint: { name: { en: key, ru: key }, tree: [{ title: { en: key + ' overview', ru: 'Обзор ' + key } }] },
  }))
  const replies: Record<string, unknown> = {
    [member ? 'me/personalization/workspaces/' + workspaceId + '/capabilities' : 'me/personalization/capabilities']: access,
    blueprints: { blueprints },
    'me/personalization/answers': { answers: [], revision: null },
    [`me/personalization/workspaces/${workspaceId}/answers`]: { workspaceId, answers: [], revision: null },
    me: {
      userId: 'writer', displayName: 'Alex', email: 'alex@example.test', mode: 'session',
      emailVerified: true, isAdmin: false, canCreateWorkspace: true, emailVerificationRequired: true,
      memberships: member ? [{ workspaceId, role: 'viewer' }] : [],
    },
    workspaces: { workspaces: [{ workspaceId, name: 'Acme', slug: 'acme', memberCount: 1 }] },
    'me/workspace-discovery': { workspaces: [{
      workspaceId, name: 'Acme', slug: 'acme', kind: member ? 'elevation' : 'membership',
      roles: member ? ['editor'] : ['viewer'], request: null,
    }] },
    'me/permissions': grants,
    [`workspaces/${workspaceId}/features`]: { workspaceId, disabled: [], unavailable: [], purposeAsked: true },
    [`workspaces/${workspaceId}/editing-policy`]: { publishMode: { effective: 'review' }, historyAudience: { effective: 'everyone' } },
    'auth/url-ticket': { ticket: 'kt_fixture' },
    'ai/agents/runs/active': { total: 0, runs: [], offset: 0 },
    'documents/tree': { roots: [] },
  }
  await page.routeWebSocket('**/v1/events/ws*', () => {})
  await page.route('**/v1/**', async route => {
    const req = route.request()
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 })
    const path = new URL(req.url()).pathname.split('/v1/')[1]!
    if (path === endpoint && req.method() === 'POST') {
      expect(req.postDataJSON()).toEqual({ expectedUserId: 'writer' })
      starts++
    } else if (path === endpoint + '/personal' && req.method() === 'PATCH') {
      const patch = req.postDataJSON()
      if (patch.revision !== attempt.revision) return route.fulfill({ status: 409, json: {} })
      for (const [id, value] of Object.entries(patch.changes as Record<string, string | string[] | null>)) {
        if (value === null) delete attempt.draft[id]
        else attempt.draft[id] = value
      }
      attempt.cursor = patch.cursor
      attempt.depth = patch.depth
      attempt.revision = 'r' + ++revisions
      attempt.state = patch.action === 'save' ? 'in-progress' : 'ready-for-review'
      if (patch.action === 'skip') attempt.state = 'skipped'
    } else if (path === endpoint + '/personal' && req.method() === 'GET') {
      return route.fulfill({ json: attempt })
    } else {
      if (req.method() !== 'GET' && path !== 'auth/url-ticket') writes.push(path)
      if (!member) expect(path).not.toMatch(/^(workspaces|projects|me\/permissions)/)
      return route.fulfill({ json: replies[path] ?? { items: [], sessions: [], projects: [], counts: {}, entries: [], unread: 0 } })
    }
    const view = evaluateQuestionnaire(attempt.form, attempt.draft, attempt)
    if (!view.ok) throw Error('Invalid draft')
    expect(attempt.cursor === null || view.active.includes(attempt.cursor)).toBeTruthy()
    attempt.active = view.active
    attempt.missing = view.missing
    return route.fulfill({ json: attempt })
  })
  await page.goto('/auth/invitation')
  await hydrated(page)
  const entry = page.getByRole('button', { name: language === 'en' ? 'Personal setup questionnaire' : 'Анкета личных настроек' })
  await expect(entry).toBeVisible()
  await expect(page).toHaveURL(destination)
  expect(starts).toBe(0)
  return { entry, attempt, destination, writes, grants, access, blueprints }
}

const question = (page: Page, id: string) => page.locator(`[data-question="${id}"]`)
const button = (page: Page, name: string) => page.getByRole('dialog').getByRole('button', { name, exact: true })
const heading = (page: Page) => page.getByRole('region', { name: /Setup questionnaire|Анкета настройки/ }).getByRole('heading', { level: 2 })

for (const language of ['en', 'ru'] as const) {
  for (const guided of [false, true]) {
    for (const width of [320, 1280]) {
      const path = guided ? 'Guided' : 'Quick'
      test(`automated ${path} walkthrough · ${language} · ${width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 760 })
        const errors: string[] = []
        page.on('pageerror', error => errors.push(error.message))
        page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()) })
        const { entry, attempt, destination, writes } = await visit(page, language, guided)
        const ru = language === 'ru'
        const next = () => button(page, ru ? 'Вперёд' : 'Next').press('Enter')
        const step = async (en: string, russian: string) => {
          await expect(heading(page)).toHaveText(ru ? russian : en)
          await expect(heading(page)).toBeFocused()
          await expect(heading(page)).toBeInViewport()
          await expect(heading(page)).toHaveCSS('outline-style', 'solid')
          expect(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
        }
        const choose = async (id: string, index: number) => {
          const field = question(page, id)
          await expect(field).toContainText(ru ? 'Только вы' : 'Only you')
          await field.getByRole('radio').nth(index).press('Space')
        }
        const start = performance.now()
        await entry.press('Enter')
        await step('How would you like to get started?', 'С чего начнём?')
        await page.keyboard.press('Tab')
        await expect(button(page, ru ? 'Подробно (рекомендуем)' : 'Guided (recommended)')).toBeFocused()
        if (!guided) await page.keyboard.press('Tab')
        await page.keyboard.press('Enter')
        await step('Your goals', 'Ваши цели')
        const goals = question(page, 'intentions')
        const primary = guided ? /Develop software|Разрабатывать ПО/ : /Organize my notes|Упорядочить свои заметки/
        await goals.getByRole('checkbox', { name: guided ? /Share knowledge|Обмениваться знаниями/ : /Publish material|Публиковать материалы/ }).press('Space')
        await goals.getByRole('checkbox', { name: primary }).press('Space')
        await goals.getByRole('radio', { name: primary }).press('Space')
        await expect(goals.getByRole('radio', { checked: true })).toHaveCount(1)
        await next()
        if (guided) {
          await step('How you work', 'Как вы работаете')
          await choose('collaborators', 1)
          await page.getByRole('textbox').fill(ru ? 'Разработка' : 'Developer')
          await next()
          await step('Your experience', 'Ваш опыт')
          for (const [i, domain] of ['writing', 'development', 'git', 'apis', 'collaboration'].entries()) {
            const id = domain + '-level'
            await expect(question(page, id).getByRole('radio')).toHaveCount(5)
            await choose(id, i)
          }
          await expect(question(page, 'publishing-level')).toHaveCount(0)
          await next()
          await step('Working style', 'Стиль работы')
          await choose('style', 0)
          await next()
        }
        await step('Tool preferences', 'Выбор инструментов')
        await expect(page.locator('[data-question]')).toHaveCount(guided ? 5 : 3)
        await expect(question(page, 'git-interest')).toHaveCount(guided ? 1 : 0)
        const positions = await page.locator('[data-question]').first().getByRole('radio')
          .evaluateAll(inputs => inputs.map(input => input.getBoundingClientRect().left))
        expect(new Set(positions).size).toBe(width === 320 ? 1 : 2)
        if (!guided) await choose('file-import-interest', 0)
        await button(page, ru ? 'Все инструменты' : 'Browse all tools').press('Enter')
        await expect(page.locator('[data-question]')).toHaveCount(CAPABILITY_IDS.length)
        const search = page.getByRole('searchbox', { name: ru ? 'Найти инструмент' : 'Find a tool' })
        await search.fill('git')
        await expect(page.locator('[data-question]')).toHaveCount(1)
        await choose('git-interest', guided ? 0 : 3)
        await search.clear()
        await choose('page-writing-interest', 1)
        await choose('search-interest', 2)
        await button(page, ru ? 'Показать меньше' : 'Show fewer').press('Enter')
        await next()
        if (guided) {
          await step('Your existing tools and materials', 'Ваши инструменты и материалы')
          await question(page, 'ecosystem').getByRole('checkbox').nth(2).press('Space')
          await question(page, 'ecosystem').getByRole('checkbox').nth(3).press('Space')
          await expect(question(page, 'ecosystem').getByRole('radio')).toHaveCount(0)
          await next()
          await step('Collaboration', 'Совместная работа')
          await choose('collaboration', 1)
          await next()
          await step('Display and guidance', 'Внешний вид и подсказки')
          await choose('theme', 2)
          await choose('density', 0)
          await choose('guidance', 1)
          await next()
        }
        await step('Review your answers', 'Проверьте ответы')
        await expect(page.getByRole('dialog').getByText(/Git remote access|Удалённый доступ по Git/)).toBeVisible()
        await button(page, ru ? 'Сохранить для проверки' : 'Save for review').press('Enter')
        await step('Review recommendations', 'Проверьте рекомендации')
        await expect(page.getByRole('heading', { level: 3 }).filter({ hasText: /Personal changes|Личные изменения/ })).toBeVisible()
        await expect(page.getByRole('dialog').getByRole('heading', { level: 3 })).toHaveCount(4)
        expect(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
        await button(page, ru ? 'Закрыть предпросмотр' : 'Close preview').press('Enter')
        await expect(entry).toBeFocused()
        const milliseconds = Math.round(performance.now() - start)
        await testInfo.attach('automated walkthrough (mock HTTP, includes assertions)', {
          body: JSON.stringify({ path, language, width, milliseconds }), contentType: 'application/json',
        })
        console.log(`Automated ${path} ${language} ${width}px including assertions: ${milliseconds} ms`)
        await expect(page).toHaveURL(destination)
        await expect(page.getByText(ru ? /Ответы сохранены для проверки/ : /Answers saved for review/)).toBeVisible()
        const discovery = page.locator('section[aria-labelledby="discovery-heading"]')
        const workspaceSearch = discovery.getByRole('searchbox')
        await workspaceSearch.fill('missing')
        await expect(discovery.getByText('Acme (/acme)')).toHaveCount(0)
        await workspaceSearch.fill('acme')
        await expect(discovery.getByText('Acme (/acme)')).toBeVisible()
        expect(errors).toEqual([])
        expect(writes).toEqual([])
        expect(attempt.state).toBe('ready-for-review')
        expect(attempt.draft.intentions).toEqual(guided ? ['software-development', 'team-knowledge'] : ['personal-knowledge', 'publication'])
        expect(attempt.draft['git-interest']).toBe(guided ? 'essential' : 'not-relevant')
        if (guided) expect(attempt.draft).toMatchObject({
          ecosystem: ['repositories', 'specifications'], style: 'discovery', theme: 'dark', 'collaboration-level': 'expert',
        })
        expect(await page.evaluate(() => localStorage.getItem('kn_theme'))).toBeNull()
      })
    }
  }
}

test('Explore returns to the untouched workspace draft without answers, setup or account writes', async ({ page }) => {
  const { entry, attempt, destination, writes } = await visit(page, 'en')
  await page.getByLabel('Workspace name', { exact: true }).fill('In progress')
  await entry.press('Enter')
  await button(page, 'Русский').press('Enter')
  await button(page, 'Изучу самостоятельно').press('Enter')
  await expect(entry).toBeFocused()
  await expect(page).toHaveURL(destination)
  await expect(page.getByLabel('Workspace name', { exact: true })).toHaveValue('In progress')
  expect(attempt).toMatchObject({ state: 'skipped', depth: 'explore', draft: {}, active: [] })
  expect(writes).toEqual([])
})

test('an independent writer can edit, resume and restore answers on the Guided path', async ({ page }) => {
  const { entry, attempt, writes } = await visit(page, 'en')
  const next = () => button(page, 'Next').press('Enter')
  const radio = (id: string, index = 0) => question(page, id).getByRole('radio').nth(index)
  await entry.press('Enter')
  await button(page, 'Guided (recommended)').press('Enter')
  await page.getByRole('checkbox', { name: 'Publish material' }).press('Space')
  await next()
  await radio('collaborators').press('Space')
  await next()
  await expect(page.locator('[data-question]')).toHaveCount(2)
  await expect(question(page, 'writing-level')).toBeVisible()
  await radio('publishing-level', 3).press('Space')
  await next()
  await radio('style', 3).press('Space')
  await next()
  await expect(question(page, 'published-sites-interest')).toBeVisible()
  await button(page, 'Skip').press('Enter')
  await button(page, 'Skip').press('Enter')
  await expect(heading(page)).toHaveText('Display and guidance')
  await next()
  await page.getByRole('button', { name: /Edit answer to “Publishing material”/ }).press('Enter')
  await expect(radio('publishing-level')).toBeFocused()
  await radio('publishing-level', 2).press('Space')
  await expect(page.getByRole('dialog').getByRole('status')).toHaveText('Saved')
  await page.keyboard.press('Escape')
  await expect(entry).toBeFocused()
  await entry.press('Enter')
  await expect(radio('publishing-level', 2)).toBeChecked()
  await button(page, 'Guided · Change path').press('Enter')
  await button(page, 'Quick').press('Enter')
  await next()
  await next()
  await expect(heading(page)).toHaveText('Review your answers')
  await expect(page.getByText('Publishing material', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('dialog').getByRole('status')).toHaveText('Saved')
  expect(attempt.active).not.toContain('publishing-level')
  expect(attempt.draft['publishing-level']).toBe('comfortable')
  await button(page, 'Quick · Change path').press('Enter')
  await button(page, 'Guided (recommended)').press('Enter')
  await next()
  await next()
  await expect(radio('publishing-level', 2)).toBeChecked()
  expect(writes).toEqual([])
})

test('a failed save and a competing edit require retry and comparison before another write', async ({ page }) => {
  const { entry, attempt } = await visit(page, 'en')
  await entry.press('Enter')
  await button(page, 'Quick').press('Enter')
  const dialog = page.getByRole('dialog')
  const saved = dialog.getByRole('status')
  await expect(saved).toHaveText('Saved')
  await page.route('**/attempts/personal', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
  await question(page, 'intentions').getByRole('checkbox').first().press('Space')
  await expect(dialog.getByRole('alert')).toContainText('retry')
  expect(attempt.draft).toEqual({})
  await button(page, 'Retry').press('Enter')
  await expect(saved).toHaveText('Saved')
  await button(page, 'Next').press('Enter')
  await expect(saved).toHaveText('Saved')
  attempt.revision = 'another-device'
  attempt.draft['file-import-interest'] = 'later'
  await question(page, 'file-import-interest').getByRole('radio', { name: 'Essential' }).press('Space')
  await expect(heading(page)).toHaveText('Choose which edits to keep')
  await expect(heading(page)).toBeFocused()
  await expect(button(page, 'Continue')).toBeDisabled()
  const pair = dialog.getByRole('radio')
  const positions = () => pair.evaluateAll(inputs => inputs.map(input => input.getBoundingClientRect().left))
  const desktop = await positions()
  expect(desktop[0]).toBeLessThan(desktop[1]!)
  await page.setViewportSize({ width: 320, height: 640 })
  const mobile = await positions()
  expect(mobile[0]).toBe(mobile[1])
  await pair.first().press('Space')
  expect(attempt.revision).toBe('another-device')
  await button(page, 'Continue').press('Enter')
  await expect(saved).toHaveText('Saved')
  expect(attempt.draft['file-import-interest']).toBe('essential')
  await button(page, 'Next').press('Enter')
  await button(page, 'Quick · Change path').press('Enter')
  await button(page, 'Guided (recommended)').press('Enter')
  await expect(heading(page)).toHaveText('How you work')
})

function holdResponse() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

test('closing a failed save or unresolved comparison requires confirmation', async ({ page }) => {
  const { entry, attempt } = await visit(page, 'en')
  await entry.press('Enter')
  await button(page, 'Quick').press('Enter')
  const dialog = page.getByRole('dialog')
  const confirm = page.getByRole('alertdialog')
  await expect(dialog.getByRole('status')).toHaveText('Saved')
  const pending = holdResponse()
  await page.route('**/attempts/personal', async route => {
    await pending.promise
    await route.fulfill({ status: 503, json: {} })
  }, { times: 1 })
  const goal = question(page, 'intentions').getByRole('checkbox').first()
  await goal.press('Space')
  try {
    await page.keyboard.press('Escape')
    await expect(confirm).toContainText('unsaved')
    await confirm.getByRole('button', { name: 'Cancel' }).press('Enter')
    await expect(confirm).toHaveCount(0)
  } finally {
    pending.release()
  }
  await expect(dialog.getByRole('alert')).toContainText('retry')
  await page.keyboard.press('Escape')
  await expect(confirm).toContainText('unsaved')
  await confirm.getByRole('button', { name: 'Cancel' }).press('Enter')
  await expect(goal).toBeChecked()
  attempt.revision = 'another-device'
  await button(page, 'Retry').press('Enter')
  await expect(heading(page)).toHaveText('Choose which edits to keep')
  await button(page, 'Close').press('Enter')
  // The confirmation can finish its exit after the questionnaire does.
  await page.addStyleTag({ content: '[role="alertdialog"][data-state="closed"] { animation-duration: 600ms !important }' })
  await confirm.getByRole('button', { name: 'Close' }).press('Enter')
  await expect(confirm).toHaveCount(0)
  await expect(dialog).toHaveCount(0)
  await expect(entry).toBeFocused()
  expect(attempt.draft).toEqual({})
})

test('focus stays in the dialog while the attempt loads, even with a workspace name entered', async ({ page }) => {
  const { entry, writes } = await visit(page, 'en')
  await page.getByLabel('Workspace name', { exact: true }).fill('Unsubmitted')
  const waiting = holdResponse()
  await page.route('**/v1/me/personalization/attempts?resumeResults=true', async route => {
    await waiting.promise
    await route.fallback()
  })
  await entry.press('Enter')
  const dialog = page.getByRole('dialog')
  try {
    await expect(dialog.getByRole('heading', { name: 'Setup questionnaire' })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(button(page, 'Close')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(entry).toBeFocused()
    expect(writes).toEqual([])
    await expect(page.getByLabel('Workspace name', { exact: true })).toHaveValue('Unsubmitted')
  } finally {
    waiting.release()
  }
})

test('a missing questionnaire chunk offers a page reload and allows a safe exit', async ({ page }) => {
  const { entry, writes } = await visit(page, 'en')
  await page.route(/\/QuestionnaireForm(?:-[^/]+\.js|\.vue)(?:\?.*)?$/, route => route.abort())
  await entry.press('Enter')
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('load')
  await expect(button(page, 'Reload page')).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(entry).toBeFocused()
  expect(writes).toEqual([])
})

for (const action of ['Save for review', 'Explore on my own']) {
  test(`${action} dismisses a pending close warning and restores keyboard focus`, async ({ page }) => {
    const { entry, attempt } = await visit(page, 'en')
    await entry.press('Enter')
    if (action === 'Save for review') {
      await button(page, 'Quick').press('Enter')
      await question(page, 'intentions').getByRole('checkbox').first().press('Space')
      await button(page, 'Next').press('Enter')
      await button(page, 'Next').press('Enter')
      await expect(page.getByRole('dialog').getByRole('status')).toHaveText('Saved')
    }
    const pending = holdResponse()
    await page.route('**/attempts/personal', async route => {
      await pending.promise
      await route.fallback()
    }, { times: 1 })
    try {
      await button(page, action).press('Enter')
      await page.keyboard.press('Escape')
      await expect(page.getByRole('alertdialog')).toBeVisible()
    } finally {
      pending.release()
    }
    await expect.poll(() => attempt.state).toBe(action === 'Save for review' ? 'ready-for-review' : 'skipped')
    if (action === 'Save for review') {
      await expect(page.getByRole('alertdialog')).toHaveCount(0)
      await expect(heading(page)).toHaveText('Review recommendations')
      await button(page, 'Close preview').press('Enter')
    }
    await expect(page.locator('[role="alertdialog"], [role="dialog"]')).toHaveCount(0)
    await expect(entry).toBeFocused()
  })
}

test('switching accounts dismisses the previous person’s close warning', async ({ page }) => {
  const { entry } = await visit(page, 'en')
  await entry.press('Enter')
  await page.route('**/attempts/personal', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
  await button(page, 'Explore on my own').press('Enter')
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('retry')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('alertdialog')).toBeVisible()
  await page.evaluate(() => {
    // Simulate a session refresh without navigating or unmounting the page.
    const app = (document.querySelector('#app') as HTMLElement & { __vue_app__: App }).__vue_app__
    const auth = app.config.globalProperties.$pinia.state.value.auth
    auth.me = { ...auth.me, userId: 'second' }
  })
  await expect(page.locator('[role="alertdialog"], [role="dialog"]')).toHaveCount(0)
  await expect(entry).toBeVisible()
})

test('Guided review keeps Git out, previews current project contents and checks each audience separately', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 })
  const { entry, attempt, writes, grants, blueprints } = await visit(page, 'en', true)
  await page.evaluate(() => localStorage.setItem('kn_theme', 'light'))
  grants['workspace:contribute'] = true
  attempt.state = 'in-progress'
  attempt.draft = {
    intentions: ['software-development'], style: 'construction', 'git-interest': 'not-relevant',
    'page-writing-interest': 'later', 'architecture-diagrams-interest': 'essential',
    ecosystem: ['clients', 'repositories'], theme: 'dark',
  }
  await entry.press('Enter')
  const preview = () => button(page, 'Save for review').press('Enter')
  await preview()
  await expect(heading(page)).toBeFocused()
  const dialog = page.getByRole('dialog')
  const tool = (id: string) => dialog.locator('[data-tool="' + id + '"]')
  const git = tool('git-remote').getByRole('combobox')
  const project = dialog.getByRole('region', { name: 'Project contents' })
  const method = project.getByRole('combobox')
  await expect(method).toHaveValue('construction')
  await expect(project).toContainText('construction overview')
  await expect(project).toContainText('works without “Git remote access”')
  await expect(git).toHaveValue('not-relevant')
  await expect(tool('architecture-diagrams')).toContainText('Needs “Write pages”')
  await expect(tool('architecture-diagrams')).toContainText('Requires a project')
  await expect(dialog.getByRole('combobox', { name: /theme/ })).toHaveValue('omit')
  const clients = dialog.getByRole('checkbox', { name: /Include “Connect AI clients”/ })
  await expect(clients).not.toBeChecked()
  await expect(dialog.getByRole('button', { name: 'Confirm selected connections' })).toHaveCount(0)
  await expect(dialog.getByRole('checkbox', { name: /Include “Import repositories”/ })).toHaveCount(0)
  const shortcut = tool('project-blueprints').getByRole('combobox')
  await shortcut.press('Home')
  await expect(shortcut).toHaveValue('essential')
  await method.press('ArrowDown')
  await method.press('ArrowDown')
  await expect(project).toContainText('team overview')
  await expect(git).toHaveValue('not-relevant')
  await expect(shortcut).toHaveValue('essential')
  await method.press('Home')
  await expect(project).toContainText('works without “Git remote access”')
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await button(page, 'Edit answers').press('Enter')
  await preview()
  await expect(shortcut).toHaveValue('essential')
  const name = dialog.getByRole('textbox', { name: 'Project name' })
  await name.fill('Engineering')
  const shared = button(page, 'Confirm shared change')
  const external = button(page, 'Confirm selected connections')
  await shared.press('Enter')
  await expect(shared).toHaveAttribute('aria-pressed', 'true')
  await expect(shared).toBeFocused()
  await clients.press('Space')
  await expect(shared).toHaveAttribute('aria-pressed', 'true')
  await expect(external).toHaveAttribute('aria-pressed', 'false')
  await external.press('Enter')
  await expect(external).toHaveAttribute('aria-pressed', 'true')
  await expect(shared).toHaveAttribute('aria-pressed', 'true')
  blueprints[0]!.blueprint.tree[0]!.title.en = 'New title'
  await shared.press('Enter')
  await expect(dialog.getByRole('alert')).toBeFocused()
  await expect(project).toContainText('New title')
  await expect(shared).toHaveAttribute('aria-pressed', 'false')
  await expect(external).toHaveAttribute('aria-pressed', 'false')
  await expect(name).toHaveValue('Engineering')
  grants['workspace:contribute'] = false
  await shared.press('Enter')
  await expect(shared).toHaveCount(0)
  await expect(dialog.getByRole('alert')).toBeFocused()
  await expect(dialog).toContainText('do not have permission')
  await expect(shortcut).toHaveValue('essential')
  await expect(git).toHaveValue('not-relevant')
  await page.keyboard.press('Escape')
  await expect(entry).toBeFocused()
  expect(attempt.draft['git-interest']).toBe('not-relevant')
  expect(attempt.draft['project-blueprints-interest']).toBeUndefined()
  expect(await page.evaluate(() => localStorage.getItem('kn_theme'))).toBe('light')
  expect(writes).toEqual([])
})

test('Quick review rejects a shared proposal and recovers from a failed permission check without effects', async ({ page }) => {
  const { entry, attempt, writes, access } = await visit(page, 'ru')
  attempt.state = 'in-progress'
  attempt.depth = 'quick'
  attempt.draft = { intentions: ['personal-knowledge'], 'file-import-interest': 'essential', style: 'construction', ecosystem: ['clients'] }
  await entry.press('Enter')
  await button(page, 'Сохранить для проверки').press('Enter')
  const dialog = page.getByRole('dialog')
  const shared = button(page, 'Подтвердить общее изменение')
  const toggle = dialog.getByRole('checkbox', { name: 'Отказаться от общего изменения' })
  await expect(dialog).toContainText('Сначала выберите пространство')
  await expect(dialog).not.toContainText('Подключение ИИ-клиентов')
  await expect(dialog).not.toContainText(/construction/i)
  await shared.press('Enter')
  await expect(dialog.getByRole('alert')).toContainText('Укажите название')
  await expect(dialog.getByRole('alert')).toBeFocused()
  await toggle.press('Space')
  await expect(shared).toHaveCount(0)
  const select = dialog.getByRole('combobox', { name: 'Импорт файлов' })
  await select.press('End')
  await expect(select).toHaveValue('omit')
  await page.route('**/personalization/capabilities', route => route.fulfill({ status: 403, json: {} }), { times: 1 })
  await button(page, 'Подтвердить личный выбор').press('Enter')
  await expect(dialog.getByRole('alert')).toBeFocused()
  await expect(dialog.getByRole('alert')).toContainText('Не удалось проверить')
  await expect(dialog.getByRole('combobox')).toHaveCount(0)
  await button(page, 'Повторить').press('Enter')
  await expect(select).toHaveValue('omit')
  await expect(toggle).toBeChecked()
  await toggle.press('Space')
  await dialog.getByRole('textbox').fill('Личное')
  for (const row of access.capabilities) row.actions = row.actions.filter(action => action !== 'create-workspace')
  await shared.press('Enter')
  await expect(dialog.getByRole('alert')).toBeFocused()
  await expect(shared).toHaveCount(0)
  await button(page, 'Закрыть предпросмотр').press('Enter')
  await expect(entry).toBeFocused()
  expect(attempt.draft['file-import-interest']).toBe('essential')
  expect(writes).toEqual([])
})

test('external selections survive unrelated answers but need fresh confirmation', async ({ page }) => {
  const { entry, attempt, writes } = await visit(page, 'en')
  attempt.state = 'in-progress'
  attempt.draft = { ecosystem: ['clients'], intentions: ['ai-agents'] }
  await entry.press('Enter')
  await button(page, 'Save for review').press('Enter')
  const dialog = page.getByRole('dialog')
  const clients = dialog.getByRole('checkbox', { name: /Include “Connect AI clients”/ })
  const consent = button(page, 'Confirm selected connections')
  await clients.press('Space')
  await consent.press('Enter')
  await expect(consent).toHaveAttribute('aria-pressed', 'true')
  async function changeEcosystem(label: string) {
    await button(page, 'Edit answers').press('Enter')
    await dialog.getByRole('button', { name: /Edit answer to “What do you already use/ }).press('Enter')
    await question(page, 'ecosystem').getByRole('checkbox', { name: label }).press('Space')
    await button(page, 'Next').press('Enter')
    await button(page, 'Next').press('Enter')
    await button(page, 'Save for review').press('Enter')
  }
  await changeEcosystem('Documents and files')
  await expect(clients).toBeChecked()
  await expect(consent).toHaveAttribute('aria-pressed', 'false')
  await changeEcosystem('AI clients')
  await expect(clients).not.toBeChecked()
  await expect(consent).toHaveCount(0)
  expect(writes).toEqual([])
})

test('editing priority preserves keyboard focus and proposal order', async ({ page }) => {
  const { entry, attempt } = await visit(page, 'en', true)
  attempt.state = 'in-progress'
  attempt.draft = {
    'search-interest': 'interested', 'project-blueprints-interest': 'interested', 'personal-notes-interest': 'interested',
  }
  await entry.press('Enter')
  await button(page, 'Save for review').press('Enter')
  const rows = page.getByRole('dialog').locator('[data-tool]')
  const notes = rows.locator('select').last()
  await expect(rows.last()).toHaveAttribute('data-tool', 'personal-notes')
  await notes.press('Home')
  await expect(rows.last()).toHaveAttribute('data-tool', 'personal-notes')
  await expect(notes).toHaveValue('essential')
  await expect(notes).toBeFocused()
})

test('only the selected project shows methodology conflicts', async ({ page }) => {
  const { entry, attempt, grants } = await visit(page, 'en', true)
  grants['workspace:contribute'] = true
  attempt.state = 'in-progress'
  attempt.draft = { style: 'construction', 'git-interest': 'not-relevant', 'project-blueprints-interest': 'later' }
  await entry.press('Enter')
  await button(page, 'Save for review').press('Enter')
  const dialog = page.getByRole('dialog')
  const project = dialog.getByRole('region', { name: 'Project contents' })
  const choice = project.getByRole('combobox')
  await expect(choice).toHaveValue('freeform')
  await expect(project).not.toContainText('Construction works without')
  await choice.selectOption('construction')
  await expect(project).toContainText('Construction works without')
  await dialog.getByRole('checkbox', { name: 'Skip this shared change' }).press('Space')
  await expect(project).toContainText('No project or pages included')
  await expect(project).not.toContainText('Construction works without')
})

test('a pinned older form still explains recommendations and workspace visibility in Russian', async ({ page }) => {
  const { entry, attempt, writes } = await visit(page, 'ru')
  attempt.form = BUILTIN_QUESTIONNAIRE_V1
  attempt.quick = ['intentions', 'git-interest']
  attempt.state = 'in-progress'
  attempt.draft = { intentions: ['personal-knowledge', 'software-development'], 'git-interest': 'not-relevant' }
  await entry.press('Enter')
  await button(page, 'Сохранить для проверки').press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator('[data-tool="personal-notes"]')).toContainText('Личные заметки')
  await expect(dialog.locator('[data-tool="git-remote"]')).toContainText('Удалённый доступ по Git')
  await expect(dialog).toContainText('Администраторы платформы')
  expect(writes).toEqual([])
})

test('a saved hidden choice wins over a preset and a stale draft invalidates connection confirmation', async ({ page }) => {
  const { entry, attempt, access, writes, grants } = await visit(page, 'en', true)
  grants['workspace:contribute'] = true
  attempt.state = 'in-progress'
  attempt.draft = { style: 'construction', intentions: ['ai-agents'] }
  access.capabilities.find(item => item.capabilityId === 'git-remote')!.hidden = true
  await entry.press('Enter')
  await button(page, 'Save for review').press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Construction works without “Git remote access”')
  await expect(dialog.locator('[data-tool="git-remote"]')).toContainText('keeps this tool hidden')
  await expect(dialog.getByRole('combobox', { name: 'Git remote access' })).toHaveCount(0)
  const clients = dialog.getByRole('checkbox', { name: /Include “Connect AI clients”/ })
  await clients.press('Space')
  const external = button(page, 'Confirm selected connections')
  await external.press('Enter')
  await expect(external).toHaveAttribute('aria-pressed', 'true')
  await external.press('Enter')
  await expect(external).toHaveAttribute('aria-pressed', 'false')
  attempt.revision = 'changed-elsewhere'
  await external.press('Enter')
  await expect(dialog.getByRole('alert')).toBeFocused()
  await expect(external).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(entry).toBeFocused()
  expect(writes).toEqual([])
})

test('personal AI follows the interview language and refreshes consent before a new send', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 })
  const { entry, attempt, writes } = await visit(page, 'en')
  const dialog = page.getByRole('dialog')
  const endpoint = '**/v1/me/onboarding-ai/personal'
  let offers = 0
  let sends = 0
  const saved = { key: 'responsibilities', value: 'Editor' }
  await page.route(endpoint, route => {
    const revision = ++offers
    const provider = { baseUrl: 'https://provider.example/v1', model: 'model-' + revision, revision }
    return route.fulfill({ json: { provider, answers: revision === 1 ? [saved] : [] } })
  })
  await page.route(endpoint + '/review', route => {
    const { revision, text, keys } = route.request().postDataJSON()
    expect(keys).toEqual(revision === 1 ? [saved.key] : [])
    const data = JSON.stringify({ text, answers: revision === 1 ? [saved] : [] })
    return route.fulfill({ json: { nonce: 'nonce-' + revision, data, baseUrl: 'https://provider.example/v1', model: 'model-' + revision } })
  })
  await page.route(endpoint + '/send', route => {
    const revision = ++sends
    expect(route.request().postDataJSON()).toMatchObject({ revision, nonce: 'nonce-' + revision, sendOnce: true })
    if (revision === 1) return route.fulfill({ status: 409, json: {} })
    return route.fulfill({ json: { status: 'suggested', goal: 'personal-knowledge' } })
  })
  const press = (name: string) => button(page, name).press('Enter')
  await entry.press('Enter')
  await press('Русский')
  await press('Подробно (рекомендуем)')
  await press('Помочь с выбором цели')
  await dialog.getByRole('textbox').fill('Планы')
  await dialog.getByRole('checkbox', { name: /Editor/ }).press('Space')
  await press('Проверить данные')
  await expect(dialog.locator('pre')).toContainText('Editor')
  await press('Отправить один раз')
  await expect(dialog.getByRole('alert')).toBeFocused()
  await expect(dialog.getByText(/model-2/)).toBeVisible()
  await expect(dialog.getByText(/Editor/)).toHaveCount(0)
  await expect(button(page, 'Отправить один раз')).toHaveCount(0)
  await press('Проверить данные')
  await expect(dialog.locator('pre')).toHaveText('{"text":"Планы","answers":[]}')
  expect(sends).toBe(1)
  await press('Отправить один раз')
  await expect(dialog.getByText(/Предложенная цель · Упорядочить свои заметки/)).toBeFocused()
  expect(attempt.draft).toEqual({})
  for (const step of ['Как вы работаете', 'Стиль работы', 'Выбор инструментов', 'Ваши инструменты и материалы']) {
    await press('Вперёд')
    await expect(heading(page)).toHaveText(step)
  }
  await expect(question(page, 'ecosystem')).toBeVisible()
  await expect(button(page, 'Помочь с выбором цели')).toHaveCount(0)
  expect(offers).toBe(2)
  expect(sends).toBe(2)
  expect(writes).toEqual([])
})

test('a stale AI review compares the other device’s draft before sending anything', async ({ page }) => {
  const { entry, attempt, writes } = await visit(page, 'en')
  const endpoint = '**/v1/me/onboarding-ai/personal'
  const provider = { baseUrl: 'https://provider.example/v1', model: 'demo', revision: 1 }
  await page.route(endpoint, route => route.fulfill({ json: { provider, answers: [] } }))
  await entry.press('Enter')
  await button(page, 'Quick').press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('status')).toHaveText('Saved')
  const acknowledged = attempt.revision
  await page.route(endpoint + '/review', route => {
    expect(route.request().postDataJSON().attemptRevision).toBe(acknowledged)
    return route.fulfill({ status: 409, json: {} })
  })
  attempt.revision = 'another-device'
  attempt.draft.intentions = ['research']
  attempt.state = 'ready-for-review'
  await button(page, 'Get help choosing a goal').press('Enter')
  await dialog.getByRole('textbox').fill('Draft')
  await button(page, 'Review data').press('Enter')
  await expect(heading(page)).toHaveText('Choose which edits to keep')
  await expect(heading(page)).toBeFocused()
  await expect(button(page, 'Continue')).toBeDisabled()
  await expect(button(page, 'Send once')).toHaveCount(0)
  expect(attempt.revision).toBe('another-device')
  expect(writes).toEqual([])
})

test('a disabled provider retires the offer without blocking Quick setup', async ({ page }) => {
  const { entry, attempt, writes } = await visit(page, 'en')
  const endpoint = '**/v1/me/onboarding-ai/personal'
  const provider = { baseUrl: 'https://provider.example/v1', model: 'demo', revision: 1 }
  await page.route(endpoint, route => route.fulfill({ json: { provider: null, answers: [] } }))
  await page.route(endpoint, route => route.fulfill({ json: { provider, answers: [] } }), { times: 1 })
  await page.route(endpoint + '/review', route => route.fulfill({ status: 409, json: {} }))
  await entry.press('Enter')
  await button(page, 'Quick').press('Enter')
  await button(page, 'Get help choosing a goal').press('Enter')
  await page.getByRole('dialog').getByRole('textbox').fill('Draft')
  await button(page, 'Review data').press('Enter')
  const alert = page.getByRole('dialog').getByRole('alert')
  await expect(alert).toBeFocused()
  await expect(alert).toContainText('No suggestion available')
  await expect(button(page, 'Review data')).toHaveCount(0)
  await expect(button(page, 'Send once')).toHaveCount(0)
  await button(page, 'Next').press('Enter')
  await expect(heading(page)).toHaveText('Tool preferences')
  expect(attempt.draft).toEqual({})
  expect(writes).toEqual([])
})

for (const language of ['en', 'ru'] as const) {
  for (const width of [320, 1280]) {
    test(`confirmed changes · ${language} · ${width}px · recover a lost reply and retry only unfinished work`, async ({ page }) => {
      await page.setViewportSize({ width, height: 740 })
      const ru = language === 'ru'
      const { entry, attempt, writes } = await visit(page, language)
      attempt.state = 'in-progress'
      attempt.draft = { intentions: ['ai-agents'], responsibilities: 'Never send this', theme: 'dark' }
      const path = '**/v1/me/personalization/attempts/personal/actions'
      const pending = { action: 'personal', status: 'pending' }
      const workspace = { action: 'workspace', status: 'succeeded', result: { id: workspaceId, workspaceSlug: 'my-space' } }
      const progress = { attemptId: 'personal', revision: 'locked', state: 'applying', actions: [{ action: 'workspace', status: 'pending' }, pending] }
      const requests: string[] = []
      await page.route(path, route => {
        if (route.request().method() === 'POST') {
          const input = route.request().postDataJSON()
          expect(input).toMatchObject({ revision: attempt.revision, workspaceId: null, workspace: { name: 'My space' }, personal: { theme: 'dark' } })
          expect(JSON.stringify(input)).not.toContain('Never send this')
          expect(input.connections).toBeUndefined()
          requests.push('confirm')
        }
        return route.fulfill({ json: progress })
      })
      await page.route(path + '/step', route => {
        const { action, operation, revision } = route.request().postDataJSON()
        expect(revision).toBe(progress.revision)
        requests.push(action + '/' + operation)
        progress.revision = 'saved' + requests.length
        if (action === 'workspace') {
          progress.actions = [workspace, pending]
          return route.abort()
        }
        if (requests.length === 3) {
          progress.state = 'needs-attention'
          progress.actions = [workspace, { ...pending, status: 'blocked' }]
        } else {
          progress.state = 'completed'
          progress.actions = [workspace, { ...pending, status: operation === 'skip' ? 'skipped' : 'succeeded' }]
        }
        return route.fulfill({ json: progress })
      })
      await entry.press('Enter')
      await button(page, ru ? 'Сохранить для проверки' : 'Save for review').press('Enter')
      const confirmPersonal = button(page, ru ? 'Подтвердить личный выбор' : 'Confirm personal choices')
      await confirmPersonal.press('Enter')
      await expect(confirmPersonal).toHaveAttribute('aria-pressed', 'true')
      const dialog = page.getByRole('dialog')
      const name = dialog.getByRole('textbox', { name: ru ? 'Название пространства' : 'Workspace name' })
      await name.pressSequentially('My space')
      const confirmShared = button(page, ru ? 'Подтвердить общее изменение' : 'Confirm shared change')
      await confirmShared.press('Enter')
      await expect(confirmShared).toHaveAttribute('aria-pressed', 'true')
      expect(requests).toEqual([])
      await button(page, ru ? 'Применить подтверждённые изменения' : 'Apply confirmed changes').press('Enter')
      const link = dialog.getByRole('link', { name: /New workspace|Новое пространство/ })
      await expect(link).toHaveAttribute('href', '/my-space')
      const retry = button(page, ru ? 'Повторить' : 'Retry')
      await retry.press('Enter')
      await expect(dialog.getByRole('alert')).toBeFocused()
      await expect(dialog.getByRole('alert')).toContainText(ru ? 'Личные настройки' : 'Personal preferences')
      await expect(dialog).toContainText(ru ? 'Проверьте разрешения' : 'Check permissions')
      await expect(link).toBeVisible()
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      await page.keyboard.press('Tab')
      await expect(link).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(retry).toBeFocused()
      if (ru) await page.keyboard.press('Tab')
      await page.keyboard.press('Enter')
      await expect(dialog.getByText(ru ? /Настройка завершена/ : /Setup complete/)).toBeFocused()
      await expect(retry).toHaveCount(0)
      expect(requests).toEqual(['confirm', 'workspace/run', 'personal/run', ru ? 'personal/skip' : 'personal/run'])
      await page.keyboard.press('Escape')
      await expect(entry).toBeFocused()
      expect(writes).toEqual([])
    })
  }
}

test('project contents need separate confirmation and resume reads the permitted project result', async ({ page }) => {
  const { entry, attempt, grants, blueprints, writes } = await visit(page, 'en', true)
  grants['workspace:contribute'] = true
  attempt.state = 'in-progress'
  attempt.draft = { intentions: ['software-development'], style: 'construction' }
  const path = '**/v1/me/personalization/attempts/personal/actions'
  const progress = {
    attemptId: attempt.id, revision: 'locked', state: 'applying',
    actions: [{ action: 'project', status: 'pending' }],
  }
  let confirmed = 0
  let runs = 0
  await page.route(path, route => {
    confirmed++
    expect(route.request().postDataJSON()).toEqual({
      workspaceId, revision: attempt.revision,
      project: { name: 'Team', start: 'blueprint', contents: { key: 'construction', locale: 'en', reviewedBlueprint: blueprints[0]!.blueprint } },
    })
    return route.fulfill({ json: progress })
  })
  await page.route(path + '/step', route => {
    runs++
    expect(route.request().postDataJSON()).toEqual({ workspaceId, revision: 'locked', action: 'project', operation: 'run' })
    Object.assign(attempt, { hasActions: true, state: 'needs-attention', revision: 'blocked' })
    return route.fulfill({ json: {
      ...progress, state: 'needs-attention', revision: 'blocked', actions: [{ action: 'project', status: 'blocked' }],
    } })
  })
  await entry.press('Enter')
  await button(page, 'Save for review').press('Enter')
  await page.getByRole('dialog').getByRole('textbox', { name: 'Project name' }).fill('Team')
  await button(page, 'Confirm shared change').press('Enter')
  await expect(button(page, 'Confirm shared change')).toHaveAttribute('aria-pressed', 'true')
  const apply = button(page, 'Apply confirmed changes')
  await expect(apply).toHaveCount(0)
  await button(page, 'Confirm these starter pages and conventions').press('Enter')
  await apply.press('Enter')
  await expect(page.getByRole('dialog').getByRole('alert')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(entry).toBeFocused()
  await page.route(path, route => {
    expect(route.request().method()).toBe('GET')
    return route.fulfill({ json: {
      ...progress, state: 'completed', revision: 'done',
      actions: [{ action: 'project', status: 'succeeded', result: { id: 'created', workspaceSlug: 'acme', projectSlug: 'team' } }],
    } })
  })
  await entry.press('Enter')
  await expect(page.getByRole('dialog').getByRole('link', { name: /Project and contents/ })).toHaveAttribute('href', '/acme/team')
  expect(confirmed).toBe(1)
  expect(runs).toBe(1)
  expect(writes).toEqual([])
})

for (const language of ['en', 'ru'] as const) {
  test(`completed results · ${language} · recover display choices and start again explicitly`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 740 })
    const { entry, attempt, writes } = await visit(page, language)
    const ru = language === 'ru'
    await page.evaluate(() => localStorage.setItem('kn_theme', 'light'))
    const setupDisplay = { density: 'compact', guidance: ru ? 'minimal' : 'steps' }
    Object.assign(attempt, { hasActions: true, state: 'completed', setupDisplay })
    const starts: string[] = []
    await page.route('**/v1/me/personalization/attempts*', route => {
      const query = new URL(route.request().url()).search
      starts.push(query)
      if (!query) Object.assign(attempt, { id: 'fresh', hasActions: false, state: 'not-started' })
      return route.fallback()
    })
    await page.route('**/v1/me/personalization/attempts/personal/actions', route => {
      expect(route.request().method()).toBe('GET')
      return route.fulfill({ json: {
        attemptId: attempt.id, revision: 'done', state: 'completed', display: { ...setupDisplay, theme: 'dark' },
        actions: [{ action: 'personal', status: 'succeeded', result: { id: attempt.id } }],
      } })
    })
    await entry.press('Enter')
    const dialog = page.getByRole('dialog')
    const personal = dialog.getByRole('region', { name: ru ? 'Личные настройки' : 'Personal preferences' })
    await expect(personal.getByRole('heading', { level: 4 })).toBeVisible()
    await expect(personal).toHaveClass(/space-y-1/)
    await expect(personal.locator('dd')).toHaveCount(3)
    if (ru) await personal.locator('summary').press('Enter')
    else await expect(personal.getByRole('listitem')).toHaveCount(3)
    await expect(personal).toContainText(ru ? 'Проверьте результаты' : 'Check each result')
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(await page.evaluate(() => localStorage.getItem('kn_theme'))).toBe('light')
    await personal.getByRole('button', { name: ru ? /Использовать тему/ : /on this device/ }).press('Enter')
    await expect(personal.getByRole('status')).toBeFocused()
    expect(await page.evaluate(() => localStorage.getItem('kn_theme'))).toBe('dark')
    await button(page, ru ? 'Начать новую анкету' : 'Start a new questionnaire').press('Enter')
    await expect(heading(page)).toHaveText(ru ? 'С чего начнём?' : 'How would you like to get started?')
    expect(starts).toEqual(['?resumeResults=true', ''])
    expect(writes).toEqual([])
  })
}

test('a lost confirmation and failed read require a separate retry for the pending action', async ({ page }) => {
  const { entry, attempt, writes } = await visit(page, 'en')
  attempt.state = 'in-progress'
  attempt.draft = { intentions: ['ai-agents'] }
  const path = '**/v1/me/personalization/attempts/personal/actions'
  const requests: string[] = []
  const progress = { attemptId: attempt.id, revision: 'locked', state: 'applying', actions: [{ action: 'workspace', status: 'pending' }] }
  await page.route(path, route => {
    requests.push(route.request().method())
    if (requests.length <= 2) return route.abort()
    return route.fulfill({ json: progress })
  })
  await page.route(path + '/step', route => {
    requests.push('step')
    expect(route.request().postDataJSON()).toMatchObject({ revision: 'locked', action: 'workspace', operation: 'run' })
    return route.fulfill({ json: { ...progress, state: 'needs-attention', actions: [{ action: 'workspace', status: 'failed' }] } })
  })
  await entry.press('Enter')
  await button(page, 'Save for review').press('Enter')
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: 'Workspace name' }).fill('My space')
  await button(page, 'Confirm shared change').press('Enter')
  await button(page, 'Apply confirmed changes').press('Enter')
  await expect(dialog.getByRole('alert')).toBeFocused()
  await button(page, 'Retry').press('Enter')
  await expect(dialog.getByText('Waiting to apply.')).toBeVisible()
  expect(requests).toEqual(['POST', 'GET', 'GET'])
  await button(page, 'Retry').press('Enter')
  await expect(dialog.getByRole('alert')).toContainText('New workspace')
  expect(requests).toEqual(['POST', 'GET', 'GET', 'step'])
  expect(writes).toEqual([])
})

test('returning to setup retains keyboard focus or announces a removed result', async ({ page }) => {
  const { entry, attempt, writes } = await visit(page, 'en')
  Object.assign(attempt, { hasActions: true, state: 'needs-attention' })
  const path = '**/v1/me/personalization/attempts/personal/actions'
  let reads = 0
  await page.route(path, route => {
    expect(route.request().method()).toBe('GET')
    const visible = ++reads < 4
    return route.fulfill({ json: {
      attemptId: attempt.id, state: 'needs-attention', revision: 'saved', display: { theme: 'dark' },
      actions: [
        { action: 'workspace', status: 'succeeded', result: visible ? { id: workspaceId, workspaceSlug: 'team' } : undefined },
        { action: 'personal', status: 'succeeded' },
        { action: 'connected-clients', status: 'blocked' },
      ],
    } })
  })
  await entry.press('Enter')
  const dialog = page.getByRole('dialog')
  const link = dialog.getByRole('link', { name: /New workspace/ })
  const retry = button(page, 'Retry')
  const alert = dialog.getByRole('alert')
  await expect(alert).toBeFocused()
  async function refocus() {
    const response = page.waitForResponse(path)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await response
    await expect(retry).toHaveAttribute('aria-disabled', 'false')
  }
  await retry.focus()
  await refocus()
  await expect(retry).toBeFocused()
  await link.focus()
  await refocus()
  await expect(link).toBeFocused()
  await refocus()
  await expect(link).toHaveCount(0)
  await expect(alert).toBeFocused()
  await expect(dialog.getByRole('button', { name: /on this device/ })).toBeVisible()
  expect(writes).toEqual([])
})

test('a plan recovered from a different device cannot reuse local workspace or theme consent', async ({ page }) => {
  const { entry, attempt, writes } = await visit(page, 'en')
  attempt.state = 'in-progress'
  attempt.draft = { intentions: ['ai-agents'] }
  await page.evaluate(() => localStorage.setItem('kn_theme', 'light'))
  const path = '**/v1/me/personalization/attempts/personal/actions'
  await page.route(path, route => {
    if (route.request().method() === 'POST') {
      expect(route.request().postDataJSON()).toMatchObject({ workspaceId: null, workspace: { name: 'First plan' } })
      return route.abort()
    }
    return route.fulfill({ json: {
      attemptId: attempt.id, revision: 'other-device', state: 'applying', actions: [{ action: 'personal', status: 'pending' }],
    } })
  })
  await page.route(path + '/step', route => {
    expect(route.request().postDataJSON()).toEqual({ revision: 'other-device', action: 'personal', operation: 'run' })
    return route.fulfill({ json: {
      attemptId: attempt.id, revision: 'done', state: 'completed', display: { theme: 'dark' }, applyTheme: 'dark',
      actions: [{ action: 'personal', status: 'succeeded', result: { id: 'saved', workspaceSlug: 'other' } }],
    } })
  })
  await entry.press('Enter')
  await button(page, 'Save for review').press('Enter')
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: 'Workspace name' }).fill('First plan')
  await button(page, 'Confirm shared change').press('Enter')
  await button(page, 'Apply confirmed changes').press('Enter')
  await button(page, 'Retry').press('Enter')
  await expect(dialog.getByRole('button', { name: /on this device/ })).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('kn_theme'))).toBe('light')
  expect(writes).toEqual([])
})

test('navigation during a pending refresh wins over restoring a removed link', async ({ page }) => {
  const { entry, attempt } = await visit(page, 'en')
  Object.assign(attempt, { hasActions: true, state: 'completed' })
  const path = '**/v1/me/personalization/attempts/personal/actions'
  const pending = holdResponse()
  let initial = true
  await page.route(path, async route => {
    const result = initial ? { id: workspaceId, workspaceSlug: 'team' } : undefined
    if (!initial) await pending.promise
    initial = false
    return route.fulfill({ json: {
      attemptId: attempt.id, state: 'completed', revision: 'saved', actions: [{ action: 'workspace', status: 'succeeded', result }],
    } })
  })
  await entry.press('Enter')
  const dialog = page.getByRole('dialog')
  const link = dialog.getByRole('link', { name: /New workspace/ })
  await link.focus()
  const request = page.waitForRequest(path)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await request
  try {
    await page.keyboard.press('Tab')
    await expect(button(page, 'Close').first()).toBeFocused()
  } finally {
    pending.release()
  }
  await expect(dialog.getByText(/no longer available/)).toBeVisible()
  await expect(button(page, 'Close').first()).toBeFocused()
})

for (const language of ['en', 'ru'] as const) {
  for (const width of [320, 1280]) {
    test(`Workspace AI · ${language} · ${width}px · accept a goal, recheck a tool and finish manually`, async ({ page }) => {
      await page.setViewportSize({ width, height: 740 })
      const ru = language === 'ru'
      const { entry, attempt, writes } = await visit(page, language, true)
      const dialog = page.getByRole('dialog')
      const endpoint = '**/v1/me/onboarding-ai/personal/workspaces/' + workspaceId
      const provider = { baseUrl: 'https://workspace.example/v1', model: 'team-model', revision: 8 }
      const press = (en: string, russian: string) => button(page, ru ? russian : en).press('Enter')
      let sends = 0
      let confirmations = 0
      let personal = 0
      await page.route('**/v1/me/onboarding-ai/personal', route => {
        personal++
        return route.abort()
      })
      await page.route(endpoint, route => route.fulfill({ json: { provider, answers: [] } }))
      await page.route(endpoint + '/review', route => {
        const { text, kind } = route.request().postDataJSON()
        const data = JSON.stringify({ text, answers: [] })
        return route.fulfill({ json: { ...provider, nonce: kind ?? 'goal', data } })
      })
      await page.route(endpoint + '/send', route => {
        const body = route.request().postDataJSON()
        expect(body).toMatchObject({ revision: 8, nonce: body.kind ?? 'goal', sendOnce: true })
        sends++
        if (sends === 3) return route.abort('internetdisconnected')
        if (sends === 4) return route.fulfill({ json: { status: 'unavailable' } })
        const proposal = body.kind === 'tool' ? { capabilityId: 'search' } : { goal: 'research' }
        return route.fulfill({ json: { status: 'suggested', ...proposal } })
      })
      await page.route(endpoint + '/confirm', route => {
        const body = route.request().postDataJSON()
        confirmations++
        if (body.capabilityId) {
          expect(body).toEqual({ nonce: 'tool', accept: true, capabilityId: 'search' })
          return route.fulfill({ status: 409, json: {} })
        }
        expect(body).toEqual({ nonce: 'goal', accept: true, goal: 'research' })
        attempt.draft.intentions = ['research']
        attempt.revision = 'confirmed'
        return route.fulfill({ json: attempt })
      })
      await entry.press('Enter')
      await press('Quick', 'Быстро')
      await press('Get help choosing a goal', 'Помочь с выбором цели')
      const send = async () => {
        await dialog.getByRole('textbox').fill('Research')
        await press('Review data', 'Проверить данные')
        await expect(dialog.locator('pre')).toHaveText('{"text":"Research","answers":[]}')
        await expect(dialog.getByText(/workspace.example.*team-model/).last()).toBeVisible()
        await press('Send once', 'Отправить один раз')
      }
      await send()
      await expect(dialog.getByText(/Suggested goal|Предложенная цель/)).toBeFocused()
      expect(attempt.draft).toEqual({})
      await page.keyboard.press('Tab')
      const accept = button(page, ru ? 'Добавить в черновик' : 'Add to my draft')
      await expect(accept).toBeFocused()
      await expect(accept).toHaveCSS('outline-style', 'solid')
      await page.keyboard.press('Enter')
      await expect(dialog.getByText(/Added to your draft|Добавлено в черновик/)).toBeFocused()
      await expect(question(page, 'intentions').getByRole('checkbox', { checked: true })).toHaveCount(1)
      await press('Next', 'Вперёд')
      await press('Get help choosing a tool', 'Помочь с выбором инструмента')
      await send()
      await expect(dialog.getByText(/Suggested tool|Предложенный инструмент/)).toBeFocused()
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      expect(attempt.draft).toEqual({ intentions: ['research'] })
      await accept.press('Enter')
      for (let i = 0; i < 3; i++) {
        if (i) await send()
        await expect(dialog.getByRole('alert')).toBeFocused()
        await expect(dialog.getByRole('alert')).toHaveCSS('outline-style', 'solid')
        await expect(accept).toHaveCount(0)
      }
      await press('Continue without AI', 'Продолжить без ИИ')
      await press('Next', 'Вперёд')
      await press('Save for review', 'Сохранить для проверки')
      await expect.poll(() => attempt.state).toBe('ready-for-review')
      expect(attempt.draft).toEqual({ intentions: ['research'] })
      expect({ sends, confirmations, personal, writes }).toEqual({ sends: 4, confirmations: 2, personal: 0, writes: [] })
    })
  }
}
