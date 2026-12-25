<script setup lang="ts">
import { useRouteScope } from '@/shared/route-scope'
/**
 * A document, as a reader meets it — on its own page, or at a merge request's
 * source head in review (features 13 and 15).
 *
 * The content is the editor in read mode — the same component that writes the
 * page renders it, so what you read is literally what you would edit: live
 * diagrams, whiteboards, tables and expands rather than a static copy of them.
 *
 * On top of that sits commenting, the way an annotated PDF or a Figma frame
 * works: select a passage, a Comment affordance appears at the selection, and
 * the commented passage stays highlighted with its comment count until the
 * discussion is resolved. Highlights are ProseMirror decorations (see
 * extensions/comment-anchors) rather than injected markup, because the editor
 * owns its DOM and would reconcile anything written into it from outside.
 *
 * There are two ways in. Selecting a passage comments on exactly that passage.
 * Hovering a block reveals a control in the margin beside it, which comments on
 * the whole block — the same affordance Notion, Figma and Docs use, and the
 * reason none of them open a composer on hover itself: a box that appears
 * wherever the pointer rests would fire continuously while someone is reading.
 *
 * The floating layer is positioned inside this component rather than the
 * viewport, so it scrolls with the passage it belongs to, and is marked
 * `data-kn-anno-ui` so its own text can never end up inside an anchor quote.
 */
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, provide, ref, toRef, watch } from 'vue'
import { useQueryClient } from '@tanstack/vue-query'
import { Link2, MessageSquarePlus, X } from 'lucide-vue-next'
import type {
  GlossaryExclusion,
  GlossaryTerm,
  ReviewThread,
  ReviewThreadAnchor,
} from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { RichReader } from '@/entities/rich-editor'
import { EMBED_DOCUMENT } from '@/entities/rich-editor'
import { DiagramLightbox, ImageLightbox } from '@knowledge/ui/lightbox'
import { ANCHOR_ATTR, anchorFromDomSelection, anchorFromRange, anchorsAtEvent, blockRangeAt, linesAt, type AnchorAuthor, type CommentAnchor } from '@/entities/rich-editor'
import type { TextAnchor } from '@/core/anchor-match'
import { slugifyHeading } from '@/core/markdown/render'
import ThreadCard from '@/entities/merge-request/components/ThreadCard.vue'
import { useMembers } from '@/entities/person'
import { useAnchoredFloating, type AnchorRect } from '@/shared/composables/use-anchored'
import { mayContainPageRef } from '@/entities/document'
import { usePageRefsStore } from '@/entities/document'
import { useGlossaryStore } from '@/entities/document'
import { getGlossaryLinks, setGlossaryLinks } from '@/shared/api/api'
import { api, fetchApi } from '@/shared/api/queries'
import { GLOSSARY_AT_ATTR, GLOSSARY_ATTR, pageTerms } from '@/entities/document'
import { GlossaryCard } from '@/entities/document'
import { useDebounceFn, useMediaQuery } from '@vueuse/core'
import { formatPageRef, splitTitleHeading, type LineSpan } from '@knowledge/editor-schema/markdown'

// The composer is a full editor: loaded when someone starts writing, never for a read (#1280).
const CommentComposer = defineAsyncComponent(() => import('@/entities/merge-request/components/CommentComposer.vue'))

const { t } = useI18n()
const queryClient = useQueryClient()

const routeScope = useRouteScope()
const props = withDefaults(
  defineProps<{
    markdown: string
    /** The page being read. Needed so a term cannot link to its own page. */
    documentId: string
    /** The page's project: only its vocabulary is linked (#702). Absent links nothing. */
    projectId?: string | null
    /** The document's title, so the body does not repeat it. */
    title?: string
    /** Revision the anchors are recorded against (the head being read). */
    revisionId: string
    threads: ReviewThread[]
    focusThread?: string | null
    openFixChat?: (agent: string, passage: string, feedback: string) => Promise<void>
    canComment?: boolean
    busy?: boolean
    resolveDocumentId?: () => Promise<string | null>
    /** The page's own frontmatter — read for `glossary: false` (feature 14). */
    frontmatter?: Record<string, unknown> | null
    /** Whose threads these are — a page's, or a merge request's in review mode. Read by "Teach agent" (#70). */
    threadKind?: 'document-thread' | 'mr-thread'
    /** Lines of the stored body to highlight and scroll to — a passage link (#708). */
    passage?: LineSpan | null
  }>(),
  {
    title: '',
    canComment: false,
    busy: false,
    resolveDocumentId: undefined,
    frontmatter: null,
    projectId: null,
    threadKind: 'document-thread',
    focusThread: null,
    openFixChat: undefined,
    passage: null,
  },
)
const emit = defineEmits<{
  'create-thread': [body: string, anchor: ReviewThreadAnchor | undefined, resolvable: boolean]
  reply: [threadId: string, body: string, replyToId: string | null]
  resolve: [threadId: string, resolved: boolean]
  edit: [threadId: string, commentId: string, body: string]
  delete: [threadId: string, commentId: string]
  /** Anchored threads whose passage no longer exists on the page. */
  outdated: [threadIds: string[]]
  headings: [headings: { id: string; text: string; level: number }[]]
}>()

