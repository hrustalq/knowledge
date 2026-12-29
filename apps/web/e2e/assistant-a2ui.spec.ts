import { expect, test, type Page } from '@playwright/test'
import type { AssistantThreadContext } from '@knowledge/contracts'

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
const update = {
  version: '1.0',
  updateComponents: {
    surfaceId: THREAD_ID,
    components: [{ id: 'goLabel', component: 'Text', text: 'Sent' }],
  },
}
const reply = message({
  id: '3d3d3d3d-3333-4333-8333-333333333333',
  role: 'assistant',
  content: 'Thanks — noted.',
  uiBlocks: [{ component: 'a2ui', surfaceId: THREAD_ID, messages: [update] }],
  createdAt: '2026-11-28T10:06:05.000Z',
})

/** What the pane posted, so the action body can be asserted. */
let posted: Record<string, unknown>[] = []

async function openThread(page: Page, turns: Record<string, unknown>[] = messages, context?: AssistantThreadContext): Promise<void> {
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
    if (/\/threads\/[^/]+$/.test(url.pathname)) return route.fulfill({ json: { thread, messages: turns, context } })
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

async function controlStream(page: Page) {
  // route.fulfill delivers a whole body at once. Hold the stream open between
  // deltas so the browser actually paints the incomplete block.
  await page.evaluate(() => {
    const fetch = window.fetch
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/messages/stream')) return fetch(input, init)
      const body = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.close())
          window.addEventListener('assistant-frame', (event) => {
            const frame = (event as CustomEvent).detail
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`))
            if (frame.type === 'done' || frame.type === 'error') controller.close()
          })
        },
      })
      return Promise.resolve(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
    }
  })
  const send = (detail: unknown) => page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent('assistant-frame', { detail }))
  }, detail)
  return send
}

const savedMeter = {
  meterId: '4ff1b7bb-2eee-40f3-bfaf-d7585e8051db', callSequence: 2, model: 'test',
  usedTokens: 40_910, limitTokens: 1_000_000, estimated: false,
}

async function checkMeterReturn(page: Page) {
  const meter = page.getByRole('button', { name: /Last completed call, 40,910 tokens used/ })
  const reading = async () => JSON.parse(await meter.getAttribute('data-context-diagnostic') ?? 'null')
  await expect.poll(reading).toEqual({ ...savedMeter, source: 'thread-response' })
  await page.getByRole('button', { name: 'Account menu' }).click()
  await page.locator('a[href$="/settings/profile"]').click()
  await expect(page).toHaveURL(/settings\/profile/)
  await page.goBack()
  await expect.poll(reading).toEqual({ ...savedMeter, source: 'cached-view' })
  await page.reload()
  await expect.poll(reading).toEqual({ ...savedMeter, source: 'thread-response' })
}

for (const navigate of [false, true]) {
  test('a smaller live estimate settles independently of the previous call, navigation=' + navigate, async ({ page }) => {
    await openThread(page, messages, savedMeter)
    if (navigate) await checkMeterReturn(page)
    const send = await controlStream(page)
    await surfaceButton(page, 'Send').click()
    await send({ type: 'user-message', message: actionUserMessage })
    const context = { ...savedMeter, meterId: crypto.randomUUID(), callSequence: 1, estimated: true, usedTokens: 19_861 }
    await send({ type: 'context', context: { ...context, content: 'private', arguments: 'private' } })
    const meter = page.getByRole('button', { name: /Context window/ })
    await expect(meter).toHaveAccessibleName(/Current call · estimated, 19,861 tokens used, 980,139 tokens left, Model limit — 1,000,000 tokens/)
    expect(JSON.parse((await meter.getAttribute('data-context-diagnostic'))!)).toEqual({ ...context, source: 'live-estimate' })
    await send({ type: 'done', message: reply, context: { ...context, usedTokens: 20_005 } })
    await expect(meter).toHaveAccessibleName(/Last completed call · estimated, 20,005 tokens used/)
    expect(JSON.parse((await meter.getAttribute('data-context-diagnostic'))!)).toEqual({ ...context, source: 'final-frame', usedTokens: 20_005 })
  })
}

async function startTurn(page: Page) {
  await openThread(page)
  const send = await controlStream(page)
  await surfaceButton(page, 'Send').click()
  await send({ type: 'user-message', message: actionUserMessage })
  return send
}

async function startReply(page: Page, withTool: boolean) {
  const send = await startTurn(page)
  if (withTool) {
    await send({ type: 'tool-call', phase: 'started', tool: 'search_knowledge' })
    await send({ type: 'tool-call', phase: 'finished', tool: 'search_knowledge', ok: true })
  }
  await send({ type: 'status', phase: 'responding' })
  await expect(page.locator('.thinking-dots')).toBeVisible()
  return send
}

test('progress follows the language when returning to the same running reply', async ({ page }) => {
  await page.route('**/v1/me', (route) =>
    route.request().method() === 'PATCH' ? route.fulfill({ json: {} }) : route.continue(),
  )
  const send = await startTurn(page)
  const status = page.locator('[data-index] [aria-live="polite"]')
  await expect(status).toHaveText('Thinking…')

  // Change language without sending another frame or starting a new turn.
  async function switchTo(language: 'Русский' | 'English') {
    await page.getByRole('button', { name: /Account menu|Меню аккаунта/ }).click()
    await page.locator('a[href$="/settings/profile"]').click()
    await surfaceButton(page, language).click()
    await expect(page.locator('html')).toHaveAttribute('lang', language === 'Русский' ? 'ru' : 'en')
    await page.goBack()
  }
  await switchTo('Русский')
  await expect(status).toHaveText('Думаю…')
  await send({ type: 'tool-call', phase: 'started', tool: 'list_relations' })
  await expect(status).toHaveText('Проверяю связи страницы…')
  await send({ type: 'tool-call', phase: 'finished', tool: 'list_relations', ok: true })
  await send({ type: 'status', phase: 'responding' })
  await expect(status).toHaveText('Пишу ответ…')
  await expect(page.getByText('Связи страницы проверены', { exact: true })).toBeVisible()
  await switchTo('English')
  await expect(status).toHaveText('Writing the answer…')
  await expect(page.getByText('Checked page relations', { exact: true })).toBeVisible()
  await send({ type: 'delta', text: 'Visible answer' })
  await expect(status).toHaveCount(0)
})

test('an unmapped tool has a localized status and keeps its identity in the receipt', async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'ru', url: baseURL! }])
  const send = await startTurn(page)
  const tool = 'mcp__demo__find_issue'
  await send({ type: 'tool-call', phase: 'started', tool })
  await expect(page.locator('[data-index] [aria-live="polite"]')).toHaveText('Вызываю инструмент…')
  await send({ type: 'tool-call', phase: 'finished', tool, ok: false })
  await expect(page.getByText('Ошибка вызова инструмента', { exact: true })).toHaveAttribute('title', tool)
  const toolCalls = [{ tool, ok: false, arguments: '' }]
  await send({ type: 'done', message: { ...reply, toolCalls, uiBlocks: [] } })
  await expect(page.locator('.kn-tool-chip')).toHaveText(`Ошибка вызова инструмента · ${tool}`)
})

test('progress follows visible prose while step history stays open across tool calls', async ({ page }) => {
  const send = await startReply(page, true)
  const status = page.locator('[data-index] [aria-live="polite"]')
  const search = page.getByText('Searched the workspace', { exact: true })
  await send({ type: 'delta', text: '  \n<a2ui>{}' })
  await expect(search).toBeVisible()
  await expect(status).toBeVisible()
  await send({ type: 'delta', text: '</a2ui>First answer' })
  await expect(page.locator('.markdown-body.is-streaming')).toHaveText('First answer')
  await expect(status).toHaveCount(0)
  await expect(search).toHaveCount(0)
  await surfaceButton(page, 'Show steps (1)').click()
  await expect(search).toBeVisible()
  await expect(status).toHaveCount(0)

  await send({ type: 'tool-call', phase: 'started', tool: 'read_document' })
  await expect(status).toContainText('Reading a page')
  await expect(page.getByRole('list').filter({ hasText: 'First answer' })).toBeVisible()
  await send({ type: 'tool-call', phase: 'finished', tool: 'read_document', ok: true })
  await send({ type: 'delta', text: 'Next answer' })
  await expect(page.locator('.markdown-body.is-streaming')).toHaveText('Next answer')
  await expect(status).toHaveCount(0)
  await expect(search).toBeVisible()
  await surfaceButton(page, 'Hide steps').click()
  await expect(surfaceButton(page, 'Show steps (2)')).toBeVisible()
  await expect(status).toHaveCount(0)
  await expect(page.getByText('Read a page', { exact: true })).toHaveCount(0)
})

for (const withTool of [false, true]) {
  for (const end of ['stop', 'error', 'done']) {
    test(`${withTool ? 'tool-assisted' : 'plain'} reply hides progress during prose and on ${end}`, async ({ page }) => {
      const send = await startReply(page, withTool)
      const content = 'Visible answer'
      await send({ type: 'delta', text: content })
      await expect(page.locator('.markdown-body.is-streaming')).toHaveText(content)
      const progress = page.locator('.thinking-dots, .tool-pulse')
      await expect(progress).toHaveCount(0)
      if (end === 'stop') {
        await surfaceButton(page, 'Stop generating').click()
        await expect(page.getByText('Stopped', { exact: true })).toBeVisible()
        await expect(page.getByText(content)).toBeVisible()
        await expect(page.getByText('Searched the workspace', { exact: true })).toHaveCount(0)
      } else if (end === 'error') {
        await send({ type: 'error', error: { statusCode: 500, message: 'Stream failed' } })
        await expect(page.getByRole('alert').filter({ hasText: 'Stream failed' })).toBeVisible()
        await expect(page.getByText(content)).toHaveCount(0)
      } else {
        const toolCalls = withTool ? [{ tool: 'search_knowledge', ok: true, arguments: '' }] : []
        await send({ type: 'done', message: { ...reply, content, toolCalls, uiBlocks: [] } })
        await expect(page.getByText(content)).toBeVisible()
        if (withTool) await expect(page.locator('.kn-tool-chip')).toHaveText('Searched the workspace')
      }
      await expect(page.locator('.markdown-body.is-streaming')).toHaveCount(0)
      await expect(progress).toHaveCount(0)
    })
  }
}

test('a pause after partial prose swaps the inline caret for progress until text resumes', async ({ page }) => {
  const send = await startReply(page, true)
  const prose = page.locator('.markdown-body.is-streaming')
  const tail = prose.locator('.kn-stream-tail')
  const caret = () => tail.evaluate(el => getComputedStyle(el, '::after').content)
  const status = page.locator('[data-index] [aria-live="polite"]')
  await send({ type: 'delta', text: 'Page created. Next I’ll update `validateAccess`.\n\n' })
  await expect(prose).toHaveText('Page created. Next I’ll update validateAccess.')
  await expect(tail).toHaveText('Page created. Next I’ll update validateAccess.')
  expect(await caret()).toBe('""')
  const height = await prose.evaluate(el => el.clientHeight)
  await expect(status).toHaveText('Working…')
  expect(await caret()).toBe('none')
  expect(await prose.evaluate(el => el.clientHeight)).toBe(height)
  await expect(page.getByText('Searched the workspace', { exact: true })).toHaveCount(0)
  await expect(surfaceButton(page, 'Show steps (1)')).toBeVisible()

  await send({ type: 'delta', text: 'Checking the registry.' })
  await expect(tail).toHaveText('Checking the registry.')
  await expect(status).toHaveCount(0)
  expect(await caret()).toBe('""')
  await send({ type: 'status', phase: 'thinking' })
  await expect(status).toHaveText('Thinking…')
  expect(await caret()).toBe('none')
  await send({ type: 'tool-call', phase: 'started', tool: 'read_document' })
  await expect(status).toContainText('Reading a page')
  await expect(prose).toHaveCount(0)
})

test('streamed lists keep the caret inline and the previous rows stable', async ({ page }) => {
  await openThread(page)
  const send = await controlStream(page)
  await expect(surfaceButton(page, 'Send')).toBeVisible()
  const previous = page.locator('[data-index="1"]').filter({ hasText: 'What should I call you?' })
  const height = await previous.evaluate(el => el.clientHeight)
  await surfaceButton(page, 'Send').click()
  await send({ type: 'user-message', message: actionUserMessage })
  const content = '- First\n- Second'
  await send({ type: 'delta', text: content })
  const prose = page.locator('.markdown-body.is-streaming')
  await expect(prose.locator('li.kn-stream-tail')).toHaveText('Second')
  expect(await previous.evaluate(el => el.clientHeight)).toBe(height)
  const before = await prose.boundingBox()
  await send({ type: 'done', message: { ...reply, content, uiBlocks: [] } })
  await expect(prose).toHaveCount(0)
  const settled = page.locator('.markdown-body').filter({ hasText: 'Second' })
  await expect(settled).toBeVisible()
  expect(await settled.boundingBox()).toMatchObject({ height: before!.height, y: before!.y })
})

test('a burst arriving with done still paints an intermediate reply', async ({ page }) => {
  await openThread(page)
  const send = await controlStream(page)
  await surfaceButton(page, 'Send').click()
  await send({ type: 'user-message', message: actionUserMessage })
  const content = 'An answer delivered in one burst. '.repeat(24).trim()
  const partial = await page.evaluate(async ({ content, reply }) => {
    const painted = new Promise<boolean>((resolve) => {
      const observer = new MutationObserver(() => {
        const text = document.querySelector('.markdown-body.is-streaming')?.textContent?.trim()
        if (text || document.body.textContent?.includes(content)) {
          observer.disconnect()
          resolve(!!text && text.length < content.length && content.startsWith(text))
        }
      })
      observer.observe(document.body, { childList: true, subtree: true })
    })
    for (const detail of [{ type: 'delta', text: content }, { type: 'done', message: { ...reply, content, uiBlocks: [] } }]) {
      window.dispatchEvent(new CustomEvent('assistant-frame', { detail }))
    }
    return painted
  }, { content, reply })
  expect(partial).toBe(true)
  await expect(page.getByText(content)).toBeVisible()
  await expect(page.locator('.markdown-body.is-streaming')).toHaveCount(0)
})

test('a streamed form stays out of Markdown until the validated update lands', async ({ page }) => {
  await openThread(page)
  await page.getByLabel('Your name').fill('Ada')
  const send = await controlStream(page)
  await surfaceButton(page, 'Send').click()
  await send({ type: 'user-message', message: actionUserMessage })
  await send({ type: 'delta', text: 'Thanks <a2' })
  const prose = page.locator('.markdown-body.is-streaming')
  await expect(prose).toHaveText('Thanks')
  const height = await prose.evaluate((el) => el.clientHeight)
  await send({ type: 'delta', text: 'ui>' + JSON.stringify(update, null, 2) + '</a2' })
  await page.evaluate(async () => {
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
  })
  await expect(prose).toHaveText('Thanks')
  expect(await prose.evaluate((el) => el.clientHeight)).toBe(height)
  await expect(page.getByLabel('Your name')).toHaveValue('Ada')
  await send({ type: 'delta', text: 'ui>— noted.' })
  await expect(prose).toHaveText('Thanks — noted.')
  await send({ type: 'done', message: reply })
  await expect(surfaceButton(page, 'Sent')).toBeVisible()
  await expect(page.getByLabel('Your name')).toHaveCount(1)
  await expect(prose).toHaveCount(0)
})

const mr = {
  number: 42, mergeRequestId: '44f14687-31d5-4927-b379-23a869c2ed40', title: 'Update the review process',
  status: 'open', isDraft: false, pageCount: 2, provenance: 'agent', authorId: thread.createdBy,
  sourceBranch: 'assistant/clearer-review', targetBranch: 'main', createdAt: thread.createdAt,
  approvedBy: [] as string[], reviewers: [], threadStats: { total: 3, unresolved: 1 },
}
const review = {
  component: 'a2ui', surfaceId: THREAD_ID,
  messages: [{ version: '1.0', createSurface: { catalogId: CATALOG, surfaceId: THREAD_ID, components: [
    { id: 'root', component: 'MergeRequest', number: 42 },
  ] } }],
}

test('a card-only reply keeps its source and follow-up across chat switches and reloads', async ({ page }) => {
  const other = { ...thread, id: '11111111-1111-4111-8111-111111110002', title: 'Other chat' }
  const source = { documentId: '11111111-1111-4111-8111-111111110001', title: 'Launch checklist', factClass: 'explicit' }
  const opening = { ...messages[0], content: 'Our code is Iris-731. Read the checklist and propose an update.' }
  const card = {
    ...messages[1], content: '', sources: [source], uiBlocks: [review],
    toolCalls: [{ tool: 'read_document', ok: true }, { tool: 'propose_update', label: '!42', ok: true }],
  }
  const question = { ...actionUserMessage, content: 'What were the code, gate and request number?' }
  const answer = { ...reply, content: 'Iris-731 !42 Cedar-58', uiBlocks: [] }
  const requests: unknown[] = []
  const saved: unknown[] = []
  await page.route('**/v1/merge-requests**', route => route.fulfill({ json: { mergeRequest: mr, mergeRequests: [mr] } }))
  await page.route('**/v1/assistant/threads**', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path.endsWith('/messages/stream')) {
      const first = request.postDataJSON().content === opening.content
      if (first) saved.push(opening, card)
      else requests.push({ path, body: request.postDataJSON() })
      return route.fulfill({
        contentType: 'text/event-stream',
        body: `data: ${JSON.stringify({ type: 'user-message', message: first ? opening : question })}\n\n` +
          `data: ${JSON.stringify({ type: 'done', message: first ? card : answer })}\n\n`,
      })
    }
    // Every restore starts at the same saved turn, before the follow-up.
    if (path.endsWith(THREAD_ID)) return route.fulfill({ json: { thread, messages: saved } })
    if (path.endsWith(other.id)) return route.fulfill({ json: { thread: other, messages: [] } })
    return route.fulfill({ json: { threads: [thread, other], nextCursor: null } })
  })
  await page.goto(`/assistant?thread=${THREAD_ID}`)
  const input = page.locator('#chat-input')
  await expect(page.getByRole('heading', { name: thread.title })).toBeVisible()
  await page.getByRole('radio', { name: 'Agent' }).click()
  await input.fill(opening.content)
  await input.press('Enter')
  for (const path of ['in place', 'switch', 'reload']) {
    if (path === 'switch') {
      // Fetch both chats in the browser, outside the server-rendered roster.
      await page.getByRole('textbox', { name: /Search chats/ }).fill('a')
      await page.getByRole('button', { name: /^Other chat/ }).click()
      await expect(page.getByRole('heading', { name: other.title })).toBeVisible()
      await page.getByRole('button', { name: /^Who is asking/ }).click()
    }
    if (path === 'reload') await page.reload()
    await expect(page.locator('.kn-msg').filter({ hasText: opening.content })).toBeVisible()
    await expect(page.locator('[data-rail=sources]')).toContainText(source.title)
    await expect(page.getByRole('button', { name: /!42 Update/ })).toBeVisible()
    await input.fill(question.content)
    await input.press('Enter')
    await expect(page.getByText(answer.content, { exact: true })).toBeVisible()
  }
  expect(requests).toEqual(Array(3).fill(requests[0]))
  expect(requests[0]).toMatchObject({
    path: expect.stringContaining(`/threads/${THREAD_ID}/messages/stream`), body: { content: question.content, mode: 'agent' },
  })
})

test('a saved automatic MR lookup leaves only its normal tool receipt', async ({ page }) => {
  const turn = {
    ...messages[1],
    toolCalls: [{ tool: 'read_merge_request', label: '!42', ok: true }],
    uiBlocks: [{ ...review, surfaceId: 'mr-42' }],
  }
  await openThread(page, [messages[0], turn])
  await expect(page.getByText('Read a merge request', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /!42/ })).toHaveCount(0)
  await expect(page.getByText('This merge request is unavailable in this workspace.')).toHaveCount(0)
})

for (const width of [1280, 390]) {
  test(`review !42 and approve a multi-page change in chat at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const { userId: reviewerId } = await (await page.request.get('/api/v1/me', { failOnStatusCode: true })).json()
    const request = { ...mr }
    const writes: string[] = []
    let revisionId = 'head-1'
    await page.route('**/v1/workspaces/*/members**', route => route.fulfill({ json: { members: [
      { userId: mr.authorId, displayName: 'Maya Chen' },
    ] } }))
    await page.route('**/v1/merge-requests**', route => {
      const url = new URL(route.request().url())
      const op = url.pathname.split('/').pop()
      const respond = (json: unknown) => route.fulfill({ json })
      if (op === 'merge-requests') {
        const rows = url.searchParams.has('search') ? [request] : [
          request, { ...mr, number: 43, mergeRequestId: 'conflict' }, { ...mr, number: 44, isDraft: true, mergeRequestId: 'draft' },
        ]
        return respond({ mergeRequests: rows, counts: { open: rows.length, merged: 0, closed: 0 }, nextCursor: null })
      }
      if (op === 'conflicts') return respond({ pages: [], hiddenPages: Number(url.pathname.includes('/conflict/')) })
      if (op === 'diff') return respond({ mergeRequest: request, hiddenPages: 0, pages: ['Guide', 'Policy'].map(title => ({
        documentId: title, title, compare: { from: null, to: { revisionId }, summary: { additions: 1, deletions: 0 },
          hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'added', text: 'New ' + title }] }] },
      })) })
      if (route.request().method() === 'POST') {
        writes.push(op!)
        if (op === 'approve') request.approvedBy = [reviewerId]
        if (op === 'merge') request.status = 'merged'
      }
      return respond({ mergeRequest: request, permissions: { 'merge-request:contribute': true } })
    })
    await openThread(page, [
      { ...messages[0], content: 'Review !42' },
      { ...messages[1], uiBlocks: [review] },
    ], savedMeter)
    await expect(page.getByRole('link', { name: '!42', exact: true })).toHaveAttribute('href', /\/merge-requests\/42$/)
    const row = page.getByRole('button', { name: /!42 Update/ })
    await expect(row).toBeVisible()
    expect((await row.boundingBox())!.height).toBeLessThanOrEqual(48)
    await expect(surfaceButton(page, 'Approve')).toHaveCount(0)
    const panel = page.getByRole('dialog', { name: /!42 Update/ })
    if (width === 1280) {
      await row.hover()
      await expect(panel).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(panel).toBeHidden()
      await row.press('Enter')
    } else {
      await row.click()
    }
    await expect(panel.getByText('Mergeable', { exact: true })).toBeVisible()
    await page.locator('summary').filter({ hasText: 'Policy' }).click()
    await expect(page.getByText('New Policy', { exact: false })).toBeVisible()
    const card = page.locator('article').filter({ hasText: mr.title }).last()
    expect(await card.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    revisionId = 'head-2'
    await surfaceButton(page, 'Approve').click()
    await expect(page.getByRole('alert').filter({ hasText: 'latest diff' })).toBeVisible()
    expect(writes).toEqual([])
    await surfaceButton(page, 'Approve').click()
    await expect(surfaceButton(page, 'Approved ✓')).toBeDisabled()
    await surfaceButton(page, 'Merge').click()
    await expect(panel.getByText('Merged', { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(row).toBeFocused()
    await expect(row).toContainText('Merged')
    expect(writes).toEqual(['approve', 'merge'])
    if (width === 1280) await checkMeterReturn(page)
    request.status = 'open'
    await page.goto('/merge-requests')
    await expect(page.getByText('Conflicts', { exact: true })).toBeVisible()
    await expect(page.getByText('Draft', { exact: true })).toBeVisible()
    await expect(page.getByText('Maya Chen').first()).toBeVisible()
    await expect(page.getByRole('link', { name: /!43 Update/ })).toHaveAttribute('href', /\/merge-requests\/43$/)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  })
}

test('ProjectBoard and BoardTask share live edits in the chat', async ({ page, request }) => {
  const api = (process.env.E2E_API_URL ?? 'http://localhost:3000') + '/v1'
  const workspaceId = process.env.E2E_WORKSPACE_ID ?? WORKSPACE
  const { project } = await (await request.post(api + '/projects', { data: { workspaceId, name: 'Chat board ' + Date.now() } })).json()
  const { projectId } = project
  const path = api + '/projects/' + projectId + '/board'
  const { id: taskId } = await (await request.post(path, { data: {
    title: 'Review routing', description: 'Check deep links', status: 'ready', kind: 'task',
    documentIds: [], blockedBy: [], related: [], tags: [], area: 'Navigation',
  } })).json()
  const createSurface = {
    surfaceId: THREAD_ID, catalogId: CATALOG,
    components: [
      { id: 'root', component: 'Column', children: ['item', 'board'] },
      { id: 'item', component: 'BoardTask', projectId, taskId },
      { id: 'board', component: 'ProjectBoard', projectId },
    ],
  }
  await openThread(page, [messages[0], {
    ...messages[1], content: 'Project tasks',
    uiBlocks: [{ ...surface, messages: [{ version: '1.0', createSurface }] }],
  }])
  const rows = page.getByRole('button', { name: /Review routing/ })
  await expect(rows).toHaveCount(2)
  await rows.filter({ hasText: 'Check deep links' }).click()
  const sheet = page.getByRole('dialog')
  await sheet.getByRole('combobox', { name: 'Status' }).click()
  await page.getByRole('option', { name: 'In progress' }).click()
  await sheet.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(rows.filter({ hasText: 'In progress' })).toHaveCount(2)
  await page.getByRole('button', { name: 'New task', exact: true }).click()
  await sheet.getByLabel('Title', { exact: true }).fill('Check navigation')
  await sheet.getByRole('button', { name: 'Create task' }).click()
  await expect(page.getByRole('button', { name: /Check navigation/ })).toBeVisible()
  expect((await (await request.get(path)).json()).tasks).toMatchObject([
    { id: taskId, status: 'in-progress' }, { title: 'Check navigation', status: 'backlog' },
  ])
})
