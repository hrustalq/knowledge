import { expect, test, type Page } from '@playwright/test'
import { hydrated } from './fixtures/editor-ai-panel'

const token = 'ki_' + 'a'.repeat(64)
const url = '/auth/invitation#' + token
const workspaceId = 'b1d94408-8d1f-42c6-9283-8da73d826b4f'
const account = {
  userId: 'ada', email: 'ada@example.test', displayName: 'Ada', mode: 'session', isAdmin: false,
  emailVerified: true, emailVerificationRequired: true, memberships: [],
}
const registrationRequestId = 'f549dc7c-900f-4c66-826d-5b9cc8160576'
const restricted = {
  status: 403, json: {
    path: '/v1/me', requestId: 'test', timestamp: '', statusCode: 403, message: 'refused', code: 'FORBIDDEN',
    details: { reason: 'registrationRequired' },
  },
}
const review = {
  workspace: { id: workspaceId, slug: 'acme', name: 'Acme' }, role: 'admin', accepted: false,
  destination: { title: 'Handbook', projectSlug: 'manuals', documentSlug: 'handbook' }, destinationUnavailable: false,
}

async function setup(page: Page, reason = '') {
  const state = {
    reason, loggedIn: true, accepts: 0, lost: false, scopedReads: 0,
    providerName: 'Company', failEntry: false, publicProbes: 0, publicEntries: 0, reauths: 0,
  }
  await page.addInitScript(() => {
    document.addEventListener('readystatechange', () => {
      document.querySelector('#app')?.replaceChildren()
      delete (window as Window & { __PINIA__?: unknown }).__PINIA__
    }, { once: true })
  })
  await page.route('**/v1/**', route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.split('/v1/')[1]!
    expect(req.url()).not.toContain(token)
    if (path === 'me') return state.loggedIn ? route.fulfill({ json: account }) : route.fulfill({ status: 401, json: {} })
    if (path === 'auth/logout') {
      state.loggedIn = false
      state.reason = ''
      return route.fulfill({ json: { ok: true } })
    }
    if (path === 'auth/login') {
      state.loggedIn = true
      return route.fulfill({ json: { me: account } })
    }
    if (path === 'auth/sso/providers') {
      state.publicProbes++
      return route.fulfill({ json: { enabled: true, providers: [] } })
    }
    if (!path.startsWith('invitations/')) {
      if (path.startsWith('workspaces') || path === 'projects') state.scopedReads++
      return route.fulfill({ json: {} })
    }
    expect(req.postDataJSON()).toEqual({ token })
    if (path === 'invitations/entry' || path === 'invitations/reauth') {
      if (path === 'invitations/entry') {
        state.publicEntries++
        if (state.accepts) return route.fulfill({ status: 410, json: { message: 'spent' } })
      } else {
        state.reauths++
        if (!state.loggedIn) return route.fulfill({ status: 401, json: {} })
      }
      if (state.failEntry) return route.abort()
      const ssoRequired = state.reason === 'ssoRequired'
      return route.fulfill({ json: {
        signupAllowed: false, workspaceId, ssoRequired, ssoEnabled: ssoRequired,
        providers: ssoRequired && state.providerName ? [{ name: state.providerName, id: workspaceId, kind: 'oidc', preset: 'generic' }] : [],
      } })
    }
    if (state.reason) {
      const status = ['expired', 'revoked'].includes(state.reason) ? 410 : 403
      return route.fulfill({ status, json: {
        path, requestId: 'test', timestamp: '', statusCode: status, message: 'refused', code: 'FORBIDDEN',
        details: { reason: state.reason, workspaceId },
      } })
    }
    if (path === 'invitations/accept') {
      state.accepts++
      if (state.lost && state.accepts === 1) return route.abort()
      return route.fulfill({ json: { ...review, accepted: true, destination: { ...review.destination, documentSlug: 'current' } } })
    }
    return route.fulfill({ json: { ...review, accepted: state.accepts > 0 } })
  })
  await page.route('**/acme/**', route => route.fulfill({ contentType: 'text/html', body: '<main>Acme</main>' }))
  return state
}

