<script setup lang="ts">
// The scrolling half of the chat: a virtualized transcript that stays pinned
// to the newest turn.
//
// Rows are wildly variable in height — a one-line question, a page of
// markdown, an embedded graph — so this uses @tanstack/vue-virtual's dynamic
// measurement (ResizeObserver per rendered row) rather than the fixed-height
// virtualizer the project rail uses. An estimate only has to be close enough
// to size the scrollbar before a row has been seen once.
//
// Pinning is conditional, and that condition is the whole difference between
// a chat that follows the conversation and one that yanks you away from
// something you were reading: it follows the tail only while you are still
// reading the tail. Scroll up and the stream keeps running without moving you;
// a button offers the way back.
//
// Following is treated as a mode the reader owns rather than as a reading of
// where the scrollbar sits, because in a transcript that measures itself the
// scrollbar moves constantly with no input from anyone. The two mechanisms
// below — a tail key that survives the end of a turn, and one observer that
// re-aims on any size change — are what let that hold.
import ReplyAvatar from './ReplyAvatar.vue'
import { useI18n } from 'vue-i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch, type ComponentPublicInstance } from 'vue'
import { useVirtualizer } from '@tanstack/vue-virtual'
import { AgentIcon } from '@/entities/person'
import { ArrowDown } from 'lucide-vue-next'
import type { AssistantFlowAnswer, AssistantMessageInfo } from '@knowledge/contracts'
import { useIntersectionObserver } from '@vueuse/core'
import { useAssistantStore, type LiveTurn } from '@/entities/assistant/model/assistant.store'
import { Button } from '@knowledge/ui/button'
import { Skeleton } from '@knowledge/ui/skeleton'
import { MarkdownView } from '@/entities/document'
import { LazyGenerativeUiBlock as GenerativeUiBlock } from './lazy'
import type { ChatReference } from '../model/chat-references'
import { useStreamProse } from '../model/use-stream-prose'
import type { A2uiActionMessage } from '@knowledge/a2ui'
import ChatMessage from './ChatMessage.vue'
import { decorateCitations } from '@/entities/assistant/model/citations'
import { hydration } from '@/shared/utils/hydration'
import { answerTurns, flowSteps } from '@/entities/assistant/model/flow-steps'
import AssistantPrompt from './AssistantPrompt.vue'
import ThinkingTrail from './ThinkingTrail.vue'
import { useDocumentsStore } from '@/stores/documents'

const { t } = useI18n()

const props = defineProps<{
  messages: AssistantMessageInfo[]
  referencesFor: (message: AssistantMessageInfo) => ChatReference[]
  selectedAgent?: string
  live: LiveTurn | null
  loading: boolean
  error: string | null
  /** Identity of the open thread — a change resets the scroll position. */
  threadId: string | null
}>()

const emit = defineEmits<{
  answer: [text: string, answer?: AssistantFlowAnswer]
  /** The switch was accepted: the intent, the handoff target (#1478) when it has one, and the offering message. */
  switchMode: [intent: string, agent: string | undefined, messageId: string]
  reset: [AssistantMessageInfo]
  edit: [{ message: AssistantMessageInfo; content: string }]
  /** A component in an A2UI surface was clicked: the readable turn text and the action. */
  surfaceAction: [text: string, action: A2uiActionMessage]
  /** An example prompt was picked: the host puts it in the composer. */
  prompt: [string]
}>()

/**
 * Example prompts from this project's own pages (#651), so each one finds
 * something here. Read after mount, so the server's render matches the
 * client's first one (the generic prompt); the top level of the tree is asked
 * for if nothing has loaded it yet, a request the store shares with the rail.
 */
const documents = useDocumentsStore()
const hydrated = ref(false)
onMounted(() => {
  hydrated.value = true
  watch(
    () => rows.value.length === 0,
    (empty) => {
      if (empty && !documents.treeLoaded) void documents.fetchTree()
    },
    { immediate: true },
  )
})
const examples = computed(() => {
  const titles = hydrated.value
    ? documents.tree.filter((n) => !n.hidden && n.title.trim()).map((n) => n.title.trim())
    : []
  const fromPages = titles.length
    ? [t('chat.exampleSummarize', { title: titles[0] }), t('chat.exampleDepends', { title: titles[1] ?? titles[0] })]
    : [t('chat.exampleOverview')]
  return [...fromPages, t('chat.example3')]
})

