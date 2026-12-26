import { expect, test, type Page } from '@playwright/test'
import { hydrated } from './fixtures/editor-ai-panel'

const proof = 'kr_' + 'a'.repeat(64)
const reset = '/reset-password?token=' + proof
const recovery = reset + '&registration=1'
const id = '76072aa6-beef-4aea-9117-5d49de0c8f04'
const me = {
  userId: 'ada', email: 'ada@example.test', displayName: 'Ada', mode: 'session', isAdmin: false,
  emailVerified: true, emailVerificationRequired: true, memberships: [], canCreateWorkspace: false,
}
const session = { me, registrationRequestId: id }
const password = 'new-password'

async function setup(page: Page) {
  const calls: string[] = []
  await page.addInitScript(() => {
    document.addEventListener('readystatechange', () => {
      document.querySelector('#app')?.replaceChildren()
      delete (window as Window & { __PINIA__?: unknown }).__PINIA__
    }, { once: true })
  })
  await page.route('**/v1/**', route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.split('/v1/')[1]!
    expect(req.url()).not.toContain(proof)
    if (path === 'me') return route.fulfill({ status: 401, json: {} })
    if (path === 'auth/sso/providers') return route.fulfill({ json: { enabled: false } })
    calls.push(path)
    if (path === 'auth/registration-requests') {
      expect(req.postDataJSON()).toEqual({
        resetToken: proof, email: me.email, displayName: me.displayName, password, justification: 'Documentation',
      })
      return route.fulfill({ json: session })
    }
    if (path === 'auth/reset-password') expect(req.postDataJSON()).toEqual({ token: proof, password })
    if (path === 'auth/login') return route.fulfill({ json: session })
    if (path === 'platform-requests/' + id) return route.fulfill({ json: { id, status: 'pending' } })
    return route.fulfill({ json: { ok: true } })
  })
  return calls
}

async function fillApplication(page: Page) {
  await page.locator('#email').fill(me.email)
  await page.locator('#name').fill(me.displayName)
  await page.locator('#justification').fill('Documentation')
  await page.locator('#password').fill(password)
  await page.locator('#confirm').fill(password)
}

for (const locale of ['en', 'ru']) {
  test(`reapply with one proof by keyboard and leave the restricted session, ${locale}`, async ({ page, baseURL }) => {
    const calls = await setup(page)
    await page.context().addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
    await page.setViewportSize({ width: 360, height: 720 })
    await page.goto(recovery)
    await hydrated(page)
    await expect(page.getByRole('radio')).toHaveCount(2)
    await expect(page.getByRole('button', { name: /Apply again|Подать заявку снова/ })).toHaveCount(0)
    await expect(page.locator('#password')).toHaveCount(0)
    await page.keyboard.press('Tab')
    const apply = page.getByRole('radio', { name: /Apply again|Подать заявку снова/ })
    await expect(apply).toBeFocused()
    expect(await apply.evaluate(el => el.matches(':focus-visible'))).toBe(true)
    await page.keyboard.press('Space')
    await page.keyboard.press('Tab')
    await expect(page.locator('#email')).toBeFocused()
    await fillApplication(page)
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
    expect(calls).toEqual([])
    await page.locator('#confirm').press('Enter')
    await expect(page.getByRole('status')).toContainText(locale === 'en' ? 'pending approval' : 'на рассмотрении')
    await expect(page).toHaveURL(/\/auth\/registration$/)
    await expect(page.getByRole('heading')).toBeFocused()
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
    await page.getByRole('button', { name: locale === 'en' ? 'Sign out' : 'Выйти' }).press('Enter')
    await expect(page).toHaveURL(/\/login$/)
    expect(calls).toEqual(['auth/registration-requests', 'platform-requests/' + id, 'auth/logout'])
  })
}