interface Floater {
  top: number
  left: number
}

/**
 * The roster behind `[text](Exact Page Title)` references (lib/page-refs).
 * Fetched only when this page actually contains a candidate, so an ordinary
 * page costs nothing; the reader re-parses when it lands.
 */
const pageRefs = usePageRefsStore()
/**
 * Vocabulary linking (docs/features/14). The roster is the whole workspace's,
 * shared with the glossary page, so this only has to ask for it.
 */
const glossary = useGlossaryStore()
onMounted(() => void glossary.ensureLoaded())


/**
 * The vocabulary this page links, after three gates.
 *
 * `pageTerms` keeps the page's own project's terms and drops any this page
 * defines: that link would go where the reader already is, and on a glossary
 * page it turns every entry into a link to itself. The page can opt out wholesale with `glossary: false` in its
 * frontmatter, and the reader can turn linking off for themselves — the reader
 * wins, because a preference someone set should survive a page that merely has
 * a default.
 */
const glossaryTerms = computed(() => {
  if (!linksOn.value) return []
  if (props.frontmatter?.glossary === false) return []
  return pageTerms(glossary.terms, props)
})
watch(
  () => props.markdown,
  (markdown) => {
    if (mayContainPageRef(markdown ?? '')) void pageRefs.ensureLoaded()
  },
  { immediate: true },
)

/** The page body without its own `# Title` — the editor holds it out by the same rule. */
const held = computed(() => splitTitleHeading(props.markdown ?? '', props.title ?? ''))
const body = computed(() => held.value.body)
/** The held-out title's lines: a passage link counts them, as the stored body does (#708). */
const lineOffset = computed(() => held.value.heading.split('\n').length - 1)

const canvas = ref<HTMLElement | null>(null)
const page = ref<HTMLElement | null>(null)
const editorEl = ref<InstanceType<typeof RichReader> | null>(null)

/* ------------------------------------------------------ glossary linking */

/** The reader's own preference, from `kn_glossary`. */
const linksOn = ref(getGlossaryLinks())
function toggleGlossaryLinks() {
  linksOn.value = !linksOn.value
  setGlossaryLinks(linksOn.value)
}

/**
 * Whether this page has any vocabulary in it, so the control can stay hidden
 * on pages that have none — a switch for something the page does not do is
 * noise. Once linking is off there is nothing to count, so the flag is left
 * standing rather than recomputed, or the control would remove itself and
 * leave no way back.
 */

/* --- per-occurrence exclusions ------------------------------------------ */

/**
 * Loaded per page, and only for a page that has vocabulary in it at all — the
 * roster is workspace-wide and cached, but exclusions are about *this* page, so
 * they cannot ride it. A page with no glossary matches should cost no request.
 */
const exclusions = ref<GlossaryExclusion[]>([])

async function loadExclusions() {
  if (!props.documentId) return
  try {
    const res = await fetchApi(queryClient, '/v1/documents/{id}/glossary-exclusions', {
      path: { id: props.documentId },
    })
    exclusions.value = res.exclusions
  } catch {
    // Linking is an enhancement and the prose is already on screen — the same
    // reason the glossary store swallows its own failures.
    exclusions.value = []
  }
}
watch(() => props.documentId, () => void loadExclusions(), { immediate: true })
// Embed groups show this page's snapshots (#470).
provide(EMBED_DOCUMENT, toRef(props, 'documentId'))

/**
 * Record the occurrence under the card as "not this term".
 *
 * The quote and its context come from the *document projection*, not from the
 * DOM: text the document has no record of could never be found again, so an
 * anchor built from it would be recorded and never resolve.
 */