const scrollEl = ref<HTMLElement | null>(null)
/** Everything inside the scrollport. Its height is what actually moves the tail. */
const contentEl = ref<HTMLElement | null>(null)
/** Distance from the bottom still counted as "following along". */
const PIN_THRESHOLD = 96
const ROW_ESTIMATE = 132
const assistant = useAssistantStore()
const historyStart = ref<HTMLElement | null>(null)
useIntersectionObserver(historyStart, ([entry]) => {
  if (entry?.isIntersecting && !assistant.view.olderError) void assistant.loadOlder()
}, { root: scrollEl })
const pinned = ref(true)

/**
 * Virtual rows: every message, plus a trailing row for the turn in flight.
 * The live turn is a row like any other so it is measured, scrolled to, and
 * recycled by the same machinery — no parallel layout path to keep in sync.
 */
type Row = { kind: 'message'; message: AssistantMessageInfo } | { kind: 'live'; live: LiveTurn }

// Keep the same measured row through the live → persisted handoff. Previous
// replies retain their keys when another turn starts.
let turnSeq = 0
const liveKey = ref('')
const turnKeys = new Map<string, string>()
const displayed = shallowRef(props.live)
const liveProse = useStreamProse(() => displayed.value)

watch(
  () => props.live,
  (live, previous) => {
    displayed.value = live
    if (live) {
      liveKey.value = `turn-${++turnSeq}`
      return
    }
    const last = props.messages.at(-1)
    if (!previous || last?.role !== 'assistant' || last.threadId !== props.threadId) return
    turnKeys.set(last.id, liveKey.value)
    // A fast stream can deliver its last burst and done in the same paint.
    // Finish the bounded reveal only for the matching, uninterrupted reply.
    if (!previous.stopped && previous.text === last.content && liveProse.value !== last.content) {
      displayed.value = previous
    }
  },
  { immediate: true },
)

watch(liveProse, (text) => {
  if (!props.live && displayed.value?.text === text) displayed.value = null
})

// A model can spend time preparing a tool call before its start frame.
// Wait through ordinary gaps between tokens and reset on each visible paint.
const paused = ref(false)
watch([liveProse, () => props.live, () => props.live?.stopped], ([text, live], _, onCleanup) => {
  paused.value = false
  if (!text || !live || live.stopped) return
  const timer = setTimeout(() => { paused.value = true }, 1500)
  onCleanup(() => clearTimeout(timer))
}, { immediate: true })

const showProgress = computed(() => {
  const live = props.live
  if (!live || live.stopped) return false
  return !liveProse.value || live.phase === 'thinking' || live.running.length > 0 || paused.value
})

const rows = computed<Row[]>(() => {
  const messages = !props.live && displayed.value ? props.messages.slice(0, -1) : props.messages
  const result: Row[] = messages.map((message) => ({ kind: 'message', message }))
  if (displayed.value) result.push({ kind: 'live', live: displayed.value })
  return result
})

function summaryFor(index: number) {
  const row = rows.value[index]
  if (!row || assistant.shared) return
  return row.kind === 'live' ? row.live.summary : assistant.view.summaries[row.message.id]
}

function rowKey(index: number): string | number {
  const row = rows.value[index]
  if (!row) return index
  if (row.kind === 'live') return liveKey.value
  return turnKeys.get(row.message.id) ?? row.message.id
}

const virtualizer = useVirtualizer(
  computed(() => ({
    count: rows.value.length,
    getScrollElement: () => scrollEl.value,
    // Roughly a three-line answer: overshooting makes the scrollbar jump
    // inward as rows measure, undershooting makes it jump outward.
    estimateSize: () => ROW_ESTIMATE,
    // Preserve the visible message and its offset when earlier pages arrive.
    anchorTo: 'end' as const,
    useAnimationFrameWithResizeObserver: true,
    overscan: 6,
    getItemKey: rowKey,
  })),
)

