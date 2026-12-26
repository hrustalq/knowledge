import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base, type Page } from '@playwright/test'

// The browser suite serves only the member app. Build and serve the separate
// console once per worker, with an isolated output directory and loopback port.
const test = base.extend<object, { adminOrigin: string }>({
  adminOrigin: [async ({}, use) => {
    const { build, preview } = await import('vite')
    const root = fileURLToPath(new URL('../../admin/', import.meta.url))
    const outDir = await mkdtemp(join(tmpdir(), 'admin-setup-'))
    const config = { root, logLevel: 'error' as const, build: { outDir, emptyOutDir: true } }
    try {
      await build(config)
      const server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0, proxy: {} } })
      try {
        const address = server.httpServer.address()
        if (!address || typeof address === 'string') throw new Error('Missing console port')
        await use('http://127.0.0.1:' + address.port)
      } finally {
        await server.close()
      }
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  }, { scope: 'worker' }],
  baseURL: async ({ adminOrigin }, use) => use(adminOrigin),
})

const token = 'ka_' + 'f'.repeat(64)
const email = 'an-administrator-with-a-long-address@a-long-domain.example.org'
const link = '/admin/setup#token=' + token
const freshToken = 'ka_' + 'a'.repeat(64)
const freshEmail = 'another-admin@example.org'

function ready(email: string, mode = 'setup', lifetime = 900000) {
  return { state: 'ready', mode, email, expiresAt: new Date(Date.now() + lifetime).toISOString() }
}

async function openReplacement(page: Page) {
  await page.evaluate(value => { window.location.hash = 'token=' + value }, freshToken)
  await expect(page).toHaveURL('/admin/setup')
  expect(await page.evaluate(() => JSON.stringify(history.state))).not.toContain(freshToken)
  await expect(page.getByText(freshEmail)).toBeVisible()
}

for (const locale of ['en', 'ru']) {
  for (const width of [320, 1280]) {
    test.describe(`operator link · ${locale} · ${width}px`, () => {
      test.use({ locale, viewport: { width, height: 800 } })
      test('confirms the account by keyboard, retries and opens the console', async ({ page }) => {
        let attempts = 0
        let checks = 0
        const mode = width === 320 ? 'recovery' : 'setup'
        await page.route('**/v1/**', async route => {
          const req = route.request()
          expect(req.method()).toBe('POST')
          expect(req.url()).not.toContain(token)
          if (req.url().endsWith('/inspect')) {
            expect(req.postDataJSON()).toEqual({ token })
            if (!checks++) return route.fulfill({ status: 503, json: {} })
            return route.fulfill({ json: ready(email, mode) })
          }
          expect(req.url()).toContain('/redeem')
          expect(req.postDataJSON()).toEqual({ token, confirmedEmail: email, password: 'a new password' })
          if (!attempts++) return route.fulfill({ status: 503, json: {} })
          return route.fulfill({ json: { ok: true } })
        })
        await page.route('**/admin/', route => route.fulfill({ contentType: 'text/html', body: '<main>console</main>' }))
        await page.goto(link)
        await expect(page.getByRole('alert')).toBeVisible()
        expect(page.url()).not.toContain(token)
        expect(await page.evaluate(() => JSON.stringify(history.state))).not.toContain(token)
        await expect(page.locator('html')).toHaveAttribute('lang', locale)
        await page.keyboard.press('Tab')
        await page.keyboard.press('Tab')
        await page.keyboard.press('Enter')
        const checkbox = page.getByRole('checkbox')
        await expect(checkbox).toBeVisible()
        await expect(page.getByText(email)).toBeVisible()
        expect(attempts).toBe(0)
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
        const submit = page.locator('button[type=submit]')
        await expect(submit).toBeDisabled()
        await page.keyboard.press('Tab')
        await expect(checkbox).toBeFocused()
        expect(await checkbox.evaluate(el => getComputedStyle(el).outlineStyle)).toBe('solid')
        await page.keyboard.press('Space')
        await page.keyboard.press('Tab')
        await page.keyboard.type('a new password')
        await expect(submit).toBeEnabled()
        await page.keyboard.press('Tab')
        await expect(submit).toBeFocused()
        await page.keyboard.press('Enter')
        await expect(page.getByRole('alert')).toBeVisible()
        await expect(submit).toBeEnabled()
        await submit.press('Enter')
        await expect(page.getByText('console')).toBeVisible()
        expect(attempts).toBe(2)
      })

      for (const state of ['expired', 'used']) {
        test(`names the ${state} link and points to the server operator`, async ({ page }) => {
          await page.route('**/v1/auth/admin-setup/inspect', route => route.fulfill({ json: { state } }))
          await page.goto(link)
          const alert = page.getByRole('alert')
          await expect(alert).toContainText(state === 'expired' ? /expired|истёк/ : /already been used|уже использовали/)
          await expect(alert).toContainText(/operator|оператора/)
          await expect(page.locator('form')).toHaveCount(0)
        })
      }
    })
  }
}

