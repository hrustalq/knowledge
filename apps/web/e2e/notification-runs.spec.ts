import { expect, test } from '@playwright/test'
import { hydrated, WORKSPACE } from './fixtures/editor-ai-panel'

const startedAt = '2026-01-15T12:34:00.000Z'
const runs = [
  { subjectTitle: 'Billing guide', status: 'succeeded', findingCount: 2 },
  { subjectTitle: 'Returns policy', status: 'succeeded', findingCount: 0 },
  { subjectTitle: 'Release notes', status: 'failed', findingCount: 0 },
  { subjectTitle: null, status: 'cancelled', findingCount: 0, agentName: null },
  { subjectTitle: 'Long'.repeat(60), status: 'succeeded', findingCount: 1, hasWarnings: true },
]
const entries = [...runs, null].map((run, i) => ({
  id: 'notice-' + i, workspaceId: WORKSPACE, type: run?.status === 'failed' ? 'agent.run.failed' : 'agent.run.succeeded',
  reason: 'participant', category: 'job', readAt: null, createdAt: startedAt, metadata: {}, actor: null,
  subjectType: null, documentId: null, title: null, subjectId: run ? 'run-' + i : null,
  agentRun: run ? { agentName: 'Arbiter', startedAt, hasWarnings: false, ...run } : undefined,
}))

for (const lang of ['en', 'ru']) {
  test(`agent notifications identify each run and withhold unavailable actions (${lang})`, async ({ page, context, baseURL }) => {
    const ru = lang === 'ru'
    await context.addCookies([{ name: 'kn_lang', value: lang, url: baseURL! }])
    await page.setViewportSize({ width: ru ? 360 : 1280, height: 850 })
    let revoked = false
    const read: string[] = []
    await page.route('**/v1/notifications?**', route => route.fulfill({ json: {
      workspaceId: WORKSPACE, unreadCount: entries.length, counts: { job: entries.length }, nextCursor: null,
      entries: revoked ? entries.map(e => ({ ...e, subjectId: null, agentRun: undefined })) : entries,
    } }))
    await page.route('**/v1/notifications/read', route => {
      read.push(...route.request().postDataJSON().ids)
      return route.fulfill({ json: { updated: 1, unreadCount: entries.length - 1 } })
    })
    await page.route('**/v1/ai/agents/runs/**', route => {
      const id = new URL(route.request().url()).pathname.split('/').pop()
      if (id === 'steps') return route.fulfill({ json: { steps: [], nextCursor: null } })
      const run = entries.find(e => e.subjectId === id)?.agentRun
      return route.fulfill({ json: {
        ...run, id, agentKey: 'arbiter', agentName: run?.agentName ?? 'Agent',
        trigger: 'manual', createdAt: startedAt, warnings: [], findings: [],
      } })
    })
    const open = async () => {
      await page.goto('/notifications')
      await hydrated(page)
    }
    await open()
    const list = page.getByRole('tabpanel')
    const rows = list.getByRole('button')
    const unavailable = ru ? 'Запуск агента недоступен' : 'Agent run unavailable'
    await expect(rows.nth(0)).toContainText('Arbiter · Billing guide')
    await expect(rows.nth(0)).toContainText(ru ? '2 находки · Проверить находки' : '2 findings · Review findings')
    await expect(rows.nth(1)).toContainText(ru ? 'Завершён без находок · Открыть запуск' : 'Completed with no findings · View run')
    await expect(rows.nth(2)).toContainText(ru ? 'Ошибка · Открыть журнал' : 'Failed · View activity')
    await expect(rows.nth(3)).toContainText(ru ? /Агент · .*янв.*2026/ : /Agent · .*Jan.*2026/)
    await expect(rows.nth(3)).toContainText(ru ? 'Отменён · Открыть запуск' : 'Cancelled · View run')
    await expect(rows.nth(4)).toContainText(ru ? '1 находка · Есть предупреждения' : '1 finding · Warnings')
    await expect(list.getByRole('button', { name: new RegExp(unavailable) })).toBeDisabled()
    expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    for (let i = 0; i < runs.length; i++) {
      if (i) await open()
      await rows.nth(i).press('Enter')
      await expect(page).toHaveURL(new RegExp('/agents/runs/run-' + i + '$'))
      await expect(page.getByRole('heading', { name: i === 3 ? 'Agent' : 'Arbiter', exact: true })).toBeVisible()
      await expect.poll(() => read[i]).toBe(entries[i]!.id)
    }
    await open()
    await expect(list).toContainText('Billing guide')
    revoked = true
    if (!ru) {
      await page.getByRole('button', { name: /^Notifications/ }).first().click()
      const panel = page.locator('[data-slot=popover-content]')
      await expect(panel.getByText(unavailable)).toHaveCount(entries.length)
      await expect(panel).not.toContainText('Billing guide')
    } else {
      await open()
    }
    await expect(list.getByText(unavailable)).toHaveCount(entries.length)
    await expect(list).not.toContainText('Arbiter')
    await expect(list.locator('button:enabled')).toHaveCount(0)
  })
}
