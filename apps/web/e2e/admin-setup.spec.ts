import { expect, test } from '@playwright/test'

const token = 'ka_' + 'f'.repeat(64)
const email = 'an-administrator-with-a-long-address@a-long-domain.example.org'
const link = '/admin/setup#token=' + token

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
            return route.fulfill({ json: { state: 'ready', mode, email, expiresAt: new Date(Date.now() + 900000).toISOString() } })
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