async function excludeHovered() {
  const term = hoveredTerm.value
  const doc = editorEl.value?.editor?.state.doc
  const el = hoveredEl.value
  if (!term || !doc || !el) return
  const at = el.getAttribute(GLOSSARY_AT_ATTR)
  const from = at === null ? Number.NaN : Number(at)
  const anchor = Number.isFinite(from)
    ? anchorFromRange(doc, from, from + (el.textContent ?? '').length)
    : null
  if (!anchor) {
    // The occurrence could not be located in the document projection, so an
    // exclusion recorded for it would never resolve again. Better to say so.
    toast.error(t('glossary.cannotExclude'))
    return
  }
  hideGlossary()
  try {
    const created = await api.post('/v1/documents/{id}/glossary-exclusions', {
      path: { id: props.documentId },
      body: { termId: term.termId, anchor },
    })
    exclusions.value = [...exclusions.value, created]
    // The list read above is cached; the next mount must see this one too.
    void queryClient.invalidateQueries({ queryKey: ['/v1/documents/{id}/glossary-exclusions'] })
  } catch (error) {
    // Unlike loading, this is something someone just asked for: a link that
    // silently stays looks like the button does nothing.
    toast.error((error as Error).message)
  }
}

/* --- the definition card ----------------------------------------------- */

/**
 * Hover on a pointer device, tap otherwise — the `UserChip` split. It cannot
 * reuse `HoverCard` itself: that wraps its trigger, and the trigger here is a
 * ProseMirror decoration, which is not a component and cannot be wrapped. So
 * the card is a canvas-owned floating layer, positioned the same way the
 * discussion popover above it is.
 */
const canHover = useMediaQuery('(hover: hover)')
const hoveredTerm = ref<GlossaryTerm | null>(null)
/** The `<a>` the card hangs off, so an exclusion can quote exactly it. */
const hoveredEl = ref<Element | null>(null)
const glossaryAt = ref<AnchorRect | null>(null)
const { setFloating: setGlossaryEl, floatingStyles: glossaryStyles } = useAnchoredFloating(
  glossaryAt,
  { placement: 'bottom-start' },
)

/**
 * HoverCard's own delays, copied deliberately: a pointer crossing a paragraph
 * passes over several terms on its way somewhere, and a card that opened
 * instantly would strobe. The close delay is what lets the pointer travel from
 * the word into the card without it dissolving on the way.
 */
let openTimer: ReturnType<typeof setTimeout> | undefined
let closeTimer: ReturnType<typeof setTimeout> | undefined

function termAt(target: EventTarget | null): { term: GlossaryTerm; el: Element } | null {
  const el = target instanceof Element ? target.closest(`[${GLOSSARY_ATTR}]`) : null
  if (!el) return null
  const termId = el.getAttribute(GLOSSARY_ATTR)
  const term = glossary.terms.find((x) => x.termId === termId)
  return term ? { term, el } : null
}

function showGlossary(hit: { term: GlossaryTerm; el: Element }) {
  clearTimeout(closeTimer)
  hoveredTerm.value = hit.term
  hoveredEl.value = hit.el
  glossaryAt.value = toRect(hit.el.getBoundingClientRect())
}

function hideGlossary() {
  clearTimeout(openTimer)
  hoveredTerm.value = null
  hoveredEl.value = null
  glossaryAt.value = null
}

function onGlossaryOver(event: PointerEvent) {
  if (!canHover.value) return
  const hit = termAt(event.target)
  if (!hit) return
  clearTimeout(openTimer)
  clearTimeout(closeTimer)
  openTimer = setTimeout(() => showGlossary(hit), 220)
}

function onGlossaryOut(event: PointerEvent) {
  if (!canHover.value) return
  if (!termAt(event.target)) return
  clearTimeout(openTimer)
  closeTimer = setTimeout(hideGlossary, 120)
}

/**
 * On a touch device the term is a link, so opening the card has to take the
 * tap away from it — the definition is what someone reaching for a dotted word
 * on a phone is after, and the card carries the link onward anyway.
 */
function onGlossaryClick(event: MouseEvent): boolean {
  if (canHover.value) return false
  const hit = termAt(event.target)
  if (!hit) return false
  event.preventDefault()
  if (hoveredTerm.value?.termId === hit.term.termId) hideGlossary()
  else showGlossary(hit)
  return true
}

onBeforeUnmount(() => {
  clearTimeout(openTimer)
  clearTimeout(closeTimer)
})

const hasGlossary = ref(false)
watch(
  [() => props.markdown, glossaryTerms],
  () => {
    if (!linksOn.value) return
    void nextTick(() => {
      hasGlossary.value = !!page.value?.querySelector(`[${GLOSSARY_ATTR}]`)
    })
  },
  { immediate: true },
)