for (const locale of ['en', 'ru']) {
  for (const width of [360, 1280]) {
    test(`fixed Admin grant and current page by keyboard, ${locale} at ${width}`, async ({ page, baseURL }) => {
      await page.context().addCookies([{ name: 'kn_lang', value: locale, url: baseURL! }])
      await page.setViewportSize({ width, height: 760 })
      const state = await setup(page)
      await page.goto(url)
      await hydrated(page)
      const accept = page.getByRole('button', { name: locale === 'en' ? 'Accept and continue' : 'Принять и продолжить' })
      await expect(accept).toBeVisible()
      expect(page.url()).not.toContain(token)
      await expect(page.getByText(locale === 'en' ? 'Admin' : 'Администратор', { exact: true })).toBeVisible()
      await expect(page.getByText('Acme')).toBeVisible()
      await expect(page.getByText('Handbook')).toBeVisible()
      await expect(page.getByRole('combobox')).toHaveCount(0)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      expect(state.scopedReads).toBe(0)
      await page.keyboard.press('Tab')
      await expect(accept).toBeFocused()
      expect(await accept.evaluate(el => el.matches(':focus-visible'))).toBe(true)
      await page.keyboard.press('Enter')
      await expect(page).toHaveURL(/\/acme\/manuals\/documents\/current\?invited=1$/)
      expect(state.accepts).toBe(1)
    })
  }
}

test('switching after review removes the grant before logout and retries only public entry', async ({ page }) => {
  const state = await setup(page)
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await page.route('**/v1/auth/logout', async route => {
    await pending
    await route.fallback()
  })
  await page.route('**/v1/invitations/entry', route => route.abort(), { times: 1 })
  await page.goto(url)
  await expect(page.getByText('Handbook')).toBeVisible()
  const accept = page.getByRole('button', { name: 'Accept and continue' })
  await expect(accept).toBeVisible()
  await page.getByRole('button', { name: 'Switch account' }).press('Enter')
  await expect(page.getByRole('status')).toContainText('Checking access')
  await expect(page.getByText(account.email)).toHaveCount(0)
  await expect(page.getByText('Acme')).toHaveCount(0)
  await expect(page.getByText('Handbook')).toHaveCount(0)
  await expect(accept).toHaveCount(0)
  release()
  await expect(page.getByRole('alert')).toContainText('Try again')
  await expect(page.getByText(account.email)).toHaveCount(0)
  await page.getByRole('button', { name: 'Retry' }).press('Enter')
  await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Workspace invitation' })).toBeFocused()
  await expect(page.getByText('Handbook')).toHaveCount(0)
  await expect(accept).toHaveCount(0)
  expect(await page.evaluate(() => sessionStorage.getItem('kn:invitation'))).toBe(token)
  expect(state.accepts).toBe(0)
})

test('switching accounts preserves the link and a lost reply can be checked without another grant', async ({ page }) => {
  const state = await setup(page, 'wrongAccount')
  await page.goto(url)
  await expect(page.getByRole('alert')).toContainText('another account')
  await page.getByRole('button', { name: 'Switch account' }).click()
  await expect(page.getByText('Create account')).toHaveCount(0)
  await page.getByRole('button', { name: 'Log in' }).click()
  await page.locator('#email').fill(account.email)
  await page.locator('#password').fill('test-password')
  await page.locator('#password').press('Enter')
  await expect(page.getByText('Handbook')).toBeVisible()
  expect(state.accepts).toBe(0)
  state.lost = true
  await page.getByRole('button', { name: 'Accept and continue' }).click()
  await expect(page.getByRole('alert')).toContainText('Try again')
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByRole('heading', { name: 'Invitation accepted' })).toBeVisible()
  expect(state.accepts).toBe(1)
})

for (const reason of ['ssoRequired', 'reauthRequired']) {
  test(`lost acceptance can resume through ${reason} without using the spent link as public proof`, async ({ page }) => {
    const state = await setup(page)
    state.lost = true
    await page.goto(url)
    await page.getByRole('button', { name: 'Accept and continue' }).press('Enter')
    await expect(page.getByRole('alert')).toContainText('Try again')
    state.reason = reason
    await page.getByRole('button', { name: 'Retry' }).press('Enter')
    await page.getByRole('button', { name: 'Log in' }).press('Enter')
    await expect(page.locator('#email')).toBeFocused()
    await expect(page.getByText('Handbook')).toHaveCount(0)
    expect(await page.evaluate(() => sessionStorage.getItem('kn:invitation'))).toBe(token)
    expect(page.url()).not.toContain(token)
    expect(page.url()).not.toContain(workspaceId)
    expect(state.publicEntries).toBe(0)
    expect(state.reauths).toBe(2)
    state.reason = ''
    if (reason === 'ssoRequired') {
      await expect(page.locator('#password')).toHaveCount(0)
      await expect(page.getByRole('link', { name: /Company/ })).toBeVisible()
      await page.route('**/v1/auth/sso/exchange', route => route.fulfill({ json: { me: account, returnTo: '/auth/invitation' } }))
      await page.goto('/auth/sso/complete#code=retry&invitation=1')
    } else {
      await page.locator('#email').fill(account.email)
      await page.locator('#password').fill('test-password')
      await page.locator('#password').press('Enter')
    }
    await expect(page.getByRole('heading', { name: 'Invitation accepted' })).toBeVisible()
    expect(state.accepts).toBe(1)
  })
}

