import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base, type Page } from '@playwright/test'
import {
  BUILTIN_QUESTIONNAIRE_V1, evaluateQuestionnaire, parseQuestionnaire, type QuestionnaireAttemptResponse,
} from '@knowledge/contracts/onboarding'

// The production web server does not serve test modules. Mount the form
// in a production build on a worker-local origin, outside the deployed application.
const test = base.extend<object, { fixtureOrigin: string }>({
  fixtureOrigin: [async ({}, use) => {
    const { build, preview } = await import('vite')
    const root = fileURLToPath(new URL('../', import.meta.url))
    const outDir = await mkdtemp(join(tmpdir(), 'questionnaire-'))
    const config = { root, logLevel: 'error' as const }
    try {
      await build({
        ...config,
        build: {
          outDir, cssCodeSplit: false, rolldownOptions: {
            input: join(root, 'e2e/fixtures/questionnaire.js'),
            output: { entryFileNames: 'fixture.js', assetFileNames: '[name][extname]' },
          },
        },
      })
      const server = await preview({ ...config, build: { outDir }, preview: { host: '127.0.0.1', port: 0, proxy: {} } })
      try {
        const address = server.httpServer.address()
        if (!address || typeof address === 'string') throw new Error('Missing questionnaire fixture port')
        await use('http://127.0.0.1:' + address.port)
      } finally {
        await server.close()
      }
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  }, { scope: 'worker' }],
  baseURL: async ({ fixtureOrigin }, use) => use(fixtureOrigin),
})

type Attempt = QuestionnaireAttemptResponse
type Patch = Pick<Attempt, 'depth' | 'cursor' | 'revision'> & {
  action: 'save' | 'review' | 'skip'
  changes: Record<string, string | string[] | null>
}

// Exercise an immutable publication, including a required conditional branch
// and audience hints not present in the small v1 example.
const form = parseQuestionnaire({
  ...BUILTIN_QUESTIONNAIRE_V1,
  questions: BUILTIN_QUESTIONNAIRE_V1.questions.map(q => ({
    ...q, required: q.type === 'scale' || q.type === 'multiselect', audience: q.type === 'text' ? 'workspace' : 'personal',
  })),
})!

async function mount(page: Page, language = 'en', overrides: Partial<Attempt> = {}) {
  const attempt: Attempt = {
    id: 'one', revision: 'r0', depth: 'guided', state: 'not-started', updatedAt: '', projectId: null, workspaceId: null,
    form, quick: ['intentions', 'git-interest'], draft: {}, active: [], missing: [], unavailable: [], cursor: null, ...overrides,
  }
  const patches: Patch[] = []
  let fail = false
  await page.route('**/questionnaire-test', route => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><html lang="${language}"><body><div id="form" data-scope="${attempt.workspaceId ?? ''}" data-project="${attempt.projectId ?? ''}"></div><link rel="stylesheet" href="/style.css"><script type="module" src="/fixture.js"></script></body></html>`,
  }))
  const prefix = attempt.workspaceId ? '/workspaces/' + attempt.workspaceId : ''
  await page.route('**/v1/me/personalization/**', async route => {
    const url = new URL(route.request().url())
    const suffix = route.request().method() === 'POST' ? '' : '/' + attempt.id
    expect(url.pathname).toBe('/api/v1/me/personalization' + prefix + '/attempts' + suffix)
    expect(url.searchParams.get('projectId')).toBe(attempt.projectId)
    const req = route.request()
    if (req.method() === 'PATCH') {
      const patch = req.postDataJSON() as Patch
      patches.push(patch)
      if (fail) {
        fail = false
        return route.fulfill({ status: 503 })
      }
      if (patch.revision !== attempt.revision) return route.fulfill({ status: 409 })
      for (const [id, value] of Object.entries(patch.changes)) {
        if (value === null) delete attempt.draft[id]
        else attempt.draft[id] = value
      }
      attempt.cursor = patch.cursor
      attempt.depth = patch.depth
      attempt.revision = 'r' + patches.length
      attempt.state = patch.action === 'save' ? 'in-progress' : 'ready-for-review'
      if (patch.action === 'skip') attempt.state = 'skipped'
    }
    const projection = evaluateQuestionnaire(attempt.form, attempt.draft, attempt)
    if (!projection.ok) throw Error('Invalid draft')
    expect(attempt.cursor === null || projection.active.includes(attempt.cursor)).toBeTruthy()
    if (attempt.state === 'ready-for-review') expect(projection.missing).toEqual([])
    attempt.active = projection.active
    attempt.missing = projection.missing
    await route.fulfill({ json: attempt })
  })
  await page.route('**/v1/me/onboarding-ai/*', route => route.fulfill({ json: { provider: null, answers: [] } }))
  await page.goto('/questionnaire-test')
  await expect(page.getByRole('heading')).toBeFocused()
  return { attempt, patches, failNext: () => { fail = true } }
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

test('keyboard, ranked goals, conditional requirements, depth switch and editable review', async ({ page }) => {
  const { attempt } = await mount(page)
  await page.keyboard.press('Tab')
  await expect(button(page, 'Guided (recommended)')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { name: 'Your goals' })).toBeFocused()
  await button(page, 'Next').press('Enter')
  await expect(page.getByRole('alert')).toHaveText('Choose an answer to continue.')
  await expect(page.getByRole('checkbox').first()).toBeFocused()
  await page.keyboard.press('Space')
  await page.getByRole('checkbox', { name: 'Develop software' }).press('Space')
  await page.getByRole('radio', { name: 'Develop software' }).press('Space')
  await button(page, 'Next').press('Enter')
  await expect(page.getByRole('radio')).toHaveCount(4)
  await page.getByRole('radio', { name: 'Essential' }).press('Space')
  await button(page, 'Next').press('Enter')
  await expect(page.getByRole('radio')).toHaveCount(5)
  await button(page, 'Next').press('Enter')
  await expect(page.getByRole('radio').first()).toBeFocused()
  await button(page, 'Guided · Change path').press('Enter')
  await button(page, 'Quick').press('Enter')
  await button(page, 'Next').press('Enter')
  await button(page, 'Next').press('Enter')
  await expect(page.getByRole('heading', { name: 'Review your answers' })).toBeFocused()
  await expect(page.getByText('How familiar are you with Git?')).toHaveCount(0)
  await expect(page.getByText('Develop software · Organize my notes')).toBeVisible()
  await button(page, 'Back').press('Enter')
  await button(page, 'Back').press('Enter')
  await page.getByRole('checkbox', { name: 'Develop software' }).press('Space')
  await button(page, 'Next').press('Enter')
  await expect(page.getByText('Essential')).toHaveCount(0)
  await page.getByRole('button', { name: /Edit answer/ }).press('Enter')
  await expect(page.getByRole('checkbox').first()).toBeFocused()
  await button(page, 'Next').press('Enter')
  await button(page, 'Save for review').press('Enter')
  await expect(page.locator('body')).toHaveAttribute('data-reviewed', /one\/r/)
  expect(attempt.draft).toEqual({ intentions: ['personal-knowledge'], 'git-interest': 'essential' })
  expect(attempt.active).toEqual(['intentions'])
})

test('Explore closes a private attempt without answers', async ({ page }) => {
  const { patches } = await mount(page)
  await button(page, 'Explore on my own').click()
  await expect(page.locator('body')).toHaveAttribute('data-skipped', 'true')
  expect(patches).toEqual([{ revision: 'r0', depth: 'explore', cursor: null, action: 'skip', changes: {} }])
})

test('phone in Russian, retry with the last revision, skip, resume and restore hidden edits', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 650 })
  const { patches, failNext, attempt } = await mount(page, 'ru', {
    state: 'in-progress', cursor: 'responsibilities', draft: { intentions: ['research'] },
  })
  await expect(page.getByText(/Для участников рабочего пространства/)).toBeVisible()
  const text = page.getByRole('textbox')
  failNext()
  await text.fill('Исследования')
  await expect(page.getByRole('alert')).toContainText('Не удалось')
  await expect(text).toHaveValue('Исследования')
  await button(page, 'Повторить').press('Enter')
  await expect(page.getByRole('status')).toHaveText('Сохранено')
  expect(patches[1]).toEqual(patches[0])
  await button(page, 'Пропустить').click()
  await expect(page.getByText('Исследования', { exact: true })).toBeVisible()
  await button(page, 'Подробно · Изменить режим').click()
  await button(page, 'Быстро').click()
  await button(page, 'Вперёд').click()
  await expect(page.getByText('Исследования', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('status')).toHaveText('Сохранено')
  expect(attempt.depth).toBe('quick')
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Проверьте ответы' })).toBeFocused()
  await button(page, 'Быстро · Изменить режим').click()
  await button(page, 'Подробно (рекомендуем)').click()
  await button(page, 'Вперёд').click()
  await expect(text).toHaveValue('Исследования')
  await expect(page.getByRole('heading')).toBeFocused()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
})

test('stale draft requires explicit per-answer choices including clears, with responsive comparisons', async ({ page }) => {
  const { patches, attempt } = await mount(page, 'en', {
    state: 'in-progress', cursor: 'responsibilities', draft: { intentions: ['research'], responsibilities: 'Before' },
  })
  attempt.revision = 'other'
  attempt.draft = { intentions: ['team-knowledge'] }
  await page.getByRole('textbox').fill('My latest edit')
  await expect(page.getByRole('heading', { name: 'Choose which edits to keep' })).toBeFocused()
  await expect(button(page, 'Continue')).toBeDisabled()
  await expect(page.getByText('No answer')).toBeVisible()
  const radios = page.getByRole('radio')
  await expect(radios).toHaveCount(4)
  const positions = () => radios.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().x))
  const desktop = await positions()
  expect(desktop[0]).toBeLessThan(desktop[1]!)
  await page.setViewportSize({ width: 340, height: 640 })
  const phone = await positions()
  expect(phone[0]).toBe(phone[1])
  await radios.nth(1).press('Space')
  await expect(button(page, 'Continue')).toBeDisabled()
  await radios.nth(2).press('Space')
  expect(patches).toHaveLength(1)
  await button(page, 'Continue').press('Enter')
  await expect(page.getByRole('status')).toHaveText('Saved')
  expect(patches[1]).toMatchObject({ revision: 'other', changes: { responsibilities: 'My latest edit' } })
  expect(attempt.draft.intentions).toEqual(['team-knowledge'])
})

async function mountTools(page: Page) {
  const git = form.questions[1]!
  const scale = form.questions[2]!
  const extended = parseQuestionnaire({
    ...form, version: 2,
    questions: [
      form.questions[0],
      ...['git-remote', 'api-testing', 'api-reference', 'search', 'page-comments'].map(id => ({
        ...git, id, key: 'interests.' + id, when: undefined, prompt: { en: id, ru: id },
      })),
      { ...scale, key: 'experience.collaboration', id: 'collaboration', prompt: { en: 'Working together', ru: 'Общая работа' },
        when: { questionId: 'page-comments', op: 'equals', value: 'interested' } },
    ],
  })!
  await mount(page, 'en', { form: extended, unavailable: ['api-testing'], state: 'in-progress',
    cursor: 'git-remote', draft: { intentions: ['team-knowledge'] } })
}

test('clearing a tool outside the short list keeps keyboard focus visible', async ({ page }) => {
  await mountTools(page)
  const extra = page.getByRole('group', { name: 'api-reference' })
  await button(page, 'Browse all tools').press('Enter')
  await extra.getByRole('radio', { name: 'Interested' }).press('Space')
  await button(page, 'Show fewer').press('Enter')
  await extra.getByRole('button', { name: 'Clear' }).press('Enter')
  await expect(extra).toHaveCount(0)
  await expect(page.getByRole('heading')).toBeFocused()
  const suggested = page.getByRole('group', { name: 'page-comments' })
  await suggested.getByRole('radio', { name: 'Later' }).press('Space')
  await suggested.getByRole('button', { name: 'Clear' }).press('Enter')
  await expect(suggested.getByRole('radio').first()).toBeFocused()

  await button(page, 'Browse all tools').press('Enter')
  for (const choice of await page.getByRole('radio', { name: 'Later' }).all()) await choice.press('Space')
  await button(page, 'Show fewer').press('Enter')
  await expect(button(page, 'Browse all tools')).toHaveCount(0)
  await expect(page.getByRole('heading')).toBeFocused()
})

test('tailored tools, browse all available tools and conditional Guided collaboration', async ({ page }) => {
  await mountTools(page)
  await expect(page.getByText('page-comments')).toBeVisible()
  await expect(page.getByText('api-reference')).toHaveCount(0)
  await button(page, 'Browse all tools').click()
  await expect(page.getByText('api-reference')).toBeVisible()
  await expect(page.getByText('api-testing')).toHaveCount(0)
  await page.getByRole('group', { name: 'page-comments' }).getByRole('radio', { name: 'Interested' }).click()
  await button(page, 'Next').click()
  await expect(page.getByText('Working together')).toBeVisible()
  await button(page, 'Back').click()
  await page.getByRole('group', { name: 'page-comments' }).getByRole('radio', { name: 'Later' }).click()
  await button(page, 'Next').click()
  await expect(page.getByRole('heading', { name: 'Review your answers' })).toBeFocused()
  await expect(page.getByText('Working together')).toHaveCount(0)
})

test('slow saves serialize newer changes and navigation behind the acknowledged revision', async ({ page }) => {
  const { attempt, patches } = await mount(page, 'en', {
    state: 'in-progress', cursor: 'responsibilities', draft: { intentions: ['research'] },
  })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const started = page.waitForRequest('**/attempts/one')
  await page.route('**/attempts/one', async route => {
    await gate
    await route.fallback()
  }, { times: 1 })
  await page.getByRole('textbox').fill('First edit')
  await started
  await page.getByRole('textbox').fill('Final edit')
  await button(page, 'Next').click()
  await expect(page.getByRole('status')).toHaveText('Saving…')
  expect(patches).toHaveLength(0)
  release()
  await expect(page.getByRole('status')).toHaveText('Saved')
  expect(patches.map(p => p.revision)).toEqual(['r0', 'r1'])
  expect(attempt.cursor).toBeNull()
  expect(attempt.draft.responsibilities).toBe('Final edit')
})

test('a second race cannot replay a resolution over a newer answer', async ({ page }) => {
  const { attempt, patches } = await mount(page, 'en', {
    state: 'in-progress', cursor: 'responsibilities', draft: { intentions: ['research'] },
  })
  attempt.revision = 'other'
  await page.getByRole('textbox').fill('Local')
  await page.getByRole('radio', { name: /This device/ }).click()
  attempt.revision = 'newer'
  attempt.draft.responsibilities = 'Updated again'
  await button(page, 'Continue').click()
  await expect(page.getByText('Updated again')).toBeVisible()
  await expect(button(page, 'Continue')).toBeDisabled()
  await page.getByRole('radio', { name: /Latest saved/ }).click()
  await button(page, 'Continue').click()
  await expect(page.getByRole('textbox')).toHaveValue('Updated again')
  expect(patches.map(p => p.revision)).toEqual(['r0', 'other'])
})

test('erasure stops recovery without opening or recreating an attempt', async ({ page }) => {
  const { attempt, patches } = await mount(page, 'en', {
    state: 'in-progress', cursor: 'responsibilities', draft: { intentions: ['research'] },
  })
  attempt.revision = 'erased'
  await page.route('**/attempts/one', route => {
    if (route.request().method() === 'GET') return route.fulfill({ status: 404 })
    return route.fallback()
  })
  await page.getByRole('textbox').fill('Unsaved answer')
  await expect(page.getByRole('heading', { name: 'This draft is no longer editable' })).toBeFocused()
  await expect(page.getByRole('button')).toHaveCount(0)
  expect(patches).toHaveLength(1)
})

test('project context stays on start, autosave and stale recovery', async ({ page }) => {
  const workspaceForm = parseQuestionnaire({
    version: 1, scope: 'person-in-workspace', questions: [{ ...form.questions[1], when: undefined }],
  })!
  const { attempt } = await mount(page, 'en', {
    form: workspaceForm, workspaceId: 'workspace', projectId: 'project', state: 'in-progress', cursor: 'git-interest',
  })
  attempt.revision = 'remote'
  attempt.draft = { 'git-interest': 'later' }
  await page.getByRole('radio', { name: 'Interested' }).click()
  await page.getByRole('radio', { name: /This device/ }).click()
  await button(page, 'Continue').click()
  await expect(page.getByRole('status')).toHaveText('Saved')
  expect(attempt.draft['git-interest']).toBe('interested')
})

test('text uses the contract limits, rejects invalid edits and explicitly clears an answer', async ({ page }) => {
  const { patches } = await mount(page, 'en', {
    state: 'in-progress', cursor: 'responsibilities', draft: { intentions: ['research'], responsibilities: 'Writer' },
  })
  const text = page.getByRole('textbox')
  await expect(text).toHaveAttribute('maxlength', '500')
  await text.evaluate(element => {
    (element as HTMLTextAreaElement).value = 'Invalid\u0000'
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(text).toHaveValue('Writer')
  expect(patches).toHaveLength(0)
  await text.fill('   ')
  await expect(page.getByRole('status')).toHaveText('Saved')
  expect(patches[0]?.changes).toEqual({ responsibilities: null })
})

for (const action of ['skip', 'review'] as const) {
  test('retry recognizes a committed ' + action + ' after a lost reply', async ({ page }) => {
    const { attempt, patches } = await mount(page, 'en', action === 'skip' ? {} : {
      state: 'in-progress', depth: 'quick', draft: { intentions: ['personal-knowledge'] },
    })
    await page.route('**/attempts/one', route => {
      const patch = route.request().postDataJSON() as Patch
      expect(patch.action).toBe(action)
      attempt.depth = patch.depth
      attempt.revision = 'committed'
      attempt.state = action === 'skip' ? 'skipped' : 'ready-for-review'
      return route.abort()
    }, { times: 1 })
    await button(page, action === 'skip' ? 'Explore on my own' : 'Save for review').press('Enter')
    await expect(button(page, 'Retry')).toBeFocused()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    await page.route('**/attempts/one', async route => {
      await gate
      await route.fallback()
    }, { times: 1 })
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading')).toBeFocused()
    release()
    if (action === 'skip') await expect(page.locator('body')).toHaveAttribute('data-skipped', 'true')
    else await expect(page.locator('body')).toHaveAttribute('data-reviewed', 'one/committed')
    await expect(page.getByRole('heading')).toBeFocused()
    expect(patches.map(p => p.revision)).toEqual(['r0'])
  })
}

async function changeContext(page: Page, workspaceId?: string) {
  await page.evaluate(id => {
    window.dispatchEvent(new CustomEvent('questionnaire-context', { detail: id ? { workspaceId: id } : null }))
  }, workspaceId)
  if (workspaceId) await expect(button(page, 'Quick')).toBeVisible()
}

test('switching context preserves failed edits and conflicts, subject to renewed access', async ({ page }) => {
  const { attempt, patches, failNext } = await mount(page, 'en', {
    state: 'in-progress', cursor: 'responsibilities', draft: { intentions: ['research'] },
  })
  await page.route('**/workspaces/other/attempts', route => route.fulfill({
    json: { ...attempt, workspaceId: 'other', id: 'two', cursor: null, state: 'not-started', draft: {} },
  }))
  const field = page.getByRole('textbox')
  failNext()
  await field.fill('Private edit')
  await expect(button(page, 'Retry')).toBeVisible()
  await expect(field).toBeFocused()
  await changeContext(page, 'other')
  await expect(field).toHaveCount(0)
  await changeContext(page)
  await expect(field).toHaveValue('Private edit')
  await button(page, 'Retry').press('Enter')
  await expect(page.getByRole('status')).toHaveText('Saved')
  expect(patches[1]).toEqual(patches[0])

  attempt.revision = 'other-device'
  attempt.draft.responsibilities = 'Remote edit'
  await field.fill('New edit')
  await expect(button(page, 'Continue')).toBeDisabled()
  await changeContext(page, 'other')
  await expect(page.getByText('New edit')).toHaveCount(0)
  await changeContext(page)
  await expect(page.getByText('Remote edit')).toBeVisible()
  await expect(page.getByText('New edit')).toBeVisible()
  await page.getByRole('radio', { name: /This device/ }).press('Space')
  await button(page, 'Continue').press('Enter')
  await expect(page.getByRole('status')).toHaveText('Saved')
  expect(patches.at(-1)).toMatchObject({ revision: 'other-device', changes: { responsibilities: 'New edit' } })

  await button(page, 'Next').click()
  await expect(field).toBeVisible()
  failNext()
  await field.fill('No longer available')
  await expect(button(page, 'Retry')).toBeVisible()
  await changeContext(page, 'other')
  await page.route('**/attempts/one', route => route.fulfill({ status: 404 }))
  await changeContext(page)
  await expect(page.getByRole('heading', { name: 'This draft is no longer editable' })).toBeFocused()
  await expect(field).toHaveCount(0)
  await expect(page.getByRole('button')).toHaveCount(0)
})

for (const locale of ['en', 'ru']) {
  for (const width of [320, 1280]) {
    test(`Optional AI · ${locale} · ${width}px · review, edit, decline and send exactly once`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 })
      const { attempt } = await mount(page, locale)
      const provider = { baseUrl: 'https://provider.example/v1', model: 'mock-model', revision: 7 }
      const answers = [{ key: 'responsibilities', value: 'Editor' }]
      const sends: object[] = []
      await page.route('**/v1/me/onboarding-ai/one', route => route.fulfill({ json: { provider, answers } }))
      await page.route('**/v1/me/onboarding-ai/one/review', route => {
        const { text, keys } = route.request().postDataJSON()
        const data = JSON.stringify({ text, answers: keys.length ? answers : [] })
        return route.fulfill({ json: { ...provider, data, nonce: 'reviewed' } })
      })
      await page.route('**/v1/me/onboarding-ai/one/send', route => {
        sends.push(route.request().postDataJSON())
        return route.fulfill({ json: sends.length === 1 ? { status: 'budget' } : { status: 'suggested', goal: 'personal-knowledge' } })
      })
      const press = (name: RegExp) => page.getByRole('button', { name }).press('Enter')
      const open = /Get help choosing|Помочь с выбором/
      const preview = /Review data|Проверить данные/
      const decline = /Continue without AI|Продолжить без ИИ/
      const send = /Send once|Отправить один раз/
      await press(/Guided|Подробно/)
      await press(open)
      const text = page.getByRole('textbox')
      await expect(text).toBeFocused()
      expect(await text.evaluate(el => getComputedStyle(el).outlineStyle)).toBe('solid')
      await text.fill('Draft 1')
      await page.keyboard.press('Tab')
      await page.keyboard.press('Space')
      await press(preview)
      await expect(page.locator('pre')).toHaveText(JSON.stringify({ text: 'Draft 1', answers }))
      await expect(page.getByText(/provider.example.*mock-model/).last()).toBeVisible()
      await press(/^(Edit|Редактировать)$/)
      await expect(text).toBeFocused()
      await text.fill('Changed')
      await page.getByRole('checkbox', { name: /Editor/ }).uncheck()
      await press(preview)
      await expect(page.locator('pre')).toHaveText('{"text":"Changed","answers":[]}')
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      await press(decline)
      await expect(page.getByRole('button', { name: open })).toBeFocused()
      expect(sends).toEqual([])
      await press(open)
      await expect(text).toHaveValue('')
      await text.fill('Send this')
      await press(preview)
      await press(send)
      await expect(page.getByRole('alert')).toBeFocused()
      await expect(page.getByRole('alert')).toHaveText(/budget|Бюджет/)
      expect(sends).toEqual([{ text: 'Send this', keys: [], revision: 7, attemptRevision: attempt.revision, nonce: 'reviewed', sendOnce: true }])
      await expect(page.getByRole('button', { name: send })).toHaveCount(0)
      await press(preview)
      await press(send)
      await expect(page.getByText(/Suggested goal|Предложенная цель/)).toBeFocused()
      expect(attempt.draft).toEqual({})
      await page.getByRole('checkbox').first().press('Space')
      await press(/^(Next|Вперёд)$/)
      await expect(page.getByRole('heading')).toBeFocused()
      expect(sends).toHaveLength(2)
    })
  }
}