/** Where the "Comment" affordance sits while a selection is live. */
const selectionAt = ref<AnchorRect | null>(null)
const pendingAnchor = ref<TextAnchor | null>(null)
/** A composer is open for a new thread (anchored or not). */
const composing = ref(false)
/** The block under the pointer: where its comment control sits, and its text. */
const hoverAt = ref<Floater | null>(null)
/** Bottom of that block, so a composer opens below it rather than across it. */
const hoverBottom = ref(0)
/** Same block, in viewport space, for the composer that opens off it. */
const hoverRect = ref<AnchorRect | null>(null)
/** That block's lines, for its Copy link control (#708); null for a block with none. */
const hoverLines = ref<LineSpan | null>(null)
/** Whether that block has text a comment can quote. */
const hoverQuotable = ref(false)
/** The block under the control, and its document range — what a block comment anchors to. */
let hoverBlock: Element | null = null
let hoverRange: { from: number; to: number } | null = null
/** The open discussion popover: which threads, and where. */
const openThreadIds = ref<string[]>([])
const popoverAt = ref<AnchorRect | null>(null)

/*
 * Two anchored surfaces, both on Floating UI with the `absolute` strategy so
 * they travel with the passage. `flip` turns the popover upwards when the
 * passage sits near the foot of the window; `shift` keeps a wide one inside the
 * page instead of running off its right edge.
 */
const { setFloating: setSelectionEl, floatingStyles: selectionStyles } = useAnchoredFloating(
  selectionAt,
  { placement: 'bottom-start', gap: 6, strategy: 'absolute' },
)
const { setFloating: setPopoverEl, floatingStyles: popoverStyles } = useAnchoredFloating(
  popoverAt,
  { placement: 'bottom-start', gap: 6, strategy: 'absolute' },
)

const byId = computed(() => new Map(props.threads.map((t) => [t.threadId, t])))
const openThreads = computed(() =>
  openThreadIds.value.map((id) => byId.value.get(id)).filter((t): t is ReviewThread => !!t),
)

/**
 * Only anchored threads are drawn on the text. The rest — page-level comments,
 * and anchors whose passage is gone — are the page's to list (the rail's
 * Comments widget, #439); this component reports the outdated ones.
 */
const { nameOf } = useMembers()

const anchors = computed<CommentAnchor[]>(() =>
  props.threads
    .filter((t) => t.anchor?.type === 'text')
    .map((t) => ({
      id: t.threadId,
      anchor: t.anchor as TextAnchor,
      resolved: t.resolved,
      count: t.comments.length,
      authors: authorsOf(t),
    })),
)

/**
 * The faces a pin wears: distinct participants, oldest first. An assistant
 * review posts under the identity of whoever ran it, so a thread marked `ai`
 * contributes one glyph instead of that person's face — otherwise a machine
 * finding would look like a colleague's remark.
 */
function authorsOf(thread: ReviewThread): AnchorAuthor[] {
  if (thread.source === 'ai') return [{ userId: 'ai', name: t('assistant.name'), ai: true }]
  const seen = new Set<string>()
  const out: AnchorAuthor[] = []
  for (const comment of thread.comments) {
    if (seen.has(comment.authorId)) continue
    seen.add(comment.authorId)
    out.push({ userId: comment.authorId, name: nameOf(comment.authorId) })
  }
  return out
}

/**
 * Viewport rect → the shape Floating UI anchors to.
 *
 * This used to convert into canvas coordinates and clamp the left edge to zero
 * by hand — which is not collision detection: a popover on a passage near the
 * foot of the page still rendered below it and off screen, and one near the
 * right edge still overflowed. `flip` and `shift` do that properly now, and
 * because the strategy is `absolute` the panel still scrolls with the passage
 * it annotates instead of detaching from it.
 */
