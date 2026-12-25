import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { StreamTurnOptions } from './assistant-stream'

/**
 * The opening move never overrides the person (#931): `/assistant` resumes the
 * latest thread only if nothing was chosen while the roster loaded.
 */
const fetchApi = vi.fn()
const stream = vi.fn<(options: StreamTurnOptions) => Promise<void>>()
vi.mock('./assistant-stream', () => ({ streamAssistantTurn: (options: StreamTurnOptions) => stream(options) }))
vi.mock('@/shared/api/queries', () => ({ isApiRequestError: (e: unknown) => e instanceof Error && 'status' in e, fetchApi: (...a: unknown[]) => fetchApi(...a), api: { get: (...a: unknown[]) => fetchApi(null, ...a) } }))
const project = vi.fn(() => 'active-project')
vi.mock('@/shared/api/api', () => ({ getWorkspaceId: () => 'ws', getProjectId: () => project() }))

const { useAssistantStore } = await import('./assistant.store')
const { useAuthStore } = await import('@/stores/auth')

const old = { id: 't-old', documentId: null }

describe('project skills', () => {
  it('replays the original document and skill selections when retrying a reply', async () => {
    setActivePinia(createPinia())
    const store = useAssistantStore()
    const question = { content: 'Check @Run book', documentRefs: ['run'], skillIds: ['style'] }
    fetchApi.mockResolvedValueOnce({ thread: old, messages: [
      { ...question, role: 'user', id: 'question', threadId: old.id },
      { role: 'assistant', id: 'answer', threadId: old.id, content: 'Done' },
    ] })
    await store.openThread(old.id)
    const rewind = vi.spyOn(store, 'rewindTo').mockResolvedValue()
    await store.resetFrom(store.messages[1]!)
    expect(rewind).toHaveBeenCalledWith('question')
    expect(stream.mock.calls.at(-1)![0].body).toMatchObject(question)
  })

  it('only supplies an explicitly selected skill project when no page grounds the turn', async () => {
    setActivePinia(createPinia())
    const store = useAssistantStore()
    for (const documentId of [null, 'page']) {
      const thread = { id: documentId ?? 'standalone', documentId }
      fetchApi.mockResolvedValueOnce({ thread, messages: [] })
      await store.openThread(thread.id)
      expect(store.view.composer.skillProjectId).toBeNull()
      store.view.composer.skillProjectId = 'choice'
      await store.sendMessage('test', undefined, { skillIds: ['picked', 'picked'], taskRole: 'handoff-ui' })
      const body = stream.mock.calls.at(-1)![0].body
      expect(body.skillProjectId).toBe(documentId ? undefined : 'choice')
      expect(body.skillIds).toEqual(['picked'])
      expect(body.taskRole).toBe('handoff-ui')
      expect(body).not.toHaveProperty('skillScript')
    }
  })
})

