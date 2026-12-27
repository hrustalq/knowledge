import { expect } from '@playwright/test'
import { initialRecommendationRules } from '@knowledge/contracts/onboarding/recommendations'
import { test } from './fixtures/admin-console'

const path = '/admin/onboarding'
const initial = {
  rules: initialRecommendationRules(),
  revision: null,
  questions: [{
    id: 'goals', type: 'multiselect', key: 'goals', prompt: { en: 'Goals?', ru: 'Цели?' },
    required: false, audience: 'personal', whenAny: [],
    options: [{ value: 'research', label: { en: 'Research', ru: 'Исследования' } }],
  }],
}

for (const locale of ['en', 'ru']) {
  for (const width of [320, 1280]) {
    test.describe(`Questionnaire draft · ${locale} · ${width}px`, () => {
      test.use({ locale, viewport: { width, height: 800 } })
      test('edits by keyboard, previews branching and reopens incomplete work in the other language', async ({ page }) => {
        let language = locale
        let draft = structuredClone(initial)
        let writes = 0
        await page.route('**/v1/me', route => route.fulfill({ json: { locale: language, mode: 'session', isAdmin: true } }))
        await page.route('**/v1/admin/onboarding/questionnaire', route => {
          if (route.request().method() === 'GET') return route.fulfill({ json: draft })
          writes++
          if (writes === 2) return route.fulfill({ status: 409, json: {} })
          draft = { ...route.request().postDataJSON(), revision: 'saved' }
          return route.fulfill({ json: draft })
        })
        const button = (name: RegExp) => page.getByRole('button', { name })
        const step = (n: number) => button(new RegExp('^' + n + ' ·'))
        const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
        await page.goto(path)
        await expect(page.locator('html')).toHaveAttribute('lang', locale)
        await expect(page.getByRole('heading', { level: 3 }).first()).toBeFocused()
        await page.keyboard.press('Tab')
        const picker = page.getByRole('combobox').first()
        await expect(picker).toBeFocused()
        expect(await picker.evaluate(el => getComputedStyle(el).outlineStyle)).toBe('solid')
        await page.keyboard.press('Tab')
        await expect(button(/Add question|Добавить вопрос/)).toBeFocused()
        await page.keyboard.press('Enter')
        const prompt = page.locator('textarea[lang=en]').first()
        await prompt.fill('What do you do?')
        await expect(page.getByRole('status')).toContainText(/missing translations|без полного перевода/)
        await fits()
        await step(2).press('Enter')
        await button(/Add condition|Добавить условие/).press('Enter')
        await expect(page.getByRole('combobox').last()).toBeFocused()
        await expect(page.getByRole('combobox').last()).toHaveAccessibleDescription(/Goals\? — Research|Цели\? — Исследования/)
        await fits()
        await step(3).press('Enter')
        await page.getByRole('combobox').last().selectOption('responsibilities')
        await step(4).press('Enter')
        await page.getByRole('radio').first().press('ArrowDown')
        await expect(page.getByRole('radio').nth(1)).toBeChecked()
        await step(7).press('Enter')
        await expect(page.getByRole('textbox')).toHaveCount(0)
        await page.getByRole('checkbox').press('Space')
        await page.getByRole('combobox').selectOption('en')
        await expect(page.getByRole('textbox', { name: 'What do you do?' })).toBeVisible()
        await expect(page.getByRole('textbox')).toHaveAttribute('maxlength', '500')
        await expect(page.getByRole('group', { name: 'What do you do?' })).toHaveAccessibleDescription(/.+/)
        await page.getByRole('textbox').fill('private preview')
        await fits()
        await page.locator('a[href="/admin/config"]').press('Enter')
        const dialog = page.getByRole('alertdialog')
        await expect(dialog).toBeVisible()
        await dialog.getByRole('button', { name: /Keep editing|Продолжить редактирование/ }).press('Enter')
        await expect(dialog).toBeHidden()
        await expect(page.getByRole('textbox')).toHaveValue('private preview')
        expect(writes).toBe(0)
        const save = button(/Save draft|Сохранить черновик/)
        await save.press('Enter')
        await expect(page.getByText(/Draft saved|Черновик сохранён/)).toBeVisible()
        expect(JSON.stringify(draft)).not.toContain('private preview')
        expect(draft.questions[1]).toMatchObject({
          audience: 'workspace', prompt: { en: 'What do you do?', ru: '' }, key: 'responsibilities',
          whenAny: [{ questionId: 'goals', op: 'includes', value: 'research' }],
        })
        language = locale === 'ru' ? 'en' : 'ru'
        await page.reload()
        await expect(page.locator('html')).toHaveAttribute('lang', language)
        await button(/Show first|Показать первый/).press('Enter')
        await expect(prompt).toHaveValue('What do you do?')
        await expect(page.getByText(/Missing translation|Нет перевода/, { exact: false }).last()).toBeVisible()
        await step(4).press('Enter')
        await expect(page.getByRole('radio').nth(1)).toBeChecked()
        await page.getByRole('radio').last().check()
        await save.press('Enter')
        await expect(page.getByRole('alert')).toContainText(/Another administrator|Другой администратор/)
        await expect(save).toBeDisabled()
        await expect(page.getByRole('radio').last()).toBeChecked()
        await fits()
        await button(/Discard my edits|Сбросить мои правки/).press('Enter')
        await expect(save).toBeEnabled()
        await expect(page.getByRole('alert')).toHaveCount(0)
      })
    })
  }
}