// Vue applies the larger spacer after the virtualizer moves the anchor.
// Reapply its offset once the browser can scroll past the old height.
watch(
  () => props.messages[0]?.id,
  (_, previous) => {
    if (!previous || pinned.value || !scrollEl.value) return
    if (props.messages.some(m => m.id === previous)) scrollEl.value.scrollTop = virtualizer.value.scrollOffset ?? 0
  },
  { flush: 'post' },
)

/**
 * The server render and the hydrating one draw the newest rows in normal flow
 * (#1331): the virtualizer has no scrollport to measure there, and its
 * estimated offsets would stack unmeasured rows on top of each other. Enough
 * of them to fill a screen, so the tail that mount scrolls to is rows already
 * drawn, patched in place as the virtualizer takes over. Until then the
 * scrollport is reversed, which opens it at the tail with no script — what
 * mount would scroll to anyway; the content box grows to fill it, so a short
 * chat still starts at the top.
 */
const FLOW_ROWS = 6
const virtual = ref(!(import.meta.env.SSR || hydration.active))

const items = computed(() =>
  virtual.value
    ? virtualizer.value.getVirtualItems()
    : rows.value
        .map((_, index) => ({ index, key: rowKey(index), start: 0 }))
        .slice(-FLOW_ROWS),
)
const totalSize = computed(() => virtualizer.value.getTotalSize())

/** Narrowed row accessor — the template cannot discriminate a union inline. */
function messageAt(index: number): AssistantMessageInfo | null {
  const row = rows.value[index]
  return row?.kind === 'message' ? row.message : null
}

/**
 * The user turn that answered a prompt: the message right after it, when that
 * message is the user's. The selection lives nowhere else — see AssistantPrompt.
 */
function answerFor(index: number): string | undefined {
  const next = rows.value[index + 1]
  if (next?.kind !== 'message' || next.message.role !== 'user') return undefined
  return next.message.content
}

/** The question a reply answered: the nearest user turn before it (docs/features/38 — carried into a report filed from its thumbs). */
function questionFor(index: number): string | undefined {
  for (let i = index - 1; i >= 0; i -= 1) {
    const row = rows.value[i]
    if (row?.kind === 'message' && row.message.role === 'user') return row.message.content
  }
  return undefined
}

/** Each question-flow step's answered / superseded / changeable state (#425). */
const steps = computed(() => flowSteps(props.messages))
const answers = computed(() => answerTurns(props.messages))

function flowStepAt(index: number) {
  const message = messageAt(index)
  const step = message ? steps.value.get(message.id) : undefined
  // "Change" is a new answer, so it waits for the turn in flight like any other.
  return step && (props.live || assistant.readOnly) ? { ...step, changeable: false } : step
}

/** The reply to a flow's last answer: the flow's outcome, still part of the Q/A rather than an answer to rate. */
function concludesFlow(index: number): boolean {
  const prev = index > 0 ? messageAt(index - 1) : null
  return messageAt(index)?.role === 'assistant' && !!prev?.answer
}

/** A prompt is answerable only on the last message, and only between turns. */
function isNewest(index: number): boolean {
  return !assistant.readOnly && !props.live && index === props.messages.length - 1
}

/** Vue hands template refs `Element | ComponentPublicInstance`; the virtualizer wants an Element. */
function measure(el: Element | ComponentPublicInstance | null): void {
  if (el instanceof Element) virtualizer.value.measureElement(el)
}

function atBottom(el: HTMLElement): boolean {
  // A short first page can overflow by less than the usual threshold.
  // Its top still means the reader wants history.
  const range = el.scrollHeight - el.clientHeight
  return range - el.scrollTop <= Math.min(PIN_THRESHOLD, range / 2)
}

