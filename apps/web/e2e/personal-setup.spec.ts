import { expect, test, type Page } from '@playwright/test'
import { BUILTIN_QUESTIONNAIRE_V2 as form } from '@knowledge/contracts/onboarding/builtin'
import type { QuestionnaireAttemptResponse } from '@knowledge/contracts'

const destination = '/settings/profile?from=mail#contact'
const proceed = /Continue to destination|Перейти по ссылке/
const decline = /Don’t ask again|Больше не спрашивать/
const workspaceId = '962e7f2c-0dfc-49cc-998e-e4d7ed696132'

function fixture() {
  const me = {
    userId: 'eb419d3f-5303-4523-90fa-0766da950759', email: 'writer@example.test', displayName: 'Writer', mode: 'session', isAdmin: false,
    emailVerified: true, emailVerificationRequired: true, notesEnabled: true, memberships: [] as object[],
  }
  const attempt: QuestionnaireAttemptResponse = {
    id: 'private', revision: 'r0', state: 'not-started', depth: 'guided', draft: {}, cursor: null,
    workspaceId: null, projectId: null, form, updatedAt: '', active: [], missing: [], unavailable: [],
    quick: form.questions.filter(q => q.key === 'goals' || q.type === 'choice').map(q => q.id),
  }
  const state = { setupOfferDeclined: false, rosterUnavailable: false }
  const calls = { reads: 0, starts: 0, writes: 0, scoped: [] as string[] }
  async function visit(page: Page, language = 'en', url = destination) {
    await page.addInitScript(lang => {
      document.addEventListener('readystatechange', () => {
        document.querySelector('#app')?.replaceChildren()
        delete (window as Window & { __PINIA__?: unknown }).__PINIA__
        document.documentElement.lang = lang
      }, { once: true })
    }, language)
    await page.routeWebSocket('**/v1/events/ws*', () => {})
    await page.route('**/v1/**', route => {
      const req = route.request()
      const path = new URL(req.url()).pathname.split('/v1/')[1]!
      if (path === 'me') return route.fulfill({ json: me })
      if (path === 'me/personalization/attempts' && req.method() === 'GET') {
        calls.reads++
        const { id, revision } = attempt
        const attempts = calls.starts ? [{ id, revision, state: attempt.state }] : []
        return route.fulfill({ json: { setupOfferDeclined: state.setupOfferDeclined, attempts } })
      }
      if (path === 'me/personalization/attempts' && req.method() === 'POST') {
        calls.starts++
        return route.fulfill({ json: attempt })
      }
      if (path === 'me/personalization/attempts/private' && req.method() === 'PATCH') {
        const patch = req.postDataJSON()
        expect(patch.revision).toBe(attempt.revision)
        attempt.revision = 'r' + ++calls.writes
        attempt.depth = patch.depth
        attempt.cursor = patch.cursor ?? null
        Object.assign(attempt.draft, patch.changes)
        attempt.state = patch.action === 'skip' ? 'skipped' : 'in-progress'
        return route.fulfill({ json: attempt })
      }
      if (path === 'me/personalization/setup-offer' && req.method() === 'PUT') {
        expect(req.postDataJSON()).toEqual({ expectedUserId: me.userId })
        state.setupOfferDeclined = true
        return route.fulfill({ json: { setupOfferDeclined: true } })
      }
      if (path === 'workspaces' && state.rosterUnavailable) return route.fulfill({ status: 503, json: {} })
      if (path === 'auth/sso/exchange') return route.fulfill({ json: { me, returnTo: destination } })
      if (path === 'me/onboarding-ai/preview') return route.fulfill({ json: { provider: null } })
      if (req.method() !== 'GET' || /^(workspaces|projects|documents|me\/permissions|me\/voice-profile)/.test(path)) calls.scoped.push(path)
      const replies: Record<string, unknown> = {
        'me/workspace-discovery': { workspaces: [] }, notes: { notes: [], nextCursor: null },
        workspaces: { workspaces: [{ workspaceId, name: 'Team', slug: 'team' }] },
        [`workspaces/${workspaceId}/features`]: { workspaceId, purposeAsked: false, disabled: [] },
        [`workspaces/${workspaceId}/editing-policy`]: { publishMode: { effective: 'review' }, historyAudience: { effective: 'everyone' } },
        'me/permissions': { 'workspace:admin': true, 'workspace:view': true }, 'documents/tree': { roots: [] },
      }
      return route.fulfill({ json: replies[path] ?? { items: [], sessions: [], projects: [], counts: {}, entries: [], unread: 0 } })
    })
    await page.goto(url)
  }
  return { me, attempt, calls, visit, state }
}

