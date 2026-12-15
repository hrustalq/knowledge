import { expect, test, type Page } from '@playwright/test'

// An A2UI surface in the transcript (docs/features/92): the model describes a
// view as declarative JSON, the pane draws it with the catalog's own
// components, an input writes to the surface's data model, and a click sends
// the action back as the next turn — on the same surface, so the answer
// updates the view already on screen instead of opening a second one.
//
// The conversation and the stream are served from here, so the case needs no
// model, no provider and no seeded chat.
const THREAD_ID = '6a1f8e63-7c2b-4b9e-8d3f-1c7a2d4e5f60'
const WORKSPACE = '11111111-1111-4111-8111-111111111111'
const CATALOG = 'https://knowledge.hrustalq.dev/a2ui/catalog/v1/catalog.json'

const thread = {
  id: THREAD_ID,
  workspaceId: WORKSPACE,
  documentId: null,
  title: 'Who is asking',
  modelId: null,
  level: null,
  createdBy: '00000000-0000-4000-8000-000000000001',
  createdAt: '2026-11-28T10:00:00.000Z',
  updatedAt: '2026-11-28T10:05:00.000Z',
}

const message = (over: Record<string, unknown>) => ({
  threadId: THREAD_ID,
  toolCalls: [],
  sources: [],
  uiBlocks: [],
  prompt: null,
  citations: [],
  confidence: null,
  ...over,
})

/** What the first turn drew: a labelled input bound to `/name` and a button that sends it. */
const surface = {
  component: 'a2ui',
  surfaceId: THREAD_ID,
  messages: [
    {
      version: '1.0',
      createSurface: {
        surfaceId: THREAD_ID,
        catalogId: CATALOG,
        dataModel: { name: '' },
        components: [
          { id: 'root', component: 'Column', children: ['who', 'go'] },
          { id: 'who', component: 'TextField', label: 'Your name', value: { '@path': '/name' } },
          { id: 'goLabel', component: 'Text', text: 'Send' },
          {
            id: 'go',
            component: 'Button',
            child: 'goLabel',
            action: {
              event: {
                name: 'send',
                context: { name: { '@path': '/name' } },
                userMessage: 'Send my name',
              },
            },
          },
        ],
      },
    },
  ],
}

const messages = [
  message({
    id: '8c3c0c85-9e4d-4d1f-8f4b-3e9d4f5a6b7c',
    role: 'user',
    content: 'Ask me who I am.',
    createdAt: '2026-11-28T10:00:00.000Z',
  }),
  message({
    id: '1b1b1b1b-1111-4111-8111-111111111111',
    role: 'assistant',
    content: 'What should I call you?',
    uiBlocks: [surface],
    createdAt: '2026-11-28T10:00:05.000Z',
  }),
]

/** The turn the pane posts when the surface's button is clicked. */
const actionUserMessage = message({
  id: '2c2c2c2c-2222-4222-8222-222222222222',
  role: 'user',
  content: 'Send my name',
  createdAt: '2026-11-28T10:06:00.000Z',
})

/**
 * The answer to the action: `updateComponents` only — no `createSurface` — so
 * the view survives because the pane folds every turn's messages for the
 * surface together rather than drawing the newest block alone.
 */
const reply = message({
  id: '3d3d3d3d-3333-4333-8333-333333333333',
  role: 'assistant',
  content: 'Thanks — noted.',
  uiBlocks: [
    {
      component: 'a2ui',
      surfaceId: THREAD_ID,
      messages: [
        {
          version: '1.0',
          updateComponents: {
            surfaceId: THREAD_ID,
            components: [{ id: 'goLabel', component: 'Text', text: 'Sent' }],
          },
        },
      ],
    },
  ],
  createdAt: '2026-11-28T10:06:05.000Z',
})

/** What the pane posted, so the action body can be asserted. */
let posted: Record<string, unknown>[] = []

async function openThread(page: Page): Promise<void> {
  posted = []
  await page.route('**/v1/assistant/threads**', (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() === 'POST' && /\/messages\/stream$/.test(url.pathname)) {
      posted.push(request.postDataJSON() as Record<string, unknown>)
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        body:
          `data: ${JSON.stringify({ type: 'user-message', message: actionUserMessage })}\n\n` +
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

const surfaceButton = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
})

test('the surface renders its bound input and its button', async ({ page }) => {
  await openThread(page)
  await expect(page.getByText('What should I call you?')).toBeVisible()
  await expect(page.getByLabel('Your name')).toBeVisible()
  // Exact: the composer's own send button reads "Send message".
  await expect(surfaceButton(page, 'Send')).toBeVisible()
})

test('a click sends the typed value back as the next turn, on the same surface', async ({ page }) => {
  await openThread(page)

  await page.getByLabel('Your name').fill('Ada')
  await surfaceButton(page, 'Send').click()

  // The input's value wrote to `/name`, and the action's context resolved it.
  await expect.poll(() => posted.length).toBe(1)
  expect(posted[0]!.content).toBe('Send my name')
  expect(posted[0]!.a2uiAction).toMatchObject({
    version: '1.0',
    action: {
      name: 'send',
      surfaceId: THREAD_ID,
      sourceComponentId: 'go',
      context: { name: 'Ada', userMessage: 'Send my name' },
    },
  })

  // The answer updated the same surface: the createSurface from the first turn
  // still applies, so the button's label changes in place.
  await expect(page.getByText('Thanks — noted.')).toBeVisible()
  await expect(surfaceButton(page, 'Sent')).toBeVisible()
  await expect(surfaceButton(page, 'Send')).toHaveCount(0)
})

test('only the newest turn renders the surface — one live copy, not a second one above', async ({ page }) => {
  await openThread(page)
  await page.getByLabel('Your name').fill('Ada')
  await surfaceButton(page, 'Send').click()
  await expect(page.getByText('Thanks — noted.')).toBeVisible()
  // One input, one surface — the earlier turn keeps its prose and drops the view.
  await expect(page.getByLabel('Your name')).toHaveCount(1)
})
