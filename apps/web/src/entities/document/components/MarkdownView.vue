<script setup lang="ts">
/**
 * Read-side renderer (docs/features/01). Parses with the *same* pipeline the
 * editor uses (lib/markdown/render), so a page cannot look one way when read
 * and another way when opened for editing.
 *
 * Everything the editor can produce renders here, and none of it needs a
 * component: panels, expands, layouts and status chips are pure CSS, <details>
 * is natively interactive, and the only JS upgrades are the three things that
 * genuinely cannot be static — mermaid, whiteboard scenes, and PDF frames.
 *
 * The server draws the body too when it has an inert document to sanitize in
 * (#1331, `inertDocument`): parsed and sanitized as below, decorated by the
 * host, with the DOM passes left for mount. The hydrating render draws the same
 * string, or Vue would clear the server's markup before the client's arrived.
 */
import { nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import DOMPurify from 'dompurify'
import { markdownToHtml, SANITIZE_CONFIG, slugifyHeading } from '@/core/markdown/render'
import { purifierFor, sanitizeUntrusted, sanitizeUntrustedSvg } from '@/shared/utils/untrusted-markdown'
import { hydration, inertDocument } from '@/shared/utils/hydration'
import { proxyImages } from '@/shared/utils/proxy-images'
import { parseScene, renderSceneToSvg } from '@/core/markdown/drawing'
import { KN, attachmentKind, carryDiagramLayout, embedItemsOf, escapeHtml } from '@/core/markdown/nodes'
import { embedTile } from '@/entities/document/model/embeds'
import { formatBytes } from '@/shared/utils/format'
import { mayContainPageRef } from '@/entities/document/model/page-refs'
import { usePageRefsStore } from '@/entities/document/model/page-refs.store'
import { parseAttachmentPath } from '@knowledge/contracts/publishing'
import { resolveAssetUrl } from '@/shared/api/api'
import { useTheme } from '@/shared/utils/theme'
import { mermaidConfig, mermaidSvg } from '@/shared/utils/mermaid'
import { plantumlProblem, plantumlSvg } from '@/shared/utils/plantuml'
import { createRevealTracker, wrapRuns } from '@/shared/utils/stream-reveal'
import { takeC4Blocks, type C4Block } from '../model/c4-blocks'
// Client-only (the hosts are found after mount), so a page with no C4 block never loads it.
import { LazyC4Diagram as C4Diagram } from './lazy'
import { DiagramLightbox, ImageLightbox, markDiagrams, markZoomable } from '@knowledge/ui/lightbox'

// Several roots (the body and the lightboxes), so a parent's class lands on the body by hand.
defineOptions({ inheritAttrs: false })

interface MarkdownHeading { id: string; text: string; level: number }

const props = withDefaults(
  defineProps<{
    markdown: string
    /**
     * The text is still arriving. Parsing stays live (that is the whole effect),
     * but the passes that only make sense on finished text are skipped: heading
     * ids would churn on every token, and rendering a mermaid block from a fence
     * that has not closed yet just flashes an error at the reader.
     */
    streaming?: boolean
    /**
     * A model wrote this (#1099): an assistant answer, an agent's reply, a
     * workflow draft. Nothing in it may load from another host by itself, so
     * an external image becomes a link and a diagram's stylesheet loses its
     * remote url()s (shared/utils/untrusted-markdown).
     */
    untrusted?: boolean
    /**
     * Marks the host puts on the markup (citation chips): applied to the first,
     * server-drawn body, which no `rendered` reaches until mount. Hosts run it
     * from `rendered` too.
     */
    decorate?: (root: HTMLElement) => void
  }>(),
  { streaming: false, untrusted: false },
)
const emit = defineEmits<{
  headings: [MarkdownHeading[]]
  /** The host element, after every pass has run — where decorations attach. */
  rendered: [root: HTMLElement]
}>()

const pageRefsStore = usePageRefsStore()
const { t } = useI18n()

const host = ref<HTMLElement | null>(null)
const html = ref(firstHtml())
const theme = useTheme()

/**
 * Page references by title need the roster, and the roster costs a request —
 * so it is fetched only for text that actually contains a candidate. Most of
 * what this component renders is a comment or a chat reply with none, and those
 * must not each pull the workspace's page list.
 */
async function pageRefResolver(markdown: string) {
  if (!mayContainPageRef(markdown)) return undefined
  await pageRefsStore.ensureLoaded()
  return pageRefsStore.resolve
}

/**
 * What the reader has already seen of a streaming reply, so each render can
 * mark only the characters that are new (lib/stream-reveal). Reset when a
 * stream ends: a finished reply renders plain, and the next one starts over.
 */
const reveal = createRevealTracker()

/** C4 models (#1244): their hosts in the rendered markup, each with a C4Diagram teleported in. */
const c4 = shallowRef<C4Block[]>([])

/** Parsed, stripped and its images pointed home (attachments, the image proxy), worked on in `doc`. */
function cleanHtml(raw: string, doc?: Document): string {
  // Before it reaches the DOM: an image starts loading the moment it is inserted.
  const clean = props.untrusted ? sanitizeUntrusted(raw, doc) : purifierFor(doc).sanitize(raw, { ...SANITIZE_CONFIG })
  return proxyImages(clean, doc)
}

/**
 * The body for the server render and the hydrating one (#1331), else ''. No
 * page-title references: their roster is a request, so they resolve on mount.
 */
function firstHtml(): string {
  if (!(import.meta.env.SSR || hydration.active) || props.streaming) return ''
  const doc = inertDocument()
  if (!doc) return ''
  const out = cleanHtml(markdownToHtml(props.markdown ?? ''), doc)
  if (!props.decorate) return out
  const box = doc.createElement('div')
  box.innerHTML = out
  props.decorate(box)
  return box.innerHTML
}

async function render() {
  const markdown = props.markdown ?? ''
  const resolvePage = await pageRefResolver(markdown)
  if (markdown !== (props.markdown ?? '')) return
  const raw = markdownToHtml(markdown, { resolvePage })
  // Unmounted in the same patch that replaces the markup holding their hosts.
  c4.value = []
  html.value = cleanHtml(raw)
  await nextTick()
  if (props.streaming) {
    const root = host.value
    if (root) {
      wrapRuns(root, reveal.advance(root.textContent?.length ?? 0))
      // Decorations that make sense on unfinished text (citation markers,
      // docs/features/38) hang off this; the heavy passes above still wait.
      emit('rendered', root)
      // Follow the last nested block, including loose list items and table
      // cells. A caret on the outer list would create another line.
      root.querySelector('.kn-stream-tail')?.classList.remove('kn-stream-tail')
      let tail = root.lastElementChild
      while (tail?.matches('ul, ol, blockquote, table, thead, tbody, tr, pre') ||
        tail?.lastElementChild?.matches('p, ul, ol, blockquote, pre')) {
        tail = tail.lastElementChild
      }
      // A fenced block includes a final newline even mid-token.
      if (tail?.matches('pre > code') && tail.lastChild instanceof Text) {
        tail.lastChild.data = tail.lastChild.data.replace(/\n$/, '')
      }
      tail?.classList.add('kn-stream-tail')
    }
    return
  }
  reveal.reset()
  const headings = collectHeadings()
  wrapTables()
  resolveAssets()
  renderDrawings()
  renderFiles()
  renderEmbeds()
  renderToc(headings)
  if (host.value) c4.value = takeC4Blocks(host.value)
  await renderMermaid()
  await renderPlantuml()
  if (!host.value) return
  // Last, once every diagram is drawn: DiagramLightbox reads the marks as "done".
  markDiagrams(host.value, t)
  emit('rendered', host.value)
}

function collectHeadings(): MarkdownHeading[] {
  const root = host.value
  if (!root) return []
  const headings: MarkdownHeading[] = []
  const seen = new Map<string, number>()
  for (const el of root.querySelectorAll<HTMLElement>('h1, h2, h3')) {
    const text = el.textContent ?? ''
    let id = slugifyHeading(text) || 'section'
    const count = seen.get(id) ?? 0
    seen.set(id, count + 1)
    if (count > 0) id = `${id}-${count}`
    el.id = id
    headings.push({ id, text, level: Number(el.tagName[1]) })
  }
  emit('headings', headings)
  return headings
}

/**
 * A wide table has to scroll inside its own box, but the box cannot be the
 * table: `display:block` on a table makes it shrink to its content instead of
 * filling the column. Tiptap wraps tables for the same reason; this is the
 * read view's equivalent.
 *
 * Both that box and a code block scroll sideways, and a box that scrolls must
 * be reachable without a pointer: the arrow keys only move what has focus.
 */
function wrapTables() {
  const root = host.value
  if (!root) return
  for (const table of root.querySelectorAll('table')) {
    if (table.parentElement?.classList.contains('kn-table-scroll')) continue
    const wrap = document.createElement('div')
    wrap.className = 'kn-table-scroll'
    wrap.tabIndex = 0
    table.replaceWith(wrap)
    wrap.append(table)
  }
  for (const pre of root.querySelectorAll('pre:not([tabindex])')) pre.setAttribute('tabindex', '0')
}

/** Image sources are already resolved (proxyImages, in render); this makes them lazy and zoomable. */
function resolveAssets() {
  const root = host.value
  if (!root) return
  // Every image, not only attachments: an external one below the fold is no
  // more urgent than ours.
  for (const img of root.querySelectorAll<HTMLImageElement>('img')) {
    img.loading = 'lazy'
    img.decoding = 'async'
  }
  // Only finished text gets here, so a reply still streaming has nothing to open.
  markZoomable(root, t)
}

function renderDrawings() {
  const root = host.value
  if (!root) return
  for (const node of root.querySelectorAll<HTMLElement>(`[${KN.drawing}]`)) {
    const scene = parseScene(node.textContent ?? '')
    const wrap = document.createElement('div')
    wrap.className = 'kn-drawing-canvas'
    // Built from our own scene model, not from page content, so this is not
    // an injection surface — but it is sanitized anyway, as SVG.
    wrap.innerHTML = DOMPurify.sanitize(renderSceneToSvg(scene), {
      USE_PROFILES: { svg: true, svgFilters: true },
    })
    carryDiagramLayout(node, wrap)
    node.replaceWith(wrap)
  }
}

function renderFiles() {
  const root = host.value
  if (!root) return
  for (const node of root.querySelectorAll<HTMLElement>(`[${KN.file}]`)) {
    const name = node.getAttribute('data-kn-name') ?? 'attachment'
    const mime = node.getAttribute('data-kn-mime') ?? ''
    const size = Number(node.getAttribute('data-kn-size')) || 0
    const rawHref = (node.querySelector('a')?.getAttribute('href') ?? '').trim()
    // An attachment route or no card, as the public renderer does (GHSA-gvrv-7g78-f9p6).
    if (!parseAttachmentPath(rawHref)) {
      node.remove()
      continue
    }
    const href = resolveAssetUrl(rawHref)
    const download = `${href}${href.includes('?') ? '&' : '?'}download=1`
    const kind = attachmentKind(mime)

    const card = document.createElement('div')
    card.className = 'kn-block kn-file'
    card.dataset.kind = kind
    card.innerHTML = `
      <div class="kn-file-head">
        <span class="kn-file-glyph" aria-hidden="true">${kind === 'pdf' ? 'PDF' : 'FILE'}</span>
        <span class="kn-file-name">${escapeHtml(name)}</span>
        ${size ? `<span class="kn-file-size">${formatBytes(size)}</span>` : ''}
        <span class="kn-file-links">
          <a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">Open</a>
          <a href="${escapeHtml(download)}" download="${escapeHtml(name)}">Download</a>
        </span>
      </div>
      ${
        kind === 'pdf'
          ? `<object class="kn-file-pdf" data="${escapeHtml(href)}" type="application/pdf" aria-label="Preview of ${escapeHtml(name)}"><div class="kn-file-fallback">This browser cannot display PDFs inline. <a href="${escapeHtml(download)}" download="${escapeHtml(name)}">Download ${escapeHtml(name)}</a></div></object>`
          : ''
      }`
    node.replaceWith(card)
  }
}

/** Embed groups (#470) as the editor draws them: captioned link tiles, built from the items, never the raw markup. */
function renderEmbeds() {
  const root = host.value
  if (!root) return
  for (const figure of root.querySelectorAll<HTMLElement>(`figure[${KN.embed}]`)) {
    const list = document.createElement('div')
    list.className = 'kn-embed-items'
    for (const item of embedItemsOf(figure)) {
      const tile = embedTile(item, t('editor.embed.wholeFile'))
      const el = document.createElement(tile.href ? 'a' : 'span')
      el.className = 'kn-embed-item'
      if (tile.href) {
        el.setAttribute('href', tile.href)
        el.setAttribute('target', '_blank')
        el.setAttribute('rel', 'noopener noreferrer nofollow')
      }
      el.innerHTML = `<span class="kn-embed-caption">${escapeHtml(tile.caption || t('editor.embed.untitled'))}</span><span class="kn-embed-meta">${escapeHtml(tile.meta)}</span>`
      list.append(el)
    }
    figure.classList.add('kn-embed')
    figure.querySelectorAll(':scope > :not(figcaption)').forEach((el) => el.remove())
    figure.querySelector('figcaption')?.classList.add('kn-embed-figcaption')
    figure.prepend(list)
  }
}

function renderToc(headings: MarkdownHeading[]) {
  const root = host.value
  if (!root) return
  for (const node of root.querySelectorAll<HTMLElement>(`[${KN.toc}]`)) {
    const list = document.createElement('nav')
    list.className = 'kn-block kn-toc'
    list.setAttribute('aria-label', 'On this page')
    list.innerHTML = `<div class="kn-toc-head">On this page</div>${
      headings.length
        ? `<ol class="kn-toc-list">${headings
            .map((h) => `<li data-level="${h.level}"><a href="#${h.id}">${escapeHtml(h.text)}</a></li>`)
            .join('')}</ol>`
        : '<p class="kn-toc-empty">This page has no headings yet.</p>'
    }`
    node.replaceWith(list)
  }
}

async function renderMermaid() {
  const root = host.value
  if (!root) return
  const blocks = [...root.querySelectorAll<HTMLElement>(`[${KN.mermaid}]`)]
  if (blocks.length === 0) return
  const { default: mermaid } = await import('mermaid')
  mermaid.initialize(mermaidConfig(theme.isDark.value))
  for (const block of blocks) {
    const source = block.textContent ?? ''
    try {
      const { svg } = await mermaidSvg(mermaid, source)
      const wrap = document.createElement('div')
      wrap.className = 'kn-mermaid-figure'
      wrap.innerHTML = props.untrusted
        ? sanitizeUntrustedSvg(svg)
        : DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } })
      carryDiagramLayout(block, wrap)
      block.replaceWith(wrap)
    } catch {
      // Leave the source visible and flagged rather than swallowing the block:
      // a diagram that fails to parse is still content the author wrote.
      block.classList.add('kn-mermaid-broken')
      // The sanitizer strips inline style (#1098); its width comes back from data-kn-width.
      carryDiagramLayout(block, block)
    }
  }
}

