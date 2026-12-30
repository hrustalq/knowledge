import { expect, test } from '@playwright/test'
import { setupAiSettings } from './fixtures/ai-settings'
import { hydrated, WORKSPACE as workspaceId } from './fixtures/editor-ai-panel'

for (const lang of ['en', 'ru']) {
  test('maintenance schedules require explicit project and action (' + lang + ')', async ({ page }) => {
    const ru = lang === 'ru'
    await page.setViewportSize({ width: ru ? 360 : 1280, height: 820 })
    await setupAiSettings(page, true, lang)
    const projectId = '11111111-1111-4111-8111-111111111111'
    const agent = {
      key: 'board-groomer', name: 'Groomer', description: '', instructions: 'Check tasks.',
      enabled: true, builtIn: true, runnable: true, tools: [], skillIds: [], overridden: [],
      availableTools: [], missing: [], requires: [], surfaces: ['background'],
      scheduleEnabled: false, scheduleMinutes: 120, scheduleKind: 'interval', scheduleAction: 'report',
    }
    await page.route('**/v1/projects?*', route => route.fulfill({ json: { projects: [
      { projectId, workspaceId, slug: 'docs', name: 'Documentation' },
      { projectId: 'private', workspaceId, slug: 'private', name: 'Hidden', restricted: true },
    ] } }))
    await page.route('**/v1/ai/agents?*', route => route.fulfill({ json: { agents: [agent] } }))
    let patch: unknown
    await page.route('**/v1/ai/agents/board-groomer', route => {
      patch = route.request().postDataJSON()
      return route.fulfill({ json: agent })
    })
    await page.goto('/settings/ai/agents')
    await hydrated(page)
    await page.getByRole('button', { name: /Groomer/ }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText(ru ? 'Выберите проект' : 'Choose a project', { exact: true }).first().click()
    await expect(page.getByRole('option', { name: 'Hidden' })).toHaveCount(0)
    await page.getByRole('option', { name: 'Documentation' }).click()
    await dialog.locator('label').filter({ hasText: ru ? 'по расписанию' : 'on a schedule' }).first().getByRole('checkbox').click()
    const change = dialog.getByRole('checkbox', { name: ru ? /Разрешить по расписанию/ : /Allow scheduled runs/ })
    await expect(change).not.toBeChecked()
    await change.click()
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await dialog.locator('button[type=submit]').click()
    await expect.poll(() => patch).toMatchObject({ workspaceId, scheduleEnabled: true, scheduleProjectId: projectId, scheduleAction: 'apply' })
  })
}
