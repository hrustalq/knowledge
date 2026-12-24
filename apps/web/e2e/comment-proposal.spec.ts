import { expect, test } from '@playwright/test'
import { API, WORKSPACE, createEditorProject } from './fixtures/editor-ai-panel'

test('a pending page reply becomes a suggestion that opens a private chat draft', async ({ page, request, context, baseURL }) => {
  await context.addCookies([{ name: 'kn_lang', value: 'en', url: baseURL! }])
  const projectId = await createEditorProject(request)
  const quote = 'Retry the request.'
  const replacement = 'Retry the request up to three times.'
  const created = await request.post(`${API}/v1/documents`, {
    data: {
      workspaceId: WORKSPACE, projectId, title: 'Retry policy', visibility: 'workspace',
      content: { mode: 'inline', format: 'markdown', text: `# Retry policy\n\n${quote}\n` },
    },
  })
  expect(created.ok()).toBe(true)
  const { documentId } = await created.json()
  const threadId = '44444444-4444-4444-8444-444444444444'
  const comment = {
    authorId: '00000000-0000-0000-0000-000000000000', threadId, createdAt: new Date().toISOString(),
    updatedAt: null, replyToId: null,
  }
  let pending = true
  await page.route(`**/v1/documents/${documentId}/threads**`, route => route.fulfill({ json: {
    documentId, threads: [{
      documentId, threadId, createdAt: comment.createdAt, source: 'human', resolved: false, resolvable: true,
      anchor: { type: 'text', quote, revisionId: 'v1' },
      comments: [
        { ...comment, commentId: 'question', agentKey: null, pending: false, body: 'How many retries?' },
        { ...comment, commentId: 'answer', agentKey: 'researcher', pending,
          body: pending ? '' : 'Name the limit.\n\n```suggestion\n' + replacement + '\n```' },
      ],
    }],
  } }))
  const turns: string[] = []
  const chatThread = {
    id: '55555555-5555-4555-8555-555555555555', workspaceId: WORKSPACE, documentId,
    title: 'Retry policy', createdAt: comment.createdAt, updatedAt: comment.createdAt, archivedAt: null,
  }
  await page.route('**/v1/ai/agents/choices**', route => route.fulfill({
    json: { agents: [{ key: 'researcher', name: 'Researcher' }] },
  }))
  await page.route('**/v1/assistant/threads**', route => {
    if (route.request().method() === 'POST') return route.fulfill({ json: { thread: chatThread } })
    if (route.request().url().includes(chatThread.id)) {
      return route.fulfill({ json: { thread: chatThread, messages: [], nextCursor: null } })
    }
    return route.fulfill({ json: { threads: [chatThread], nextCursor: null } })
  })
  page.on('request', req => {
    if (req.method() === 'POST' && req.url().includes('/messages')) turns.push(req.url())
  })
  await page.goto(`/documents/${documentId}?thread=${threadId}`)
  await expect(page.getByRole('status').filter({ hasText: 'working on your request' })).toBeVisible({ timeout: 20000 })
  pending = false
  const proposal = page.getByRole('button', { name: /Suggested change.*Discuss a fix in chat/ })
  await expect(proposal).toBeVisible({ timeout: 12000 })
  await expect(proposal).toContainText(replacement)
  await expect(page.getByText('working on your request', { exact: false })).toHaveCount(0)
  const chat = page.waitForResponse(r => r.url().endsWith('/v1/assistant/threads') && r.request().method() === 'POST')
  await proposal.click()
  expect((await chat).request().postDataJSON()).toMatchObject({ documentId, workspaceId: WORKSPACE })
  await expect(page).toHaveURL(new RegExp('/assistant\\?thread=' + chatThread.id))
  await expect(page.locator('#chat-input')).toHaveValue(/Retry the request\.[\s\S]+up to three times\./)
  expect(turns).toEqual([])
})