function toRect(rect: DOMRect): AnchorRect {
  return { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
}

/* ------------------------------------------------------ hover to comment */

/**
 * Track the block under the pointer and park a control beside it.
 *
 * Anything already asking for attention wins: a live selection is a more
 * precise intent than a hover, and an open popover must not have a button
 * flickering underneath it.
 */
function onPageMove(event: MouseEvent) {
  const root = page.value
  if (!root) return
  if (composing.value || openThreadIds.value.length > 0 || selectionAt.value) {
    hoverAt.value = null
    return
  }
  const target = event.target instanceof Element ? event.target : null
  // The innermost list item or table row, else the top-level block: one item
  // of a list is as much a unit of the document as a paragraph is (#439).
  const block = target?.closest('li, tr, .kn-prose > *')
  /*
   * Travelling to the control means leaving the block that summoned it: the
   * pointer crosses the gutter, where the target is the padding rather than any
   * block, and then the button itself. Clearing on either kills the thing the
   * pointer is reaching for — so the control persists until another block
   * claims it, and only leaving the article dismisses it. This is the whole
   * reason a hover affordance is hard, and why "no block here" must mean
   * "nothing changed" rather than "nothing is hovered".
   */
  if (!block || !root.contains(block)) return
  if (block === hoverBlock && hoverAt.value) return
  showBlockHover(block)
}

function showBlockHover(block: Element) {
  // A diagram or a whiteboard holds nothing the document can quote, so it gets
  // no comment control rather than one that fails on click — but it still has
  // lines, so it can be linked (#708).
  const range = blockRange(block)
  const doc = editorEl.value?.editor?.state.doc
  hoverQuotable.value = !!(props.canComment && range && doc?.textBetween(range.from, range.to).trim())
  hoverLines.value = range && doc ? linesAt(doc, range.from) : null
  if (!hoverQuotable.value && !hoverLines.value) {
    hoverAt.value = null
    hoverBlock = null
    return
  }
  const host = canvas.value
  if (!host) return
  const base = host.getBoundingClientRect()
  const rect = block.getBoundingClientRect()
  hoverBlock = block
  hoverRange = range
  hoverAt.value = { top: rect.top - base.top, left: rect.left - base.left }
  hoverBottom.value = rect.bottom - base.top
  hoverRect.value = toRect(rect)
}

/**
 * A rendered block's document range. The quote is then read off the
 * projection, never the DOM: DOM text joins list items and cells with no
 * separator, so it never matched and the comment went in unanchored (#439).
 */
function blockRange(el: Element): { from: number; to: number } | null {
  const view = editorEl.value?.editor?.view
  if (!view) return null
  try {
    return blockRangeAt(view.state.doc, view.posAtDOM(el, 0))
  } catch {
    // An element ProseMirror does not own (a node view's own chrome).
    return null
  }
}

/**
 * A heading's text without what the annotation layer drew into it — a
 * comment-count pin renders as a real text node.
 */
function quotableText(block: Element): string {
  const clone = block.cloneNode(true) as Element
  for (const ui of clone.querySelectorAll('.kn-anchor-pin, [data-kn-anno-ui]')) ui.remove()
  return (clone.textContent ?? '').trim()
}

function startBlockThread() {
  const doc = editorEl.value?.editor?.state.doc
  if (!doc || !hoverRange) return
  const anchor = anchorFromRange(doc, hoverRange.from, hoverRange.to)
  pendingAnchor.value = anchor ? { type: 'text', revisionId: props.revisionId, ...anchor } : null
  composing.value = true
  popoverAt.value = hoverRect.value
  hoverAt.value = null
}

/**
 * Scroll a commented passage into view and flash it.
 *
 * Called from outside the reader — a jump from the rail — where the passage is
 * usually off screen. The flash is the whole point: arriving at a paragraph
 * without knowing which words were commented on is the same as not arriving.
 */
function flashThread(threadId: string) {
  const el = page.value?.querySelector<HTMLElement>(`[${ANCHOR_ATTR}="${threadId}"]`)
  if (!el) return
  el.scrollIntoView({ behavior: 'smooth', block: 'center' })
  el.classList.add('kn-anchor-flash')
  window.setTimeout(() => el.classList.remove('kn-anchor-flash'), 1400)
}
defineExpose({ flashThread, toggleGlossaryLinks, hasGlossary, glossaryOn: linksOn })

/** The lines a live selection covers, from the block it starts in to the one it ends in (#708). */
const selectionLines = ref<LineSpan | null>(null)

function readSelection() {
  const doc = editorEl.value?.editor?.state.doc
  const root = page.value
  if (!doc || !root) return

  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    selectionAt.value = null
    return
  }
  // A selection that started in the popover is someone reading a comment, not
  // someone marking up the page.
  const range = selection.getRangeAt(0)
  if (!root.contains(range.commonAncestorContainer)) {
    selectionAt.value = null
    return
  }
  // A selection the document has no text for — a diagram's rendered labels,
  // say — cannot be pinned. Offering the comment unanchored beats a Comment
  // button that silently refuses to appear.
  pendingAnchor.value = anchorFromDomSelection(doc, props.revisionId)
  selectionLines.value = selectedLines(range)
  if (!props.canComment && !selectionLines.value) {
    selectionAt.value = null
    return
  }
  selectionAt.value = toRect(range.getBoundingClientRect())
}

function selectedLines(range: Range): LineSpan | null {
  const view = editorEl.value?.editor?.view
  if (!view) return null
  try {
    const from = linesAt(view.state.doc, view.posAtDOM(range.startContainer, range.startOffset))
    const to = linesAt(view.state.doc, view.posAtDOM(range.endContainer, range.endOffset))
    return from && to ? { start: Math.min(from.start, to.start), end: Math.max(from.end, to.end) } : (from ?? to)
  } catch {
    return null
  }
}

const coarsePointer = useMediaQuery('(any-pointer: coarse)')
const readTouchSelection = useDebounceFn(readSelection, 100)
function onDocumentSelectionChange() {
  if (coarsePointer.value) void readTouchSelection()
}
onMounted(() => document.addEventListener('selectionchange', onDocumentSelectionChange))
onBeforeUnmount(() => {
  document.removeEventListener('selectionchange', onDocumentSelectionChange)
  readTouchSelection.cancel()
})

