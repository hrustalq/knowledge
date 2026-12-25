<script setup lang="ts">
// One turn in the transcript.
//
// The two roles are shaped differently on purpose. A user turn is a short
// utterance, so it gets the familiar right-aligned bubble that makes
// authorship obvious at a glance. An assistant turn is a small document —
// headings, code, tables, an embedded graph — so it is set as prose in the
// page with a marker in the left gutter instead. Wrapping that in a tinted
// bubble would fight every block inside it, and a knowledge base's answers
// deserve to look like the knowledge base.
import ReplyAvatar from './ReplyAvatar.vue'
import { formatDateTime } from '@/shared/utils/format'
import { useI18n } from 'vue-i18n'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { toast } from 'vue-sonner'
import { useRouter } from 'vue-router'
import { BookmarkCheck, BookmarkPlus, Check, CircleHelp, Copy, CornerDownRight, GitFork, Pencil, RotateCcw, X } from 'lucide-vue-next'
import type { AssistantFlowAnswer, AssistantMessageInfo, AssistantToolCall, AssistantUiBlock } from '@knowledge/contracts'
import type { A2uiActionMessage, A2uiMessage } from '@knowledge/a2ui'
import { userMessageParts, type ChatReference } from '../model/chat-references'
import { assistantSourceHref, assistantSourceKey, isChatSource, isPageSource, isWebSource } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { useHydratedMediaQuery } from '@knowledge/ui/use-hydrated'
import { Popover, PopoverContent, PopoverTrigger } from '@knowledge/ui/popover'
import { MarkdownView } from '@/entities/document'
import { LazyGenerativeUiBlock as GenerativeUiBlock } from './lazy'
import AssistantPrompt from './AssistantPrompt.vue'
import AnswerConfidence from './AnswerConfidence.vue'
import AnswerFeedback from './AnswerFeedback.vue'
import SourceChip from './SourceChip.vue'
import ScriptReceipt from './ScriptReceipt.vue'
import { finishedToolKey, toolVocabulary } from '../model/tool-vocabulary'
import { sourceOverflow } from '../model/source-overflow'
import { toolOverflow } from '../model/tool-overflow'
import {
  citeOfEvent,
  decorateCitations,
  highlightCite,
  markUnsupported,
  sourceByCite,
  sourceHref,
  unsupportedMarkers,
} from '@/entities/assistant/model/citations'
import { useAssistantStore } from '../model/assistant.store'
import { useMembers } from '@/entities/person'
import { useCaptureReply } from '../model/capture-reply'
import { answerText, type AnswerTurn, type FlowStep } from '@/entities/assistant/model/flow-steps'
import { usePermission } from '@/stores/permissions'

const { t } = useI18n()

const props = defineProps<{
  message: AssistantMessageInfo
  references?: ChatReference[]
  /** Streaming text for the in-flight reply; the message body is used when absent. */
  streamingText?: string
  /** Blocks resolved mid-turn, before the persisted message exists. */
  streamingBlocks?: AssistantUiBlock[]
  /** True only for the newest message with nothing in flight — an older prompt is a record, not a question. */
  promptActive?: boolean
  /** The user turn that answered this message's prompt, when it has one. */
  promptAnswer?: string
  /** Set when the prompt is a step of a question flow (#425). */
  flowStep?: FlowStep
  /** Set when this user turn answers a flow step: the question it answered. */
  answerTurn?: AnswerTurn
  /** The reply to a flow's last answer — what the flow did, not an answer to rate. */
  concludesFlow?: boolean
  /** For a reply: the question it answered, carried into a report filed from its thumbs (docs/features/38). */
  question?: string
  /** False while a turn is in flight: rewinding under a running stream is not offered. */
  actionable?: boolean
}>()

const emit = defineEmits<{
  answer: [text: string, answer?: AssistantFlowAnswer]
  /** The switch was accepted: the intent to re-send, the target agent of a handoff (#1478), and this message's id. */
  switchMode: [intent: string, agent: string | undefined, messageId: string]
  /** Rewind to just before this message. Confirmed by whoever owns the dialog. */
  reset: [AssistantMessageInfo]
  /** Rewind past this message and send it again, changed. */
  edit: [{ message: AssistantMessageInfo; content: string }]
  /** A component inside this turn's A2UI surface was clicked (docs/features/92). */
  surfaceAction: [text: string, action: A2uiActionMessage]
}>()

const body = computed(() => props.streamingText ?? props.message.content)
const userText = computed(() => userMessageParts(body.value, props.references ?? []))
const isUser = computed(() => props.message.role === 'user')

// Sentence-level citations (docs/features/38). The rendered answer carries
// `[S2]` markers; after each render they become superscript buttons, and the
// chip and the markers that name one source light up together — from either
// end. Clicking a marker opens the page at the cited section.
const router = useRouter()
const knownCites = computed(() => new Set(props.message.sources.map((s) => s.cite).filter((c): c is string => !!c)))
const activeCite = ref<string | null>(null)
let answerRoot: HTMLElement | null = null

