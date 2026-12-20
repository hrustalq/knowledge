import { expect, test, type Page } from '@playwright/test'
import type { AiHealthResponse } from '@knowledge/contracts'
import { hydrated, WORKSPACE as workspaceId } from './fixtures/editor-ai-panel'

const target = { agentName: 'Reviewer', agentKey: 'reviewer', methodology: null, projects: [] }
const report: AiHealthResponse = {
  checkedAt: '2026-12-19T12:00:00Z',
  checkedAgents: 3,
  findings: [
    { ...target, check: 'fallback', evidence: ['review-mini'] },
    { ...target, check: 'noProvider', agentName: 'Planner', agentKey: 'planner', evidence: [] },
    { ...target, check: 'missingTools', agentName: 'Modeller', agentKey: 'modeller', methodology: 'Discovery',
      projects: ['Billing', 'Returns'], evidence: ['mcp__catalog__lookup_product_by_external_reference'] },
  ],
}

async function setup(page: Page, admin: boolean, lang: string) {
  await page.context().addCookies([{ name: 'kn_lang', value: lang, url: test.info().project.use.baseURL! }])
  await page.addInitScript(({ workspaceId, lang }) => {
    localStorage.setItem('kn_ws', workspaceId)
    localStorage.setItem('kn_lang', lang)
    // Resolve the session and grants from this fixture even when SSR has a different principal.
    Object.defineProperty(window, '__PINIA__', { configurable: true, set() {}, get: () => undefined })
  }, { workspaceId, lang })
  const data: Record<string, unknown> = {
    me: { mode: 'session', userId: 'owner', emailVerified: true, displayName: 'Owner', memberships: [{ workspaceId, role: admin ? 'admin' : 'viewer' }] },
    'me/permissions': { 'workspace:admin': admin, 'workspace:view': true },
    workspaces: { workspaces: [{ id: workspaceId, workspaceId, name: 'Example' }] },
    [`workspaces/${workspaceId}/features`]: { disabled: [], unavailable: [], purposeAsked: true },
    [`workspaces/${workspaceId}/editing-policy`]: { publishMode: { effective: 'review' }, historyAudience: { effective: 'everyone' } },
    'ai/agents': { agents: [] }, 'ai/models': { models: [] }, connectors: { connectors: [] },
    'ai/agents/runs/active': { total: 0, runs: [], offset: 0 }, 'auth/url-ticket': { ticket: 'kt_fixture' },
  }
  await page.routeWebSocket('**/v1/events/ws*', () => {})
  await page.route('**/v1/**', route => {
    const path = new URL(route.request().url()).pathname.split('/v1/')[1]!
    return route.fulfill({ json: data[path] ?? { items: [], projects: [], counts: {}, documents: [], threads: [], entries: [], unread: 0 } })
  })
}

for (const lang of ['en', 'ru']) {
  test(`AI health checks again after a repair and never treats failure as healthy (${lang})`, async ({ page }) => {
    const ru = lang === 'ru'
    await page.setViewportSize({ width: ru ? 360 : 1440, height: 900 })
    await setup(page, true, lang)
    let result: AiHealthResponse | null = report
    let release!: () => void
    const loading = new Promise<void>(resolve => { release = resolve })
    await page.route('**/v1/ai/health?*', async route => {
      expect(new URL(route.request().url()).searchParams.get('workspaceId')).toBe(workspaceId)
      await loading
      if (!result) return route.fulfill({ status: 503, json: { message: 'SECRET' } })
      return route.fulfill({ json: result })
    })
    await page.goto('/settings/ai/health')
    await hydrated(page)
    const pane = page.locator('[data-kn-pane="3"]')
    await expect(pane).toContainText(ru ? 'Проверяем настройки' : 'Checking settings')
    release()
    await expect(pane.getByRole('heading', { level: 2 }).first()).toHaveText(ru ? 'Вызов модели заблокирован' : 'Model calls blocked')
    await expect(pane).toContainText(ru ? 'Предупреждений — 2' : 'Warnings — 2')
    for (const text of ['Reviewer', 'review-mini', 'Discovery', 'Billing', 'mcp__catalog__lookup']) await expect(pane).toContainText(text)
    for (const section of ['config', 'agents', 'plugins']) await expect(pane.locator(`a[href="/settings/ai/${section}"]`)).toBeVisible()
    expect(await pane.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.screenshot({ path: test.info().outputPath(ru ? 'mobile.png' : 'desktop.png'), fullPage: true, animations: 'disabled' })
    await pane.locator('a[href="/settings/ai/agents"]').press('Enter')
    await expect(page).toHaveURL(/\/settings\/ai\/agents$/)
    result = { ...report, findings: [] }
    await page.goBack()
    const clear = ru ? 'Проблем с настройками' : 'No model or tool'
    await expect(pane).toContainText(clear)
    await expect(pane).not.toContainText('Reviewer')
    result = null
    await pane.getByRole('button', { name: ru ? 'Обновить' : 'Refresh' }).click()
    await expect(pane.getByRole('alert')).toContainText(ru ? 'Не удалось' : 'Could not')
    await expect(pane).not.toContainText(clear)
    await expect(pane).not.toContainText('SECRET')
    await expect(pane).toContainText(ru ? 'Последняя успешная проверка' : 'Last successful check')
    result = report
    await pane.getByRole('button', { name: ru ? 'Повторить' : 'Retry' }).click()
    await expect(pane).toContainText('Reviewer')
  })
}

test('members see contact guidance without health or repair links', async ({ page }) => {
  await setup(page, false, 'en')
  const reads: string[] = []
  page.on('request', request => {
    if (/\/v1\/ai\/(health|settings|agents|plugins)\?/.test(request.url())) reads.push(request.url())
  })
  await page.goto('/settings/ai/health')
  await hydrated(page)
  await expect(page.getByText('Contact a workspace admin to check AI settings.')).toBeVisible()
  for (const section of ['health', 'config', 'agents', 'plugins']) await expect(page.locator(`a[href="/settings/ai/${section}"]`)).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Skills', exact: true })).toHaveAttribute('href', '/settings/ai/skills')
  expect(reads).toEqual([])
})
