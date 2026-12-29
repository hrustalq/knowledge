// Chat pane (docs/features/09 follow-up): a persisted multi-turn thread per
// workspace/document, mirroring stores/documents.ts and stores/events.ts in
// shape. The sidebar derives "documents touched" from message.sources rather
// than parsing chat text — see assistant-threads.service.ts on the API side.
//
// A turn streams by default (POST .../messages/stream) so the pane can show
// the model working instead of a spinner. `live` holds everything that only
// exists mid-turn — the answer as it arrives plus the reasoning trail behind
// it — and is thrown away when the persisted message lands, which is the one
// authoritative copy.
import { markRaw } from 'vue'
import { defineStore } from 'pinia'
import type {
  AssistantChatAttachment,
  AssistantChatMode,
  AssistantDraft,
  AssistantDraftEdit,
  AssistantFlowAnswer,
  AssistantMessageInfo,
  SkillScriptOutcome,
  AssistantPrompt,
  AssistantSource,
  AssistantStreamFrame,
  AssistantThreadContext,
  AssistantThreadSummary,
  AssistantToolCall,
  AssistantUiBlock,
  CaptureResult,
  ListAssistantThreadsResponse,
  PostAssistantMessageRequest,
  ReasoningEffort,
} from '@knowledge/contracts'
import { stripA2uiBlocks, type A2uiActionMessage } from '@knowledge/a2ui'
import { assistantSourceKey, openedMergeRequests } from '@knowledge/contracts'
import { blankToNull } from '@knowledge/utils/blank-to-null'
import { api, fetchApi, isApiRequestError } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { onForgetSignedIn } from '@/shared/utils/signed-in-storage'
import { assistantMode } from './use-mode'
import type { ChatReference } from './chat-references'
import { streamAssistantTurn } from '@/entities/assistant/model/assistant-stream'
import { useFeedbackStore } from '@/entities/assistant/model/feedback.store'
import { onKnowledgeEvent } from '@/stores/events'
import { useAuthStore } from '@/stores/auth'

/**
 * The editor's side of a turn (docs/features/34): what the page says right now,
 * and where the edits the assistant makes to it go.
 *
 * Module state rather than store state, deliberately. It holds functions, which
 * Pinia would try to serialize into the SSR payload, and it is only ever set by
 * a mounted editor — in the browser, never during a server render. While one is
 * registered, every turn this store sends carries the draft: a typed question,
 * an answered form, a reset or an edit alike, so none of them can ground the
 * model in a page the author has already changed.
 */
export interface DraftBridge {
  read: () => AssistantDraft
  edit: (edit: AssistantDraftEdit) => void
  /** The turn ended — finished, failed or stopped. Whatever is still streaming stops here. */
  settle: () => void
}
let draftBridge: DraftBridge | null = null

/** Whether an editor is mounted beside the pane — what makes a vote an `editor-assistant` one (docs/features/38). */
export function hasDraftBridge(): boolean {
  return draftBridge !== null
}

/** Registered by the editor while it is mounted; returns the unregister. */
export function connectDraft(bridge: DraftBridge): () => void {
  draftBridge = bridge
  return () => {
    if (draftBridge === bridge) draftBridge = null
  }
}

const PAGE_SIZE = 40
/** How long to wait for `assistant.turn.finished` after a Stop before re-reading anyway. */
const STOP_SETTLE_FALLBACK_MS = 2_500

/** One completed leg of the model's work: what it said, then what it reached for. */
export interface LiveStep {
  text: string
  toolCalls: AssistantToolCall[]
}

/** Everything that exists only while a turn is in flight. */
export interface LiveTurn {
  agentKey?: string
  /** Plain text for this tab, never message content. */
  summary?: string
  /** Current round only. A failed stream leaves the saved reply's numbers intact. */
  context?: AssistantThreadContext
  /** 'thinking' before the first token of the final answer, 'responding' after. */
  phase: 'thinking' | 'responding'
  /** Visible prose only. The persisted message supplies the validated surfaces. */
  text: string
  /** Closed reasoning legs, oldest first. */
  steps: LiveStep[]
  /** Tools running right now, in call order. */
  running: string[]
  /** Tools that have finished in the current leg. */
  finished: AssistantToolCall[]
  uiBlocks: AssistantUiBlock[]
  sources: AssistantSource[]
  /** A question the turn is ending on — rendered as soon as it lands, answerable once the turn is done. */
  prompt: AssistantPrompt | null
  /** Stopped by the reader. The text so far stays on screen, frozen, until the
   * server's copy of the same partial reply replaces it. */
  stopped: boolean
}