test('a mismatch keeps the proof and an expired link offers a fresh one without silently resetting', async ({ page }) => {
  const calls = await setup(page)
  let submissions = 0
  await page.route('**/v1/auth/registration-requests', route => {
    submissions++
    return route.fulfill({ status: 400, json: { message: 'expired' } })
  })
  await page.goto(recovery)
  await hydrated(page)
  await page.getByRole('radio', { name: /Apply again/ }).check()
  await fillApplication(page)
  await page.locator('#confirm').fill('mismatch')
  await page.locator('#confirm').press('Enter')
  await expect(page.getByRole('alert')).toContainText('Passwords do not match')
  await expect(page.locator('#confirm')).toBeFocused()
  expect(submissions).toBe(0)
  await page.locator('#confirm').fill(password)
  await page.locator('#confirm').press('Enter')
  await expect(page.getByRole('alert')).toContainText('expired')
  await expect(page.getByRole('button', { name: 'Apply again' })).toBeDisabled()
  await page.getByRole('link', { name: 'Request a new reset link' }).press('Enter')
  await expect(page).toHaveURL(/\/forgot-password$/)
  await expect(page.getByRole('heading', { name: 'Reset your password' })).toBeVisible()
  await page.locator('#email').fill(me.email)
  await page.locator('#email').press('Enter')
  await expect(page.getByText(/check your email/)).toBeVisible()
  expect(calls).toEqual(['auth/forgot-password'])
  expect(submissions).toBe(1)
})

for (const suffix of ['', '&invite=1', '&registration=1']) {
  test(`password-only redemption preserves the ordinary reset endpoint ${suffix}`, async ({ page }) => {
    const calls = await setup(page)
    await page.goto(reset + suffix)
    await hydrated(page)
    if (suffix === '&registration=1') await page.getByRole('radio', { name: /Only reset my password/ }).check()
    else await expect(page.getByRole('radio')).toHaveCount(0)
    if (suffix === '&invite=1') await expect(page.getByRole('heading')).toHaveText('Set your password')
    await expect(page.locator('#email')).toHaveCount(0)
    await page.locator('#password').fill(password)
    await page.locator('#confirm').fill(password)
    await page.locator('#confirm').press('Enter')
    await expect(page).toHaveURL(/\/login$/)
    expect(calls).toEqual(['auth/reset-password'])
  })
}

test('applicant login bypasses workspace setup and a lost withdrawal reply is checked before retrying', async ({ page }) => {
  const calls = await setup(page)
  let withdrawn = false
  await page.route('**/v1/platform-requests/' + id + '/withdraw', route => {
    withdrawn = true
    return route.abort()
  })
  await page.route('**/v1/platform-requests/' + id, route => {
    if (!withdrawn) return route.fallback()
    return route.fulfill({ json: { id, status: 'withdrawn' } })
  })
  await page.goto('/login')
  await hydrated(page)
  await page.locator('#email').fill(me.email)
  await page.locator('#password').fill(password)
  await page.locator('#password').press('Enter')
  await expect(page.getByRole('status')).toContainText('pending approval')
  const withdraw = page.getByRole('button', { name: 'Withdraw application' })
  await withdraw.press('Enter')
  await expect(page.getByRole('alert')).toContainText('Withdraw this application?')
  expect(withdrawn).toBe(false)
  await withdraw.press('Enter')
  await expect(page.getByRole('alert')).toContainText('Check again')
  await expect(withdraw).toHaveCount(0)
  await page.getByRole('button', { name: 'Check status' }).press('Enter')
  await expect(page.getByRole('status')).toContainText('withdrew')
  await expect(page.getByRole('link', { name: 'Request a new reset link' })).toBeVisible()
  expect(calls).toEqual(['auth/login', 'platform-requests/' + id])
})

test('a lost application reply offers sign-in to check the outcome without replaying the proof', async ({ page }) => {
  const calls = await setup(page)
  let submissions = 0
  await page.route('**/v1/auth/registration-requests', route => {
    submissions++
    return route.abort()
  })
  await page.goto(recovery)
  await hydrated(page)
  await page.getByRole('radio', { name: /Apply again/ }).check()
  await fillApplication(page)
  await page.locator('#confirm').press('Enter')
  await expect(page.getByRole('alert')).toContainText('Try signing in')
  await page.getByRole('link', { name: 'Back to log in' }).press('Enter')
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible()
  await page.locator('#email').fill(me.email)
  await page.locator('#password').fill(password)
  await page.locator('#password').press('Enter')
  await expect(page.getByRole('status')).toContainText('pending approval')
  expect(submissions).toBe(1)
  expect(calls).toEqual(['auth/login', 'platform-requests/' + id])
})
