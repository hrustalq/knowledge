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
vi.mock('@/shared/api/queries', () => ({ fetchApi: (...a: unknown[]) => fetchApi(...a), api: {} }))
vi.mock('@/shared/api/api', () => ({ getWorkspaceId: () => 'ws', getProjectId: () => 'active-project' }))

const { useAssistantStore } = await import('./assistant.store')

const old = { id: 't-old', documentId: null }

describe('project skills', () => {
  it('only supplies the active project when no page grounds the turn', async () => {
    setActivePinia(createPinia())
    const store = useAssistantStore()
    for (const documentId of [null, 'page']) {
      const thread = { id: documentId ?? 'standalone', documentId }
      fetchApi.mockResolvedValueOnce({ thread, messages: [] })
      await store.openThread(thread.id)
      await store.sendMessage('test', undefined, { skillIds: ['picked'] })
      const body = stream.mock.calls.at(-1)![0].body
      expect(body.skillProjectId).toBe(documentId ? undefined : 'active-project')
      expect(body.skillIds).toEqual(['picked'])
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
        counts.push(store.live!.context!.usedTokens, store.context!.usedTokens)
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
    expect(store.context).toEqual({ ...context, usedTokens: 612 })
  })
})

function roster() {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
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