interface SendOptions {
  proactiveRecall?: boolean
  mode?: AssistantChatMode
  attachments?: AssistantChatAttachment[]
  documentRefs?: string[]
  skillIds?: string[]
  taskRole?: PostAssistantMessageRequest['taskRole']
  agentKey?: string
  /** The methodology level (#1128): a key, null for none, omitted to keep the thread's. */
  level?: string | null
  /** Set when the message answers a step of a question flow (#425). */
  answer?: AssistantFlowAnswer
  /** The assistant message whose mode-switch offered this handoff (#1478); sent only with `agentKey`. */
  handoffFrom?: string
  /** Set when a click inside an A2UI surface started this turn (docs/features/92). */
  a2uiAction?: A2uiActionMessage
}

function turnBody(content: string, documentId: string | undefined, opts: SendOptions, bridge: DraftBridge | null) {
  const body: PostAssistantMessageRequest = {
    content,
    ...(bridge ? { draft: bridge.read() } : {}),
    ...(documentId ? { documentId } : {}),
    ...(opts.mode ? { mode: opts.mode } : {}),
    ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
    ...(opts.documentRefs?.length ? { documentRefs: opts.documentRefs } : {}),
    ...(opts.skillIds?.length ? { skillIds: [...new Set(opts.skillIds)] } : {}),
    ...(opts.taskRole ? { taskRole: opts.taskRole } : {}),
    // '' means "follow the mode" — the server's own default, so it is
    // simply not sent rather than encoded as an empty string.
    ...(opts.agentKey ? { agentKey: opts.agentKey } : {}),
    ...(opts.level !== undefined ? { level: opts.level } : {}),
    ...(opts.answer ? { answer: opts.answer } : {}),
    // An accepted handoff (#1478): the offering message the server rebuilds
    // the gathered context from. Never sent without its target agent.
    ...(opts.agentKey && opts.handoffFrom ? { handoffFrom: opts.handoffFrom } : {}),
  }
  // A click on a component in an A2UI surface: the action's resolved context
  // is what the turn is about, so it rides beside the readable content. Set
  // after the literal rather than as another conditional spread; a turn with
  // no action has the key undefined, which JSON.stringify drops.
  body.a2uiAction = opts.a2uiAction
  return body
}

/** A tool call closes the current leg. Keep only its prose in the trail. */
function closeThinkingStep(live: LiveTurn, rawText: string) {
  const text = stripA2uiBlocks(rawText)
  if (text || live.finished.length) live.steps.push({ text, toolCalls: live.finished })
  live.text = ''
  live.finished = []
}

function updateLive(live: LiveTurn, frame: AssistantStreamFrame, rawText: string) {
  switch (frame.type) {
    case 'context':
      live.context = frame.context
      break
    case 'status':
      live.phase = frame.phase
      break
    case 'reasoning-summary':
      if (live.summary !== undefined) live.summary = live.summary ? live.summary + '\n\n' + frame.text : frame.text
      break
    case 'delta':
      rawText += frame.text
      live.text = stripA2uiBlocks(rawText, { streaming: true })
      live.phase = 'responding'
      break
    case 'tool-call':
      if (frame.phase === 'started') {
        closeThinkingStep(live, rawText)
        rawText = ''
        live.running.push(frame.tool)
        live.phase = 'thinking'
      } else {
        const at = live.running.indexOf(frame.tool)
        if (at >= 0) live.running.splice(at, 1)
        live.finished.push({ tool: frame.tool, arguments: '', ok: frame.ok })
      }
      break
    case 'ui-block':
      live.uiBlocks.push(frame.block)
      break
    case 'prompt':
      live.prompt = frame.prompt
      break
    case 'sources':
      live.sources = frame.sources
      break
  }
  return rawText
}

// Some streams name the resolved agent only in the opening frame.
function completedReply(message: AssistantMessageInfo, live: LiveTurn | null) {
  if (message.agentKey || !live?.agentKey || live.agentKey === 'auto') return message
  return { ...message, agentKey: live.agentKey }
}

function emptyTurn(body: PostAssistantMessageRequest): LiveTurn {
  return {
    agentKey: body.agentKey,
    summary: body.effort ? '' : undefined,
    phase: 'thinking',
    text: '',
    steps: [],
    running: [],
    finished: [],
    uiBlocks: [],
    sources: [],
    prompt: null,
    stopped: false,
  }
}

// Only the composer survives an idle thread switch. Never put unsent text or
// attachments in browser storage, or hydrate them from another participant.
function composerState() {
  return {
    agentKey: '',
    effort: null as ReasoningEffort | null,
    mode: assistantMode.value,
    skillProjectId: null as string | null,
    draft: '',
    mentions: [] as ChatReference[],
    attachments: [] as AssistantChatAttachment[],
    appliedDocs: [] as { documentId: string; title: string }[],
  }
}