/**
 * Releasing the pin is something the reader does, not something the layout
 * does.
 *
 * Deriving it from scroll position looks equivalent and is not: rows are
 * measured after they paint, so the scrollport resizes under a viewport nobody
 * touched — on every token, on the markdown passes that only run once the text
 * stops arriving, on a diagram that resolves its import half a second later.
 * Position-derived pinning reads each of those as the reader walking away and
 * quietly stops following. Taking intent as the input instead means layout
 * never gets a vote, which is the entire fix for a transcript that measures
 * itself.
 *
 * A flick that never clears the threshold is not a decision to stop following;
 * `onScroll` takes the pin straight back on the next frame.
 */
function releasePin() {
  pinned.value = false
}

function onWheel(e: WheelEvent) {
  if (e.deltaY < 0) releasePin()
}

let touchY = 0
function onTouchStart(e: TouchEvent) {
  touchY = e.touches[0]?.clientY ?? 0
}
function onTouchMove(e: TouchEvent) {
  const y = e.touches[0]?.clientY ?? 0
  // Dragging the content downward means travelling up the transcript.
  if (y > touchY + 2) releasePin()
  touchY = y
}

/**
 * The scrollbar and the keyboard are the ways up that fire no gesture we can
 * name, so position still gets a vote — but only across a scrollport that held
 * still. A scroll that arrives together with a height change is the transcript
 * re-laying out beneath a stationary reader, which is the exact event the old
 * position-derived pin mistook for walking away.
 */
let lastScrollHeight = 0
function onScroll() {
  const el = scrollEl.value
  if (!el) return
  const resized = el.scrollHeight !== lastScrollHeight
  lastScrollHeight = el.scrollHeight
  if (!resized) pinned.value = atBottom(el)
}

/** Glue the viewport to the tail. Never animated — a stream has to keep up with tokens. */
function stickToBottom() {
  const el = scrollEl.value
  if (!el || !pinned.value) return
  el.scrollTop = el.scrollHeight
  lastScrollHeight = el.scrollHeight
}

/** Instant by default; the jump button is the one caller that animates. */
function scrollToEnd(behavior: ScrollBehavior = 'auto') {
  const el = scrollEl.value
  if (!el) return
  pinned.value = true
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (behavior === 'smooth' && !reduced) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  else stickToBottom()
}

/**
 * One observer in place of every timer this used to run.
 *
 * Everything that moves the tail is a size change somewhere in the scrollport:
 * a token landing, the live row becoming a persisted message, the markdown
 * passes deferred until the text stopped arriving, a mermaid diagram resolving
 * its dynamic import, or the composer growing a line and taking the
 * scrollport's height with it. Watching for the size change catches all of
 * them and needs no deadline — where a bounded frame burst had to guess how
 * long settling takes, and guessed wrong for anything that loaded
 * asynchronously.
 *
 * Writing scrollTop cannot change scrollHeight, so this does not re-enter.
 */
let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  virtual.value = true
  pinned.value = true
  function measurePage() {
    const height = scrollEl.value?.clientHeight
    if (height) assistant.messageLimit = Math.max(1, Math.min(100, Math.floor(2 * height / ROW_ESTIMATE)))
    stickToBottom()
  }
  measurePage()
  resizeObserver = new ResizeObserver(measurePage)
  if (scrollEl.value) resizeObserver.observe(scrollEl.value)
  if (contentEl.value) resizeObserver.observe(contentEl.value)
  // Again once the flow rows have become virtual ones and the scrollport runs top-down.
  void nextTick(stickToBottom)
})

onBeforeUnmount(() => {
  assistant.view.summaries = {}
  resizeObserver?.disconnect()
  resizeObserver = null
})

defineExpose({ scrollToEnd })
</script>