/**
 * PlantUML (docs/features/87): the same upgrade as mermaid, drawn by the
 * vendored engine, which is fetched only now — a page without a `plantuml`
 * fence never loads it. PlantUML reports a syntax error inside an SVG it still
 * returns; `plantumlSvg` throws for that, so the failure path here is the same
 * as mermaid's: source visible, block flagged.
 */
async function renderPlantuml() {
  const root = host.value
  if (!root) return
  const blocks = [...root.querySelectorAll<HTMLElement>(`[${KN.plantuml}]`)]
  if (blocks.length === 0) return
  for (const block of blocks) {
    try {
      const svg = await plantumlSvg(block.textContent ?? '', theme.isDark.value)
      const wrap = document.createElement('div')
      wrap.className = 'kn-plantuml-figure'
      wrap.innerHTML = props.untrusted
        ? sanitizeUntrustedSvg(svg)
        : DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } })
      carryDiagramLayout(block, wrap)
      block.replaceWith(wrap)
    } catch (error) {
      block.classList.add('kn-plantuml-broken')
      const message = plantumlProblem(error).message
      if (message) block.title = message
      carryDiagramLayout(block, block)
    }
  }
}

onMounted(render)
// `streaming` is watched too: when a turn finishes the same text needs one
// more pass to pick up headings and diagrams that were deferred. Theme is
// watched because mermaid and PlantUML bake their colors into the SVG they emit.
watch([() => props.markdown, () => props.streaming, theme.isDark], () => void render())
</script>

<template>
  <div
    ref="host"
    v-bind="$attrs"
    class="markdown-body max-w-none"
    :class="streaming ? 'is-streaming' : ''"
    v-html="html"
  />
  <ImageLightbox :root="host" />
  <DiagramLightbox :root="host" />
  <Teleport v-for="(block, i) in c4" :key="i" :to="block.el">
    <C4Diagram :source="block.source" :untrusted="untrusted" />
  </Teleport>
</template>