for (const lang of ['en', 'ru']) {
  for (const width of [320, 1280]) {
    test(`optional setup, cancellation and access retry by keyboard · ${lang} at ${width}`, async ({ page }, info) => {
      const { visit, calls } = fixture()
      await page.setViewportSize({ width, height: 720 })
      await visit(page, lang)
      await expect(page.getByRole('heading', { level: 1 })).toBeFocused()
      await page.keyboard.press('Tab')
      const next = page.getByRole('button', { name: proceed })
      await expect(next).toBeFocused()
      expect(await next.evaluate(el => el.matches(':focus-visible'))).toBe(true)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      await page.screenshot({ path: info.outputPath('offer.png') })
      await page.keyboard.press('Tab')
      await expect(page.getByRole('button', { name: /Personalize now|Настроить сейчас/ })).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(page.getByRole('button', { name: decline })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(page.getByRole('alertdialog')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.getByRole('alertdialog')).toHaveCount(0)
      await page.route('**/v1/me', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
      await next.press('Enter')
      await expect(page.getByRole('alert')).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(next).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(page).toHaveURL(destination)
      await expect(page.locator('#kn-display-name')).toHaveValue('Writer')
      expect(calls).toEqual({ reads: 1, starts: 0, writes: 0, scoped: [] })
    })
  }
}

test('a saved draft resumes on another device without applying answers', async ({ page, browser, baseURL }) => {
  const { visit, calls } = fixture()
  await visit(page)
  await page.getByRole('button', { name: 'Personalize now' }).press('Enter')
  await page.getByRole('button', { name: 'Quick', exact: true }).press('Enter')
  await page.getByRole('checkbox').first().press('Space')
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const second = await browser.newPage({ baseURL })
  try {
    await visit(second, 'ru')
    await second.getByRole('button', { name: 'Продолжить настройку' }).press('Enter')
    await expect(second.getByRole('heading', { name: 'Ваши цели' })).toBeFocused()
    await expect(second.getByRole('checkbox').first()).toBeChecked()
    await second.keyboard.press('Escape')
    await second.getByRole('button', { name: proceed }).press('Enter')
    await expect(second).toHaveURL(destination)
    expect(calls.scoped).toEqual([])
    expect(calls.writes).toBe(2)
  } finally {
    await second.close()
  }
})

test('a failed decline keeps the offer usable without changing the questionnaire', async ({ page }) => {
  const { visit, state, calls } = fixture()
  await visit(page)
  await page.route('**/v1/me/personalization/setup-offer', route => route.fulfill({ status: 503, json: {} }))
  await page.getByRole('button', { name: decline }).press('Enter')
  await page.getByRole('alertdialog').getByRole('button', { name: decline }).press('Enter')
  await expect(page.getByRole('alert')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: proceed })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(destination)
  expect(state.setupOfferDeclined).toBe(false)
  expect(calls).toEqual({ reads: 1, starts: 0, writes: 0, scoped: [] })
})

test('a confirmed decline survives a new browser and leaves manual setup available', async ({ page, browser, baseURL }) => {
  const { visit, calls, attempt, state } = fixture()
  await visit(page)
  await page.getByRole('button', { name: decline }).press('Enter')
  await page.getByRole('alertdialog').getByRole('button', { name: decline }).press('Enter')
  await expect(page).toHaveURL(destination)
  expect(state.setupOfferDeclined).toBe(true)
  expect(attempt.state).toBe('not-started')
  const second = await browser.newPage({ baseURL })
  try {
    await visit(second)
    await expect(second.getByRole('button', { name: 'Personal setup questionnaire' })).toBeVisible()
    await expect(second).toHaveURL(destination)
    expect(calls).toEqual({ reads: 2, starts: 0, writes: 0, scoped: [] })
  } finally {
    await second.close()
  }
})

test('declining offers preserves a saved draft for manual resume on another device', async ({ page, browser, baseURL }) => {
  const { visit, calls, attempt, state } = fixture()
  await visit(page)
  await page.getByRole('button', { name: 'Personalize now' }).press('Enter')
  await page.getByRole('button', { name: 'Quick', exact: true }).press('Enter')
  await page.getByRole('checkbox').first().press('Space')
  await expect(page.getByRole('dialog').getByRole('status')).toHaveText('Saved')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('button', { name: 'Resume setup' })).toBeVisible()
  const saved = structuredClone(attempt)
  await page.getByRole('button', { name: decline }).press('Enter')
  await page.getByRole('alertdialog').getByRole('button', { name: decline }).press('Enter')
  await expect(page).toHaveURL(destination)
  expect(state.setupOfferDeclined).toBe(true)
  expect(attempt).toEqual(saved)
  expect(calls.starts).toBe(1)
  const second = await browser.newPage({ baseURL })
  try {
    await visit(second)
    await second.getByRole('button', { name: 'Personal setup questionnaire' }).press('Enter')
    await expect(second.getByRole('dialog').getByRole('checkbox').first()).toBeChecked()
    expect(attempt).toEqual(saved)
    expect(calls.writes).toBe(2)
  } finally {
    await second.close()
  }
})

