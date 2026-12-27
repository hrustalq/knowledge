import { expect, test, type Page } from '@playwright/test'
import { hydrated } from './fixtures/editor-ai-panel'

const proof = 'kr_' + 'a'.repeat(64)
const reset = '/reset-password?token=' + proof
const cleanRecovery = '/reset-password?registration=1'
const recovery = cleanRecovery + '#' + proof
const id = '76072aa6-beef-4aea-9117-5d49de0c8f04'
const me = {
  userId: 'ada', email: 'ada@example.test', displayName: 'Ada', mode: 'session', isAdmin: false,
  emailVerified: true, emailVerificationRequired: true, memberships: [], canCreateWorkspace: false,
}
const session = { me, registrationRequestId: id }
const restrictedMe = {
  status: 403, json: {
    path: '/v1/me', requestId: 'test', timestamp: '', statusCode: 403, message: 'refused', code: 'FORBIDDEN',
    details: { reason: 'registrationRequired' },
  },
}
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
    const signOut = page.getByRole('button', { name: locale === 'en' ? 'Sign out' : 'Выйти' })
    await page.route('**/v1/auth/logout', route => route.abort(), { times: 1 })
    await signOut.press('Enter')
    const failure = page.getByRole('alert')
    await expect(failure).toContainText(locale === 'en' ? 'Try signing out again' : 'Попробуйте выйти ещё раз')
    await expect(failure).toBeFocused()
    await expect(page).toHaveURL(/\/auth\/registration$/)
    await expect(page.getByText(me.email)).toBeVisible()
    await expect(page.getByRole('status')).toContainText(locale === 'en' ? 'pending approval' : 'на рассмотрении')
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
    await signOut.press('Enter')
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
  await expect(page.getByRole('alert')).toBeFocused()
  await expect(page.getByRole('button', { name: 'Apply again' })).toBeDisabled()
  await page.getByRole('link', { name: 'Request a new reset link' }).press('Enter')
  await expect(page).toHaveURL(/\/forgot-password$/)
  await expect(page.getByRole('heading', { name: 'Reset your password' })).toBeVisible()
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(proof)
  await page.locator('#email').fill(me.email)
  await page.locator('#email').press('Enter')
  await expect(page.getByText(/check your email/)).toBeVisible()
  expect(calls).toEqual(['auth/forgot-password'])
  expect(submissions).toBe(1)
})

test('the proof stays out of requests, referrers and history and survives a reload only in this tab', async ({ page }) => {
  const calls = await setup(page)
  const leaks: string[] = []
  page.on('request', req => {
    if (req.url().includes(proof) || req.headers().referer?.includes(proof)) leaks.push(req.url())
  })
  await page.route('**/v1/me', route => {
    expect(page.url()).not.toContain(proof)
    return route.fallback()
  })
  await page.goto(recovery)
  await expect(page.getByRole('radio')).toHaveCount(2)
  await expect(page).toHaveURL(cleanRecovery)
  expect(await page.evaluate(() => JSON.stringify(history.state))).not.toContain(proof)
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(proof)
  await page.getByRole('radio', { name: /Apply again/ }).check()
  await fillApplication(page)
  await page.reload()
  await expect(page.getByRole('radio')).toHaveCount(2)
  await expect(page.locator('#password')).toHaveCount(0)
  expect(calls).toEqual([])
  await page.getByRole('radio', { name: /Apply again/ }).check()
  await fillApplication(page)
  await page.locator('#confirm').press('Enter')
  await expect(page).toHaveURL(/\/auth\/registration$/)
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(proof)
  expect(leaks).toEqual([])
})

test('a fresh or damaged recovery link cannot use a proof left by an earlier visit', async ({ page }) => {
  const calls = await setup(page)
  for (const suffix of ['', '#invalid']) {
    await page.goto(recovery)
    await expect(page.getByRole('radio')).toHaveCount(2)
    await page.goto('/login')
    await page.goto(cleanRecovery + suffix)
    await expect(page.getByRole('alert')).toContainText('Missing reset token')
    await expect(page).toHaveURL(cleanRecovery)
    await expect(page.getByRole('radio')).toHaveCount(0)
    await expect(page.locator('#password')).toHaveCount(0)
  }
  expect(calls).toEqual([])
})