test('a role change during the challenge refuses reauthentication without a public fallback', async ({ page }) => {
  const state = await setup(page, 'ssoRequired')
  await page.route('**/v1/invitations/reauth', route => route.fulfill({ status: 410, json: {
    path: 'invitations/reauth', requestId: 'test', timestamp: '', code: 'BAD_REQUEST',
    statusCode: 410, message: 'unavailable', details: { reason: 'membershipChanged' },
  } }))
  await page.goto(url)
  await expect(page.getByRole('alert')).toContainText('Your membership has changed')
  await expect(page.getByRole('button', { name: 'Log in' })).toHaveCount(0)
  await expect(page.getByText('Handbook')).toHaveCount(0)
  expect(state.publicEntries).toBe(0)
  expect(state.accepts).toBe(0)
})

for (const reason of ['expired', 'revoked', 'ssoRequired']) {
  test(reason + ' never exposes the grant or a clickable acceptance', async ({ page }) => {
    const state = await setup(page, reason)
    await page.goto(url)
    await expect(page.getByRole('alert')).toBeVisible()
    await expect(page.getByText('Handbook')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Accept and continue' })).toHaveCount(0)
    if (reason === 'ssoRequired') {
      await page.getByRole('button', { name: 'Log in' }).click()
      await expect(page.getByRole('link', { name: /Company/ })).toBeVisible()
      await expect(page.locator('#email')).toBeVisible()
      await expect(page.locator('#password')).toHaveCount(0)
      expect(page.url()).not.toContain(token)
    } else {
      await expect(page.getByRole('alert')).toContainText(reason)
    }
    expect(state.accepts).toBe(0)
  })
}

for (const loggedIn of [true, false]) {
  for (const failure of ['callback', 'exchange']) {
    test(`preserves invitation SSO after ${failure} failure, logged in: ${loggedIn}`, async ({ page }) => {
      const state = await setup(page, 'ssoRequired')
      state.loggedIn = loggedIn
      await page.goto(url)
      await page.getByRole('button', { name: 'Log in' }).click()
      await expect(page.getByRole('link', { name: /Company/ })).toBeVisible()
      expect(page.url()).not.toContain(workspaceId)
      state.providerName = 'Retry SSO'
      if (failure === 'callback') {
        await page.goto('/login?error=provider-error&redirect=%2Fauth%2Finvitation&reauth=sso')
      } else {
        await page.route('**/v1/auth/sso/exchange', route => route.fulfill({ status: 400, json: { message: 'expired' } }))
        await page.goto('/auth/sso/complete#code=spent&invitation=1')
      }
      await expect(page.getByRole('alert').first()).toBeVisible()
      await expect(page.getByRole('link', { name: /Retry SSO/ })).toBeVisible()
      expect(state.publicProbes).toBe(0)
      await expect(page.locator('#password')).toHaveCount(0)
      expect(page.url()).not.toContain(token)
      expect(page.url()).not.toContain('spent')
      expect(await page.evaluate(() => sessionStorage.getItem('kn:invitation'))).toBe(token)
      expect(state.accepts).toBe(0)
    })
  }
}

test('login refreshes invitation policy without trusting the URL or falling back to a password', async ({ page }) => {
  const state = await setup(page)
  state.loggedIn = false
  await page.setViewportSize({ width: 360, height: 760 })
  await page.goto(url)
  const login = page.getByRole('button', { name: 'Log in' })
  await expect(login).toBeVisible()
  state.reason = 'ssoRequired'
  await login.press('Enter')
  await expect(page.locator('#email')).toBeFocused()
  await expect(page.getByRole('status')).toContainText('This workspace requires single sign-on')
  await expect(page.locator('#password')).toHaveCount(0)
  await expect(page.getByRole('link', { name: /Company/ })).toBeVisible()
  expect(state.publicProbes).toBe(0)
  expect(page.url()).not.toContain(token)
})

test('a fresh password policy supersedes the old SSO challenge and notice', async ({ page, baseURL }) => {
  await page.context().addCookies([{ name: 'kn_lang', value: 'ru', url: baseURL! }])
  await page.setViewportSize({ width: 360, height: 760 })
  const state = await setup(page, 'ssoRequired')
  await page.goto(url)
  const login = page.getByRole('button', { name: 'Войти' })
  await expect(login).toBeVisible()
  state.reason = ''
  await page.route('**/v1/invitations/reauth', route => route.fulfill({ json: {
    signupAllowed: false, workspaceId, ssoRequired: false, ssoEnabled: true, providers: [],
  } }))
  await page.route('**/v1/auth/sso/discover', route => route.fulfill({ json: {
    method: 'password', passwordAllowed: true, enforced: false, providers: [],
  } }))
  await login.press('Enter')
  await expect(page).toHaveURL(/reauth=sso/)
  await expect(page.locator('#email')).toBeFocused()
  await expect(page.getByRole('status')).toHaveCount(0)
  await expect(page.getByRole('link', { name: /Company/ })).toHaveCount(0)
  await page.locator('#email').fill(account.email)
  await page.keyboard.press('Enter')
  await expect(page.locator('#password')).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(page.locator('#password')).toBeFocused()
  await page.locator('#password').fill('test-password')
  await page.keyboard.press('Enter')
  await expect(page.getByText('Handbook')).toBeVisible()
  expect(state.accepts).toBe(0)
  expect(state.publicProbes).toBe(0)
})

test('required SSO discovers a hidden domain provider without offering a password', async ({ page }) => {
  const state = await setup(page, 'ssoRequired')
  state.providerName = ''
  await page.route('**/v1/auth/sso/discover', route => {
    const { email } = route.request().postDataJSON()
    const enforced = email === account.email
    return route.fulfill({ json: {
      method: enforced ? 'sso' : 'password', enforced, passwordAllowed: true,
      providers: enforced ? [{ id: 'hidden', name: 'Domain SSO', kind: 'saml' }] : [],
    } })
  })
  await page.goto(url)
  await page.getByRole('button', { name: 'Log in' }).press('Enter')
  const email = page.locator('#email')
  await expect(email).toBeFocused()
  await email.fill('other@example.org')
  await email.press('Enter')
  await expect(page.getByRole('alert')).toContainText('No sign-in provider')
  await expect(email).toBeFocused()
  await expect(page.locator('#password')).toHaveCount(0)
  await email.fill(account.email)
  await email.press('Enter')
  const provider = page.getByRole('link', { name: 'Continue with Domain SSO' })
  await expect(provider).toBeFocused()
  await expect(provider).toHaveAttribute('href', /\/v1\/auth\/saml\/hidden\/start\?returnTo=%2Fauth%2Finvitation$/)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Use a password instead' })).toHaveCount(0)
  expect(await page.evaluate(() => sessionStorage.getItem('kn:invitation'))).toBe(token)
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(email).toBeFocused()
  await expect(page.locator('#password')).toHaveCount(0)
})

test('required SSO reports a failed provider probe without falling back to password login', async ({ page, baseURL }) => {
  await page.context().addCookies([{ name: 'kn_lang', value: 'ru', url: baseURL! }])
  const state = await setup(page, 'ssoRequired')
  await page.goto(url)
  const login = page.getByRole('button', { name: 'Войти' })
  await expect(login).toBeVisible()
  state.failEntry = true
  await login.click()
  await expect(page.getByRole('alert')).toContainText('Нет доступного способа входа')
  await expect(page.locator('#password')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Войти' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Приглашение в пространство' })).toBeVisible()
})

