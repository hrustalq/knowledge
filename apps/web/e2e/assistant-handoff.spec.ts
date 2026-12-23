import { expect, test, type Page } from '@playwright/test'

// The specialist handoff (#1478, part of #1461): a read-only agent offers the
// request to one that can write, the switch names that agent, and accepting it
// sends the intent with the offering message's id — which is what lets the API
// rebuild the gathered context. Declining is doing nothing: no request exists
// until the button is pressed.
//
// The conversation is served from here — the thread read and the agent roster
// are route-mocked, the turn itself is an intercepted `done` frame — so the
// case needs no model, no provider and no seeded chat.
const THREAD_ID = '5f0f7f52-6b1a-4a8d-9c1e-0b6a1c2d3e4f'
const WORKSPACE = '11111111-1111-4111-8111-111111111111'
const OFFERING_ID = '6a1a8a63-7c2b-4b9e-8d2f-1c7b2d3e4f5a'
const USER_ID = '7b2b9b74-8d3c-4c0f-9e3a-2d8c3e4f5a6b'
const INTENT = 'Create an onboarding page for new backend hires'

const thread = {
  id: THREAD_ID,
  workspaceId: WORKSPACE,
  documentId: null,
  title: 'Onboarding page',
  modelId: null,
  level: null,
  createdBy: '00000000-0000-4000-8000-000000000001',
  createdAt: '2026-11-28T10:00:00.000Z',
  updatedAt: '2026-11-28T10:05:00.000Z',
}

const messages = [
  {
    id: '8c3c0c85-9e4d-4d1f-8f4b-3e9d4f5a6b7c',
    threadId: THREAD_ID,
    role: 'user',
    content: 'Write up onboarding for the backend team.',
    toolCalls: [],
    sources: [],
    uiBlocks: [],
    prompt: null,
    citations: [],
    confidence: null,
    createdAt: '2026-11-28T10:00:00.000Z',
  },
  {
    id: OFFERING_ID,
    threadId: THREAD_ID,
    role: 'assistant',
    agentKey: 'researcher',
    content: 'I can gather what we have, but writing the page is not something this agent can do.',
    toolCalls: [{ tool: 'search_knowledge', arguments: '{"query":"onboarding"}', ok: true }],
    sources: [],
    uiBlocks: [],
    prompt: { kind: 'mode-switch', intent: INTENT, agent: 'author' },
    citations: [],
    confidence: null,
    createdAt: '2026-11-28T10:00:05.000Z',
  },
]

/** The turn the pane posts when the handoff is accepted. */
const acceptedUserMessage = {
  id: USER_ID,
  threadId: THREAD_ID,
  role: 'user',
  content: INTENT,
  toolCalls: [],
  sources: [],
  uiBlocks: [],
  prompt: null,
  citations: [],
  confidence: null,
  createdAt: '2026-11-28T10:06:00.000Z',
}

const reply = {
  id: '9d4d1d96-af5e-4e2a-9a5c-4f1e5a6b7c8d',
  threadId: THREAD_ID,
  role: 'assistant',
  agentKey: 'author',
  content: 'Started the page from what the conversation already gathered.',
  toolCalls: [{ tool: 'create_document', arguments: '{"title":"Onboarding"}', ok: true }],
  sources: [],
  uiBlocks: [],
  prompt: null,
  citations: [],
  confidence: null,
  createdAt: '2026-11-28T10:06:05.000Z',
}

/** What the pane posted, so the handoff body can be asserted. */
let posted: Record<string, unknown>[] = []

async function openThread(page: Page): Promise<void> {
  posted = []
  // Names, not prompts: the switch resolves the target through the cached roster.
  await page.route('**/v1/ai/agents/choices**', (route) =>
    route.fulfill({ json: { agents: [{ key: 'researcher', name: 'Researcher' }, { key: 'author', name: 'Writer', description: 'Writes pages' }] } }),
  )
  await page.route('**/v1/assistant/threads**', (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() === 'POST' && /\/messages\/stream$/.test(url.pathname)) {
      posted.push(request.postDataJSON() as Record<string, unknown>)
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        body:
          `data: ${JSON.stringify({ type: 'user-message', agentKey: 'author', message: acceptedUserMessage })}\n\n` +
          `data: ${JSON.stringify({ type: 'done', message: reply })}\n\n`,
      })
    }
    if (request.method() !== 'GET') return route.continue()
    if (/\/threads\/[^/]+$/.test(url.pathname)) return route.fulfill({ json: { thread, messages } })
    return route.fulfill({ json: { threads: [thread], nextCursor: null } })
  })
  // `?thread=` is how a chat opens by id; the server render cannot see the mock,
  // finds no such thread, and the client then reads it through the mock.
  await page.goto(`/assistant?thread=${THREAD_ID}`)
}

const switchButton = (page: Page) => page.getByRole('button', { name: 'Switch to Writer and continue' })

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
})

test('the offer names the target agent and states what the switch carries', async ({ page }) => {
  await openThread(page)

  const card = page.locator('.kn-msg section').filter({ hasText: 'Switch to Writer' })
  await expect(card).toBeVisible()
  await expect(card).toContainText('Switch to Writer')
  await expect(card).toContainText(
    'Writer can create and edit pages. The request goes over with what this conversation has already gathered.',
  )
  // The intent the request will be re-sent as, verbatim.
  await expect(card).toContainText(INTENT)
  await expect(switchButton(page)).toBeVisible()
})

test('declining sends nothing — no turn is posted before the button is pressed', async ({ page }) => {
  await openThread(page)
  await expect(switchButton(page)).toBeVisible()
  // Nothing has been sent: the offer alone never calls the API.
  expect(posted).toEqual([])
})

test('accepting posts the intent, the target and the offering message, then shows the handoff done', async ({ page }) => {
  await openThread(page)

  await switchButton(page).click()
  // The accepted turn: Agent mode, the target the prompt named, and the
  // offering message whose gathered context the server rebuilds.
  await expect.poll(() => posted.length).toBe(1)
  expect(posted[0]).toMatchObject({
    content: INTENT,
    mode: 'agent',
    agentKey: 'author',
    handoffFrom: OFFERING_ID,
  })

  // The reply landed and the offer is now the record of an accepted switch.
  await expect(page.getByText(reply.content)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Agent: Writer', exact: true })).toBeVisible()
  for (const [name, key] of [['Researcher', 'researcher'], ['Writer', 'author']]) {
    const avatar = page.getByRole('img', { name: 'Reply from ' + name })
    await expect(avatar).toBeVisible()
    await expect(avatar.locator('img')).toHaveAttribute('src', '/agents/' + key + '.webp')
  }
  await expect(page.locator('.kn-msg section').filter({ hasText: 'Switched to Writer' })).toBeVisible()
})