test('blocked tab storage permits redemption and a reload asks for the original email', async ({ page }) => {
  const calls = await setup(page)
  await page.addInitScript(() => {
    Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('Blocked', 'SecurityError') } })
  })
  await page.goto(recovery)
  await expect(page.getByRole('radio')).toHaveCount(2)
  await page.reload()
  await expect(page.getByRole('alert')).toContainText('Missing reset token')
  await page.goto(recovery)
  await page.getByRole('radio', { name: /Only reset my password/ }).check()
  await expect(page).toHaveURL(cleanRecovery)
  await page.locator('#password').fill(password)
  await page.locator('#confirm').fill(password)
  await page.locator('#confirm').press('Enter')
  await expect(page).toHaveURL(/\/login$/)
  expect(calls).toEqual(['auth/reset-password'])
})

for (const [kind, url] of [['ordinary', reset], ['invite', reset + '&invite=1'], ['registration', recovery]] as const) {
  test(`password-only redemption preserves the ordinary reset endpoint for ${kind}`, async ({ page }) => {
    const calls = await setup(page)
    await page.goto(url)
    await hydrated(page)
    if (kind === 'registration') await page.getByRole('radio', { name: /Only reset my password/ }).check()
    else await expect(page.getByRole('radio')).toHaveCount(0)
    if (kind === 'invite') await expect(page.getByRole('heading')).toHaveText('Set your password')
    await expect(page.locator('#email')).toHaveCount(0)
    await page.locator('#password').fill(password)
    await page.locator('#confirm').fill(password)
    await page.locator('#confirm').press('Enter')
    await expect(page).toHaveURL(/\/login$/)
    expect(calls).toEqual(['auth/reset-password'])
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(proof)
  })
}

test('pending applicants can verify, check status, withdraw or sign out and recover a lost logout reply', async ({ page }) => {
  const calls = await setup(page)
  await page.route('**/v1/auth/login', route => route.fulfill({ json: { ...session, me: { ...me, emailVerified: false } } }))
  let attempts = 0
  await page.route('**/v1/auth/logout', route => {
    attempts++
    if (attempts === 1) return route.abort()
    return route.fulfill({ status: 401, json: {} })
  })
  await page.goto('/login')
  await hydrated(page)
  await page.locator('#email').fill(me.email)
  await page.locator('#password').fill(password)
  await page.locator('#password').press('Enter')
  await expect(page.getByRole('button')).toHaveText(['Send a new link', 'Check status', 'Withdraw application', 'Sign out'])
  await expect(page.getByRole('link')).toHaveCount(0)
  await page.getByRole('button', { name: 'Send a new link' }).press('Enter')
  await expect(page.getByText('A new confirmation link is on its way')).toBeVisible()
  const signOut = page.getByRole('button', { name: 'Sign out' })
  await signOut.press('Enter')
  await expect(page.getByRole('alert')).toBeFocused()
  await signOut.press('Enter')
  await expect(page).toHaveURL(/\/login$/)
  expect(attempts).toBe(2)
  expect(calls).toEqual(['platform-requests/' + id, 'auth/resend-verification'])
})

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

test('Back cannot restore a recovery form or its tab copy', async ({ page }) => {
  const calls = await setup(page)
  await page.goto(recovery)
  await page.getByRole('radio', { name: /Apply again/ }).check()
  await fillApplication(page)
  // Playwright normally disables Chromium's back-forward cache. Exercise
  // the freeze event explicitly as well as a real history traversal.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
  await expect(page.getByRole('alert')).toContainText('Missing reset token')
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(proof)
  await page.goto('about:blank')
  await page.goBack()
  await expect(page.getByRole('alert')).toContainText('Missing reset token')
  await expect(page.locator('#password')).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('radio')).toHaveCount(0)
  expect(calls).toEqual([])
})