// A running turn retains its own view across navigation. Idle conversations
// are released on switch so reopening them always reads the latest page.
function conversation(id?: string, thread?: AssistantThreadSummary, composer = composerState()) {
  return {
    id,
    composer,
    thread: thread ?? null,
    messages: [] as AssistantMessageInfo[],
    earlierSources: [] as AssistantSource[],
    earlierMergeRequests: [] as number[],
    cursor: null as string | null,
    olderLoading: false,
    olderError: null as string | null,
    loading: false,
    read: null as AbortController | null,
    context: null as AssistantThreadContext | null,
    contextSource: 'thread-response' as 'thread-response' | 'cached-view' | 'final-frame',
    live: null as LiveTurn | null,
    reasoningUnavailable: false,
    summaries: {} as Record<string, string>,
    scriptReceipt: null as { messageId: string; outcome: SkillScriptOutcome } | null,
    receiptEpoch: 0,
    abort: null as AbortController | null,
    creating: false,
    error: null as string | null,
  }
}

function composerTurn(view: ReturnType<typeof conversation>, content: string, documentId: string | undefined, opts: SendOptions, bridge: DraftBridge | null) {
  const { agentKey, mode, skillProjectId } = view.composer
  const body = turnBody(content, documentId, { ...opts, agentKey: opts.agentKey ?? agentKey, mode: opts.mode ?? mode }, bridge)
  if (opts.proactiveRecall) body.proactiveRecall = true
  if (!documentId && !view.thread?.documentId && skillProjectId) body.skillProjectId = skillProjectId
  return body
}