test('a new invitee registers with the mailed credential and lands on review before any grant', async ({ page }) => {
  const state = await setup(page)
  state.loggedIn = false
  await page.route('**/v1/invitations/entry', route => route.fulfill({ json: { signupAllowed: true, workspaceId, ssoRequired: false, ssoEnabled: false, providers: [] } }))
  await page.route('**/v1/invitations/signup', route => {
    expect(route.request().postDataJSON()).toMatchObject({ token, email: account.email })
    state.loggedIn = true
    return route.fulfill({ json: { me: account } })
  })
  await page.goto(url)
  await page.getByRole('link', { name: 'Create account' }).click()
  await page.locator('#name').fill('Ada')
  await page.locator('#email').fill(account.email)
  await page.locator('#password').fill('test-password')
  await page.locator('#confirm').fill('test-password')
  await page.locator('#confirm').press('Enter')
  await expect(page.getByRole('button', { name: 'Accept and continue' })).toBeVisible()
  expect(state.accepts).toBe(0)
  expect(state.scopedReads).toBe(0)
})

test('a workspace admin sends a fixed grant and revokes its pending link', async ({ page }) => {
  await setup(page)
  await page.routeWebSocket('**/v1/events/ws*', () => {})
  const projectId = '0ef7832f-85b6-4bfc-8182-c35ae2cc14f4'
  const documentId = '953a59fd-b668-4118-a5bb-1fbdaec0549a'
  const ws = { workspaceId, name: 'Acme', slug: 'acme', myRole: 'admin', memberCount: 1 }
  const invite = { id: 'link', email: 'friend@example.test', role: 'admin', expiresAt: '2030-01-01' }
  const pending = 'workspaces/' + workspaceId + '/invitations'
  await page.route('**/v1/**', route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.split('/v1/')[1]!
    if (req.method() === 'POST' && path === pending) {
      expect(req.postDataJSON()).toEqual({ email: invite.email, role: 'admin', projectId, documentId })
      return route.fulfill({ json: { invitations: [invite] } })
    }
    if (path === pending + '/link') expect(req.method()).toBe('DELETE')
    const data: Record<string, unknown> = {
      me: { ...account, memberships: [{ workspaceId, role: 'admin' }] },
      workspaces: { workspaces: [ws] },
      'me/permissions': { 'workspace:admin': true, 'workspace:view': true },
      [`workspaces/${workspaceId}/features`]: { workspaceId, disabled: [], unavailable: [], purposeAsked: true },
      [`workspaces/${workspaceId}/editing-policy`]: { publishMode: { effective: 'review' }, historyAudience: { effective: 'everyone' } },
      [`workspaces/${workspaceId}/members`]: { members: [] },
      projects: { projects: [{ projectId, slug: 'manuals', name: 'Manuals' }] },
      'documents/tree': { roots: [{ projectId, documentId, title: 'Handbook', children: [] }] },
      'auth/url-ticket': { ticket: 'kt_fixture' },
      [pending]: { invitations: [] },
      [pending + '/link']: { invitations: [] },
    }
    return route.fulfill({ json: data[path] ?? { items: [], counts: {}, documents: [], threads: [], entries: [], unread: 0 } })
  })
  await page.goto('/settings/access')
  await page.getByRole('tab', { name: 'Invitations' }).click()
  await page.locator('input[type=email]').fill(invite.email)
  await page.getByLabel('Workspace role').selectOption('admin')
  await page.getByRole('combobox', { name: 'Project', exact: true }).selectOption(projectId)
  await page.getByRole('combobox', { name: 'Page', exact: true }).selectOption(documentId)
  await page.getByRole('button', { name: 'Send invitation' }).click()
  await page.getByRole('button', { name: 'Revoke invitation for ' + invite.email }).click()
  await expect(page.getByText('Invitation revoked.')).toBeVisible()
})

