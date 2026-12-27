import { expect } from '@playwright/test'
import { test } from './fixtures/admin-console'

for (const locale of ['en', 'ru']) {
  for (const width of [320, 1280]) {
    test(`Onboarding AI · ${locale} · ${width}px · review, enable and disable`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 })
      await page.route('**/v1/me', route => route.fulfill({ json: { locale, mode: 'session', isAdmin: true } }))
      let state = {
        revision: 1, enabled: false, baseUrl: '', model: '', keyStatus: 'none',
        monthlyCents: 0, requestCents: 0, perMinute: 0, reservedCents: 0,
      }
      const writes: object[] = []
      await page.route('**/v1/admin/onboarding/ai', route => {
        if (route.request().method() === 'GET') return route.fulfill({ json: state })
        const body = route.request().postDataJSON()
        writes.push(body)
        if (writes.length === 1) return route.fulfill({ status: 400, json: {} })
        if (body.action) state.enabled = body.action === 'enable'
        else {
          const { apiKey, ...settings } = body
          expect(apiKey).toBe('mock')
          state = { ...state, ...settings, keyStatus: 'ok', enabled: false }
        }
        state.revision++
        return route.fulfill({ json: state })
      })
      await page.goto('/admin/onboarding/ai')
      await expect(page.getByRole('status')).toHaveText(/assistance is off|отключена/)
      const fields = page.locator('form input')
      const values = ['https://example.test/v1', 'sample-model', 'mock', '100', '3', '6']
      await page.keyboard.press('Tab')
      await expect(fields.first()).toBeFocused()
      expect(await fields.first().evaluate(el => getComputedStyle(el).outlineStyle)).toBe('solid')
      for (const [index, value] of values.entries()) {
        await fields.nth(index).fill(value)
        await page.keyboard.press('Tab')
      }
      await page.keyboard.press('Enter')
      await expect(page.getByRole('alert')).toBeVisible()
      await expect(fields.nth(2)).toHaveValue('')
      await fields.nth(2).fill('mock')
      await page.getByRole('button', { name: /Save with AI off|Сохранить с отключённым/ }).press('Enter')
      await expect(page.getByText(/example.test.*sample-model/)).toBeVisible()
      await expect(page.getByText(/100.*3.*6/)).toBeVisible()
      expect(state.enabled).toBe(false)
      expect(writes[1]).toEqual({ revision: 1, apiKey: 'mock', baseUrl: values[0], model: values[1], monthlyCents: 100, requestCents: 3, perMinute: 6 })
      await page.keyboard.press('Tab')
      await expect(page.getByRole('button', { name: /^(Enable|Включить)$/ })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(page.getByRole('status')).toHaveText(/assistance is enabled|включена/)
      expect(writes[2]).toEqual({ revision: 2, action: 'enable' })
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      await page.getByRole('button', { name: /^(Disable|Отключить)$/ }).press('Enter')
      await expect(page.getByRole('status')).toHaveText(/assistance is off|отключена/)
    })
  }
}