test('edits mapped choices and previews only local answers in the selected language', async ({ page }) => {
  let draft = structuredClone(initial)
  await page.route('**/v1/me', route => route.fulfill({ json: { locale: 'en', mode: 'session', isAdmin: true } }))
  await page.route('**/v1/admin/onboarding/questionnaire', route => {
    if (route.request().method() === 'PUT') draft = { ...route.request().postDataJSON(), revision: 'saved' }
    return route.fulfill({ json: draft })
  })
  await page.goto(path)
  const button = (name: RegExp) => page.getByRole('button', { name })
  await page.getByRole('combobox', { name: 'Answer type' }).selectOption('select')
  await button(/3 · Mappings/).click()
  await page.getByRole('combobox', { name: 'Answer field' }).selectOption('theme')
  await button(/1 · Questions/).click()
  await button(/Remove choice light/).press('Enter')
  await button(/Add light/).press('Enter')
  const label = page.locator('textarea[lang=en]').last()
  await expect(label).toBeFocused()
  await label.fill('Light mode')
  await page.locator('textarea[lang=ru]').last().fill('Светлая тема')
  await button(/Save draft/).click()
  await expect(page.getByText(/Draft saved/)).toBeVisible()
  await page.reload()
  await expect(label).toHaveValue('Light mode')
  await button(/7 · Preview/).click()
  await page.getByRole('combobox').selectOption('ru')
  await expect(page.getByText('Только для себя')).toBeVisible()
  await page.getByRole('radio', { name: 'Светлая тема' }).check()
  await button(/Clear preview/).click()
  await expect(page.getByRole('radio', { name: 'Светлая тема' })).not.toBeChecked()
  expect(draft.questions[0]).toMatchObject({ type: 'select', key: 'theme' })
})

for (const locale of ['en', 'ru']) {
  test('the Onboarding section links the working copy and separate AI settings · ' + locale, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 })
    await page.route('**/v1/me', route => route.fulfill({ json: { mode: 'session', locale, isAdmin: true } }))
    await page.route('**/v1/admin/onboarding/questionnaire', route => route.fulfill({ json: initial }))
    await page.route('**/v1/admin/onboarding/ai', route => route.fulfill({ json: {
      revision: 1, enabled: false, keyStatus: 'none', baseUrl: '', model: '',
      monthlyCents: 0, requestCents: 0, perMinute: 0, reservedCents: 0,
    } }))
    await page.goto(path)
    const ai = page.getByRole('link', { name: /AI settings|Настройки ИИ/ })
    const editor = page.getByRole('link', { name: /Questionnaire draft|Черновик анкеты/ })
    await expect(editor).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('heading', { level: 3 }).first()).toBeFocused()
    await ai.press('Enter')
    await expect(ai).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('status')).toHaveText(/assistance is off|отключена/)
    await editor.press('Enter')
    await expect(page.locator('textarea[lang=en]').first()).toHaveValue('Goals?')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  })
}