// Sentences the decision model found unsupported (#530). The marks can land
// after the text — the check runs once the answer is shown — so they are
// re-applied when they change, not only on render.
const unsupported = computed(() =>
  props.streamingText === undefined ? unsupportedMarkers(props.message.content, props.message.citations) : new Set<number>(),
)
const unsupportedSentences = computed(() => (props.message.citations ?? []).filter((c) => c.support === 'unsupported').length)
watch(unsupported, (markers) => markUnsupported(answerRoot, markers, t('assistant.unsupportedCite')))

/** Chips for the answer's markers, on every render and on the server-drawn body (#1331). */
function decorate(root: HTMLElement) {
  decorateCitations(root, knownCites.value)
  markUnsupported(root, unsupported.value, t('assistant.unsupportedCite'))
}

function onRendered(root: HTMLElement) {
  answerRoot = root
  decorate(root)
  if (root.dataset.knCitesBound) return
  root.dataset.knCitesBound = '1'
  const enter = (e: Event) => {
    const label = citeOfEvent(e)
    if (label) activeCite.value = label
  }
  const leave = (e: Event) => {
    if (citeOfEvent(e)) activeCite.value = null
  }
  root.addEventListener('mouseover', enter)
  root.addEventListener('mouseout', leave)
  root.addEventListener('focusin', enter)
  root.addEventListener('focusout', leave)
  root.addEventListener('click', (e) => {
    const label = citeOfEvent(e)
    if (!label) return
    const source = sourceByCite(props.message.sources, label)
    if (!source) return
    e.preventDefault()
    if (isWebSource(source) || (isChatSource(source) && source.url)) window.open(assistantSourceHref(source, ''), '_blank', 'noopener,noreferrer')
    else void router.push(isPageSource(source) ? sourceHref(source) : assistantSourceHref(source, ''))
  })
}

watch(activeCite, (label) => highlightCite(answerRoot, label))

// The footer's receipts fit one row each (#1460, #1534): a fixed number of
// chips stay inline and the rest sit behind a `+N` count, so a dozen citations
// or a long agent turn cannot push the conversation out of view.
//
// The panel is a Popover rather than the HoverCard `SourceChip` gives its own
// card, and that is deliberate: reka's HoverCard sets every tabbable inside its
// content to `tabindex="-1"`, so a row in one can never be reached from the
// keyboard. A Popover keeps the rows in the tab order, closes on Escape and
// hands focus back to the control. The hover surface is preserved by opening
// this same panel on pointer rest, the way the card opens.
/**
 * One `+N` control's panel: open state, hover-to-open, press toggle and Escape
 * dismissal.
 *
 * The two footers (sources #1460, tools #1534) share the interaction but not
 * its state: a pointer can rest on one control while the other is still
 * closing, and the phantom-enter guard below is only meaningful per panel.
 */