// Preparation only suppresses the direct-signup default. Prove possession
// separately, the way a recipient opening their mail in another tab would.
async function redeemVerification(page: Page, confirm: () => void, applicant = false) {
  const mail = await page.context().newPage()
  const verificationToken = 'kv_' + 'b'.repeat(64)
  await setup(mail)
  let redeemed = false
  await mail.route('**/v1/me', route => {
    if (applicant) return route.fulfill(restricted)
    return route.fulfill({ json: { ...account, emailVerified: redeemed } })
  })
  await mail.route('**/v1/auth/verify-email', route => {
    expect(route.request().postDataJSON()).toEqual({ token: verificationToken })
    redeemed = true
    confirm()
    return route.fulfill({ json: { ok: true } })
  })
  await mail.goto('/verify-email?token=' + verificationToken)
  await expect(mail.getByText('Your email is confirmed.')).toBeVisible()
  await mail.close()
}

async function retryWithoutProof(page: Page) {
  const rejected = page.waitForResponse(res => res.url().endsWith('/v1/invitations/review') && res.status() === 403)
  await page.getByRole('button', { name: 'Retry' }).press('Enter')
  await rejected
  await expect(page.getByRole('alert')).toContainText('Verify your email')
  await expect(page.getByText('Acme')).toHaveCount(0)
  await expect(page.getByText('Handbook')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Accept and continue' })).toHaveCount(0)
}

test('an unverified account can resend and recheck before review', async ({ page }) => {
  const state = await setup(page)
  let verified = false
  let prepared = false
  await page.route('**/v1/invitations/prepare-verification', route => {
    expect(route.request().postDataJSON()).toEqual({ token })
    prepared = true
    return route.fulfill({ status: 204 })
  })
  await page.route('**/v1/me', route => route.fulfill({ json: { ...account, emailVerified: verified } }))
  await page.route('**/v1/invitations/review', route => {
    if (verified) return route.fallback()
    return route.fulfill({ status: 403, json: { ...restricted.json, details: { reason: 'emailUnverified' } } })
  })
  await page.route('**/v1/auth/resend-verification', route => route.fulfill({ json: { alreadyVerified: false } }))
  await page.goto(url)
  await expect(page.getByRole('alert')).toContainText('Verify your email')
  expect(prepared).toBe(true)
  await expect(page.getByText('Handbook')).toHaveCount(0)
  await page.getByRole('button', { name: 'Send a new link' }).click()
  await expect(page.getByRole('status')).toContainText('confirmation link')
  await retryWithoutProof(page)
  await redeemVerification(page, () => { verified = true })
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByText('Handbook')).toBeVisible()
  expect(state.accepts).toBe(0)
})

