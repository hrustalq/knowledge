import { test, type Page } from '@playwright/test'
import { WORKSPACE as workspaceId } from './editor-ai-panel'

export async function setupAiSettings(page: Page, admin: boolean, lang: string) {
  await page.context().addCookies([{ name: 'kn_lang', value: lang, url: test.info().project.use.baseURL! }])
  await page.addInitScript(({ lang }) => {
    localStorage.setItem('kn_lang', lang)
    // Resolve the session and grants from this fixture even when SSR has a different principal.
    Object.defineProperty(window, '__PINIA__', { configurable: true, set() {}, get: () => undefined })
    document.addEventListener('readystatechange', () => document.querySelector('#app')?.replaceChildren(), { once: true })
  }, { lang })
  const data: Record<string, unknown> = {
    me: { mode: 'session', userId: 'owner', emailVerified: true, displayName: 'Owner', memberships: [{ workspaceId, role: admin ? 'admin' : 'viewer' }] },
    'me/permissions': { 'workspace:admin': admin, 'workspace:view': true },
    workspaces: { workspaces: [{ id: workspaceId, workspaceId, slug: 'example', name: 'Example' }] },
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
