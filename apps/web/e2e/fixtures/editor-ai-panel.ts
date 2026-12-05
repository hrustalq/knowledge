import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test'

/*
 * What both editor AI panel gates seed and open (#1535, #1537): one module
 * rather than imports from `editor-ai-chat-list.spec.ts`, because importing a
 * spec registers its tests in the importer. `editor-ai-chat-list.spec.ts` keeps
 * every assertion it had and calls these; `editor-ai-panel-title.spec.ts`
 * seeds chats of its own and opens the same panel and roster.
 */

/** The API the gates read and seed through; the `coedit-e2e` job leaves it at `E2E_API_URL`. */
export const API = process.env.E2E_API_URL ?? 'http://localhost:3000'

/** The demo workspace — the one AUTH_MODE=none's dev principal can open a page in. */
export const WORKSPACE = '11111111-1111-4111-8111-111111111111'

/** A project to open `/create` under: the panel needs a page, not a project of its own. */
export async function createEditorProject(request: APIRequestContext): Promise<string> {
  const project = await request.post(`${API}/v1/projects`, {
    data: { workspaceId: WORKSPACE, name: `AI panel ${Date.now()}` },
  })
  expect(project.ok()).toBe(true)
  return (await project.json()).project.projectId
}

/** A chat as the demo person; the roster lists these newest-first. */
export async function createChat(request: APIRequestContext, title: string): Promise<string> {
  const created = await request.post(`${API}/v1/assistant/threads`, { data: { workspaceId: WORKSPACE, title } })
  expect(created.ok()).toBe(true)
  return (await created.json()).thread.id
}

/** The app is mounted: Vue stamps its app on the container it mounted into, so this is hydration, not SSR. */
export async function hydrated(page: Page) {
  await page.waitForFunction(() =>
    Boolean((document.querySelector('#app') as unknown as { __vue_app__?: unknown } | null)?.__vue_app__),
  )
}

/** Opens the AI panel (unless it is already open) and returns it; below 768 the toolbar folds its toggle into More. */
export async function openAiPanel(page: Page, width: number): Promise<Locator> {
  const panel = page.locator('.kn-ai-panel')
  // The toggle closes an open panel, and a closed slot is inert — so press it
  // only when the editor itself says the panel is shut.
  if ((await page.locator('.kn-page-editor').getAttribute('data-ai-open')) !== 'true') {
    if (width >= 768) {
      await page.locator('.kn-ai-toggle').click()
    } else {
      await page.getByRole('button', { name: 'More actions' }).click()
      await page.getByRole('menuitem', { name: 'Assistant' }).click()
    }
  }
  await expect(panel).toBeVisible()
  return panel
}

/** Opens the panel on the roster and returns the rail, once `title` is listed. */
export async function openEditorRoster(page: Page, width: number, title: string): Promise<Locator> {
  const panel = await openAiPanel(page, width)
  await panel.getByRole('button', { name: 'Chats', exact: true }).click()
  const rail = panel.locator('.kn-ai-threads')
  await expect(rail.locator('li').filter({ hasText: title })).toHaveCount(1)
  return rail
}