test('a closed applicant can verify and explicitly confirm the reviewed invitation while /me stays restricted', async ({ page }) => {
  const state = await setup(page)
  const reviewId = 'a'.repeat(64)
  let accepted = false
  let prepared = false
  let verified = false
  await page.route('**/v1/me', route => route.fulfill(restricted))
  await page.route('**/v1/invitations/prepare-verification', route => {
    expect(route.request().postDataJSON()).toEqual({ token })
    prepared = true
    return route.fulfill({ status: 204 })
  })
  await page.route('**/v1/invitations/review', route => {
    if (!verified) return route.fulfill({
      status: 403, json: { ...restricted.json, details: { reason: 'emailUnverified' } },
    })
    return route.fulfill({ json: { ...review, reviewId } })
  })
  await page.route('**/v1/invitations/accept', route => {
    expect(route.request().postDataJSON()).toEqual({ token, reviewId })
    accepted = true
    return route.fulfill({ json: { ...review, accepted: true } })
  })
  await page.goto(url)
  await expect(page.getByRole('alert')).toContainText('Verify your email')
  expect(prepared).toBe(true)
  await retryWithoutProof(page)
  expect(accepted).toBe(false)
  await redeemVerification(page, () => { verified = true }, true)
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByText(/clears the previous password/)).toBeVisible()
  expect(accepted).toBe(false)
  await page.getByRole('button', { name: 'Accept and continue' }).click()
  await expect(page).toHaveURL(/\/acme\/manuals\/documents\/handbook\?invited=1$/)
  expect(accepted).toBe(true)
  expect(state.scopedReads).toBe(0)
})

test('an altered invitation URL cannot reuse even a valid fragment', async ({ page }) => {
  const state = await setup(page)
  await page.goto('/auth/invitation?role=admin#' + token)
  await expect(page.getByRole('alert')).toContainText('unavailable')
  await expect(page.getByText('Handbook')).toHaveCount(0)
  expect(state.accepts).toBe(0)
})

