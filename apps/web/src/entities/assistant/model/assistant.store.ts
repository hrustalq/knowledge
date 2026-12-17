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
  AssistantPrompt,
  AssistantSource,
  AssistantThreadContext,
  AssistantThreadSummary,
  AssistantToolCall,
  AssistantUiBlock,
  CaptureResult,
  ListAssistantThreadsResponse,
  PostAssistantMessageRequest,
} from '@knowledge/contracts'
import { stripA2uiBlocks, type A2uiActionMessage } from '@knowledge/a2ui'
import { assistantSourceKey } from '@knowledge/contracts'
import { blankToNull } from '@knowledge/utils/blank-to-null'
import { api, fetchApi } from '@/shared/api/queries'
import { getProjectId, getWorkspaceId } from '@/shared/api/api'
import { streamAssistantTurn } from '@/entities/assistant/model/assistant-stream'
import { useFeedbackStore } from '@/entities/assistant/model/feedback.store'
import { onKnowledgeEvent } from '@/stores/events'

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
  mode?: AssistantChatMode
  attachments?: AssistantChatAttachment[]
  documentRefs?: string[]
  skillIds?: string[]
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
    ...(opts.skillIds?.length ? { skillIds: opts.skillIds } : {}),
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

function emptyTurn(): LiveTurn {
  return {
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

export const useAssistantStore = defineStore('assistant', {
  state: () => ({
    threads: [] as AssistantThreadSummary[],
    threadsLoaded: false,
    threadsLoading: false,
    /** Null when the roster is fully loaded; otherwise the keyset cursor for the next page. */
    nextCursor: null as string | null,
    search: '',
    activeThread: null as AssistantThreadSummary | null,
    messages: [] as AssistantMessageInfo[],
    /** How full the model's context window is for this thread (#1790); null before the first call. */
    context: null as AssistantThreadContext | null,
    messagesLoading: false,
    /**
     * An opening move (`openLatest`, `openForDocument`) is waiting for the
     * roster. The pane shows loading rather than an empty chat about to be
     * replaced, and anything the person does meanwhile clears this, which is
     * how the opening move knows to stand down (#931).
     */
    resuming: false,
    sending: false,
    /** Present only while a turn is in flight. */
    live: null as LiveTurn | null,
    /** markRaw'd: fetch brand-checks the signal, so it must not be a reactive proxy. */
    abort: null as AbortController | null,
    /** Fallback re-read after a Stop, for when the live event bus is not connected. */
    settleTimer: null as number | null,
    error: null as string | null,
    /** Replies saved to the knowledge base this session, by message id: the reply's button and `/capture` read one record (#1249). */
    capturedReplies: {} as Record<string, CaptureResult>,
  }),
  getters: {
    /** Documents referenced or written to in this thread, most recent first, deduped. */
    documentsTouched(state): AssistantSource[] {
      // Keyed by source identity — a document by its id, a web page by its URL
      // (docs/features/25). Keying by `documentId` alone collapsed every web
      // citation in a thread into a single `undefined` slot.
      const byKey = new Map<string, AssistantSource>()
      for (const m of state.messages) {
        for (const s of m.sources) byKey.set(assistantSourceKey(s), s)
      }
      // Mid-turn citations belong here too, otherwise the pane sits empty
      // through the exact moment the assistant is finding things.
      for (const s of state.live?.sources ?? []) byKey.set(assistantSourceKey(s), s)
      return [...byKey.values()].reverse()
    },
    /** This thread's own sent messages, oldest first — the composer walks this backwards on ArrowUp
     * (shell-style recall), so a stale placeholder from a failed send never shows up in the list. */
    sentHistory(state): string[] {
      return state.messages.filter((m) => m.role === 'user' && !m.id.startsWith('pending-')).map((m) => m.content)
    },
  },
  actions: {
    // ---- Roster -----------------------------------------------------------

    /** Loads the first page, replacing whatever is there (search change, workspace switch, reload). */
    async fetchThreads() {
      this.threadsLoading = true
      try {
        const res = await this.loadPage()
        this.threads = res.threads
        this.nextCursor = res.nextCursor
        this.threadsLoaded = true
      } finally {
        this.threadsLoading = false
      }
    },

    async loadMoreThreads() {
      if (!this.nextCursor || this.threadsLoading) return
      this.threadsLoading = true
      try {
        const res = await this.loadPage(this.nextCursor)
        // Concurrent activity can re-order the roster between pages; drop any
        // id already on screen rather than rendering a duplicate row.
        const seen = new Set(this.threads.map((t) => t.id))
        this.threads.push(...res.threads.filter((t) => !seen.has(t.id)))
        this.nextCursor = res.nextCursor
      } finally {
        this.threadsLoading = false
      }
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
        { query: { workspaceId: getWorkspaceId(), limit: PAGE_SIZE, ...(cursor ? { cursor } : {}), ...(search ? { search } : {}) } },
        { fresh: true },
      )
    },

    // ---- Thread lifecycle -------------------------------------------------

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
      if (this.activeThread && this.activeThread.documentId === documentId) return
      const existing = documentId ? this.threads.find((t) => t.documentId === documentId) : undefined
      if (existing) return this.openThread(existing.id)
      this.startBlank()
    },

    /**
     * A new chat that does not exist yet: the next message creates it. What the
     * editor's panel offers as "New chat", so trying the button and walking
     * away leaves nothing behind in the roster.
     */
    startBlank() {
      this.resuming = false
      if (this.sending) return
      this.activeThread = null
      this.messages = []
      this.context = null
      this.live = null
      this.error = null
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
      try {
        if (!this.threadsLoaded) await this.fetchThreads()
      } catch (e) {
        this.error = (e as Error).message
      }
      const stillOurs = this.resuming
      this.resuming = false
      return stillOurs
    },

    async newThread(documentId?: string) {
      this.resuming = false
      const res = await api.post('/v1/assistant/threads', {
        body: { workspaceId: getWorkspaceId(), ...(documentId ? { documentId } : {}) },
      })
      this.threads.unshift(res.thread)
      this.activeThread = res.thread
      this.messages = []
      this.context = null
      this.live = null
      this.error = null
      return res.thread
    },

    async openThread(threadId: string) {
      this.resuming = false
      if (this.activeThread?.id === threadId) return
      this.messagesLoading = true
      this.error = null
      try {
        const res = await fetchApi(this.queryClient, '/v1/assistant/threads/{id}', { path: { id: threadId } }, { fresh: true })
        this.activeThread = res.thread
        this.messages = res.messages
        this.context = res.context
        useFeedbackStore().hydrate(res.messages)
        this.live = null
        this.syncSummary(res.thread)
      } catch (e) {
        this.error = (e as Error).message
      } finally {
        this.messagesLoading = false
      }
    },

    async renameThread(threadId: string, title: string | null) {
      const trimmed = blankToNull(title)
      const res = await api.patch('/v1/assistant/threads/{id}', { path: { id: threadId }, body: { title: trimmed } })
      this.syncSummary(res.thread)
      if (this.activeThread?.id === threadId) this.activeThread = res.thread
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
      this.syncSummary(res.thread)
      if (this.activeThread?.id === threadId) this.activeThread = res.thread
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
      const index = this.threads.findIndex((t) => t.id === threadId)
      if (index >= 0) this.threads.splice(index, 1)
      if (this.activeThread?.id !== threadId) return
      this.activeThread = null
      this.messages = []
      this.context = null
      this.live = null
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
      const res = await api.delete('/v1/assistant/threads/{id}/messages/{messageId}', {
        path: { id: threadId, messageId },
      })
      this.messages = res.messages
        useFeedbackStore().hydrate(res.messages)
      this.context = res.context
      this.live = null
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
     * The re-sent turn carries the chat's current mode and no attachments: a
     * stored message records neither, so neither can be replayed.
     */
    async resetFrom(
      message: AssistantMessageInfo,
      opts: { documentId?: string; mode?: AssistantChatMode } = {},
    ): Promise<{ restored: string | null }> {
      if (this.sending) return { restored: null }
      if (message.role === 'user') {
        await this.rewindTo(message.id)
        return { restored: message.content }
      }
      const at = this.messages.findIndex((m) => m.id === message.id)
      const question = this.messages.slice(0, at).reverse().find((m) => m.role === 'user')
      if (!question) {
        // A reply with nothing above it to re-ask: drop it and stop there.
        await this.rewindTo(message.id)
        return { restored: null }
      }
      await this.rewindTo(question.id)
      await this.sendMessage(question.content, opts.documentId, { mode: opts.mode })
      return { restored: null }
    },

    /** Edit — rewind past a message and send it again, changed. */
    async editMessage(
      messageId: string,
      content: string,
      opts: { documentId?: string; mode?: AssistantChatMode } = {},
    ) {
      if (this.sending || !content.trim()) return
      await this.rewindTo(messageId)
      await this.sendMessage(content, opts.documentId, { mode: opts.mode })
    },

    /** Keeps the roster row in step with a thread the server just returned. */
    syncSummary(thread: AssistantThreadSummary) {
      const index = this.threads.findIndex((t) => t.id === thread.id)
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
      if (!this.activeThread) await this.newThread(documentId)
      const thread = this.activeThread!
      this.sending = true
      this.error = null
      this.live = emptyTurn()
      const placeholder: AssistantMessageInfo = {
        id: `pending-${Date.now()}`,
        threadId: thread.id,
        role: 'user',
        content,
        toolCalls: [],
        sources: [],
        uiBlocks: [],
        prompt: null,
        citations: [],
        confidence: null,
        createdAt: new Date().toISOString(),
        ...(opts.answer ? { answer: opts.answer } : {}),
      }
      this.messages.push(placeholder)

      const bridge = draftBridge
      const body = turnBody(content, documentId, opts, bridge)
      if (!documentId && !thread.documentId) body.skillProjectId = getProjectId() ?? undefined
      // The server keeps it on the thread; mirror that so a thread switch reopens on it.
      if (opts.level !== undefined) thread.level = opts.level

      const abort = markRaw(new AbortController())
      this.abort = abort
      let settled = false
      // Keep markup local to this leg. Neither the live Markdown nor the
      // thinking trail should ever see a partially streamed surface.
      let rawText = ''
      try {
        await streamAssistantTurn({
          threadId: thread.id,
          body,
          signal: abort.signal,
          onFrame: (frame) => {
            if (this.activeThread?.id !== thread.id || this.abort !== abort) return
            const live = this.live
            switch (frame.type) {
              case 'context':
                if (live) live.context = frame.context
                break
              case 'user-message': {
                const i = this.messages.findIndex((m) => m.id === placeholder.id)
                if (i >= 0) this.messages.splice(i, 1, frame.message)
                break
              }
              case 'status':
                if (live) live.phase = frame.phase
                break
              case 'delta':
                if (live) {
                  rawText += frame.text
                  live.text = stripA2uiBlocks(rawText, { streaming: true })
                  live.phase = 'responding'
                }
                break
              case 'tool-call':
                if (!live) break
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
                live?.uiBlocks.push(frame.block)
                break
              case 'prompt':
                if (live) live.prompt = frame.prompt
                break
              case 'sources':
                if (live) live.sources = frame.sources
                break
              case 'draft-edit':
                bridge?.edit(frame.edit)
                break
              case 'done':
                settled = true
                this.messages.push(frame.message)
                if (frame.context !== undefined) this.context = frame.context
                this.live = null
                this.touchThread(thread.id, frame.message.createdAt)
                break
              case 'error':
                settled = true
                this.error = frame.error.message
                this.live = null
                this.messages = this.messages.filter((m) => m.id !== placeholder.id)
                // An older form answered late (another tab moved the flow on):
                // the thread on disk shows which question is actually open.
                if (frame.error.details?.reason === 'flow-answer-stale') void this.reloadActive()
                break
            }
          },
        })
      } catch (e) {
        this.error = (e as Error).message
      } finally {
        bridge?.settle()
        this.abort = null
        this.sending = false
        if (!settled) {
          if (abort.signal.aborted) {
            // Stopped on purpose. The partial reply the server keeps is the
            // one that survives a reload, so hold the text on screen — frozen
            // — until `assistant.turn.finished` arrives and swaps it for the
            // saved copy. Blanking it here would flash the answer away and
            // back for no reason.
            if (this.live) this.live.stopped = true
            this.settleTimer = window.setTimeout(() => void this.reloadActive(), STOP_SETTLE_FALLBACK_MS)
          } else {
            // The connection died mid-turn. The turn kept running server-side,
            // so the thread on disk is the truth, not the fragment on screen.
            this.live = null
            await this.reloadActive()
          }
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
      this.abort?.abort()
    },

    /** Re-reads the open thread from the server; the authority on what was saved. */
    async reloadActive() {
      if (this.settleTimer !== null) {
        clearTimeout(this.settleTimer)
        this.settleTimer = null
      }
      const id = this.activeThread?.id
      if (!id) return
      const lastMessage = this.messages.at(-1)?.id
      try {
        const res = await fetchApi(this.queryClient, '/v1/assistant/threads/{id}', { path: { id } }, { fresh: true })
        if (this.activeThread?.id !== id || this.messages.at(-1)?.id !== lastMessage) return
        this.messages = res.messages
        this.context = res.context
        useFeedbackStore().hydrate(res.messages)
        this.live = null
        this.syncSummary(res.thread)
      } catch {
        // Offline or deleted elsewhere — keep what is on screen rather than blanking it.
      }
    },

    /**
     * A turn finished somewhere else: another tab, or our own turn after we
     * stopped watching it. Ignored while this tab is mid-stream, where the
     * frames themselves are the better source.
     */
    onTurnFinished(threadId: string) {
      if (this.sending || this.activeThread?.id !== threadId) return
      void this.reloadActive()
    },

    touchThread(threadId: string, at: string) {
      const known = this.threads.find((t) => t.id === threadId)
      if (!known) return
      known.updatedAt = at
      // The server names an untitled thread after its first message; reflect
      // that here instead of leaving the row reading "New chat" until reload.
      if (!known.title) {
        const first = this.messages.find((m) => m.role === 'user')
        if (first) known.lastMessagePreview = first.content.slice(0, 140)
      }
    },
  },
})

// Reconciles a chat this tab stopped watching (Stop, or a dropped connection)
// and mirrors turns taken in another tab.
onKnowledgeEvent((event) => {
  if (event.type === 'assistant.turn.finished' && event.subjectId) useAssistantStore().onTurnFinished(event.subjectId)
})