for (const locale of ['en', 'ru']) {
  for (const width of [320, 1280]) {
    test.describe(`Recommendation rules · ${locale} · ${width}px`, () => {
      test.use({ locale, viewport: { width, height: 800 } })
      test('saves presets and priorities while keeping simulated choices and limits local', async ({ page }) => {
        let draft = structuredClone(initial)
        let writes = 0
        await page.route('**/v1/me', route => route.fulfill({ json: { locale, mode: 'session', isAdmin: true } }))
        await page.route('**/v1/admin/onboarding/questionnaire', route => {
          if (route.request().method() === 'PUT') {
            if (++writes > 1) return route.fulfill({ status: 409, json: {} })
            draft = { ...route.request().postDataJSON(), revision: 'saved' }
          }
          return route.fulfill({ json: draft })
        })
        const button = (name: RegExp) => page.getByRole('button', { name })
        const select = (name: RegExp) => page.getByRole('combobox', { name })
        const check = (name: RegExp) => page.getByRole('checkbox', { name })
        const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
        await page.goto(path)
        await button(/^5 ·/).press('Enter')
        await expect(page.getByRole('heading', { level: 3 }).first()).toBeFocused()
        await page.keyboard.press('Tab')
        const preset = select(/Preset by goal|Набор по цели/)
        await expect(preset).toBeFocused()
        expect(await preset.evaluate(el => getComputedStyle(el).outlineStyle)).toBe('solid')
        await preset.selectOption({ label: locale === 'en' ? 'Software development' : 'Разработка ПО' })
        await select(/Suggested methodology|Рекомендуемая методология/).selectOption('construction')
        await check(/Writing and organization|Создание и организация/).press('Space')
        const save = button(/Save draft|Сохранить черновик/)
        await expect(save).toBeEnabled()
        await fits()

        await button(/^6 ·/).press('Enter')
        await page.keyboard.press('Tab')
        const tool = select(/^Capability$|^Возможность$/)
        await expect(tool).toBeFocused()
        expect(await tool.evaluate(el => getComputedStyle(el).outlineStyle)).toBe('solid')
        const search = /Search pages|Поиск по страницам/
        await check(search).press('Space')
        await expect(check(search)).toBeChecked()
        await tool.selectOption({ label: locale === 'en' ? 'Search pages' : 'Поиск по страницам' })
        await select(/^Priority$|^Приоритет$/).press('ArrowUp')
        await expect(select(/^Priority$|^Приоритет$/)).toHaveValue('high')
        await fits()

        await button(/^7 ·/).press('Enter')
        const preview = page.getByRole('region', { name: /Recommendations|Рекомендации/ })
        await preview.locator('summary').press('Enter')
        await select(/Simulated primary goal|Основная цель для проверки/).selectOption('software-development')
        await select(/Additional group|Дополнительная группа/).selectOption('software-engineering')
        const first = preview.locator('ol > li').first()
        await expect(first).toContainText(search)
        await expect(preview.getByText(/Construction —/)).toBeVisible()
        const access = select(/Availability|Доступность/)
        const choice = select(/Simulated preference|Личный выбор для проверки/)
        await tool.selectOption('search')
        await choice.selectOption('not-relevant')
        await expect(preview.locator('ol')).not.toContainText(search)
        await expect(preview.locator('ul')).toContainText(/Rejected by the person|Отклонено пользователем/)
        await choice.selectOption('essential')
        await access.selectOption('workspace-policy')
        await expect(preview.locator('ol')).not.toContainText(search)
        await expect(preview.locator('ul')).toContainText(/Disabled by workspace|Отключено в рабочем пространстве/)
        await tool.selectOption('git-remote')
        await choice.selectOption('not-relevant')
        await tool.selectOption('merge-review')
        await access.selectOption('merge-request')
        await tool.selectOption('page-writing')
        await access.selectOption('permission')
        const excluded = preview.locator('ul')
        await expect(excluded).toContainText(/Rejected by the person|Отклонено пользователем/)
        await expect(excluded).toContainText(/Merge request needed|Нужен запрос на слияние/)
        await expect(excluded).toContainText(/Permission denied|Недостаточно прав/)
        await expect(excluded).toContainText(/Requires another capability|Требуется другая возможность/)
        await expect(preview.locator('ol')).not.toContainText(/Git|Review merge requests|Проверка запросов/)
        await tool.selectOption('api-testing')
        await choice.selectOption('essential')
        await access.selectOption('http-operation')
        await tool.selectOption('api-reference')
        await choice.selectOption('not-relevant')
        const testing = excluded.getByRole('listitem').filter({ hasText: /API testing|Тестирование API/ })
        await expect(testing).toContainText(/HTTP operation needed|Нужна операция HTTP/)
        await expect(testing).toContainText(/API reference|Справочник API/)
        await expect(testing).toContainText(/Rejected by the person|Отклонено пользователем/)
        await expect(preview.locator('ol')).not.toContainText(/API testing|Тестирование API/)
        await tool.selectOption('project-blueprints')
        await access.selectOption('platform')
        await expect(preview.getByText(/Construction — (Unavailable|Недоступно)/)).toBeVisible()
        await expect(excluded).toContainText(/Disabled by platform|Отключено на платформе/)
        await fits()
        expect(writes).toBe(0)
        await save.press('Enter')
        await expect(page.getByRole('status')).toContainText(/Draft saved|Черновик сохранён/)
        const rules = initialRecommendationRules()
        const development = rules.presets.find(p => p.key === 'software-development')!
        development.methodology = 'construction'
        development.groups.push('writing-and-organization')
        rules.groups[0]!.capabilities.push('search')
        rules.priorities.find(p => p.capabilityId === 'search')!.priority = 'high'
        expect(draft).toEqual({ ...initial, revision: 'saved', rules })
        await button(/Clear preview|Очистить пробные ответы/).press('Enter')
        await expect(preview.locator('ul')).toHaveCount(0)

        await page.reload()
        await button(/^5 ·/).press('Enter')
        await preset.selectOption({ label: locale === 'en' ? 'Software development' : 'Разработка ПО' })
        await expect(select(/Suggested methodology|Рекомендуемая методология/)).toHaveValue('construction')
        await expect(check(/Writing and organization|Создание и организация/)).toBeChecked()
        await button(/^6 ·/).press('Enter')
        await expect(check(search)).toBeChecked()
        await tool.selectOption({ label: locale === 'en' ? 'Search pages' : 'Поиск по страницам' })
        const priority = select(/^Priority$|^Приоритет$/)
        await expect(priority).toHaveValue('high')
        await priority.press('ArrowDown')
        await save.press('Enter')
        const alert = page.getByRole('alert')
        await expect(alert).toContainText(/Another administrator|Другой администратор/)
        await expect(alert.locator('..')).toBeFocused()
        await expect(priority).toHaveValue('normal')
        await expect(save).toBeDisabled()
        await fits()
      })
    })
  }
}

test('announces ambiguous mappings and withholds the ranking', async ({ page }) => {
  await page.route('**/v1/me', route => route.fulfill({ json: { locale: 'en', mode: 'session', isAdmin: true } }))
  await page.route('**/v1/admin/onboarding/questionnaire', route => route.fulfill({ json: {
    ...initial, questions: [...initial.questions, { ...initial.questions[0], id: 'also-goals' }],
  } }))
  await page.goto(path)
  await page.getByRole('button', { name: /7 · Preview/ }).press('Enter')
  const preview = page.getByRole('region', { name: 'Recommendations' })
  await expect(preview.getByRole('alert')).toContainText('same answer field')
  await expect(preview.locator('ol')).toHaveCount(0)
})
