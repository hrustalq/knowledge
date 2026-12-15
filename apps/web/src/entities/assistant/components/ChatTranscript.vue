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
import { useI18n } from 'vue-i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type ComponentPublicInstance } from 'vue'
import { useVirtualizer } from '@tanstack/vue-virtual'
import { ArrowDown, Sparkles } from 'lucide-vue-next'
import type { AssistantFlowAnswer, AssistantMessageInfo } from '@knowledge/contracts'
import type { LiveTurn } from '@/entities/assistant/model/assistant.store'
import { Button } from '@knowledge/ui/button'
import { Skeleton } from '@knowledge/ui/skeleton'
import { MarkdownView } from '@/entities/document'
import { LazyGenerativeUiBlock as GenerativeUiBlock } from './lazy'
import { stripA2uiBlocks } from '@knowledge/a2ui'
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
const pinned = ref(true)

/**
 * Virtual rows: every message, plus a trailing row for the turn in flight.
 * The live turn is a row like any other so it is measured, scrolled to, and
 * recycled by the same machinery — no parallel layout path to keep in sync.
 */
type Row = { kind: 'message'; message: AssistantMessageInfo } | { kind: 'live'; live: LiveTurn }

const rows = computed<Row[]>(() => [
  ...props.messages.map((message) => ({ kind: 'message' as const, message })),
  ...(props.live ? [{ kind: 'live' as const, live: props.live }] : []),
])

/**
 * The tail row keeps one virtualizer key for the whole turn — while it streams,
 * and after it lands as a persisted message.
 *
 * This is what stops the lurch at the end of a stream. Measurements are cached
 * per key, and the `done` frame swaps the live row for a message row in a
 * single tick without changing the row count. Keying that message by its id
 * makes the swap a cache miss: a measured 1200px answer becomes the 132px
 * estimate for one frame, the content collapses by the difference, the browser
 * clamps scrollTop to the now-shorter page, and the reader is thrown up to
 * wherever the clamp landed — the top of the reply for a long answer, just
 * above it for a short one. Holding the key steady instead lets Vue patch the
 * same row element in place, so its height moves continuously and there is
 * nothing to clamp.
 *
 * The key rotates per turn rather than being the literal string 'live', so the
 * message that inherits it keeps it for good without colliding with the next
 * turn's live row.
 */
let turnSeq = 0
const liveKey = ref<string | null>(null)
/** The streamed words minus any A2UI block: the JSON streams in as text and the surface itself lands with the answer. */
const liveProse = computed(() => stripA2uiBlocks(props.live?.text ?? ''))
/** The message that inherited the live row's key when its turn landed. */
const tailOwner = ref<{ id: string; key: string } | null>(null)

watch(
  () => props.live !== null,
  (streaming) => {
    if (streaming) {
      turnSeq += 1
      liveKey.value = `turn-${turnSeq}`
      return
    }
    // The turn ended, so whatever is last now is the message that row became.
    // Both endings arrive here — `done` pushing the reply, and a stopped turn
    // re-read from the server — so neither needs its own case.
    const last = props.messages.at(-1)
    if (last && liveKey.value) tailOwner.value = { id: last.id, key: liveKey.value }
    liveKey.value = null
  },
  // Synchronous: the key has to be settled before the render that drops the
  // live row, or the swap is a cache miss after all.
  { flush: 'sync', immediate: true },
)

// Keyed so measurements survive a list that grows at the end, and so the
// tail keeps its measured height across the live → persisted handoff.
function rowKey(index: number): string | number {
  const row = rows.value[index]
  if (!row) return index
  if (row.kind === 'live') return liveKey.value ?? 'live'
  const owner = tailOwner.value
  return owner?.id === row.message.id ? owner.key : row.message.id
}

const virtualizer = useVirtualizer(
  computed(() => ({
    count: rows.value.length,
    getScrollElement: () => scrollEl.value,
    // Roughly a three-line answer: overshooting makes the scrollbar jump
    // inward as rows measure, undershooting makes it jump outward.
    estimateSize: () => 132,
    overscan: 6,
    getItemKey: rowKey,
  })),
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
  return step && props.live ? { ...step, changeable: false } : step
}