/* ------------------------------------------------------- passage links */

/**
 * The reference for a span at the revision on screen (#708). Pinned to the
 * revision, so the lines never drift; a later head re-finds them by quote.
 */
function passageUrl(span: LineSpan): string {
  const path = `/documents/${encodeURIComponent(props.documentId)}?revision=${encodeURIComponent(props.revisionId)}`
  return `${window.location.origin}${routeScope.href(path)}#${formatPageRef(span)}`
}

async function copyPassage(span: LineSpan | null) {
  if (!span) return
  try {
    await navigator.clipboard.writeText(passageUrl(span))
    toast.success(t('documents.passage.copied'))
  } catch {
    // Insecure origins and denied permissions: say so, or the last thing on
    // the clipboard gets pasted as if it were this link.
    toast.error(t('documents.passage.copyFailed'))
  }
}

function copySelectionLink() {
  void copyPassage(selectionLines.value)
  selectionAt.value = null
  window.getSelection()?.removeAllRanges()
}

/** Draw `passage` and, the first time it lands, scroll to it. */
let scrolledTo = ''
function applyPassage() {
  const editor = editorEl.value?.editor
  if (!editor) return
  editor.commands.setPassage(props.passage)
  if (!props.passage) return
  void nextTick(() => {
    const hit = page.value?.querySelector<HTMLElement>('.kn-passage-hit')
    const key = `${props.revisionId}#${formatPageRef(props.passage!)}`
    if (hit && scrolledTo !== key) {
      scrolledTo = key
      hit.scrollIntoView({ block: 'center' })
    }
  })
}
watch(() => props.passage, applyPassage)

function startThread() {
  composing.value = true
  popoverAt.value = selectionAt.value
  openThreadIds.value = []
  selectionAt.value = null
  window.getSelection()?.removeAllRanges()
}

function openAt(target: EventTarget | null): boolean {
  const ids = anchorsAtEvent(target)
  if (ids.length === 0) return false
  const mark = (target as Element).closest(`[data-kn-thread]`)
  openThreadIds.value = ids
  pendingAnchor.value = null
  composing.value = false
  popoverAt.value = mark ? toRect(mark.getBoundingClientRect()) : null
  return true
}

function onPageClick(event: MouseEvent) {
  // A highlight is a control, not a link: clicking one opens the discussion
  // rather than the surrounding prose's link, if any.
  if (openAt(event.target)) event.preventDefault()
  else onGlossaryClick(event)
}

function onPageKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' && event.key !== ' ') return
  if (openAt(event.target)) event.preventDefault()
}

function closePopover() {
  openThreadIds.value = []
  pendingAnchor.value = null
  composing.value = false
  popoverAt.value = null
}

function submitNewThread(body: string, resolvable: boolean) {
  emit('create-thread', body, pendingAnchor.value ?? undefined, resolvable)
  closePopover()
}

/**
 * A press anywhere else dismisses the popover — the third way out, beside
 * Escape and the ✕.
 *
 * Bound to `pointerdown` on the document rather than vueuse's
 * `onClickOutside`, because a highlight *opens* the popover on click: a
 * listener watching `click` would see the very press that opened a discussion
 * and shut it again inside the same gesture. Presses on another highlight are
 * left alone so the popover switches passages instead of closing, and the
 * annotation layer and any teleported editor UI (link dialog, slash menu,
 * dropdowns) are excluded — those are the composer, not somewhere else.
 */
function onDocumentPointerDown(event: PointerEvent) {
  const target = event.target instanceof Element ? event.target : null
  if (!target) return
  if (
    target.closest(
      `[data-kn-anno-ui], [data-kn-editor-ui], [data-kn-thread], [${GLOSSARY_ATTR}], [role="dialog"], [role="menu"], [data-reka-popper-content-wrapper]`,
    )
  ) {
    return
  }
  closePopover()
}

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') closePopover()
}

onMounted(() => {
  document.addEventListener('keydown', onDocumentKeydown)
  document.addEventListener('pointerdown', onDocumentPointerDown)
})
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onDocumentKeydown)
  document.removeEventListener('pointerdown', onDocumentPointerDown)
})

/**
 * "On this page", read back off the rendered editor.
 *
 * The read surface is a ProseMirror document, and its headings carry no ids —
 * so the ids are assigned here, from the heading text, the same way the static
 * renderer slugifies them. That keeps deep links to a section working across
 * both surfaces.
 */