for (const restricted of [false, true]) {
  test(`recovery confirms sign-out before spending the proof, restricted: ${restricted}`, async ({ page, baseURL }) => {
    const calls = await setup(page)
    const locale = restricted ? 'ru' : 'en'
    await page.context().addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
    await page.setViewportSize({ width: 320, height: 720 })
    await page.route('**/v1/me', route => route.fulfill(restricted ? restrictedMe : { json: { ...me, userId: 'other', email: 'other@example.test' } }))
    await page.route('**/v1/auth/logout', route => route.abort(), { times: 1 })
    await page.goto(recovery)
    const signOut = page.getByRole('button', { name: restricted ? 'Выйти' : 'Sign out' })
    await signOut.press('Enter')
    await expect(page.getByRole('alert')).toBeFocused()
    await expect(page.getByRole('radio')).toHaveCount(0)
    expect(calls).toEqual([])
    await signOut.press('Enter')
    await expect(page.getByRole('radio').first()).toBeFocused()
    await page.getByRole('radio', { name: /Only reset my password|Только сменить пароль/ }).check()
    await page.locator('#password').fill(password)
    await page.locator('#confirm').fill(password)
    await page.locator('#confirm').press('Enter')
    await expect(page).toHaveURL(/\/login$/)
    expect(calls).toEqual(['auth/logout', 'auth/reset-password'])
  })
}

test('freezing while session lookup is pending discards the unmounted form’s proof', async ({ page }) => {
  const calls = await setup(page)
  await page.route('**/v1/me', async route => {
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    return route.fallback()
  })
  await page.goto(recovery)
  await expect(page.getByRole('alert')).toContainText('Missing reset token')
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(proof)
  expect(calls).toEqual([])
})

test('a failed session lookup cannot bypass account separation', async ({ page }) => {
  const calls = await setup(page)
  await page.route('**/v1/me', route => route.fulfill({ status: 503, json: {} }))
  await page.route('**/v1/auth/logout', route => route.fulfill({ status: 401, json: {} }))
  await page.goto(recovery)
  const signOut = page.getByRole('button', { name: 'Sign out' })
  await expect(signOut).toBeVisible()
  await expect(page.getByRole('radio')).toHaveCount(0)
  await signOut.press('Enter')
  await expect(page.getByRole('radio')).toHaveCount(2)
  expect(calls).toEqual([])
})