function useOverflowPanel() {
  const canHover = useHydratedMediaQuery('(hover: hover)')
  const open = ref(false)
  const panel = ref<HTMLElement | null>(null)
  /**
   * The panel element, bound by the template's function ref: the state lives
   * here, and a name string would only populate a setup ref of that exact name.
   */
  function setPanel(el: unknown) {
    panel.value = el instanceof HTMLElement ? el : null
  }

  /** The current open was the pointer resting on the control, not a press. */
  let openedByHover = false
  let hoverTimer: ReturnType<typeof setTimeout> | null = null
  /** Where the pointer last was, and where it was when the panel was dismissed. */
  let pointerAt: { x: number; y: number } | null = null
  /**
   * The point at which the panel was dismissed while the pointer has not moved.
   *
   * Closing removes whatever covered the control — the panel, or a row's card
   * that opened over it when the panel took focus — and the browser answers with
   * a `pointerleave` and a `pointerenter` on the button at the very same
   * coordinates. That pair is not a reader hovering back: acting on it re-opens,
   * a quarter second later, the panel Escape just closed. Only a pointer that
   * has moved to another point may undo a dismissal.
   */
  let dismissedAt: { x: number; y: number } | null = null
  /**
   * The chip's own card waits this long before it opens; the panel follows it, so
   * both surfaces of one footer feel like the same control. It is also what keeps
   * a click's press from racing the hover: the pointer cannot rest here and press
   * inside a quarter second.
   */
  const HOVER_OPEN_MS = 260
  /** The rows' provenance cards are portalled away from the pointer path, so leave it a moment. */
  const HOVER_CLOSE_MS = 190

  function clearHoverTimer() {
    if (hoverTimer) clearTimeout(hoverTimer)
    hoverTimer = null
  }

  /**
   * Pointer enters the control or the panel: cancel a pending close, open after a
   * beat if closed — unless it is the same pointer at the point it dismissed from.
   */
  function hoverEnter(event: PointerEvent) {
    if (!canHover.value) return
    pointerAt = { x: event.clientX, y: event.clientY }
    if (dismissedAt && dismissedAt.x === pointerAt.x && dismissedAt.y === pointerAt.y) return
    dismissedAt = null
    clearHoverTimer()
    if (open.value) return
    hoverTimer = setTimeout(() => {
      hoverTimer = null
      // A press opened it while the pointer rested: that open owns the panel,
      // and a dismissal must not be mistaken for a hover one.
      if (open.value) return
      openedByHover = true
      open.value = true
    }, HOVER_OPEN_MS)
  }

  /**
   * A move proves the pointer is live only if it goes somewhere else: one
   * reported at the dismissed point itself is the same phantom as the entry, so
   * the panel stays closed until the pointer actually travels. Then the hover is
   * re-armed with the same beat an entry gets.
   */
  function hoverMove(event: PointerEvent) {
    pointerAt = { x: event.clientX, y: event.clientY }
    if (!dismissedAt) return
    if (dismissedAt.x === pointerAt.x && dismissedAt.y === pointerAt.y) return
    hoverEnter(event)
  }

  /** Pointer left the control, the panel or a card: close after the grace period. */
  function hoverLeave() {
    if (!canHover.value) return
    clearHoverTimer()
    scheduleHoverClose()
  }

  function scheduleHoverClose() {
    if (!open.value || hoverTimer) return
    hoverTimer = setTimeout(() => {
      hoverTimer = null
      openedByHover = false
      open.value = false
    }, HOVER_CLOSE_MS)
  }

  /**
   * Does this element belong to the open panel — the panel itself, the control
   * that opened it, or a row's provenance card?
   *
   * The cards are portalled to the body, so the pointer leaves the panel to
   * enter one and none of the panel's own handlers hear the arrival. Recognising
   * them keeps a card from being torn down mid-read. The control is matched by
   * `aria-controls`, because the popover, not this component, owns its trigger
   * element — and the transcript can hold several of these controls at once.
   */
  function keepsPanelOpen(target: Element): boolean {
    if (panel.value?.contains(target)) return true
    if (target.closest('[data-slot=hover-card-content]')) return true
    const trigger = target.closest('[data-slot=popover-trigger]')
    const contentId = panel.value?.closest('[data-slot=popover-content]')?.id
    return !!trigger && !!contentId && trigger.getAttribute('aria-controls') === contentId
  }

  /**
   * While the panel is open, a pointer over the panel, the control or any card
   * keeps it up; anywhere else starts the close. Every move also records where
   * the pointer is — the cards are portalled, so their moves reach no handler of
   * ours, and a dismissal has to know the point the pointer actually occupied.
   */
  function onDocumentPointerMove(event: PointerEvent) {
    if (!open.value || !canHover.value) return
    pointerAt = { x: event.clientX, y: event.clientY }
    const target = event.target as Element | null
    if (target && keepsPanelOpen(target)) clearHoverTimer()
    else scheduleHoverClose()
  }

  watch(open, (isOpen) => {
    if (typeof document === 'undefined') return
    document.removeEventListener('pointermove', onDocumentPointerMove)
    if (isOpen) document.addEventListener('pointermove', onDocumentPointerMove)
    else clearHoverTimer()
  })
  onBeforeUnmount(() => {
    if (typeof document !== 'undefined') document.removeEventListener('pointermove', onDocumentPointerMove)
    clearHoverTimer()
  })

  /**
   * The panel's open state is ours, because the pointer can open it too. A press
   * always toggles: the panel the pointer opened closes on a press, the same way
   * the control's own card would have (#1066's split). Nothing here suppresses a
   * close, so Escape and an outside press always dismiss.
   */
  function onOpenChange(next: boolean) {
    if (next) clearHoverTimer()
    // Any open or close the popover reports belongs to a press or a dismissal,
    // not to the pointer resting. A close while the pointer has not moved is the
    // one a phantom enter must not undo, so remember where it was.
    else dismissedAt = pointerAt
    openedByHover = false
    open.value = next
  }

  /** Hover opens the panel without moving focus; a press or Enter lets it in, so the rows are tabbable. */
  function onPanelAutoFocus(event: Event) {
    if (openedByHover) event.preventDefault()
  }

  return { open, setPanel, hoverEnter, hoverMove, hoverLeave, onOpenChange, onPanelAutoFocus }
}

// The source footer (#1460): three chips stay inline and the rest wait behind
// the same count control the tools use below.
const overflow = computed(() => sourceOverflow(props.message.sources))
const {
  open: moreOpen,
  setPanel: setMorePanel,
  hoverEnter,
  hoverMove,
  hoverLeave,
  onOpenChange,
  onPanelAutoFocus,
} = useOverflowPanel()
/** The control's accessible name and its visible `+N`, both from the same count. */
const moreLabel = computed(() =>
  t('assistant.moreSourcesLabel', { n: overflow.value.hiddenCount }, overflow.value.hiddenCount),
)
const moreShort = computed(() => t('assistant.moreSourcesShort', { n: overflow.value.hiddenCount }))