function collectHeadings() {
  const root = page.value
  if (!root) return
  const seen = new Map<string, number>()
  const headings = [...root.querySelectorAll<HTMLElement>('.kn-prose h1, .kn-prose h2, .kn-prose h3')].map(
    (el) => {
      // Chrome drawn into a heading (an API block's spec link, #78) is not
      // its text: it would rename the rail entry and move the anchor.
      const text = quotableText(el)
      const base = slugifyHeading(text) || 'section'
      const n = (seen.get(base) ?? 0) + 1
      seen.set(base, n)
      const id = n === 1 ? base : `${base}-${n}`
      if (el.id !== id) el.id = id
      return { id, text, level: Number(el.tagName.slice(1)) }
    },
  )
  const key = JSON.stringify(headings)
  if (key === lastHeadings) return
  lastHeadings = key
  emit('headings', headings)
  // The browser looked for a `#section` before the editor drew it: land on it
  // once, the first time its heading has the id.
  const hash = decodeURIComponent(location.hash.slice(1))
  if (!hashLanded && hash && headings.some((h) => h.id === hash)) {
    hashLanded = true
    document.getElementById(hash)?.scrollIntoView({ block: 'start' })
  }
}
let lastHeadings = ''
let hashLanded = false

// The editor builds its DOM after this component mounts, and rebuilds it on
// every re-parse (a new body, the page-title resolver landing), which drops
// the ids: watching for a body or a ready event misses one or the other
// (#1053). So the headings are read again whenever the surface's DOM changes,
// at most once a frame, and emitted only when the list itself changed.
let headingsObserver: MutationObserver | null = null
let headingsFrame = 0
onMounted(() => {
  collectHeadings()
  if (!page.value) return
  headingsObserver = new MutationObserver(() => {
    if (headingsFrame) return
    headingsFrame = requestAnimationFrame(() => {
      headingsFrame = 0
      collectHeadings()
    })
  })
  headingsObserver.observe(page.value, { childList: true, subtree: true, characterData: true })
})
onBeforeUnmount(() => {
  headingsObserver?.disconnect()
  cancelAnimationFrame(headingsFrame)
})

// A notification can arrive before the reader or its decorations. Consume
// the request once, so a live refresh never reopens a dismissed popover.
let requestedThread: string | null = null
function openRequestedThread() {
  if (!requestedThread || composing.value || !byId.value.has(requestedThread)) return
  const mark = page.value?.querySelector<HTMLElement>(`[${ANCHOR_ATTR}="${CSS.escape(requestedThread)}"]`)
  if (!mark) return
  mark.scrollIntoView({ block: 'center', behavior: 'instant' })
  openAt(mark)
  requestedThread = null
}
watch(() => props.focusThread, id => {
  requestedThread = id
  openRequestedThread()
}, { immediate: true, flush: 'post' })

function onOutdated(ids: string[]) {
  openRequestedThread()
  emit('outdated', ids)
  // A thread whose passage vanished cannot keep a popover open over nothing —
  // but a composer is not open over a thread, and closing it here threw away
  // whatever was being written every time the decoration pass re-ran.
  if (ids.length === 0 || composing.value) return
  openThreadIds.value = openThreadIds.value.filter((id) => !ids.includes(id))
  if (openThreadIds.value.length === 0) popoverAt.value = null
}
</script>