describe('context updates', () => {
  it('keeps estimates separate from the last saved count, then replaces them on done', async () => {
    setActivePinia(createPinia())
    const store = useAssistantStore()
    const context = { usedTokens: 400, limitTokens: 1000, model: 'test', estimated: false }
    fetchApi.mockResolvedValueOnce({ thread: old, messages: [], context })
    await store.openThread(old.id)
    const counts: number[] = []
    stream.mockImplementationOnce(async ({ onFrame }) => {
      for (const usedTokens of [450, 600]) {
        onFrame({ type: 'context', context: { ...context, usedTokens, estimated: true } })
        counts.push(store.contextMeter!.context.usedTokens, store.view.context!.usedTokens)
      }
      onFrame({
        type: 'done',
        message: { ...store.messages[0]!, id: 'answer', role: 'assistant' },
        context: { ...context, usedTokens: 612 },
      })
    })
    await store.sendMessage('test')
    expect(counts).toEqual([450, 400, 600, 400])
    expect(store.live).toBeNull()
    const saved = { ...context, usedTokens: 612 }
    expect(store.contextMeter).toEqual({ source: 'final-frame', context: saved })
    const auth = useAuthStore()
    auth.$patch({ me: { mode: 'session', isAdmin: false } })
    expect(store.contextDiagnostic).toBeUndefined()
    auth.$patch({ me: { isAdmin: true } })
    expect(JSON.parse(store.contextDiagnostic!)).toEqual({ source: 'final-frame', ...saved })
    fetchApi.mockClear()
    await store.openThread(old.id)
    expect(fetchApi).not.toHaveBeenCalled()
    expect(store.contextMeter).toEqual({ source: 'cached-view', context: saved })
    store.startBlank()
    fetchApi.mockResolvedValueOnce({ thread: old, messages: [], context: saved })
    await store.openThread(old.id)
    expect(store.contextMeter).toEqual({ source: 'thread-response', context: saved })
  })

  it('immediately discards the smaller estimate on Stop, even before the stream unwinds', async () => {
    setActivePinia(createPinia())
    const store = useAssistantStore()
    const context = { usedTokens: 400, limitTokens: 1000, model: 'test', estimated: false }
    fetchApi.mockResolvedValueOnce({ thread: old, messages: [], context })
    await store.openThread(old.id)
    const gate = deferred<void>()
    stream.mockReturnValueOnce(gate.promise)
    const pending = store.sendMessage('test')
    const { onFrame } = stream.mock.calls.at(-1)![0]
    const smaller = { ...context, usedTokens: 150, estimated: true }
    onFrame({ type: 'context', context: smaller })
    expect(store.contextMeter).toEqual({ source: 'live-estimate', context: smaller })
    store.stopStreaming()
    onFrame({ type: 'context', context: smaller })
    expect(store.contextMeter?.context).toEqual(context)
    store.startBlank()
    gate.resolve()
    await pending
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

function roster() {
  const { promise: gate, resolve: release } = deferred<void>()
  fetchApi.mockImplementation(async (_qc: unknown, path: string) => {
    if (path === '/v1/assistant/threads') {
      await gate
      return { threads: [old], nextCursor: null }
    }
    return { thread: old, messages: [] }
  })
  return release
}

describe('assistant.openLatest', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    fetchApi.mockReset()
  })

  it('resumes the latest thread when nothing was pressed', async () => {
    const release = roster()
    const store = useAssistantStore()
    const opening = store.openLatest()
    expect(store.resuming).toBe(true)
    release()
    await opening
    expect(store.activeThread?.id).toBe('t-old')
    expect(store.resuming).toBe(false)
  })

  it('stands down when a new chat was started while the roster loaded', async () => {
    const release = roster()
    const store = useAssistantStore()
    const opening = store.openLatest()
    store.startBlank()
    release()
    await opening
    expect(store.activeThread).toBeNull()
    expect(store.threads).toHaveLength(1)
  })
})

describe('thread navigation', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    fetchApi.mockReset()
    stream.mockReset()
  })

  const other = { ...old, id: 't-other' }
  const page = (thread: typeof old, id: string) => ({
    thread, messages: [{ id, threadId: thread.id, role: 'assistant', content: id }], nextCursor: null,
  })

  it('keeps the newest title across a second client, a late frame and a stale history read', async () => {
    const store = useAssistantStore()
    const first = { ...old, title: 'Opening', titleVersion: 1 }
    fetchApi.mockResolvedValueOnce(page(first, 'one'))
    await store.openThread(first.id)
    stream.mockImplementationOnce(async ({ onFrame }) => {
      fetchApi.mockResolvedValueOnce({ threads: [{ ...first, title: 'Saved', titleVersion: 2 }] })
      await store.fetchThreads()
      onFrame({ type: 'user-message', message: store.messages.at(-1)!, title: 'Opening', titleVersion: 1 })
      onFrame({ type: 'done', message: { ...store.messages.at(-1)!, role: 'assistant' } })
    })
    await store.sendMessage('test')
    fetchApi.mockResolvedValueOnce({ threads: [{ ...old, title: 'Opening', titleVersion: 1 }] })
    await store.fetchThreads()
    expect(store.activeThread?.title).toBe('Saved')
    expect(store.threads[0]?.title).toBe('Saved')
  })

  it('keeps the original skill project and agent on follow-ups across project and thread switches', async () => {
    const store = useAssistantStore()
    fetchApi.mockResolvedValueOnce(page(old, 'one')).mockResolvedValueOnce(page(other, 'two')).mockResolvedValueOnce(page(old, 'one'))
    await store.openThread(old.id)
    store.view.composer.agentKey = 'auditor'
    store.view.composer.skillProjectId = 'explicit'
    project.mockReturnValue('switched')
    try {
      stream.mockImplementation(async ({ onFrame }) => {
        onFrame({ type: 'done', message: { ...store.messages.at(-1)!, role: 'assistant' } })
      })
      await store.sendMessage('after switching')
      expect(stream.mock.calls[0]![0].body).toMatchObject({ skillProjectId: 'explicit', agentKey: 'auditor' })
      await store.openThread(other.id)
      expect(store.view.composer.agentKey).toBe('')
      await store.sendMessage('in another chat')
      expect(stream.mock.calls[1]![0].body).not.toHaveProperty('skillProjectId')
      await store.openThread(old.id)
      await store.sendMessage('resumed')
      expect(stream.mock.calls[2]![0].body).toMatchObject({ skillProjectId: 'explicit', agentKey: 'auditor' })
    } finally {
      project.mockReturnValue('active-project')
    }
  })

  it('restores sources before the visible page, preferring newer copies and dropping stale ones on reload', async () => {
    const store = useAssistantStore()
    const first = { documentId: '1', title: 'First' }
    const second = { documentId: '2', title: 'Second' }
    const latest = { ...first, title: 'Current' }
    const response = { thread: old, messages: [{ ...page(old, 'reply').messages[0], sources: [latest] }] }
    fetchApi.mockResolvedValueOnce({ ...response, earlierSources: [first, second], nextCursor: 'reply' })
    await store.openThread(old.id)
    expect(store.documentsTouched).toEqual([latest, second])
    fetchApi.mockResolvedValueOnce({ ...response, nextCursor: null })
    await store.reloadActive()
    expect(store.documentsTouched).toEqual([latest])
  })

  it('blocks read-only sends and clears both the transcript and roster on revocation', async () => {
    const store = useAssistantStore()
    const thread = { ...old, sharedMode: 'read-only' }
    fetchApi.mockResolvedValueOnce(page(thread, 'private'))
    await store.openThread(old.id)
    expect(store.canSend).toBe(false)
    await store.sendMessage('test')
    expect(stream).not.toHaveBeenCalled()
    fetchApi.mockRejectedValueOnce(Object.assign(new Error('Revoked'), { status: 404 }))
    await store.reloadActive()
    expect(store.messages).toEqual([])
    expect(store.threads).toEqual([])
    expect(store.canSend).toBe(false)
  })

  it('selects immediately and discards late results, including the first read of the same chat', async () => {
    const store = useAssistantStore()
    fetchApi.mockResolvedValueOnce({ threads: [old, other], nextCursor: null })
    await store.fetchThreads()
    const first = deferred<unknown>()
    fetchApi.mockReturnValueOnce(first.promise)
    const loading = store.openThread(old.id)
    expect(store.activeThread?.id).toBe(old.id)
    expect(store.messagesLoading).toBe(true)
    fetchApi.mockResolvedValueOnce(page(other, 'other'))
    await store.openThread(other.id)
    const last = deferred<unknown>()
    fetchApi.mockReturnValueOnce(last.promise)
    const back = store.openThread(old.id)
    expect(store.messages).toEqual([])
    first.resolve(page(old, 'stale'))
    await loading
    expect(store.messagesLoading).toBe(true)
    last.resolve(page(old, 'latest'))
    await back
    expect(store.messages.map(m => m.id)).toEqual(['latest'])
    expect(store.messagesLoading).toBe(false)
  })

  it('keeps summaries only for an opted-in view across tool rounds, then drops them on departure', async () => {
    const store = useAssistantStore()
    fetchApi.mockResolvedValueOnce(page(old, 'one')).mockResolvedValueOnce(page(other, 'two')).mockResolvedValueOnce(page(old, 'reply'))
    await store.openThread(old.id)
    store.view.composer.effort = 'high'
    stream.mockImplementationOnce(async ({ body, onFrame }) => {
      expect(body.effort).toBe('high')
      onFrame({ type: 'reasoning-summary', text: 'First' })
      onFrame({ type: 'tool-call', phase: 'started', tool: 'search_knowledge' })
      onFrame({ type: 'tool-call', phase: 'finished', tool: 'search_knowledge', ok: true })
      onFrame({ type: 'reasoning-summary', text: 'Second' })
      onFrame({ type: 'delta', text: 'Answer' })
      expect(store.live?.text).toBe('Answer')
      expect(store.live?.steps).toEqual([])
      onFrame({ type: 'done', message: { ...store.messages[0]!, id: 'reply', content: 'Answer' } })
    })
    await store.sendMessage('test')
    expect(store.view.composer.effort).toBe('high')
    expect(store.view.summaries.reply).toBe('First\n\nSecond')
    expect(JSON.stringify(store.messages)).not.toContain('First')
    await store.openThread(other.id)
    expect(store.view.composer.effort).toBeNull()
    await store.openThread(old.id)
    expect(store.view.composer.effort).toBe('high')
    expect(store.view.summaries).toEqual({})
    store.view.composer.effort = null
    stream.mockImplementationOnce(async ({ body, onFrame }) => {
      expect(body).not.toHaveProperty('effort')
      onFrame({ type: 'reasoning-summary', text: 'Ignored' })
      expect(store.live?.summary).toBeUndefined()
      onFrame({ type: 'done', message: store.messages[0]! })
    })
    await store.sendMessage('next')
  })

  it('keeps the selected agent separate from the agent resolved for a reply', async () => {
    const store = useAssistantStore()
    fetchApi.mockResolvedValueOnce(page(old, 'one'))
    await store.openThread(old.id)
    store.view.composer.agentKey = 'auto'
    store.view.composer.effort = 'high'
    stream.mockImplementation(async ({ body, onFrame }) => {
      expect(body).toMatchObject({ agentKey: 'auto', effort: 'high' })
      expect(store.live?.agentKey).toBe('auto')
      const message = store.messages.at(-1)!
      onFrame({ type: 'user-message', agentKey: 'researcher', message })
      expect(store.live?.agentKey).toBe('researcher')
      onFrame({ type: 'done', message: { ...message, role: 'assistant' } })
    })
    await store.sendMessage('one')
    expect(store.messages.at(-1)?.agentKey).toBe('researcher')
    expect(store.view.composer.agentKey).toBe('auto')
    await store.sendMessage('two')
    expect(stream).toHaveBeenCalledTimes(2)
  })

  it('clears effort when the thread is shared', async () => {
    const store = useAssistantStore()
    fetchApi.mockResolvedValueOnce(page(old, 'one'))
    await store.openThread(old.id)
    store.view.composer.effort = 'high'
    const shared = { ...store.activeThread!, sharedMode: 'cowork' as const }
    store.syncSummary(shared)
    expect(store.view.composer.effort).toBeNull()
    fetchApi.mockResolvedValueOnce({ thread: shared, messages: [] })
    await store.sendMessage('follow-up')
    expect(stream.mock.calls[0]![0].body).not.toHaveProperty('effort')
  })

  it('preserves independent frames, stop controls and completion when switching mid-stream', async () => {
    const store = useAssistantStore()
    const a = deferred<void>()
    const b = deferred<void>()
    stream.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
    fetchApi.mockResolvedValueOnce(page(old, 'one')).mockResolvedValueOnce(page(other, 'two'))
    await store.openThread(old.id)
    store.view.composer.effort = 'high'
    const sendA = store.sendMessage('first')
    const first = stream.mock.calls[0]![0]
    const question = { ...store.messages.at(-1)!, id: 'persisted' }
    await store.openThread(other.id)
    expect(store.sending).toBe(false)
    store.view.composer.effort = 'high'
    const sendB = store.sendMessage('second')
    const second = stream.mock.calls[1]![0]
    first.onFrame({ type: 'user-message', message: question, agentKey: 'author' })
    first.onFrame({ type: 'reasoning-summary', text: 'Private A' })
    second.onFrame({ type: 'reasoning-summary', text: 'Private B' })
    first.onFrame({ type: 'delta', text: 'background' })
    second.onFrame({ type: 'delta', text: 'foreground' })
    expect(store.live?.text).toBe('foreground')
    await store.openThread(old.id)
    expect(store.live?.text).toBe('background')
    expect(store.live?.agentKey).toBe('author')
    expect(store.live?.summary).toBe('Private A')
    const reply = { ...question, id: 'reply', role: 'assistant' as const }
    first.onFrame({ type: 'done', message: reply })
    expect(store.messages.map(m => m.id)).toEqual(['one', 'persisted', 'reply'])
    await store.openThread(other.id)
    a.resolve()
    await sendA
    expect(store.sending).toBe(true)
    expect(store.live?.text).toBe('foreground')
    expect(store.live?.summary).toBe('Private B')
    store.stopStreaming()
    second.onFrame({ type: 'reasoning-summary', text: 'Too late' })
    expect(store.live?.summary).toBeUndefined()
    expect(first.signal?.aborted).toBe(false)
    expect(second.signal?.aborted).toBe(true)
    store.startBlank()
    b.resolve()
    await sendB
    expect(store.messages).toEqual([])
    expect(fetchApi).toHaveBeenCalledTimes(2)
  })

  it('a finish event during opening wins over the older read and paging keeps the latest messages', async () => {
    const store = useAssistantStore()
    const initial = deferred<unknown>()
    fetchApi.mockReturnValueOnce(initial.promise).mockResolvedValueOnce({ ...page(old, '2'), nextCursor: '2' })
    const opening = store.openThread(old.id)
    store.onTurnFinished(old.id)
    initial.resolve(page(old, '1'))
    await opening
    fetchApi.mockResolvedValueOnce(page(old, '1'))
    await Promise.all([store.loadOlder(), store.loadOlder()])
    expect(fetchApi.mock.calls.at(-1)?.[2].query).toEqual({ cursor: '2', limit: 6 })
    fetchApi.mockResolvedValueOnce({ ...page(old, '2'), nextCursor: '2' })
    await store.reloadActive()
    expect(store.messages.map(m => m.id)).toEqual(['1', '2'])
    expect(store.view.cursor).toBeNull()
  })
})