// The tool footer (#1534): the first two calls stay inline, the rest behind the
// same control. A failed call the control hides turns it destructive and adds
// the cross, so the failure is visible without opening the panel.
const toolSplit = computed(() => toolOverflow(props.message.toolCalls))
const {
  open: toolsOpen,
  setPanel: setToolsPanel,
  hoverEnter: toolsHoverEnter,
  hoverMove: toolsHoverMove,
  hoverLeave: toolsHoverLeave,
  onOpenChange: onToolsOpenChange,
  onPanelAutoFocus: onToolsPanelAutoFocus,
} = useOverflowPanel()
/** The control's accessible name and its visible `+N`, both from the same count. */
const toolsLabel = computed(() => {
  const count = toolSplit.value.hiddenCount
  const label = t('assistant.moreToolsLabel', { n: count }, count)
  return toolSplit.value.hiddenFailed ? `${label}. ${t('assistant.moreToolsFailed')}` : label
})
const toolsShort = computed(() => t('assistant.moreToolsShort', { n: toolSplit.value.hiddenCount }))

/**
 * Actions need a message the server knows about. The optimistic bubble carries
 * a `pending-…` id until the first frame replaces it, and rewinding to an id
 * the server never issued would 404.
 */
const completed = computed(() => props.streamingText === undefined && !props.message.id.startsWith('pending-'))
const canAct = computed(() => completed.value && props.actionable !== false)

/** A turn that only asks (#425): the form is the whole point of it. */
const asks = computed(() => props.message.role === 'assistant' && props.message.prompt?.kind === 'form')

/**
 * A question-and-answer turn: one that asks, or the one reporting what the
 * flow did. Neither is an answer to rate, copy or score, so thumbs, confidence
 * and the reply actions stay off — they would ask the reader to judge a
 * question, or grade "no sources" on a turn that never searched for any.
 */
const qa = computed(() => asks.value || props.concludesFlow === true)

/** A flow answer in words, read from the question's options rather than parsed out of the text. */
const answerWords = computed(() => {
  const a = props.message.answer
  if (!a) return ''
  return answerText(props.answerTurn?.prompt?.fields[0], a.value, {
    skipped: t('chat.flowSkipped'),
    none: t('chat.flowNone'),
  })
})

/**
 * A finished tool call in words — on a turn that asked, a flow tool asked
 * rather than did, and a failed one says so instead of claiming it did.
 */
function toolDone(tool: string, ok: boolean): string {
  const verb = t(finishedToolKey(tool, ok, asks.value))
  const identifier = toolVocabulary(tool).identifier
  return identifier ? `${verb} · ${identifier}` : verb
}

/**
 * The receipt's accessible text: the verb and, where the API named it, what the
 * call touched (#1598) — `Read a page · «Архитектура платежей»`. The visible
 * chip stays the verb alone, so the footer keeps one row and one height; the
 * target rides in the tooltip and in the reader's announcement. A call the API
 * could not name reads as the verb alone — never as its raw JSON.
 */
function toolSummary(tc: AssistantToolCall): string {
  const verb = toolDone(tc.tool, tc.ok)
  return tc.label ? `${verb} · «${tc.label}»` : verb
}

const copied = ref(false)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

async function copy() {
  try {
    await navigator.clipboard.writeText(props.message.content)
    copied.value = true
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => (copied.value = false), 1500)
  } catch {
    toast.error(t('chat.copyFailed'))
  }
}

// "Save to knowledge base" (issue #73): the reply goes back as an answer
// capture — its question, the pages it cited, a merge request someone reviews.
// Offered only when the reply cites a page of this base: an answer is written
// back with the pages it stands on (the API refuses one without), and a web
// citation is not a page anyone here can review. Editors only — it opens a
// merge request in the reader's name. `/capture` in the composer does the same
// to the latest reply, so the saved state lives in the store.
const canContribute = usePermission('workspace:contribute')
const canSave = computed(() => canContribute.value && props.message.sources.some(isPageSource))
const assistant = useAssistantStore()
const authorId = computed(() => {
  if (!isUser.value || props.message.id.startsWith('pending-')) return null
  const owner = assistant.activeThread?.createdBy
  const id = props.message.authorId ?? owner
  return assistant.shared || id !== owner ? id : null
})
const { nameOf } = useMembers(() => authorId.value ? assistant.activeThread?.workspaceId : null)

/**
 * A2UI surfaces (docs/features/92): a turn carries only what it added, so one
 * surface is the messages of every turn that wrote to it, in order. Only the
 * newest of those turns renders it — an older turn keeps its words, and a
 * second live copy of the same form would be a second place to type in it.
 */
const surfaces = computed(() => {
  const logs = new Map<string, A2uiMessage[]>()
  const owner = new Map<string, string>()
  for (const turn of assistant.messages) {
    for (const block of turn.uiBlocks) {
      // Older review tools attached mr-<number> automatically. Explicit A2UI uses the thread id.
      if (block.component !== 'a2ui' || /^mr-\d+$/.test(block.surfaceId)) continue
      logs.set(block.surfaceId, [...(logs.get(block.surfaceId) ?? []), ...block.messages])
      owner.set(block.surfaceId, turn.id)
    }
  }
  return [...logs]
    .filter(([surfaceId]) => owner.get(surfaceId) === props.message.id)
    .map(([surfaceId, messages]) => ({ component: 'a2ui' as const, surfaceId, messages }))
})