for (const locale of ['en', 'ru']) {
  const notification = locale === 'en' ? 'New notification' : 'Новое уведомление'

  test(`initial application and restricted reload retain the decision and justification, ${locale}`, async ({ page, baseURL }) => {
    const calls = await setup(page)
    await page.context().addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
    await page.setViewportSize({ width: 320, height: 720 })
    let submitted = false
    await page.route('**/v1/me', route => {
      if (!submitted) return route.fallback()
      return route.fulfill(restrictedMe)
    })
    await page.route('**/v1/auth/sso/providers*', route => route.fulfill({ json: { enabled: false, registrationRequestEnabled: true } }))
    await page.route('**/v1/auth/registration-requests', route => {
      expect(route.request().postDataJSON()).toEqual({ email: me.email, displayName: me.displayName, password, justification: 'Research' })
      submitted = true
      return route.fulfill({ json: { ...session, me: { ...me, emailVerified: false } } })
    })
    const current = { id, justification: 'Research', emailVerified: false, status: 'pending', notificationId: null }
    await page.route('**/v1/platform-requests/' + id, route => route.fulfill({ json: current }))
    await page.route('**/v1/platform-requests/registration', route => route.fulfill({ json: {
      ...current, status: 'rejected', reason: 'Contact the team', closedAt: '2026-12-27', notificationId: 'rejection',
    } }))
    await page.goto('/login')
    await hydrated(page)
    await page.getByRole('link', { name: /Apply for registration|Заявка на регистрацию/ }).press('Enter')
    await expect(page).toHaveURL(/\/signup$/)
    await page.locator('#name').fill(me.displayName)
    await page.locator('#email').fill(me.email)
    await page.locator('#password').fill(password)
    await page.locator('#confirm').fill(password)
    await page.locator('textarea').fill(' Research ')
    await page.locator('textarea').press('Tab')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused()
    await expect(page.getByRole('status')).toContainText(/pending approval|на рассмотрении/)
    await expect(page.getByText(notification)).toHaveCount(0)
    await expect(page.getByText(/Platform administrators|администраторы платформы/)).toBeVisible()
    await page.reload()
    await expect(page.getByRole('status')).toContainText(notification)
    await expect(page.getByRole('status')).toContainText(/rejected|отклонили/)
    await expect(page.getByText(/Contact the team/)).toBeVisible()
    await expect(page.getByText(/Research/)).toBeVisible()
    await expect(page.getByRole('button')).toHaveCount(1)
    await expect(page.getByRole('link')).toHaveAttribute('href', '/forgot-password')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
    expect(calls).toEqual([])
  })

  test(`unverified applicant can cancel and confirm withdrawal by keyboard, ${locale}`, async ({ page, baseURL }) => {
    const calls = await setup(page)
    await page.context().addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
    await page.setViewportSize({ width: 320, height: 720 })
    await page.route('**/v1/me', route => route.fulfill(restrictedMe))
    const current = { id, status: 'pending', emailVerified: false, notificationId: null }
    await page.route('**/v1/platform-requests/registration', route => route.fulfill({ json: current }))
    let withdrawals = 0
    await page.route('**/v1/platform-requests/' + id + '/withdraw', route => {
      expect(route.request().method()).toBe('POST')
      withdrawals++
      return route.fulfill({ json: { ...current, status: 'withdrawn', notificationId: 'withdrawal' } })
    })
    await page.goto('/auth/registration')
    const withdraw = page.getByRole('button', { name: /Withdraw application|Отозвать заявку/ })
    const prompt = page.getByRole('alert')
    await withdraw.press('Enter')
    await expect(prompt).toBeFocused()
    expect(await prompt.evaluate(el => el.matches(':focus-visible'))).toBe(true)
    await page.keyboard.press('Tab')
    await expect(withdraw).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name: /Cancel|Отмена/ })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(withdraw).toBeFocused()
    expect(withdrawals).toBe(0)
    await page.keyboard.press('Enter')
    await expect(prompt).toBeFocused()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('status')).toContainText(/withdrew|отозвали/)
    await expect(page.getByRole('status')).toContainText(notification)
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused()
    await expect(page.getByRole('button')).toHaveCount(1)
    expect(withdrawals).toBe(1)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
    expect(calls).toEqual([])
  })

  for (const outcome of ['approved', 'expired']) {
    test(`reload after registration is ${outcome} shows the current notification, ${locale}`, async ({ page, baseURL }) => {
      const calls = await setup(page)
      await page.context().addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
      await page.setViewportSize({ width: 320, height: 720 })
      const approved = outcome === 'approved'
      let decided = false
      await page.route('**/v1/me', route => route.fulfill(decided && approved ? { json: me } : restrictedMe))
      await page.route('**/v1/platform-requests/registration', route => route.fulfill({ json: {
        id, ownerId: me.userId, status: decided ? outcome : 'pending', emailVerified: approved,
        notificationId: decided ? outcome : null, reason: decided && approved ? 'Reviewed' : null,
        expiresAt: '2026-12-27',
      } }))
      await page.goto('/auth/registration')
      await expect(page.getByRole('status')).toContainText(/pending approval|на рассмотрении/)
      decided = true
      await page.reload()
      await expect(page.getByRole('status')).toContainText(notification)
      await expect(page.getByRole('status')).toContainText(approved ? /was approved|одобрили/ : /expired|истёк/)
      await expect(page.getByRole('heading', { level: 1 })).toBeFocused()
      await page.keyboard.press('Tab')
      const link = page.getByRole('link')
      await expect(link).toBeFocused()
      await expect(link).toHaveAttribute('href', approved ? '/' : '/forgot-password')
      if (approved) await expect(page.getByText(/Reviewed/)).toBeVisible()
      await expect(page.getByRole('button')).toHaveText([locale === 'en' ? 'Sign out' : 'Выйти'])
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
      expect(calls).toEqual([])
    })
  }
}