for (const state of ['expired', 'invalid']) {
  test(`accepts a replacement in the same tab after an ${state} link`, async ({ page }) => {
    await page.route('**/v1/auth/admin-setup/inspect', route => {
      const json = route.request().postDataJSON().token === freshToken ? ready(freshEmail) : { state }
      return route.fulfill({ json })
    })
    await page.goto(link)
    await expect(page.getByRole('alert')).toContainText(state)
    await openReplacement(page)
    await expect(page.getByRole('alert')).toHaveCount(0)
  })
}

test('a replacement link needs its own confirmation and password and outlives the old timer', async ({ page }) => {
  await page.clock.install()
  await page.route('**/v1/auth/admin-setup/inspect', route => {
    const json = route.request().postDataJSON().token === freshToken ? ready(freshEmail) : ready(email, 'recovery', 30000)
    return route.fulfill({ json })
  })
  await page.route('**/v1/auth/admin-setup/redeem', route => route.fulfill({ status: 503, json: {} }))
  await page.goto(link)
  await expect(page.getByText(email)).toBeVisible()
  const checkbox = page.getByRole('checkbox')
  const password = page.locator('#password')
  const submit = page.locator('button[type=submit]')
  await checkbox.check()
  await password.fill('old password')
  await expect(submit).toBeEnabled()

  await openReplacement(page)
  await page.clock.fastForward(60000)
  await expect(checkbox).not.toBeChecked()
  await expect(password).toHaveValue('')
  await checkbox.check()
  await expect(submit).toBeDisabled()
  await password.fill('fresh password')
  const redemption = page.waitForRequest('**/v1/auth/admin-setup/redeem')
  await submit.click()
  expect((await redemption).postDataJSON()).toEqual({ token: freshToken, confirmedEmail: freshEmail, password: 'fresh password' })
})

for (const pending of ['inspect', 'redeem']) {
  test(`replacing a link cancels its pending ${pending} request`, async ({ page }) => {
    const endpoint = '/v1/auth/admin-setup/' + pending
    const started = page.waitForRequest('**' + endpoint)
    await page.route('**/v1/auth/admin-setup/**', route => {
      const request = route.request()
      if (request.postDataJSON().token === freshToken) return route.fulfill({ json: ready(freshEmail) })
      if (request.url().endsWith(endpoint)) return // Leave the old request pending until the link changes.
      return route.fulfill({ json: ready(email) })
    })
    await page.goto(link)
    if (pending === 'redeem') {
      await page.getByRole('checkbox').check()
      await page.locator('#password').fill('old password')
      await page.locator('button[type=submit]').click()
    }
    const oldRequest = await started
    const canceled = page.waitForEvent('requestfailed', request => request === oldRequest)
    await openReplacement(page)
    await canceled
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(page.getByRole('checkbox')).toBeEnabled()
  })
}

test('counts Unicode characters across both password limits', async ({ page }) => {
  await page.route('**/v1/auth/admin-setup/inspect', route => route.fulfill({ json: ready(email) }))
  await page.goto(link)
  await page.getByRole('checkbox').check()
  const password = page.locator('#password')
  const submit = page.locator('button[type=submit]')
  await password.fill('😀'.repeat(4))
  await expect(submit).toBeDisabled()
  await password.fill('❤️'.repeat(7))
  await expect(submit).toBeDisabled()
  await password.fill('😀'.repeat(8))
  await expect(submit).toBeEnabled()
  await password.fill('😀'.repeat(200))
  await expect(password).toHaveValue('😀'.repeat(200))
  await expect(submit).toBeEnabled()
  await password.fill('😀'.repeat(201))
  await expect(submit).toBeDisabled()
})