export const useAssistantStore = defineStore('assistant', {
  state: () => ({
    threads: [] as AssistantThreadSummary[],
    threadsLoaded: false,
    threadsLoading: false,
    /** Null when the roster is fully loaded; otherwise the keyset cursor for the next page. */
    nextCursor: null as string | null,
    search: '',
    archived: false,
    rosterRequest: 0,
    rosterError: null as string | null,
    view: conversation(),
    // A new thread gets its id during its first send, without replacing the composer.
    composerKey: 0,
    composers: {} as Record<string, ReturnType<typeof composerState>>,
    running: {} as Record<string, ReturnType<typeof conversation>>,
    // Before mount (including SSR) the transcript renders six rows in flow.
    messageLimit: 6,
    /**
     * An opening move (`openLatest`, `openForDocument`) is waiting for the
     * roster. The pane shows loading rather than an empty chat about to be
     * replaced, and anything the person does meanwhile clears this, which is
     * how the opening move knows to stand down (#931).
     */
    resuming: false,
    /** Replies saved to the knowledge base this session, by message id: the reply's button and `/capture` read one record (#1249). */
    capturedReplies: {} as Record<string, CaptureResult>,
  }),
  getters: {
    activeThread: (state) => state.view.thread,
    messages: (state) => state.view.messages,
    contextMeter({ view }) {
      if (view.live?.context && !view.live.stopped) {
        return { context: view.live.context, source: 'live-estimate' as const }
      }
      if (!view.context) return null
      return { context: view.context, source: view.contextSource }
    },
    // A single inspectable reading. Never log the thread, messages or the full frame.
    contextDiagnostic(): string | undefined {
      const auth = useAuthStore()
      if (!this.contextMeter || !(auth.isDev || auth.me?.isAdmin)) return
      const { source, context } = this.contextMeter
      const { meterId, callSequence, model, measuredModel, estimated, usedTokens, limitTokens } = context
      return JSON.stringify({ source, meterId, callSequence, model, measuredModel, estimated, usedTokens, limitTokens })
    },
    live: (state) => state.view.live,
    error: (state) => state.view.error,
    sending: (state) => !!state.view.abort || state.view.creating,
    messagesLoading: (state) => state.view.loading,
    ownsThread: (state) => !state.view.thread?.sharedMode,
    readOnly: (state) => state.view.thread?.sharedMode === 'read-only',
    shared: (state) => !!state.view.thread?.sharedMode || !!state.view.thread?.shares?.length,
    canSend: (state) => state.view.thread?.sharedMode !== 'read-only' && !state.view.loading && (!state.view.id || !!state.view.thread) && !state.view.abort && !state.view.creating,
    openedRequests(state): number[] {
      const current = state.view.messages.flatMap(m => m.role === 'assistant' ? openedMergeRequests(m.toolCalls) : [])
      return [...new Set([...state.view.earlierMergeRequests, ...current].reverse())]
    },
    /** Documents referenced or written to in this thread, most recent first, deduped. */
    documentsTouched(state): AssistantSource[] {
      // Keyed by source identity — a document by its id, a web page by its URL
      // (docs/features/25). Keying by `documentId` alone collapsed every web
      // citation in a thread into a single `undefined` slot.
      const byKey = new Map<string, AssistantSource>()
      function remember(source: AssistantSource) {
        const key = assistantSourceKey(source)
        byKey.delete(key)
        byKey.set(key, source)
      }
      for (const source of state.view.earlierSources) remember(source)
      for (const m of state.view.messages) {
        for (const source of m.sources) remember(source)
      }
      for (const source of state.view.live?.sources ?? []) remember(source)
      return [...byKey.values()].reverse()
    },
    /** This thread's own sent messages, oldest first — the composer walks this backwards on ArrowUp
     * (shell-style recall), so a stale placeholder from a failed send never shows up in the list. */
    sentHistory(state): AssistantMessageInfo[] {
      return state.view.messages.filter((m) => m.role === 'user' && !m.id.startsWith('pending-'))
    },
  },
  actions: {
    // ---- Roster -----------------------------------------------------------

    /** Loads the first page, replacing whatever is there (search change, workspace switch, reload). */
    async fetchThreads() {
      this.rosterError = null
      const request = ++this.rosterRequest
      this.threadsLoading = true
      try {
        const res = await this.loadPage()
        if (request !== this.rosterRequest) return
        const previous = new Map(this.threads.map(thread => [thread.id, thread]))
        for (const thread of res.threads) this.syncTitle(thread, previous.get(thread.id))
        this.threads = res.threads
        this.nextCursor = res.nextCursor
        this.threadsLoaded = true
      } catch (e) {
        if (request === this.rosterRequest) this.rosterError = (e as Error).message
      } finally {
        if (request === this.rosterRequest) this.threadsLoading = false
      }
    },

    async loadMoreThreads() {
      if (!this.nextCursor || this.threadsLoading) return
      const request = ++this.rosterRequest
      this.threadsLoading = true
      try {
        const res = await this.loadPage(this.nextCursor)
        if (request !== this.rosterRequest) return
        // Concurrent activity can re-order the roster between pages; drop any
        // id already on screen rather than rendering a duplicate row.
        const seen = new Set(this.threads.map((t) => t.id))
        for (const thread of res.threads) {
          if (seen.has(thread.id)) continue
          this.syncTitle(thread)
          this.threads.push(thread)
        }
        this.nextCursor = res.nextCursor
      } finally {
        if (request === this.rosterRequest) this.threadsLoading = false
      }
    },

    async showArchived(archived: boolean) {
      if (this.archived === archived) return
      this.archived = archived
      this.threadsLoaded = false
      this.nextCursor = null
      this.threads = []
      await this.fetchThreads()
    },

    async setSearch(query: string) {
      if (this.search === query) return
      this.search = query
      await this.fetchThreads()
    },

    loadPage(cursor?: string): Promise<ListAssistantThreadsResponse> {
      const search = this.search.trim()
      return fetchApi(
        this.queryClient,
        '/v1/assistant/threads',
        { query: { workspaceId: getWorkspaceId(), limit: PAGE_SIZE, archived: this.archived ? 'true' : undefined, cursor, search: search || undefined } },
        { fresh: true },
      )
    },

    // ---- Thread lifecycle -------------------------------------------------

    /** Keep quoted discussion text in an editable draft. Opening the chat never sends a turn. */
    async createDiscussionChat(documentId: string, agentKey: string, title: string, draft: string) {
      const { thread } = await api.post('/v1/assistant/threads', {
        body: { workspaceId: getWorkspaceId(), documentId, title },
      })
      const composer = composerState()
      composer.mode = agentKey === 'author' ? 'agent' : 'ask'
      composer.agentKey = agentKey
      composer.draft = draft
      this.composers[thread.id] = composer
      this.syncSummary(thread)
      return thread.id
    },

    /**
     * The editor's opening move: the most recent chat about this page, or none
     * yet — a thread is created when the first message is sent, so opening the
     * panel on a page nobody has asked about leaves no empty chat behind.
     *
     * Only the loaded roster is searched. A page whose last chat is older than
     * the first page of threads starts fresh, which is the right default for a
     * conversation that old.
     */
    async openForDocument(documentId: string | null) {
      if (!(await this.rosterForOpening())) return
      if (this.activeThread && !this.shared && this.activeThread.documentId === documentId) return this.reuseView()
      const existing = documentId ? this.threads.find((t) => !t.sharedMode && !t.shares?.length && t.documentId === documentId) : undefined
      if (existing) return this.openThread(existing.id)
      this.startBlank()
    },

    // Save on departure so a server-rendered view also keeps the edits made
    // after hydration (JSON serialization does not preserve shared references).
    leaveView() {
      this.view.read?.abort()
      this.composerKey++
      this.view.summaries = {}
      if (this.view.thread) this.composers[this.view.thread.id] = this.view.composer
    },

    /**
     * A new chat that does not exist yet: the next message creates it. What the
     * editor's panel offers as "New chat", so trying the button and walking
     * away leaves nothing behind in the roster.
     */
    startBlank() {
      this.resuming = false
      this.leaveView()
      this.view = conversation()
      if (this.archived) void this.showArchived(false)
    },

    /**
     * The assistant page's opening move: the most recently active thread. With
     * none, the chat stays blank and the first message creates it.
     */
    async openLatest() {
      if (!(await this.rosterForOpening())) return
      const existing = this.threads[0]
      if (existing) await this.openThread(existing.id)
    },

    /**
     * Loads the roster for an opening move. False when the person chose
     * something while it loaded: their choice stands (#931).
     */
    async rosterForOpening(): Promise<boolean> {
      this.resuming = true
      if (this.archived) await this.showArchived(false)
      else if (!this.threadsLoaded) await this.fetchThreads()
      const stillOurs = this.resuming
      this.resuming = false
      return stillOurs
    },

    reuseView() {
      if (this.view.context) this.view.contextSource = 'cached-view'
    },

    readCitation(id: string, messageId: string, signal: AbortSignal) {
      return api.get('/v1/assistant/threads/{id}/citations/{messageId}', { path: { id, messageId }, signal })
    },

    async openThread(threadId: string) {
      this.resuming = false
      if (this.view.id === threadId && !this.view.error) return this.reuseView()
      this.leaveView()
      const running = Object.hasOwn(this.running, threadId) && this.running[threadId]
      if (running) {
        this.view = running
        return
      }
      const composer = Object.hasOwn(this.composers, threadId) ? this.composers[threadId] : undefined
      this.view = conversation(threadId, this.threads.find((t) => t.id === threadId), composer)
      this.view.loading = true
      await this.reloadActive()
    },

    async loadOlder() {
      const view = this.view
      const { id, cursor } = view
      if (!id || !cursor || view.olderLoading) return
      view.olderLoading = true
      view.olderError = null
      try {
        const res = await api.get('/v1/assistant/threads/{id}', { path: { id }, query: { cursor, limit: this.messageLimit } })
        if (cursor !== view.cursor) return
        view.messages.unshift(...res.messages)
        view.cursor = res.nextCursor
        useFeedbackStore().hydrate(res.messages)
      } catch (e) {
        view.olderError = (e as Error).message
      } finally {
        view.olderLoading = false
      }
    },

    async updateThreadSettings(id: string, body: { archived?: boolean; excludedFromAgentSearch?: boolean }) {
      const res = await api.patch('/v1/assistant/threads/{id}', { path: { id }, body })
      this.syncSummary(res.thread)
      if (body.archived !== undefined) await this.fetchThreads()
    },

    async forkThread(id: string, messageId?: string) {
      const previous = this.view
      const { thread } = await api.post('/v1/assistant/threads/{id}/fork', { path: { id }, body: { messageId } })
      if (previous !== this.view) {
        this.syncSummary(thread)
        return
      }
      if (this.archived) void this.showArchived(false)
      this.syncSummary(thread)
      await this.openThread(thread.id)
    },

    async renameThread(threadId: string, title: string | null) {
      const trimmed = blankToNull(title)
      const res = await api.patch('/v1/assistant/threads/{id}', { path: { id: threadId }, body: { title: trimmed } })
      this.syncSummary(res.thread)
    },

    /**
     * Pins this thread to a provider profile (docs/features/12), or clears the
     * pin so it follows whatever the workspace routes chat at. Thread-level
     * rather than per-message: switching model mid-conversation is a decision
     * about the conversation, and the next turn should honour it without the
     * sender having to re-pick.
     */
    async setThreadModel(threadId: string, modelId: string | null) {
      const res = await api.patch('/v1/assistant/threads/{id}', { path: { id: threadId }, body: { modelId } })
      // Only an explicit model change resets effort. Turn and model-list
      // refreshes can change the effective model without a new choice.
      const composer = this.view.id === threadId ? this.view.composer : this.composers[threadId]
      if (composer) composer.effort = null
      this.syncSummary(res.thread)
      // The window is the model's, so switching models re-sizes the context use (#1790).
      if (this.activeThread?.id === threadId) await this.reloadActive()
    },

    /** "Save to knowledge base" (issue #73): the reply goes back as an answer capture. */
    async captureReply(messageId: string): Promise<CaptureResult> {
      const result = await api.post('/v1/assistant/messages/{id}/capture', { path: { id: messageId }, body: {} })
      this.capturedReplies[messageId] = result
      return result
    },

    /** Deletes the thread; if it was open, falls back to the next one in the roster. */
    async deleteThread(threadId: string) {
      await api.delete('/v1/assistant/threads/{id}', { path: { id: threadId } })
      delete this.composers[threadId]
      const index = this.threads.findIndex((t) => t.id === threadId)
      if (index >= 0) this.threads.splice(index, 1)
      if (this.activeThread?.id !== threadId) return
      this.view.read?.abort()
      this.composerKey++
      this.view = conversation()
      const fallback = this.threads[Math.min(index, this.threads.length - 1)]
      if (fallback) await this.openThread(fallback.id)
    },

    // ---- Rewinding --------------------------------------------------------

    /**
     * Drops a message and everything after it. The primitive under both
     * per-message controls: reset cuts here and stops, an edit cuts here and
     * sends again.
     *
     * Refuses mid-turn. Truncating under a running stream would leave the
     * reply being written with no message to attach to.
     */
    async rewindTo(messageId: string) {
      const threadId = this.activeThread?.id
      if (!threadId || this.sending) return
      const view = this.view
      const res = await api.delete('/v1/assistant/threads/{id}/messages/{messageId}', {
        path: { id: threadId, messageId },
      })
      if (view !== this.view) return
      view.read?.abort()
      view.messages = res.messages
      view.summaries = {}
      view.cursor = res.nextCursor
      useFeedbackStore().hydrate(res.messages)
      view.earlierSources = res.earlierSources ?? []
      view.earlierMergeRequests = res.earlierMergeRequests ?? []
      view.context = res.context
      view.contextSource = 'thread-response'
      view.live = null
      this.syncSummary(res.thread)
    },

    /**
     * Reset — rewind to just before a message.
     *
     * On your own message that is literal: it goes, and its text comes back
     * for the composer. On a reply it means asking again, which cuts from the
     * *question* above it rather than from the reply — re-sending appends a
     * fresh user turn, so leaving the old one would show the question twice.
     *
     * Retry uses the current mode and the saved page and skill IDs.
     * File attachments aren't stored for replay.
     */
    async resetFrom(
      message: AssistantMessageInfo,
      opts: { documentId?: string; mode?: AssistantChatMode } = {},
    ): Promise<{ restored: string | null }> {
      const view = this.view
      if (this.sending || view.id !== message.threadId) return { restored: null }
      if (message.role === 'user') {
        await this.rewindTo(message.id)
        return { restored: this.view === view ? message.content : null }
      }
      if (this.messages[0]?.id === message.id && view.cursor) {
        if (view.olderLoading) return { restored: null }
        await this.loadOlder()
        if (view !== this.view || view.olderError) return { restored: null }
      }
      const at = this.messages.findIndex((m) => m.id === message.id)
      const question = this.messages.slice(0, at).reverse().find((m) => m.role === 'user')
      if (!question) {
        // A reply with nothing above it to re-ask: drop it and stop there.
        await this.rewindTo(message.id)
        return { restored: null }
      }
      await this.rewindTo(question.id)
      if (this.view === view) await this.sendMessage(question.content, opts.documentId, {
        mode: opts.mode, documentRefs: question.documentRefs, skillIds: question.skillIds,
      })
      return { restored: null }
    },

    /** Edit — rewind past a message and send it again, changed. */
    async editMessage(
      messageId: string,
      content: string,
      { documentId, ...options }: { documentId?: string } & Pick<SendOptions, 'mode' | 'documentRefs' | 'skillIds'> = {},
    ) {
      if (this.sending || !content.trim()) return
      const view = this.view
      await this.rewindTo(messageId)
      if (this.view === view) await this.sendMessage(content, documentId, options)
    },

    // A rename can overtake a stream frame, a roster refresh or an older PATCH.
    // Reconcile just the title so a background refresh never resets a live turn.
    syncTitle(incoming: Pick<AssistantThreadSummary, 'id' | 'title' | 'titleVersion'>, row?: AssistantThreadSummary) {
      const current = this.running[incoming.id]?.thread ?? (this.view.id === incoming.id ? this.view.thread : null)
      const copies = [incoming, current, row]
      const latest = copies.reduce<typeof incoming>((best, copy) =>
        copy && (copy.titleVersion ?? 0) > (best.titleVersion ?? 0) ? copy : best, incoming)
      const { title, titleVersion } = latest
      for (const copy of copies) {
        if (copy && copy !== latest) Object.assign(copy, { title, titleVersion })
      }
    },

    /** Keeps the roster row in step with a thread the server just returned. */
    syncSummary(thread: AssistantThreadSummary) {
      const index = this.threads.findIndex((t) => t.id === thread.id)
      this.syncTitle(thread, this.threads[index])
      if (this.view.id === thread.id) this.view.thread = thread
      const running = this.running[thread.id]
      if (running) running.thread = thread
      const view = running || (this.view.id === thread.id && this.view)
      if (view && (thread.sharedMode || thread.shares?.length)) {
        view.composer.effort = null
        view.reasoningUnavailable = false
        view.scriptReceipt = null
        view.receiptEpoch++
        view.summaries = {}
        if (view.live) view.live.summary = undefined
      }
      if (!!thread.archivedAt !== this.archived) {
        if (index >= 0) this.threads.splice(index, 1)
        return
      }
      if (index >= 0) this.threads.splice(index, 1, { ...this.threads[index], ...thread })
      else this.threads.unshift(thread)
    },

    // ---- Turns ------------------------------------------------------------

    /**
     * Sends one turn and streams the reply. The optimistic user bubble is
     * replaced by the server's copy as soon as the first frame lands, so an
     * id-carrying message never sits next to a placeholder of itself.
     */
    async sendMessage(
      content: string,
      documentId?: string,
      opts: SendOptions = {},
    ) {
      this.resuming = false
      const view = this.view
      if (!this.canSend) return
      view.read?.abort()
      view.error = null
      const bridge = this.shared ? null : draftBridge
      const epoch = view.receiptEpoch
      const appendReply = ({ scriptOutcome, ...message }: AssistantMessageInfo) => {
        if (scriptOutcome && view === this.view && view.id === message.threadId && !this.shared && epoch === view.receiptEpoch) {
          view.scriptReceipt = { messageId: message.id, outcome: scriptOutcome }
        }
        view.messages.push(message)
        if (message.toolCalls.some(call => call.tool === 'board_save' && call.ok)) {
          void this.queryClient.invalidateQueries({ queryKey: ['/v1/projects/{id}/board'] })
        }
      }
      const body = composerTurn(view, content, documentId, opts, bridge)
      if (view.composer.effort && !this.shared) body.effort = view.composer.effort
      view.reasoningUnavailable = false
      if (!view.thread) {
        view.creating = true
        try {
          const { thread } = await api.post('/v1/assistant/threads', {
            body: { workspaceId: getWorkspaceId(), documentId },
          })
          view.thread = thread
          view.id = thread.id
          if (view !== this.view) this.composers[thread.id] = view.composer
          this.syncSummary(thread)
        } catch (e) {
          view.error = (e as Error).message
          return
        } finally {
          view.creating = false
        }
      }
      const thread = view.thread
      this.running[thread.id] = view
      view.live = emptyTurn(body)
      const placeholder: AssistantMessageInfo = {
        id: `pending-${Date.now()}`,
        threadId: thread.id,
        role: 'user',
        content,
        documentRefs: body.documentRefs,
        skillIds: body.skillIds,
        toolCalls: [],
        sources: [],
        uiBlocks: [],
        prompt: null,
        citations: [],
        confidence: null,
        createdAt: new Date().toISOString(),
        answer: opts.answer,
      }
      view.messages.push(placeholder)
      // The server keeps it on the thread; mirror that so a thread switch reopens on it.
      if (opts.level !== undefined) thread.level = opts.level

      const abort = markRaw(new AbortController())
      view.abort = abort
      let settled = false
      // Reconcile any simultaneous turns that finished while this stream held the view.
      let refresh = this.shared
      // Keep markup local to this leg. Neither the live Markdown nor the
      // thinking trail should ever see a partially streamed surface.
      let rawText = ''
      try {
        await streamAssistantTurn({
          threadId: thread.id,
          body,
          signal: abort.signal,
          onFrame: (frame) => {
            if (view.abort !== abort || abort.signal.aborted || settled) return
            const live = view.live
            switch (frame.type) {
              case 'reasoning-unavailable':
                view.reasoningUnavailable = true
                break
              case 'user-message': {
                if (live) live.agentKey = frame.agentKey
                if (frame.title !== undefined && frame.titleVersion !== undefined) {
                  this.syncTitle({ id: thread.id, title: frame.title, titleVersion: frame.titleVersion }, this.threads.find(t => t.id === thread.id))
                }
                const i = view.messages.findIndex((m) => m.id === placeholder.id)
                if (i >= 0) view.messages.splice(i, 1, frame.message)
                break
              }
              case 'draft-edit':
                if (draftBridge === bridge && this.view === view) bridge?.edit(frame.edit)
                break
              case 'done': {
                settled = true
                if (live?.summary && view === this.view) view.summaries[frame.message.id] = live.summary
                appendReply(completedReply(frame.message, live))
                if (frame.context !== undefined) {
                  view.context = frame.context
                  view.contextSource = 'final-frame'
                }
                view.live = null
                const row = this.threads.find(t => t.id === thread.id)
                if (row) row.updatedAt = frame.message.createdAt
                break
              }
              case 'error':
                settled = true
                view.error = frame.error.message
                view.live = null
                view.messages = view.messages.filter((m) => m.id !== placeholder.id)
                // An older form answered late (another tab moved the flow on):
                // the thread on disk shows which question is actually open.
                refresh = [0, 403, 404].includes(frame.error.statusCode) || frame.error.details?.reason === 'flow-answer-stale'
                break
              default:
                if (live) rawText = updateLive(live, frame, rawText)
                break
            }
          },
        })
      } catch (e) {
        view.error = (e as Error).message
      } finally {
        bridge?.settle()
        view.abort = null
        delete this.running[thread.id]
        if (view === this.view && !settled && abort.signal.aborted) {
          window.setTimeout(() => {
            if (view === this.view && view.live?.stopped) void this.reloadActive()
          }, STOP_SETTLE_FALLBACK_MS)
        } else if (view === this.view && (!settled || refresh)) {
          view.live = null
          await this.reloadActive()
        }
      }
    },

    /**
     * Stops the turn — properly. Aborting the request closes the response,
     * which the API reads as cancellation and uses to stop the harness before
     * it reaches for another tool, so a stopped Agent turn cannot go on to
     * publish a page.
     */
    stopStreaming() {
      if (this.view.live) {
        this.view.live.summary = undefined
        this.view.live.stopped = true
      }
      this.view.abort?.abort()
    },

    /** Re-reads the open thread from the server; the authority on what was saved. */
    async reloadActive() {
      const view = this.view
      const { id } = view
      if (!id || view.abort) return
      view.read?.abort()
      const read = markRaw(new AbortController())
      view.read = read
      try {
        // Avoid sharing an in-flight read with a newer turn-finished event.
        const res = await api.get('/v1/assistant/threads/{id}', {
          path: { id }, query: { limit: this.messageLimit }, signal: read.signal,
        })
        if (read.signal.aborted || view !== this.view) return
        const first = res.messages[0]?.id
        const overlap = view.messages.findIndex((m) => m.id === first)
        if (overlap > 0 && res.nextCursor) {
          view.messages.splice(overlap, view.messages.length, ...res.messages)
        } else {
          view.messages = res.messages
          view.cursor = res.nextCursor
        }
        view.earlierSources = res.earlierSources ?? []
        view.earlierMergeRequests = res.earlierMergeRequests ?? []
        view.context = res.context
        view.contextSource = 'thread-response'
        view.live = null
        useFeedbackStore().hydrate(res.messages)
        this.syncSummary(res.thread)
      } catch (e) {
        if (read.signal.aborted || view !== this.view) return
        if (isApiRequestError(e) && [403, 404].includes(e.status)) {
          delete this.composers[id]
          this.threads = this.threads.filter(t => t.id !== id)
          this.view = { ...conversation(id), error: e.message }
        } else if (view.loading) view.error = (e as Error).message
      } finally {
        if (view.read === read) {
          view.read = null
          view.loading = false
        }
      }
    },

    /**
     * A turn finished somewhere else: another tab, or our own turn after we
     * stopped watching it. Ignored while this tab is mid-stream, where the
     * frames themselves are the better source.
     */
    onTurnFinished(threadId: string) {
      if (this.sending || this.view.id !== threadId) return
      void this.reloadActive()
    },
  },
})

onForgetSignedIn(() => {
  const assistant = useAssistantStore()
  for (const view of Object.values(assistant.running)) view.abort?.abort()
  assistant.$reset()
})

// Reconciles a chat this tab stopped watching (Stop, or a dropped connection)
// and mirrors turns taken in another tab.
onKnowledgeEvent((event) => {
  if (!event.subjectId) return
  if (event.type === 'assistant.turn.finished') useAssistantStore().onTurnFinished(event.subjectId)
  if (event.type === 'assistant.thread.changed') {
    const store = useAssistantStore()
    if (store.threadsLoaded) void store.fetchThreads()
    store.onTurnFinished(event.subjectId)
  }
})
