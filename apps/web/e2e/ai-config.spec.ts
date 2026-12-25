import { expect, test } from '@playwright/test'
import { setupAiSettings } from './fixtures/ai-settings'
import { hydrated, WORKSPACE as workspaceId } from './fixtures/editor-ai-panel'

for (const lang of ['en', 'ru']) {
  test(`AI settings keep a draft across tabs and provider saves (${lang})`, async ({ page }) => {
    const ru = lang === 'ru'
    await page.setViewportSize({ width: ru ? 360 : 1440, height: 900 })
    await setupAiSettings(page, true, lang)
    const settings = {
      workspaceId, provider: 'deepseek', baseUrl: 'https://example.com/v1', model: 'old',
      sources: { provider: 'db', apiKey: 'db', baseUrl: 'db', model: 'db' },
      hasApiKey: true, apiKeyHint: '••••1234', canStoreSecrets: true,
      pricePromptPerMTok: null, priceCompletionPerMTok: null, priceCachedPerMTok: null,
      temperature: 0.1, maxToolCalls: 8, timeoutMs: 20000, routing: {},
      qualityAudit: { defaultDays: 7, days: 7, source: 'env' },
      externalAiActions: { requested: null, ceiling: true },
      agentModeEnabled: true, enforceBudget: false,
    }
    const patches: unknown[] = []
    const requests: unknown[] = []
    await page.route('**/v1/ai/providers?*', route => route.fulfill({ json: { providers: [] } }))
    await page.route('**/v1/ai/settings*', route => {
      if (route.request().method() === 'PATCH') {
        const patch = route.request().postDataJSON()
        patches.push(patch)
        Object.assign(settings, patch)
      }
      return route.fulfill({ json: settings })
    })
    await page.route('**/v1/ai/models/discover', route => {
      requests.push(route.request().postDataJSON())
      return route.fulfill({ json: { ok: true, models: [
        { code: 'old', pricePromptPerMTok: 3, priceCompletionPerMTok: 4 },
        { code: 'other' },
        { code: 'new-code', name: 'Searchable', pricePromptPerMTok: 0, priceCompletionPerMTok: 2, priceCachedPerMTok: 0 },
      ] } })
    })
    await page.goto('/settings/ai/config')
    await hydrated(page)
    const tab = (name: string) => page.getByRole('tab', { name, exact: true })
    const save = page.getByRole('button', { name: ru ? 'Сохранить изменения' : 'Save changes', exact: true })
    await tab(ru ? 'Поведение' : 'Behavior').click()
    await expect(save).toBeDisabled()
    await page.getByLabel(ru ? 'Температура' : 'Temperature').fill('0.4')
    await expect(save).toBeEnabled()
    const unloading = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })))
    expect(await unloading()).toBe(true)
    const health = page.locator('a[href$="/settings/ai/health"]').first()
    await health.click()
    const warning = page.getByRole('alertdialog')
    await expect(warning).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(warning).toBeHidden()
    await expect(page).toHaveURL(/settings\/ai\/config$/)
    await expect(page.getByLabel(ru ? 'Температура' : 'Temperature')).toHaveValue('0.4')
    await tab(ru ? 'Лимиты' : 'Budgets').click()
    await page.getByRole('spinbutton').first().fill('500')
    await tab(ru ? 'Провайдеры' : 'Providers').click()
    const edit = page.getByRole('button', { name: /DeepSeek/ }).first()
    await edit.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.locator('input[type=password]')).toHaveCount(0)
    const fetch = dialog.getByRole('button', { name: ru ? 'Загрузить модели и цены' : 'Fetch models and prices' })
    await fetch.click()
    const picker = dialog.getByRole('button', { name: /^old/ })
    await expect(picker).toBeVisible()
    expect(requests).toEqual([{ workspaceId }])
    await expect(dialog.locator('fieldset')).toHaveCount(0)
    await picker.click()
    await page.getByRole('option', { name: 'other' }).click()
    await expect(dialog.locator('fieldset')).toBeVisible()
    await expect(dialog.locator('fieldset input').first()).toHaveValue('')
    await dialog.getByRole('button', { name: /^other/ }).click()
    const filter = page.getByPlaceholder(ru ? 'Фильтр моделей' : 'Filter models')
    await filter.fill('Searchable')
    await expect(page.getByRole('option')).toHaveCount(1)
    await page.getByRole('option', { name: /new-code/ }).click()
    await expect(dialog.locator('fieldset')).toHaveCount(0)
    for (const element of [dialog, page.locator('[data-kn-pane="3"]')]) {
      expect(await element.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    }
    await page.screenshot({ path: test.info().outputPath('provider.png'), animations: 'disabled' })
    const submit = dialog.getByRole('button', { name: ru ? 'Сохранить' : 'Save', exact: true })
    await submit.click()
    await expect(dialog).toBeHidden()
    expect(patches).toEqual([{ workspaceId, model: 'new-code', priceCurrency: 'USD',
      pricePromptPerMTok: 0, priceCompletionPerMTok: 2, priceCachedPerMTok: 0 }])
    await tab(ru ? 'Поведение' : 'Behavior').click()
    await expect(page.getByLabel(ru ? 'Температура' : 'Temperature')).toHaveValue('0.4')
    await page.screenshot({ path: test.info().outputPath('tabs.png'), animations: 'disabled' })
    await save.click()
    await expect(save).toBeDisabled()
    expect(await unloading()).toBe(false)
    expect(patches[1]).toEqual({ workspaceId, temperature: 0.4, workspaceMonthlyTokenBudget: 500 })
    await tab(ru ? 'Провайдеры' : 'Providers').click()
    await edit.click()
    const url = dialog.getByRole('textbox').first()
    await url.fill('https://other.example.com/v1')
    await fetch.click()
    await expect(dialog.getByRole('button', { name: /^new-code/ })).toBeVisible()
    expect(requests[1]).toEqual({ workspaceId, provider: 'deepseek', baseUrl: 'https://other.example.com/v1', apiKey: null })
    await url.fill(settings.baseUrl + '/')
    await dialog.getByRole('button', { name: ru ? 'Заменить ключ' : 'Replace key' }).click()
    await dialog.locator('input[type=password]').fill('replacement')
    await fetch.click()
    await expect(dialog.getByRole('button', { name: /^new-code/ })).toBeVisible()
    expect(requests[2]).toEqual({ workspaceId, provider: 'deepseek', baseUrl: settings.baseUrl + '/', apiKey: 'replacement' })
    await submit.click()
    await expect(dialog).toBeHidden()
    expect(patches[2]).toEqual({ workspaceId, apiKey: 'replacement' })
    await tab(ru ? 'Лимиты' : 'Budgets').click()
    await page.getByRole('spinbutton').first().fill('-1')
    await tab(ru ? 'Поведение' : 'Behavior').click()
    await save.click()
    await expect(page.getByRole('spinbutton').first()).toBeFocused()
    expect(patches).toHaveLength(3)
    await health.click()
    await warning.getByRole('button').last().click()
    await expect(page).toHaveURL(/settings\/ai\/health$/)
  })
}