<template>
  <div
    ref="canvas"
    class="kn-read-canvas relative"
    @mouseup="readSelection"
    @keyup="readSelection"
    @mousemove="onPageMove"
    @mouseleave="hoverAt = null"
  >
    <div
      ref="page"
      class="kn-read-surface"
      @click="onPageClick"
      @keydown="onPageKeydown"
      @pointerover="onGlossaryOver"
      @pointerout="onGlossaryOut"
    >
      <RichReader
        ref="editorEl"
        :model-value="body"
        :resolve-page="pageRefs.resolve"
        :glossary-terms="glossaryTerms"
        :glossary-exclusions="exclusions"
        :comment-anchors="anchors"
        :line-offset="lineOffset"
        @outdated-anchors="onOutdated"
        @ready="applyPassage"
      />
    </div>
    <!-- Images and diagrams are block nodes, so a highlight or a glossary term
         never sits on one: the lightboxes' own listeners cannot steal their clicks. -->
    <ImageLightbox :root="page" />
    <DiagramLightbox :root="page" />

    <!-- Comment on, or link to, the block under the pointer. Lives in the
         reading gutter, so it never covers the words it refers to. -->
    <div
      v-if="hoverAt && (hoverQuotable || hoverLines)"
      data-kn-anno-ui
      class="kn-comment-affordance absolute z-10 gap-1"
      :style="{ top: `${hoverAt.top}px` }"
    >
      <button
        v-if="hoverQuotable"
        class="grid size-6 place-items-center rounded-md border bg-background text-muted-foreground opacity-70 shadow-sm transition-opacity hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring"
        :title="t('review.commentOnBlock')"
        :aria-label="t('review.commentOnBlock')"
        @click="startBlockThread"
      >
        <MessageSquarePlus class="size-3.5" />
      </button>
      <button
        v-if="hoverLines"
        class="grid size-6 place-items-center rounded-md border bg-background text-muted-foreground opacity-70 shadow-sm transition-opacity hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring"
        :title="t('documents.passage.copyBlock')"
        :aria-label="t('documents.passage.copyBlock')"
        @click="copyPassage(hoverLines)"
      >
        <Link2 class="size-3.5" />
      </button>
    </div>

    <!-- Floating "comment on this", anchored to the live selection -->
    <div
      v-if="selectionAt"
      :ref="setSelectionEl"
      data-kn-anno-ui
      class="z-20 flex gap-1"
      :style="selectionStyles"
    >
      <Button v-if="canComment" size="xs" class="shadow-md" @mousedown.prevent @click="startThread">
        <MessageSquarePlus class="size-3.5" />
        {{ t('review.comment') }}
      </Button>
      <Button v-if="selectionLines" size="xs" variant="outline" class="shadow-md" @mousedown.prevent @click="copySelectionLink">
        <Link2 class="size-3.5" />
        {{ t('documents.passage.copySelection') }}
      </Button>
    </div>

    <!--
      Definition card. `data-kn-anno-ui` keeps its own text out of comment
      anchor quotes, and the pointer handlers keep it open while the reader
      travels from the word into it.
    -->
    <div
      v-if="hoveredTerm && glossaryAt"
      :ref="setGlossaryEl"
      data-kn-anno-ui
      class="z-30 w-72 rounded-lg border bg-popover p-3 shadow-lg"
      :style="glossaryStyles"
      @pointerenter="hoveredEl && showGlossary({ term: hoveredTerm, el: hoveredEl })"
      @pointerleave="hideGlossary"
    >
      <GlossaryCard :term="hoveredTerm" :can-exclude="canComment" @exclude="excludeHovered" />
    </div>

    <!-- Discussion popover: the open threads, or a composer for a new one -->
    <div
      v-if="popoverAt && (openThreads.length || composing)"
      :ref="setPopoverEl"
      data-kn-anno-ui
      class="z-30 w-[38rem] space-y-2 overflow-y-auto rounded-lg border bg-popover p-2 shadow-lg"
      :style="popoverStyles"
      @click.stop
      @mouseup.stop
      @keyup.stop
      @mousemove.stop
    >
      <div class="flex items-start gap-2">
        <p v-if="composing && pendingAnchor" class="min-w-0 flex-1 text-xs text-muted-foreground">
          <i18n-t keypath="review.newCommentOnQuote" tag="span" scope="global">
            <template #quote>
              <span class="italic">{{ pendingAnchor.quote.slice(0, 90) }}</span
              >{{ pendingAnchor.quote.length > 90 ? '…' : '' }}
            </template>
          </i18n-t>
        </p>
        <p v-else-if="composing" class="min-w-0 flex-1 text-xs text-muted-foreground">
          {{ t('review.newCommentOnPage') }}
        </p>
        <p v-else class="min-w-0 flex-1 text-xs text-muted-foreground">
          {{ t('count.threads', { n: openThreads.length }, openThreads.length) }}{{ ' ' }}{{ t('review.onThisPassage') }}
        </p>
        <button
          class="kn-hit shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
          :aria-label="t('common.close')"
          @click="closePopover"
        >
          <X class="size-3.5" />
        </button>
      </div>

      <CommentComposer
        v-if="composing"
        auto-expand
        offer-thread
        :placeholder="t('review.writeComment')"
        :submit-label="t('review.comment')"
        :busy="busy"
        :resolve-document-id="resolveDocumentId"
        @submit="submitNewThread"
      />
      <div v-else class="max-h-[26rem] space-y-2 overflow-y-auto">
        <ThreadCard
          v-for="thread in openThreads"
          :key="thread.threadId"
          :thread="thread"
          :readonly="!canComment"
          :busy="busy"
          :resolve-document-id="resolveDocumentId"
          :teach-kind="threadKind"
          :open-fix-chat="openFixChat"
          @reply="(b: string, p: string | null) => emit('reply', thread.threadId, b, p)"
          @resolve="(r: boolean) => emit('resolve', thread.threadId, r)"
          @edit="(c: string, b: string) => emit('edit', thread.threadId, c, b)"
          @delete="(c: string) => emit('delete', thread.threadId, c)"
        />
      </div>
    </div>
  </div>
</template>