/** This turn's `render_component` views, then the surfaces it is the newest carrier of. */
const blocks = computed(() => [
  ...(props.streamingBlocks ?? props.message.uiBlocks).filter((block) => block.component !== 'a2ui'),
  ...surfaces.value,
])

/** A click on a surface component becomes the next turn, on the same surface. */
function onSurfaceAction(action: A2uiActionMessage) {
  const said = action.action.context.userMessage
  const text = typeof said === 'string' && said ? said : t('assistant.a2ui.action', { name: action.action.name })
  emit('surfaceAction', text, action)
}
const captureReply = useCaptureReply()
const saving = ref(false)
const saved = computed(() => assistant.capturedReplies[props.message.id] ?? null)

async function saveToBase() {
  if (saving.value || saved.value) return
  saving.value = true
  await captureReply(props.message.id)
  saving.value = false
}

// Editing happens in place — the bubble becomes its own textarea. Sending the
// text back to the composer instead would move it away from the turn it is
// about, and the transcript is where the mistake is visible.
const editing = ref(false)
const draft = ref('')
const editEl = ref<HTMLTextAreaElement | null>(null)

function startEdit() {
  draft.value = props.message.content
  editing.value = true
  void nextTick(() => {
    editEl.value?.focus()
    editEl.value?.setSelectionRange(draft.value.length, draft.value.length)
  })
}

function saveEdit() {
  const content = draft.value.trim()
  if (!content || content === props.message.content) {
    editing.value = false
    return
  }
  editing.value = false
  emit('edit', { message: props.message, content })
}
</script>

