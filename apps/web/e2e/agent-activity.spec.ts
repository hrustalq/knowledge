import { expect, test } from '@playwright/test'
import { hydrated, WORKSPACE as workspaceId } from './fixtures/editor-ai-panel'

const agent = { key: 'curator', name: 'Curator', description: 'Fixture', enabled: true, runnable: true, builtIn: true,
  tools: [], missing: [], overridden: [], model: 'example', purpose: 'chat' }
const createdAt = '2026-12-19T12:00:00Z'
const id = '21111111-1111-4111-8111-111111111111'

for (const width of [1280, 360]) {
  test(`agent activity survives a lost update and reload at ${width}px`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
    await page.setViewportSize({ width, height: 800 })
    await page.addInitScript(() => {
      Object.defineProperty(window, '__PINIA__', { configurable: true, set() {}, get: () => undefined })
      document.addEventListener('readystatechange', () => document.querySelector('#app')?.replaceChildren(), { once: true })
    })
    let unavailable = false
    const run = { id, workspaceId, agentName: agent.name, agentKey: agent.key, trigger: 'manual', createdAt,
      status: 'running', attempt: 0, findings: [], findingCount: 0, startedAt: createdAt, finishedAt: null as string | null }
    const steps: object[] = []
    const reads: string[] = []
    await page.routeWebSocket('**/v1/events/ws*', () => {}) // Drop every frame.
    await page.route('**/v1/**', async route => {
      const url = new URL(route.request().url())
      const path = url.pathname.split('/v1/')[1]!
      if (path.endsWith('/steps')) {
        if (unavailable) return route.fulfill({ status: 403, json: { message: 'unavailable' } })
        const from = Number(url.searchParams.get('cursor'))
        reads.push(String(from))
        return route.fulfill({ json: {
          steps: steps.slice(from, from + 200), nextCursor: steps.length > from + 200 ? String(from + 200) : null,
          usage: { calls: 2, totalTokens: 107, costs: [], estimated: false },
        } })
      }
      const data: Record<string, unknown> = {
        me: { mode: 'session', userId: 'owner', emailVerified: true, displayName: 'Owner', memberships: [{ workspaceId, role: 'admin' }] },
        'me/permissions': { 'workspace:admin': true, 'workspace:contribute': true, 'workspace:read': true },
        workspaces: { workspaces: [{ id: workspaceId, workspaceId, slug: 'example', name: 'Example' }] },
        [`workspaces/${workspaceId}/features`]: { disabled: [], unavailable: [], purposeAsked: true },
        [`workspaces/${workspaceId}/editing-policy`]: { publishMode: { effective: 'review' }, historyAudience: { effective: 'everyone' } },
        'auth/url-ticket': { ticket: 'kt_fixture' }, 'ai/agents': { agents: [agent] }, 'ai/models': { models: [] },
        connectors: { connectors: [] }, 'ai/agents/curator/run': run, 'ai/agents/runs': { runs: [run], counts: {}, nextCursor: null },
        [`ai/agents/runs/${id}`]: run,
      }
      await route.fulfill({ json: data[path] ?? { items: [], projects: [], counts: {}, documents: [], threads: [], entries: [], unread: 0 } })
    })
    await page.goto(width === 1280 ? '/settings/ai/agents' : '/settings/ai/runs')
    await hydrated(page)
    if (width === 1280) {
      await page.getByRole('button', { name: 'Run now', exact: true }).click()
      await page.getByRole('button', { name: 'Open run' }).click()
    } else {
      await page.getByRole('link', { name: 'Open run' }).press('Enter')
    }
    await expect(page).toHaveURL(new RegExp('/agents/runs/' + id + '$'))
    await expect(page.getByText(/No steps yet/)).toBeVisible()
    run.status = 'succeeded'
    run.finishedAt = '2026-12-19T12:01:00Z'
    await expect(page.getByText('This run logged no steps.')).toBeVisible({ timeout: 12_000 })
    unavailable = true
    await page.reload()
    await expect(page.getByRole('alert').filter({ hasText: 'Could not load' })).toBeVisible()
    unavailable = false
    steps.push(...Array.from({ length: 199 }, (_, i) => ({ id: String(i + 1), createdAt, kind: 'model', ok: true, durationMs: 120, tokens: 5 })))
    steps.push({ id: '200', createdAt, kind: 'tool-start', callId: 'lost', attempt: 0 })
    steps.push({ id: '201', createdAt, kind: 'tool', name: 'search_knowledge', ok: false, durationMs: 42, attempt: 0 })
    await page.getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByText('Showing part of the history.')).toBeVisible()
    await page.reload()
    await page.getByRole('button', { name: 'Show latest' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'search_knowledge' })).toContainText('failed')
    await expect(page.getByText(/outcome unknown/)).toBeVisible()
    await expect(page.getByRole('region', { name: 'Steps' }).getByRole('listitem')).toHaveCount(201)
    expect(reads.at(-1)).toBe('200')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}
