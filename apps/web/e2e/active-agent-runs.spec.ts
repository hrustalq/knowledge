import { expect, test } from '@playwright/test'
import { ACTIVE_RUNS_PAGE, type ActiveAgentRun } from '@knowledge/contracts'
import { hydrated, WORKSPACE as workspaceId } from './fixtures/editor-ai-panel'

const startedAt = '2026-12-19T12:00:00Z'
const arbiter: ActiveAgentRun = {
  id: 'run-a', agentName: 'Arbiter', subjectTitle: 'Billing guide', status: 'running', startedAt,
  action: { kind: 'tool-start', name: 'search_knowledge', ok: null }, stage: null, model: 'example-model', queuedBehind: null,
}
const reviewer: ActiveAgentRun = {
  ...arbiter, id: 'run-b', agentName: 'Reviewer', status: 'pending', action: null, model: null, queuedBehind: { agentName: 'Arbiter' },
}

test.use({ hasTouch: true })

for (const lang of ['en', 'ru']) {
  test(`workspace activity follows attempts and opens the exact run (${lang})`, async ({ page, context, baseURL }) => {
    const mobile = lang === 'ru'
    const title = mobile ? 'Активные запуски во всём пространстве' : 'Active runs across the workspace'
    const width = mobile ? 360 : 1280
    await page.clock.install()
    await page.setViewportSize({ width, height: 800 })
    await context.addCookies([{ name: 'kn_lang', value: lang, url: baseURL! }])
    await page.addInitScript(({ workspaceId, lang }) => {
      localStorage.setItem('kn_ws', workspaceId)
      localStorage.setItem('kn_lang', lang)
      // SSR can hydrate a different roster from the runner's database.
      // Let the shell refresh it from the same fixture as project switches.
      let queries: unknown
      Object.defineProperty(window, '__QUERIES__', {
        configurable: true,
        get: () => queries,
        set: state => {
          state.queries = state.queries.filter((q: { queryKey: string[] }) => q.queryKey[0] !== '/v1/projects')
          queries = state
        },
      })
      Object.defineProperty(window, 'EventSource', { value: class {
        onmessage?: (event: MessageEvent) => void
        onopen?: () => void
        constructor() {
          setTimeout(() => this.onopen?.())
          window.addEventListener('fixture-reopen', () => this.onopen?.())
          window.addEventListener('fixture-frame', e => this.onmessage?.(new MessageEvent('message', {
            data: JSON.stringify({ type: (e as CustomEvent).detail, workspaceId }),
          })))
        }
      } })
    }, { workspaceId, lang })
    await page.routeWebSocket('**/v1/events/ws*', () => {})
    let runs = [arbiter, reviewer]
    let unavailable = false
    let reads = 0
    let permissionReads = 0
    let hold: Promise<void> | undefined
    const frame = (type: string) => page.evaluate(type => {
      window.dispatchEvent(new CustomEvent('fixture-frame', { detail: type }))
    }, type)
    await page.route('**/v1/**', async route => {
      const url = new URL(route.request().url())
      const path = url.pathname.split('/v1/')[1]!
      if (path === 'me/permissions') permissionReads++
      if (path === 'ai/agents/runs/active') {
        reads++
        expect(url.searchParams.get('workspaceId')).toBe(workspaceId)
        expect(url.searchParams.has('projectId')).toBe(false)
        if (unavailable) return route.fulfill({ status: 503, json: { message: 'unavailable' } })
        const offset = Number(url.searchParams.get('offset'))
        const rows = url.searchParams.has('offset') ? runs.slice(offset, offset + ACTIVE_RUNS_PAGE) : []
        const json = { total: runs.length, offset, runs: rows }
        if (hold) await hold
        return route.fulfill({ json })
      }
      const data: Record<string, unknown> = {
        me: { mode: 'session', userId: 'owner', emailVerified: true, displayName: 'Owner', memberships: [{ workspaceId, role: 'viewer' }] },
        'documents/tree': { roots: [] },
        'me/permissions': { 'workspace:view': true },
        projects: { projects: [{ projectId: 'billing', name: 'Billing' }, { projectId: 'returns', name: 'Returns' }] },
        workspaces: { workspaces: [{ id: workspaceId, workspaceId, name: 'Example' }] },
        [`workspaces/${workspaceId}/features`]: { disabled: [], unavailable: [], purposeAsked: true },
        [`workspaces/${workspaceId}/editing-policy`]: { publishMode: { effective: 'review' }, historyAudience: { effective: 'everyone' } },
        'auth/url-ticket': { ticket: 'kt_fixture' }, 'ai/agents/runs': { runs: [], counts: {}, nextCursor: null },
        'ai/agents/runs/run-b': { ...reviewer, createdAt: startedAt, trigger: 'manual', agentKey: 'reviewer', findings: [] },
        'ai/agents/runs/run-b/steps': { steps: [], nextCursor: null },
      }
      return route.fulfill({ json: data[path] ?? { items: [], projects: [], counts: {}, documents: [], threads: [], entries: [], unread: 0 } })
    })
    await page.goto('/settings/ai/runs')
    await hydrated(page)
    const button = page.getByRole('button', { name: new RegExp(title) })
    await expect(button).toContainText('2')
    const panel = page.getByRole('dialog', { name: title })
    const a = panel.getByRole('link', { name: /Arbiter · Billing guide/ })
    const b = panel.getByRole('link', { name: /Reviewer · Billing guide/ })
    if (mobile) await button.tap()
    else await button.press('Enter')
    await expect(a).toContainText(mobile ? 'Ищу по рабочему пространству' : 'Searching the workspace')
    await expect(a).toContainText('example-model')
    await expect(b).toContainText(mobile ? 'Ожидает агента Arbiter' : 'Waiting for Arbiter')
    await expect(b).toContainText(mobile ? 'Модель ещё не определена' : 'Model pending')
    await expect(a).toHaveAttribute('href', '/agents/runs/run-a')
    await expect(b).toHaveAttribute('href', '/agents/runs/run-b')
    await expect(panel.getByRole('link', { name: mobile ? 'Запуски' : 'Runs', exact: true })).toHaveAttribute('href', '/settings/ai/runs')
    if (!mobile) {
      await page.keyboard.press('Tab')
      await expect(a).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(button).toBeFocused()
      const back = page.getByRole('button', { name: /Back to projects/ })
      if (await back.isVisible()) await back.click()
      const grants = permissionReads
      const count = reads
      await page.getByRole('button', { name: /Returns/ }).click()
      await expect.poll(() => permissionReads).toBeGreaterThan(grants)
      await expect.poll(() => reads).toBeGreaterThan(count)
      await expect(button).toContainText('2')
      await button.press('Space')
      await expect(b).toBeVisible()
    }
    const before = reads
    runs = [{ ...reviewer, queuedBehind: null }]
    await frame('agent.run.succeeded')
    await frame('agent.run.step')
    await frame('agent.run.requeued')
    await expect(b).toContainText(mobile ? 'В очереди' : 'Queued')
    expect(reads).toBe(before + 1)
    await expect(a).toHaveCount(0)

    // Drop the start frame. The open panel must reconcile without interaction.
    runs = [{ ...runs[0]!, status: 'running' }]
    await page.clock.fastForward(15_000)
    await expect(b).toContainText(mobile ? 'Запуск' : 'Starting')
    runs = []
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-reopen')))
    await expect(panel).toContainText(mobile ? 'Нет активных запусков' : 'No active runs')
    // A modal phone sheet correctly hides its trigger from the accessibility tree.
    const trigger = page.locator(`header button[title="${title}"]`)
    await expect(trigger).toHaveText(title)

    unavailable = true
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(panel.getByRole('alert')).toContainText(mobile ? 'Не удалось' : 'Could not load')
    unavailable = false
    runs = [...Array.from({ length: ACTIVE_RUNS_PAGE }, (_, i) => ({ ...arbiter, id: 'r' + i, subjectTitle: 'Long'.repeat(50) })), reviewer]
    await panel.getByRole('button', { name: mobile ? 'Повторить' : 'Retry' }).click()
    await expect(trigger).toContainText(String(runs.length))
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    // A background refresh must not send us back to the page we just left.
    const next = reads
    let release!: () => void
    hold = new Promise(resolve => { release = resolve })
    await panel.getByRole('button', { name: mobile ? 'Вперёд' : 'Next' }).click()
    await expect.poll(() => reads).toBeGreaterThan(next)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    hold = undefined
    release()
    await expect(b).toBeFocused()
    await expect.poll(() => reads).toBe(next + 2)
    const previous = reads
    hold = new Promise(resolve => { release = resolve })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(() => reads).toBeGreaterThan(previous)
    hold = undefined
    runs = [{ ...reviewer, subjectTitle: 'Updated' }]
    await frame('acl.changed')
    const target = panel.getByRole('link', { name: /Reviewer · Updated/ })
    await expect(target).toBeVisible()
    const late = page.waitForResponse(response => response.url().includes('/ai/agents/runs/active'))
    release()
    await late
    await expect(b).toHaveCount(0)
    if (mobile) await target.tap()
    else await target.press('Enter')
    await expect(page).toHaveURL(/\/agents\/runs\/run-b$/)
    await expect(panel).toHaveCount(0)
  })
}