<template>
  <!-- An answer to a flow step: the user's turn, but an answer, not a chat
       message — drawn in the question card's material, the value in words.
       No copy, edit or rewind: "Change" on the step is how it is re-answered. -->
  <article v-if="isUser && message.answer" class="kn-msg flex justify-end pl-10">
    <p
      class="flex max-w-[42rem] items-start gap-2 rounded-xl border border-primary/25 bg-primary/[0.04] px-3 py-1.5 text-ui"
      :class="answerTurn?.superseded ? 'text-muted-foreground' : ''"
    >
      <CornerDownRight class="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
      <span class="min-w-0 break-words" :class="answerTurn?.superseded ? 'line-through' : ''">
        <span v-if="answerTurn?.prompt" class="sr-only">{{ answerTurn.prompt.question }}</span>
        <strong v-if="authorId">{{ nameOf(authorId) }} · </strong>{{ answerWords }}
      </span>
    </p>
  </article>

  <article v-else-if="isUser" class="kn-msg flex flex-col items-end pl-10">
    <span v-if="authorId" class="mb-1 max-w-full truncate text-caption text-muted-foreground">{{ nameOf(authorId) }}</span>
    <!-- Editing in place: the bubble is replaced by a box the same width, so
         the turn does not move while it is being rewritten. -->
    <div v-if="editing" class="w-full max-w-[42rem] space-y-2">
      <textarea
        ref="editEl"
        v-model="draft"
        rows="3"
        :aria-label="t('chat.editMessage')"
        class="w-full resize-y rounded-2xl border bg-background px-3.5 py-2.5 text-sm outline-none transition-colors focus:border-ring focus:ring-3 focus:ring-ring"
        @keydown.esc.prevent="editing = false"
        @keydown.enter.meta.prevent="saveEdit"
        @keydown.enter.ctrl.prevent="saveEdit"
      />
      <div class="flex items-center justify-end gap-2">
        <p class="mr-auto text-caption text-muted-foreground">{{ t('chat.savingRestarts') }}</p>
        <Button variant="ghost" size="sm" @click="editing = false">{{ t('common.cancel') }}</Button>
        <Button size="sm" :disabled="!draft.trim()" @click="saveEdit">{{ t('common.save') }}</Button>
      </div>
    </div>

    <template v-else>
      <div
        class="max-w-[min(100%,42rem)] rounded-2xl rounded-br-md bg-primary px-3.5 py-2.5 text-sm whitespace-pre-wrap text-primary-foreground shadow-sm shadow-primary/20"
      >
        <template v-for="(part, index) in userText.parts" :key="index">
          <RouterLink v-if="part.to" :to="part.to" class="font-medium underline underline-offset-2">{{ part.text }}</RouterLink>
          <span v-else-if="part.kind === 'skill'" class="rounded bg-primary-foreground/15 px-1 font-medium">{{ part.text }}</span>
          <template v-else>{{ part.text }}</template>
        </template>
        <span v-if="userText.attached.length" class="mt-1.5 flex flex-wrap gap-1 text-xs">
          <span v-for="(part, index) in userText.attached" :key="index" class="max-w-full rounded-md bg-primary-foreground/15 px-1.5 py-1 wrap-anywhere">
            <RouterLink v-if="part.to" :to="part.to" class="underline underline-offset-2">{{ part.text }}</RouterLink>
            <template v-else>{{ part.text }}</template>
          </span>
        </span>
      </div>

      <div :class="{ invisible: !canAct }" :inert="!canAct" class="kn-msg-actions mt-1 flex items-center gap-0.5">
        <button type="button" class="kn-msg-action" :aria-label="copied ? t('common.copied') : t('chat.copyMessage')" @click="copy">
          <Check v-if="copied" class="size-3.5 text-panel-tip" />
          <Copy v-else class="size-3.5" />
        </button>
        <button v-if="assistant.ownsThread" type="button" class="kn-msg-action" :aria-label="t('chat.editMessage')" :title="t('chat.edit')" @click="startEdit">
          <Pencil class="size-3.5" />
        </button>
        <button
          v-if="assistant.ownsThread"
          type="button"
          class="kn-msg-action"
          :aria-label="t('chat.resetConversationTo')"
          :title="t('chat.resetToHere')"
          @click="emit('reset', message)"
        >
          <RotateCcw class="size-3.5" />
        </button>
      </div>
    </template>
  </article>

  <article v-else class="kn-msg flex gap-3">
    <ReplyAvatar :agent-key="message.agentKey" />

    <div class="min-w-0 flex-1 space-y-3">
      <MarkdownView
        v-if="body"
        :markdown="body"
        untrusted
        class="max-w-[72ch]"
        :streaming="streamingText !== undefined"
        :decorate="decorate"
        @rendered="onRendered"
      />

      <div v-if="blocks.length" :inert="assistant.readOnly" class="space-y-3">
        <GenerativeUiBlock v-for="(block, i) in blocks" :key="block.component === 'a2ui' ? block.surfaceId : i" :block="block" @action="onSurfaceAction" />
      </div>

      <AssistantPrompt
        v-if="message.prompt"
        :prompt="message.prompt"
        :active="promptActive === true"
        :answer="promptAnswer"
        :flow-step="flowStep"
        class="max-w-[42rem]"
        @answer="(text, answer) => emit('answer', text, answer)"
        @switch-mode="(intent, agent) => emit('switchMode', intent, agent, message.id)"
      />

      <ScriptReceipt v-if="!assistant.shared && assistant.view.scriptReceipt?.messageId === message.id"
        :outcome="assistant.view.scriptReceipt.outcome" />

      <RouterLink
        v-if="message.recalledMessage && !assistant.shared"
        class="inline-flex min-h-8 items-center rounded-sm text-caption text-primary underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring"
        :to="{ path: '/assistant', query: { thread: message.recalledMessage.threadId, message: message.recalledMessage.messageId } }"
      >
        {{ t('chat.recall.source', { date: formatDateTime(message.recalledMessage.date) }) }}
      </RouterLink>

      <!-- What it used, and what it read: the receipts for the answer above. -->
      <footer
        v-if="message.toolCalls.length > 0 || message.sources.length > 0 || ((message.confidence || unsupportedSentences > 0) && !qa)"
        class="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-1"
      >
        <!-- First, because it is the one receipt that is about the answer as a
             whole; everything after it is about one step or one page. -->
        <AnswerConfidence v-if="message.confidence && !qa" :confidence="message.confidence" />
        <span
          v-if="unsupportedSentences > 0 && !qa"
          class="inline-flex items-center gap-1 text-caption text-panel-caution-ink"
          :title="t('assistant.unsupportedCite')"
        >
          <CircleHelp class="size-3" aria-hidden="true" />
          {{ t('assistant.unsupportedSentences', { n: unsupportedSentences }, unsupportedSentences) }}
        </span>
        <!-- What it did, then what it read (#1534): two calls stay inline, so a
             ten-call agent turn reads as two receipts and a count instead of a
             wall of rows; the count opens the whole list in execution order. -->
        <div v-if="message.toolCalls.length > 0" class="flex min-w-0 flex-nowrap items-center gap-x-3">
          <span
            v-for="(tc, i) in toolSplit.inline"
            :key="`t-${i}`"
            :title="toolSummary(tc)"
            class="kn-tool-chip inline-flex min-w-0 items-center gap-1 text-caption"
            :class="tc.ok ? 'text-muted-foreground' : 'text-destructive'"
          >
            <component :is="toolVocabulary(tc.tool).icon" class="size-3 shrink-0" />
            <span class="truncate">{{ toolDone(tc.tool, tc.ok) }}</span>
            <Check v-if="tc.ok" class="size-2.5 shrink-0" />
            <X v-else class="size-2.5 shrink-0" />
          </span>

          <!-- The rest, behind one count. A failed call the count hides is
               carried by the control itself: the cross and the destructive
               tone are visible without opening it, and the panel rows name
               the call that failed. -->
          <Popover v-if="toolSplit.hiddenCount > 0" :open="toolsOpen" @update:open="onToolsOpenChange">
            <PopoverTrigger as-child>
              <button
                type="button"
                class="kn-tool-more shrink-0"
                :class="toolSplit.hiddenFailed && 'kn-tool-more-failed'"
                :aria-label="toolsLabel"
                :title="toolsLabel"
                @pointerenter="toolsHoverEnter"
                @pointermove="toolsHoverMove"
                @pointerleave="toolsHoverLeave"
              >
                <X v-if="toolSplit.hiddenFailed" class="size-2.5" aria-hidden="true" />
                {{ toolsShort }}
              </button>
            </PopoverTrigger>

            <PopoverContent
              side="top"
              align="start"
              :side-offset="6"
              class="w-80 p-0"
              :aria-label="toolsLabel"
              @open-auto-focus="onToolsPanelAutoFocus"
            >
              <!-- Every call in the order the turn made them: the icon, the done
                   or failed verb, and what the call touched in words (#1598) —
                   a page's title, the query, a host and path. The raw
                   arguments the model supplied stay behind the Arguments
                   disclosure rather than in the default second line, and a
                   thread persisted before labels existed shows the verb alone.
                   Scrolls inside the panel, so a long turn never grows past
                   the viewport. -->
              <div
                :ref="setToolsPanel"
                class="max-h-[60vh] overflow-y-auto p-1"
                @pointerenter="toolsHoverEnter"
                @pointermove="toolsHoverMove"
                @pointerleave="toolsHoverLeave"
              >
                <ul class="space-y-0.5">
                  <li
                    v-for="(tc, i) in message.toolCalls"
                    :key="`t-all-${i}`"
                    class="flex items-start gap-2 rounded-md px-2 py-1.5 text-caption"
                    :class="tc.ok ? 'text-muted-foreground' : 'text-destructive'"
                    :title="tc.arguments"
                  >
                    <component :is="toolVocabulary(tc.tool).icon" class="mt-0.5 size-3.5 shrink-0" />
                    <span class="min-w-0 flex-1">
                      <span class="flex items-center gap-1">
                        <span class="truncate">{{ toolDone(tc.tool, tc.ok) }}</span>
                        <Check v-if="tc.ok" class="size-2.5 shrink-0" />
                        <X v-else class="size-2.5 shrink-0" />
                      </span>
                      <span
                        v-if="tc.label"
                        class="kn-tool-label mt-0.5 line-clamp-2 break-words text-[0.6875rem] leading-snug text-muted-foreground"
                        :title="tc.label"
                        >{{ tc.label }}</span
                      >
                      <!-- Debugging detail, not the default reading: the model's
                           own arguments, reachable by keyboard and touch and by
                           the row's `tc.arguments` title. The label line above
                           keeps its own full-text title for a clamped name. -->
                      <details v-if="tc.arguments" class="mt-0.5">
                        <summary
                          class="w-fit cursor-pointer text-[0.6875rem] leading-snug text-muted-foreground/80 select-none hover:text-muted-foreground"
                        >
                          {{ t('assistant.toolArguments') }}
                        </summary>
                        <p
                          class="mt-1 line-clamp-3 break-all font-mono text-[0.6875rem] leading-snug text-muted-foreground"
                          >{{ tc.arguments }}</p
                        >
                      </details>
                    </span>
                  </li>
                </ul>
              </div>
            </PopoverContent>
          </Popover>
        </div>

        <!-- Three chips, one row; the rest wait behind a count (#1460). The
             group is nowrap and `min-w-0`, so a long title truncates instead
             of folding the receipts into a second row of the answer. -->
        <div v-if="message.sources.length > 0" class="flex min-w-0 flex-nowrap items-center gap-1.5">
          <!-- Keyed by identity, not by document id: a web citation has none,
               and two of them would share one `undefined` key. -->
          <SourceChip
            v-for="s in overflow.inline"
            :key="assistantSourceKey(s)"
            class="min-w-0"
            :source="s"
            :active="!!s.cite && activeCite === s.cite"
            @hover="activeCite = $event ? s.cite ?? null : null"
          />

          <!-- The hidden ones, in the same chip material so the footer keeps
               its one row. Hover where hovering exists, tap elsewhere; the
               panel is the full list, not a preview. -->
          <Popover v-if="overflow.hiddenCount > 0" :open="moreOpen" @update:open="onOpenChange">
            <PopoverTrigger as-child>
              <button
                type="button"
                class="kn-source-more shrink-0"
                :aria-label="moreLabel"
                :title="moreLabel"
                @pointerenter="hoverEnter"
                @pointermove="hoverMove"
                @pointerleave="hoverLeave"
              >
                {{ moreShort }}
              </button>
            </PopoverTrigger>

            <PopoverContent
              side="top"
              align="start"
              :side-offset="6"
              class="w-80 p-0"
              :aria-label="moreLabel"
              @open-auto-focus="onPanelAutoFocus"
            >
              <!-- Scrolls inside the panel, so a long list never grows past the
                   viewport; rows keep their title, host, number, link and card. -->
              <div
                :ref="setMorePanel"
                class="max-h-[60vh] overflow-y-auto p-1"
                @pointerenter="hoverEnter"
                @pointermove="hoverMove"
                @pointerleave="hoverLeave"
              >
                <ul class="space-y-0.5">
                  <li v-for="s in overflow.overflow" :key="assistantSourceKey(s)">
                    <SourceChip
                      :source="s"
                      variant="row"
                      :active="!!s.cite && activeCite === s.cite"
                      @hover="activeCite = $event ? s.cite ?? null : null"
                    />
                  </li>
                </ul>
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </footer>

      <!-- A later stream locks actions that change the conversation. Completed replies stay copyable. -->
      <div v-if="completed && !qa" class="flex flex-wrap items-center gap-0.5">
        <AnswerFeedback
          v-if="assistant.ownsThread"
          :class="{ invisible: !canAct }"
          :inert="!canAct"
          :target="{ kind: 'message', messageId: message.id }"
          :initial="message.feedback"
          :sources="message.sources"
          :query="question"
        />
        <button
          v-if="message.content"
          type="button"
          class="kn-msg-action"
          :aria-label="copied ? t('common.copied') : t('chat.copyReply')"
          :title="copied ? t('common.copied') : t('chat.copyReply')"
          @click="copy"
        >
          <Check v-if="copied" class="size-3.5 text-primary" />
          <Copy v-else class="size-3.5" />
        </button>
        <div :class="{ invisible: !canAct }" :inert="!canAct" class="kn-msg-actions flex items-center gap-0.5">
          <button
            v-if="assistant.ownsThread && canSave"
            type="button"
            class="kn-msg-action"
            :aria-label="saved ? t('assistant.saveToKb.done') : t('assistant.saveToKb.label')"
            :title="saved ? t('assistant.saveToKb.done') : t('assistant.saveToKb.label')"
            :disabled="saving || !!saved"
            :aria-busy="saving"
            @click="saveToBase"
          >
            <BookmarkCheck v-if="saved" class="size-3.5 text-primary" />
            <BookmarkPlus v-else class="size-3.5" :class="saving && 'animate-pulse'" />
          </button>
          <button
            v-if="assistant.ownsThread"
            type="button"
            class="kn-msg-action"
            :aria-label="t('chat.forkHere')"
            :title="t('chat.forkHere')"
            @click="assistant.forkThread(message.threadId, message.id).catch(e => toast.error(e.message))"
          >
            <GitFork class="size-3.5" />
          </button>
          <button
            v-if="assistant.ownsThread"
            type="button"
            class="kn-msg-action"
            :aria-label="t('chat.discardReply')"
            :title="t('chat.askAgain')"
            @click="emit('reset', message)"
          >
            <RotateCcw class="size-3.5" />
          </button>
        </div>
      </div>
    </div>
  </article>
</template>

<style src="@/assets/styles/citations.css"></style>

<style scoped>
/*
 * The overflow control (#1460, #1534): the chip's own material, as a button —
 * so the footer reads as one row of receipts rather than three citations and a
 * counter hanging off them. Both footers share it: sources count citations,
 * tools count calls, and a reader should not have to learn two controls.
 */
.kn-source-more,
.kn-tool-more {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.25rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.125rem 0.5rem;
  font-size: var(--kn-text-caption);
  line-height: 1.375;
  font-variant-numeric: tabular-nums;
  color: var(--muted-foreground);
  transition:
    color 120ms ease-out,
    background-color 120ms ease-out,
    border-color 120ms ease-out;
}
.kn-source-more:hover,
.kn-source-more[data-state='open'],
.kn-tool-more:hover,
.kn-tool-more[data-state='open'] {
  border-color: var(--primary);
  background: color-mix(in oklab, var(--primary) 5%, transparent);
  color: var(--primary);
}
.kn-source-more:focus-visible,
.kn-tool-more:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}

/*
 * A hidden call failed (#1534): the count itself carries the failure state, so
 * a reader sees it without opening the panel — and the cross replaces the
 * neutral count's tone rather than sitting beside it.
 */
.kn-tool-more-failed {
  border-color: color-mix(in oklab, var(--destructive) 45%, var(--border));
  color: var(--destructive);
}
.kn-tool-more-failed:hover,
.kn-tool-more-failed[data-state='open'] {
  border-color: var(--destructive);
  background: color-mix(in oklab, var(--destructive) 6%, transparent);
  color: var(--destructive);
}

/*
 * Revealed on hover, but only where hovering is a thing. Tailwind's
 * `group-hover:` would leave these unreachable on a touch screen — and the
 * chat is used on one — so this follows `.kn-comment-actions` (styles/
 * editor.css) and lets them stand permanently visible without a pointer.
 */
.kn-msg-actions {
  transition: opacity 120ms ease-out;
}
@media (hover: hover) {
  .kn-msg-actions {
    opacity: 0;
  }
  .kn-msg:hover .kn-msg-actions,
  .kn-msg-actions:focus-within {
    opacity: 1;
  }
}

.kn-msg-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.5rem;
  height: 1.5rem;
  border-radius: 0.375rem;
  color: var(--muted-foreground);
  transition:
    background-color 120ms ease-out,
    color 120ms ease-out;
}
.kn-msg-action:hover {
  background: var(--accent);
  color: var(--foreground);
}
.kn-msg-action:disabled {
  cursor: default;
}
.kn-msg-action:disabled:hover {
  background: transparent;
}
.kn-msg-action:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}
</style>