test('a failed account switch keeps the session and retries sign-out before public entry', async ({ page, baseURL }) => {
  await page.context().addCookies([{ name: 'kn_lang', value: 'ru', url: baseURL! }])
  await page.setViewportSize({ width: 360, height: 720 })
  const state = await setup(page)
  let entries = 0
  await page.route('**/v1/invitations/entry', route => {
    entries++
    return route.fallback()
  })
  await page.route('**/v1/auth/logout', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
  await page.goto(url)
  await expect(page.getByText('Handbook')).toBeVisible()
  const change = page.getByRole('button', { name: 'Сменить аккаунт' })
  await change.press('Enter')
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('Попробуйте выйти ещё раз')
  await expect(alert).toBeFocused()
  await expect(page.getByText(account.email)).toBeVisible()
  await expect(page.getByText('Handbook')).toHaveCount(0)
  await expect(page.getByRole('button')).toHaveCount(1)
  await expect(page.getByRole('link')).toHaveCount(0)
  expect(state.loggedIn).toBe(true)
  expect(entries).toBe(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
  await page.keyboard.press('Tab')
  await expect(change).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible()
  expect(state.loggedIn).toBe(false)
  expect(entries).toBe(1)
  expect(state.accepts).toBe(0)
  expect(await page.evaluate(() => sessionStorage.getItem('kn:invitation'))).toBe(token)
})

for (const login of [true, false]) {
  test(`pending registration offers status and account switch without a retry or grant, login: ${login}`, async ({ page }) => {
    const state = await setup(page, 'registrationRequired')
    state.loggedIn = !login
    await page.route('**/v1/me', route => state.loggedIn ? route.fulfill(restricted) : route.fallback())
    await page.route('**/v1/auth/login', route => {
      state.loggedIn = true
      return route.fulfill({ json: { me: account, registrationRequestId } })
    })
    await page.goto(url)
    if (login) {
      await page.getByRole('button', { name: 'Log in' }).click()
      await page.locator('#email').fill(account.email)
      await page.locator('#password').fill('test-password')
      await page.locator('#password').press('Enter')
    }
    await expect(page.getByRole('alert')).toContainText('pending registration')
    await expect(page.getByRole('link', { name: 'Registration status' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Accept and continue' })).toHaveCount(0)
    await expect(page.getByText('Handbook')).toHaveCount(0)
    await page.getByRole('button', { name: 'Switch account' }).press('Enter')
    await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible()
    expect(state.loggedIn).toBe(false)
    expect(await page.evaluate(() => sessionStorage.getItem('kn:invitation'))).toBe(token)
    expect(state.accepts).toBe(0)
    expect(state.scopedReads).toBe(0)
  })
}

for (const method of ['password', 'SSO']) {
  test(`verified recipient reviews a closed registration before confirming after ${method} login`, async ({ page }) => {
    const state = await setup(page, method === 'SSO' ? 'ssoRequired' : '')
    state.loggedIn = false
    await page.route('**/v1/auth/login', route => route.fulfill({ json: { me: account, registrationRequestId } }))
    const reviewId = 'c'.repeat(64)
    await page.route('**/v1/invitations/review', route => route.fulfill({ json: { ...review, reviewId } }))
    await page.route('**/v1/invitations/accept', route => {
      expect(route.request().postDataJSON()).toEqual({ token, reviewId })
      state.accepts++
      return route.fulfill({ json: { ...review, accepted: true } })
    })
    await page.goto(url)
    await page.getByRole('button', { name: 'Log in' }).press('Enter')
    if (method === 'SSO') {
      await expect(page.getByRole('link', { name: /Company/ })).toBeVisible()
      await page.route('**/v1/auth/sso/exchange', route => {
        expect(route.request().postDataJSON()).toEqual({ code: 'valid' })
        return route.fulfill({ json: { me: account, registrationRequestId, returnTo: '/auth/invitation' } })
      })
      await page.goto('/auth/sso/complete#code=valid&invitation=1')
    } else {
      await page.locator('#email').fill(account.email)
      await page.locator('#password').fill('test-password')
      await page.locator('#password').press('Enter')
    }
    await expect(page.getByText(/clears the previous password/)).toBeVisible()
    expect(state.accepts).toBe(0)
    await page.getByRole('button', { name: 'Accept and continue' }).press('Enter')
    await expect(page).toHaveURL(/\/acme\/manuals\/documents\/handbook\?invited=1$/)
    expect(state.accepts).toBe(1)
    expect(state.scopedReads).toBe(0)
  })
}

for (const reason of ['wrongAccount', 'revoked']) {
  test('invited signup recovers from ' + reason + ' without consuming the grant', async ({ page }) => {
    const state = await setup(page)
    state.loggedIn = false
    let submitted = false
    const status = reason === 'wrongAccount' ? 403 : 410
    const refusal = { status, json: {
      path: 'invitations/signup', requestId: 'test', timestamp: '', statusCode: status,
      message: 'refused', code: 'FORBIDDEN', details: { reason },
    } }
    await page.route('**/v1/invitations/entry', route => route.fulfill(submitted && status === 410
      ? refusal : { json: { signupAllowed: true, workspaceId, ssoRequired: false, ssoEnabled: false, providers: [] } }))
    await page.route('**/v1/invitations/signup', route => {
      submitted = true
      return route.fulfill(refusal)
    })
    await page.goto(url)
    await page.getByRole('link', { name: 'Create account' }).press('Enter')
    await page.locator('#name').fill('Ada')
    await page.locator('#email').fill(reason === 'wrongAccount' ? 'other@example.test' : account.email)
    await page.locator('#password').fill('test-password')
    await page.locator('#confirm').fill('test-password')
    await page.locator('#confirm').press('Enter')
    if (reason === 'wrongAccount') {
      await expect(page.getByRole('alert')).toContainText('another account')
      await expect(page.locator('#email')).toBeFocused()
      await expect(page.locator('#name')).toHaveValue('Ada')
    } else {
      await expect(page.getByRole('alert')).toContainText('revoked')
      await expect(page.getByRole('button', { name: 'Sign up' })).toHaveCount(0)
    }
    expect(state.accepts).toBe(0)
  })
}

for (const outcome of ['current', 'hidden', 'revoked'] as const) {
  test(`personal setup rechecks the accepted destination without granting twice · ${outcome}`, async ({ page }) => {
    const state = await setup(page)
    let offers = 0
    await page.route('**/v1/me/personalization/attempts', route => {
      expect(route.request().method()).toBe('GET')
      expect(state.accepts).toBe(1)
      offers++
      return route.fulfill({ json: { attempts: [] } })
    })
    await page.goto(url)
    await page.getByRole('button', { name: 'Accept and continue' }).press('Enter')
    const proceed = page.getByRole('button', { name: 'Continue to destination' })
    await expect(proceed).toBeVisible()
    expect(page.url()).not.toContain(token)
    expect(offers).toBe(1)
    if (outcome === 'revoked') state.reason = 'revoked'
    else {
      await page.route('**/v1/invitations/review', route => {
        expect(route.request().postDataJSON()).toEqual({ token })
        const destination = outcome === 'hidden' ? null : { ...review.destination, documentSlug: 'updated' }
        return route.fulfill({ json: { ...review, accepted: true, destination, destinationUnavailable: !destination } })
      })
    }
    await proceed.press('Enter')
    if (outcome === 'revoked') {
      await expect(page.getByRole('alert')).toContainText('revoked')
      await expect(page.getByRole('link', { name: 'Continue' })).toBeVisible()
      await expect(page.getByText('Handbook')).toHaveCount(0)
    } else {
      await expect(page).toHaveURL(outcome === 'hidden' ? '/acme?invited=1' : '/acme/manuals/documents/updated?invited=1')
    }
    expect(state.accepts).toBe(1)
    expect(state.scopedReads).toBe(0)
  })
}

test('an accepted invitation binds setup to the account shown before opening', async ({ page }) => {
  const state = await setup(page)
  await page.route('**/v1/me/personalization/attempts*', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { attempts: [], setupOfferDeclined: false } })
    expect(route.request().postDataJSON()).toEqual({ expectedUserId: account.userId })
    return route.fulfill({ status: 412, json: {} })
  })
  await page.goto(url)
  await page.getByRole('button', { name: 'Accept and continue' }).press('Enter')
  await page.getByRole('button', { name: 'Personalize now' }).press('Enter')
  await expect(page.getByRole('dialog').getByRole('alert')).toBeFocused()
  await expect(page.getByRole('checkbox')).toHaveCount(0)
  expect(state.accepts).toBe(1)
})

test('retry after a failed invitation destination check keeps setup dismissed', async ({ page }) => {
  const state = await setup(page)
  let offers = 0
  await page.route('**/v1/me/personalization/attempts', route => {
    offers++
    return route.fulfill({ json: { attempts: [], setupOfferDeclined: false } })
  })
  await page.goto(url)
  await page.getByRole('button', { name: 'Accept and continue' }).press('Enter')
  await page.route('**/v1/invitations/review', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
  await page.getByRole('button', { name: 'Continue to destination' }).press('Enter')
  await page.getByRole('button', { name: 'Retry' }).press('Enter')
  await expect(page).toHaveURL('/acme/manuals/documents/handbook?invited=1')
  expect(state.accepts).toBe(1)
  expect(offers).toBe(1)
})

test('a different account after restricted invitation acceptance cannot receive the setup offer', async ({ page }) => {
  const state = await setup(page)
  const reviewId = 'a'.repeat(64)
  let summaries = 0
  await page.route('**/v1/me', route => state.accepts
    ? route.fulfill({ json: { ...account, userId: 'replacement' } })
    : route.fulfill(restricted))
  await page.route('**/v1/invitations/review', route => route.fulfill({ json: { ...review, reviewId } }))
  await page.route('**/v1/invitations/accept', route => {
    expect(route.request().postDataJSON()).toEqual({ token, reviewId })
    state.accepts++
    return route.fulfill({ json: { ...review, accepted: true, acceptedUserId: account.userId } })
  })
  await page.route('**/v1/me/personalization/attempts*', route => {
    summaries++
    return route.fulfill({ json: { attempts: [] } })
  })
  await page.goto(url)
  await page.getByRole('button', { name: 'Accept and continue' }).press('Enter')
  await expect(page.getByRole('alert')).toContainText('another account')
  await expect(page.getByRole('button', { name: 'Personalize now' })).toHaveCount(0)
  expect(summaries).toBe(0)
  expect(state.accepts).toBe(1)
})