<template>
  <div class="relative min-h-0 flex-1">
    <div
      ref="scrollEl"
      :aria-busy="loading || assistant.view.olderLoading"
      class="chat-transcript quiet-scroll h-full overflow-x-hidden overflow-y-auto overscroll-contain wrap-anywhere"
      :class="{ 'flex flex-col-reverse': !virtual && rows.length > 0 }"
      @scroll.passive="onScroll"
      @wheel.passive="onWheel"
      @touchstart.passive="onTouchStart"
      @touchmove.passive="onTouchMove"
    >
      <div ref="contentEl" class="mx-auto w-full max-w-4xl shrink-0 grow px-4 py-6 @3xl:px-8">
        <div v-if="assistant.view.cursor" :key="assistant.view.cursor" ref="historyStart" class="relative h-px">
          <button
            type="button"
            class="absolute inset-x-0 bottom-0 mx-auto w-fit text-xs text-muted-foreground hover:underline"
            :disabled="assistant.view.olderLoading"
            :title="assistant.view.olderError ?? undefined"
            @click="assistant.loadOlder()"
          >
            {{ assistant.view.olderError ? t('common.retry') : assistant.view.olderLoading ? t('chat.loadingMore') : t('chat.loadEarlier') }}
          </button>
        </div>
        <!-- Loading a thread: shaped placeholders, not a spinner over nothing. -->
        <div v-if="loading" class="space-y-6" aria-hidden="true">
          <div class="flex justify-end"><Skeleton class="h-10 w-64 rounded-2xl" /></div>
          <div class="flex gap-3">
            <Skeleton class="size-6 shrink-0 rounded-full" />
            <div class="min-w-0 flex-1 space-y-2">
              <Skeleton class="h-4 w-full max-w-[36rem]" />
              <Skeleton class="h-4 w-full max-w-[30rem]" />
              <Skeleton class="h-4 w-2/3 max-w-[22rem]" />
            </div>
          </div>
        </div>

        <div v-else-if="error && threadId && !rows.length" class="space-y-2" role="alert">
          <p class="text-sm text-destructive">{{ error }}</p>
          <Button size="sm" variant="outline" @click="assistant.openThread(threadId)">{{ t('common.retry') }}</Button>
        </div>

        <!-- Empty state that teaches the two modes rather than saying "no messages". -->
        <p v-else-if="!rows.length && assistant.readOnly" class="text-sm text-muted-foreground">{{ t('chat.share.noMessages') }}</p>
        <slot v-else-if="rows.length === 0 && $slots.empty" name="empty" />
        <div v-else-if="rows.length === 0" class="flex min-h-[24rem] flex-col justify-center py-10">
          <span
            class="flex size-9 items-center justify-center rounded-xl bg-primary/10 text-primary ring-1 ring-primary/15"
            aria-hidden="true"
          >
            <AgentIcon :agent-key="selectedAgent" class="size-6" />
          </span>
          <h2 class="mt-4 font-display text-xl font-semibold tracking-tight">{{ t('chat.askKnowledgeBase') }}</h2>
          <p class="mt-1.5 max-w-prose text-sm leading-relaxed text-muted-foreground">
            {{ t('chat.emptyBodyBefore') }}
            <strong class="font-medium text-foreground">{{ t('chat.modeAgent') }}</strong>
            {{ t('chat.emptyBodyAfter') }}
          </p>
          <!-- Buttons, not quotes (#651): a prompt that looks pickable is. -->
          <p class="mt-5 text-caption font-medium text-muted-foreground">{{ t('chat.tryAsking') }}</p>
          <!-- -ml-3: the text lines up with the copy above; the hover ground hangs into the gutter. -->
          <ul class="mt-1.5 -ml-3 flex flex-col items-start gap-1">
            <li v-for="example in examples" :key="example" class="max-w-full">
              <Button
                variant="ghost"
                size="sm"
                class="h-auto max-w-full justify-start py-1.5 text-left font-normal whitespace-normal text-muted-foreground hover:text-foreground"
                @click="emit('prompt', example)"
              >
                {{ example }}
              </Button>
            </li>
          </ul>
        </div>

        <!-- The transcript. Absolute rows inside a spacer sized to the total, once mounted. -->
        <div v-else class="relative w-full" :style="virtual ? { height: `${totalSize}px` } : undefined">
          <div
            v-for="item in items"
            :key="String(item.key)"
            :ref="measure"
            :data-index="item.index"
            class="w-full pb-6"
            :class="{ 'absolute top-0 left-0': virtual }"
            :style="virtual ? { transform: `translateY(${item.start}px)` } : undefined"
          >
            <details v-if="summaryFor(item.index)" class="ms-9 mb-2 max-w-[72ch] text-ui text-muted-foreground">
              <summary class="w-fit cursor-pointer rounded-sm py-1 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                {{ t('chat.reasonSummary') }}
              </summary>
              <p class="py-1 leading-relaxed whitespace-pre-wrap wrap-anywhere" dir="auto">{{ summaryFor(item.index) }}</p>
            </details>
            <template v-if="messageAt(item.index)">
              <ChatMessage
                :message="messageAt(item.index)!"
                :references="referencesFor(messageAt(item.index)!)"
                :prompt-active="isNewest(item.index)"
                :prompt-answer="answerFor(item.index)"
                :flow-step="flowStepAt(item.index)"
                :answer-turn="answers.get(messageAt(item.index)!.id)"
                :concludes-flow="concludesFlow(item.index)"
                :question="questionFor(item.index)"
                :actionable="!live"
                @answer="(text, answer) => emit('answer', text, answer)"
                @switch-mode="(intent, agent, messageId) => emit('switchMode', intent, agent, messageId)"
                @reset="emit('reset', $event)"
                @edit="emit('edit', $event)"
                @surface-action="(text, action) => emit('surfaceAction', text, action)"
              />
            </template>
            <template v-else-if="displayed">
              <div class="flex gap-3">
                <ReplyAvatar :agent-key="displayed.agentKey" />
                <div class="min-w-0 flex-1 space-y-3">
                  <!-- Markers the model has written so far become neutral
                       chips; the done frame's message replaces them with ones
                       that resolve (docs/features/38). -->
                  <MarkdownView
                    v-if="liveProse"
                    :markdown="liveProse"
                    untrusted
                    :streaming="!displayed.stopped"
                    class="max-w-[72ch]"
                    :class="{ 'is-waiting': showProgress }"
                    @rendered="decorateCitations($event, new Set())"
                  />
                  <!-- Keep progress below the prose, in the space used by reply actions after completion. -->
                  <ThinkingTrail :live="displayed" :show-progress="showProgress" />
                  <GenerativeUiBlock v-for="(block, i) in displayed.uiBlocks" :key="i" :block="block" />
                  <!-- Shown as soon as it is built, but inert until the turn
                       ends: answering a question the assistant is still
                       finishing would race its own last sentence. -->
                  <AssistantPrompt
                    v-if="displayed.prompt"
                    :prompt="displayed.prompt"
                    :active="false"
                    class="max-w-[42rem]"
                  />
                </div>
              </div>
            </template>
          </div>
        </div>

        <p v-if="error && (!threadId || rows.length)" role="alert" class="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {{ error }}
        </p>
      </div>
    </div>

    <!-- Only offered when it is actually needed: you have scrolled away. -->
    <Transition
      enter-active-class="transition duration-200 ease-out"
      enter-from-class="translate-y-2 opacity-0"
      leave-active-class="transition duration-150 ease-in"
      leave-to-class="translate-y-2 opacity-0"
    >
      <Button
        v-if="!pinned && rows.length > 0"
        variant="outline"
        size="sm"
        class="absolute bottom-4 left-1/2 -translate-x-1/2 shadow-md"
        @click="scrollToEnd('smooth')"
      >
        <ArrowDown class="size-3.5" />
        {{ t('chat.jumpToLatest') }}
      </Button>
    </Transition>
  </div>
</template>

<style scoped>
/* Wide tables keep their own horizontal scroller and natural column widths. */
.chat-transcript :deep(.kn-table-scroll) {
  overflow-wrap: normal;
}

/* Both live and saved answers can be narrower than the desktop viewport. */
.chat-transcript :deep(.markdown-body a[data-kn-mention]) {
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
  align-items: flex-start;
}

.chat-transcript :deep(.markdown-body a[data-kn-mention])::before {
  margin-top: 0.325em;
}
</style>