test('Explore ends one attempt and leaves later offers available', async ({ page }) => {
  const { visit, attempt, state } = fixture()
  await visit(page)
  const start = page.getByRole('button', { name: 'Personalize now' })
  await start.press('Enter')
  await page.getByRole('button', { name: 'Explore on my own' }).press('Enter')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByRole('button', { name: proceed }).press('Enter')
  await expect(page).toHaveURL(destination)
  expect(attempt.state).toBe('skipped')
  expect(state.setupOfferDeclined).toBe(false)
  await page.reload()
  await expect(start).toBeVisible()
})

test('automatic continuation after declining offers can retry a failed workspace lookup', async ({ page }) => {
  const { visit, state, me } = fixture()
  state.setupOfferDeclined = true
  state.rosterUnavailable = true
  me.memberships = [{ workspaceId, role: 'admin' }]
  await visit(page)
  await expect(page.getByRole('alert')).toBeFocused()
  state.rosterUnavailable = false
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Retry' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL('/team' + destination)
  await expect(page.locator('#kn-display-name')).toHaveValue('Writer')
})

test('required verification first, then a revoked Notes switch returns safely to access setup', async ({ page }) => {
  const { me, visit, calls } = fixture()
  me.emailVerified = false
  await visit(page, 'en', '/notes?from=mail#here')
  const check = page.getByRole('button', { name: 'Check access' })
  await expect(check).toBeVisible()
  expect(calls.reads).toBe(0)
  me.emailVerified = true
  await check.press('Enter')
  await page.getByRole('link', { name: 'Continue' }).press('Enter')
  await expect(page.getByRole('button', { name: proceed })).toBeVisible()
  me.notesEnabled = false
  await page.getByRole('button', { name: proceed }).press('Enter')
  await expect(page).toHaveURL('/setup/workspace')
  expect(calls.scoped).toEqual([])
})

test('managed SSO and SCIM keep the personal destination ahead of the purpose interview', async ({ page }) => {
  const { me, visit, calls } = fixture()
  Object.assign(me, { authMethod: 'oidc', memberships: [{ workspaceId, role: 'admin', source: 'scim' }] })
  await visit(page, 'en', '/auth/sso/complete#code=fixture')
  const next = page.getByRole('button', { name: proceed })
  await expect(next).toBeVisible()
  expect(calls.scoped).toEqual([])
  await next.press('Enter')
  await expect(page).toHaveURL('/team' + destination)
  await expect(page.locator('#kn-display-name')).toHaveValue('Writer')
  expect(calls.writes).toBe(0)
})

test('a stale offer cannot resume a different account’s draft', async ({ page }) => {
  const { visit, me, calls, attempt } = fixture()
  calls.starts = 1
  attempt.state = 'in-progress'
  const original = me.userId
  await visit(page)
  const resume = page.getByRole('button', { name: 'Resume setup' })
  await expect(resume).toBeVisible()
  me.userId = 'f07df80a-e1fc-4690-b51e-cfd74608cbd4'
  await page.route('**/v1/me/personalization/attempts*', route => {
    expect(route.request().postDataJSON()).toEqual({ expectedUserId: original })
    return route.fulfill({ status: 412, json: {} })
  })
  await resume.press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('alert')).toBeFocused()
  await expect(dialog.getByRole('checkbox')).toHaveCount(0)
  expect(calls.writes).toBe(0)
})

test('a delayed summary refresh blocks reopening while keeping Continue available', async ({ page }) => {
  const { visit, calls } = fixture()
  await visit(page)
  const start = page.getByRole('button', { name: 'Personalize now' })
  await start.press('Enter')
  await expect(page.getByRole('button', { name: 'Quick', exact: true })).toBeVisible()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route('**/v1/me/personalization/attempts', async route => {
    await held
    await route.fulfill({ status: 503, json: {} })
  })
  try {
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(start).toBeDisabled()
    await expect(page.getByRole('button', { name: proceed })).toBeEnabled()
  } finally {
    release()
  }
  await expect(start).toHaveCount(0)
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused()
  expect(calls.starts).toBe(1)
})

for (const move of [false, true]) {
  test(`a slow successful refresh preserves ${move ? 'the new focus' : 'trigger focus'} after Escape`, async ({ page }) => {
    const { visit, calls } = fixture()
    await visit(page)
    const start = page.getByRole('button', { name: 'Personalize now' })
    await start.press('Enter')
    await expect(page.getByRole('button', { name: 'Quick', exact: true })).toBeVisible()
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route('**/v1/me/personalization/attempts', async route => {
      await held
      await route.fallback()
    })
    try {
      await page.keyboard.press('Escape')
      await expect(start).toBeFocused()
      await expect(start).toBeDisabled()
      await page.keyboard.press('Enter')
      await expect(page.getByRole('dialog')).toHaveCount(0)
      if (move) await page.keyboard.press('Shift+Tab')
    } finally {
      release()
    }
    const resume = page.getByRole('button', { name: 'Resume setup' })
    await expect(resume).toBeEnabled()
    await expect(move ? page.getByRole('button', { name: proceed }) : resume).toBeFocused()
    expect(calls.starts).toBe(1)
  })
}