/** The reply to a flow's last answer: the flow's outcome, still part of the Q/A rather than an answer to rate. */
function concludesFlow(index: number): boolean {
  const prev = index > 0 ? messageAt(index - 1) : null
  return messageAt(index)?.role === 'assistant' && !!prev?.answer
}

/** A prompt is answerable only on the last message, and only between turns. */
function isNewest(index: number): boolean {
  return !props.live && index === props.messages.length - 1
}

/** Vue hands template refs `Element | ComponentPublicInstance`; the virtualizer wants an Element. */
function measure(el: Element | ComponentPublicInstance | null): void {
  if (el instanceof Element) virtualizer.value.measureElement(el)
}

function atBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= PIN_THRESHOLD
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
  if (atBottom(el)) pinned.value = true
  else if (!resized) pinned.value = false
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
  resizeObserver = new ResizeObserver(() => stickToBottom())
  if (scrollEl.value) resizeObserver.observe(scrollEl.value)
  if (contentEl.value) resizeObserver.observe(contentEl.value)
  stickToBottom()
  // Again once the flow rows have become virtual ones and the scrollport runs top-down.
  void nextTick(stickToBottom)
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
})

watch(
  () => props.threadId,
  () => {
    pinned.value = true
    // A different thread's messages never streamed here, so nothing owns the tail key.
    tailOwner.value = null
    void nextTick(stickToBottom)
  },
)

defineExpose({ scrollToEnd })
</script>

<template>
  <div class="relative min-h-0 flex-1">
    <div
      ref="scrollEl"
      class="quiet-scroll h-full overflow-y-auto overscroll-contain"
      :class="{ 'flex flex-col-reverse': !virtual && rows.length > 0 }"
      @scroll.passive="onScroll"
      @wheel.passive="onWheel"
      @touchstart.passive="onTouchStart"
      @touchmove.passive="onTouchMove"
    >
      <div ref="contentEl" class="mx-auto w-full max-w-4xl shrink-0 grow px-4 py-6 @3xl:px-8">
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

        <!-- Empty state that teaches the two modes rather than saying "no messages". -->
        <slot v-else-if="rows.length === 0 && $slots.empty" name="empty" />
        <div v-else-if="rows.length === 0" class="flex min-h-[24rem] flex-col justify-center py-10">
          <span
            class="flex size-9 items-center justify-center rounded-xl bg-primary/10 text-primary ring-1 ring-primary/15"
            aria-hidden="true"
          >
            <Sparkles class="size-4.5" />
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
            <template v-if="messageAt(item.index)">
              <ChatMessage
                :message="messageAt(item.index)!"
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
            <template v-else-if="live">
              <div class="flex gap-3">
                <span
                  class="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary ring-1 ring-primary/15"
                  aria-hidden="true"
                >
                  <Sparkles class="size-3.5" />
                </span>
                <div class="min-w-0 flex-1 space-y-3">
                  <ThinkingTrail :live="live!" />
                  <!-- Markers the model has written so far become neutral
                       chips; the done frame's message replaces them with ones
                       that resolve (docs/features/38). -->
                  <MarkdownView
                    v-if="liveProse"
                    :markdown="liveProse"
                    untrusted
                    :streaming="!live!.stopped"
                    class="max-w-[72ch]"
                    @rendered="decorateCitations($event, new Set())"
                  />
                  <GenerativeUiBlock v-for="(block, i) in live!.uiBlocks" :key="i" :block="block" />
                  <!-- Shown as soon as it is built, but inert until the turn
                       ends: answering a question the assistant is still
                       finishing would race its own last sentence. -->
                  <AssistantPrompt
                    v-if="live!.prompt"
                    :prompt="live!.prompt"
                    :active="false"
                    class="max-w-[42rem]"
                  />
                </div>
              </div>
            </template>
          </div>
        </div>

        <p v-if="error" class="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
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
