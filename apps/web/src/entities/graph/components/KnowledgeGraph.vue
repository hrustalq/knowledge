<script setup lang="ts">
/**
 * Relation graph host. Geometry, physics, painting and hit testing live in
 * GraphRenderer, shared unchanged by the main thread and one dedicated worker.
 * Vue owns DOM events, accessibility, navigation, sheets, theme and measurement.
 */
import { useRouteScope } from '@/shared/route-scope'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useEventListener, useResizeObserver } from '@vueuse/core'
import { Crosshair, X } from 'lucide-vue-next'
import { labelFor } from '@/shared/i18n/labels'
import { Button } from '@knowledge/ui/button'
import { DocumentPreviewSheet } from '@/entities/document'
import {
  GraphRenderer,
  type GraphAction,
  type GraphBuildState,
  type GraphFocus,
  type GraphVisualState,
} from '../model/graph-renderer'
import { DEFAULT_OPTIONS, project, type GraphEdgeInput, type GraphNodeInput, type GraphOptions, type PageLinks } from '../model/graph-model'
import { isOperationType, readPalette, type GraphPalette } from '../model/graph-theme'

const props = withDefaults(
  defineProps<{
    nodes: GraphNodeInput[]
    edges: GraphEdgeInput[]
    pageLinks?: PageLinks
    partial?: boolean
    rootId?: string | null
    options?: GraphOptions
    query?: string
    density?: 'compact' | 'roomy'
    insetLeft?: number
  }>(),
  { rootId: null, query: '', density: 'roomy', insetLeft: 0, options: () => DEFAULT_OPTIONS },
)

const emit = defineEmits<{
  'open-operation': [key: string]
  select: [node: GraphNodeInput | null]
  stats: [value: { truncated: boolean; nodes: number; edges: number; orphans: number; counts: Record<string, number> }]
}>()

const { t } = useI18n()
const uid = `kn-graph-${Math.random().toString(36).slice(2, 8)}`
const hostEl = ref<HTMLElement | null>(null)
const canvasEl = ref<HTMLCanvasElement | null>(null)
const palette = shallowRef<GraphPalette | null>(null)
const projection = computed(() => project(props.nodes, props.edges, props.options, props.pageLinks))
const isEmpty = computed(() => projection.value.nodes.length === 0)
const reduced = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

/**
 * Integrated measurements, not worker enthusiasm, set this floor. At 300 nodes
 * transfer and messaging cost their hover win back; at 1,000 they keep opening
 * and settling input off the UI thread. Small graphs retain the lower-latency path.
 */
const WORKER_NODE_THRESHOLD = 500

const backend = ref<'main' | 'worker'>('main')
const canvasVersion = ref(0)
let renderer: GraphRenderer | null = null
let worker: Worker | null = null
let generation = 0
let revision = 0
let interaction = 0
let pendingPopup: Window | null = null
let mounted = false
let width = 0
let height = 0
let themeObserver: MutationObserver | null = null
let dprMedia: MediaQueryList | null = null

function onDprChange() {
  resize()
  observeDpr()
}

function observeDpr() {
  dprMedia?.removeEventListener('change', onDprChange)
  dprMedia = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
  dprMedia.addEventListener('change', onDprChange, { once: true })
}

const focus = shallowRef<GraphFocus>({ hovered: null, pinned: null, point: null })
const hoverPoint = computed(() => focus.value.point)
const cardNode = computed(() => focus.value.hovered ?? focus.value.pinned)
const preview = shallowRef<{ id: string; title: string } | null>(null)
const routeScope = useRouteScope()
const pageHref = (id: string) => routeScope.href(`/documents/${id}`)

function mark(name: string) {
  performance.clearMarks(name)
  performance.mark(name, { detail: { renderer: backend.value, nodes: projection.value.nodes.length, edges: projection.value.edges.length } })
}

function onAction(action: GraphAction) {
  const popup = pendingPopup
  pendingPopup = null
  if (action.type === 'new-tab') {
    if (popup && !popup.closed) {
      popup.opener = null
      popup.location.href = pageHref(action.node.id)
    } else window.open(pageHref(action.node.id), '_blank', 'noopener')
    return
  }
  popup?.close()
  switch (action.type) {
    case 'connection':
      selection.value = action.index
      break
    case 'preview':
      preview.value = { id: action.node.id, title: action.node.label }
      emit('select', action.node)
      break
    case 'select': emit('select', action.node); break
    case 'operation': emit('open-operation', action.node.id); break
    case 'clear':
      preview.value = null
      emit('select', null)
      break
    case 'cancel-navigation': break
  }
}

function closePendingPopup() {
  pendingPopup?.close()
  pendingPopup = null
}

function invalidateInteraction() {
  interaction++
  closePendingPopup()
  if (worker) command({ type: 'invalidate', interaction })
}

function hooks(): ConstructorParameters<typeof GraphRenderer>[0]['hooks'] {
  return {
    focus: (value) => { focus.value = value },
    action: onAction,
    cursor: (value) => { if (canvasEl.value) canvasEl.value.style.cursor = value },
    ready: () => mark('knowledge:graph-ready'),
    settled: () => mark('knowledge:graph-settled'),
  }
}

function buildState(): GraphBuildState {
  // Proxies cannot cross postMessage. Cloning here is graph-change frequency,
  // not frame frequency, and gives both engines precisely the same input.
  return {
    nodes: projection.value.nodes.map((n) => ({ ...n })),
    // Keep the full set of reasons here. Hit testing returns the line index.
    edges: projection.value.edges.map(({ from, to, extractor, change, connection }) => ({
      from, to, extractor, change, forward: connection?.forward, reverse: connection?.reverse,
    })),
    rootId: props.rootId,
    options: { ...props.options, hidden: [...props.options.hidden] },
    query: props.query,
    compact: props.density === 'compact',
    insetLeft: props.insetLeft,
  }
}

function visualState(): GraphVisualState {
  return { options: { ...props.options, hidden: [...props.options.hidden] }, query: props.query, insetLeft: props.insetLeft }
}

function build() {
  closePendingPopup()
  const { nodes, edges, counts, orphanCount } = projection.value
  selection.value = null
  focus.value = { hovered: null, pinned: null, point: null }
  emit('stats', { truncated: projection.value.truncated, nodes: nodes.length, edges: edges.length, orphans: orphanCount, counts })
  revision++
  if (renderer) renderer.build(buildState())
  else if (worker) worker.postMessage({ type: 'build', generation, revision, state: buildState() })
}

function updateVisuals() {
  if (renderer) renderer.updateVisuals(visualState())
  else if (worker) worker.postMessage({ type: 'visual', generation, state: visualState() })
}

function resize() {
  const canvas = canvasEl.value
  const host = hostEl.value
  if (!canvas || !host) return
  const rect = host.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  width = rect.width
  height = rect.height
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  canvas.style.width = `${width}px`
  canvas.style.height = `${height}px`
  if (renderer) renderer.resize(width, height, dpr)
  else if (worker) worker.postMessage({ type: 'resize', generation, width, height, dpr })
}

function setupMain() {
  const canvas = canvasEl.value
  if (!canvas || !palette.value) return
  backend.value = 'main'
  generation++
  renderer = new GraphRenderer({
    canvas,
    palette: palette.value,
    reduced,
    hooks: hooks(),
    schedule: (callback) => requestAnimationFrame(callback),
    cancel: (handle) => cancelAnimationFrame(handle),
  })
  resize()
  build()
}

type WorkerReply = { generation: number; revision: number; interaction: number } & (
  | { type: 'focus'; value: GraphFocus }
  | { type: 'action'; value: GraphAction }
  | { type: 'cursor'; value: 'grab' | 'grabbing' | 'pointer' }
  | { type: 'ready' | 'settled'; value: null }
)

function disposeBackend() {
  generation++
  closePendingPopup()
  renderer?.dispose()
  renderer = null
  if (worker) {
    worker.onmessage = null
    worker.onerror = null
    worker.onmessageerror = null
    worker.terminate()
    worker = null
  }
  cancelPointerFrame()
}

function recoverFromWorker(failedGeneration: number) {
  if (!mounted || backend.value !== 'worker' || failedGeneration !== generation) return
  disposeBackend()
  backend.value = 'main'
  // A transferred canvas cannot return to Canvas2D. Never try: replace it.
  canvasVersion.value++
  void nextTick(() => { if (mounted) setupMain() })
}

function setupWorker() {
  const canvas = canvasEl.value
  if (!canvas || !palette.value) return
  backend.value = 'worker'
  const ownGeneration = ++generation
  try {
    const offscreen = canvas.transferControlToOffscreen()
    const instance = new Worker(new URL('../model/graph.worker.ts', import.meta.url), { type: 'module' })
    worker = instance
    instance.onmessage = ({ data: message }: MessageEvent<WorkerReply>) => {
      if (
        message.generation !== ownGeneration ||
        ownGeneration !== generation ||
        message.revision !== revision ||
        message.interaction !== interaction
      ) return
      switch (message.type) {
        case 'focus': focus.value = message.value; break
        case 'action': onAction(message.value); break
        case 'cursor': if (canvasEl.value) canvasEl.value.style.cursor = message.value; break
        case 'ready': mark('knowledge:graph-ready'); break
        case 'settled': mark('knowledge:graph-settled'); break
      }
    }
    instance.onerror = (event) => { event.preventDefault(); recoverFromWorker(ownGeneration) }
    instance.onmessageerror = () => recoverFromWorker(ownGeneration)
    instance.postMessage(
      { type: 'init', generation: ownGeneration, canvas: offscreen, palette: palette.value, reduced },
      [offscreen],
    )
    resize()
    build()
  } catch {
    recoverFromWorker(ownGeneration)
  }
}

function command(message: Record<string, unknown>) {
  if (worker) worker.postMessage({ ...message, generation })
}

function fit() {
  if (renderer) renderer.fit()
  else command({ type: 'fit' })
}

function zoomBy(factor: number, cx?: number, cy?: number) {
  if (renderer) renderer.zoomBy(factor, cx, cy)
  else command({ type: 'zoom', factor, cx, cy })
}

function clearFocus() {
  if (inspector.value?.contains(document.activeElement)) inspector.value.querySelector('select')?.focus()
  selection.value = null
  cancelPointerFrame()
  interaction++
  closePendingPopup()
  if (renderer) renderer.clearFocus()
  else command({ type: 'clear-focus', interaction })
}

defineExpose({ fit, zoomBy, clearFocus })

/* --------------------------------------------------------------- preview */

function openPreview(node: { id: string; label: string }) {
  invalidateInteraction()
  preview.value = { id: node.id, title: node.label }
}

function closePreview() {
  invalidateInteraction()
  preview.value = null
}

function onCenter(e: MouseEvent) {
  const id = preview.value?.id
  const host = hostEl.value?.getBoundingClientRect()
  if (!id || !host) return
  const cover = (e.currentTarget as Element).closest('[data-slot="sheet-content"]')?.getBoundingClientRect()
  let right = width
  let bottom = height
  if (cover && cover.left > host.left + width / 2) right = Math.max(cover.left - host.left, 80)
  else if (cover && cover.top > host.top + height / 3) bottom = Math.max(cover.top - host.top, 80)
  if (renderer) renderer.centerNode(id, { right, bottom })
  else command({ type: 'center', id, right, bottom })
}

function onLinkClick(e: MouseEvent, node: { id: string; label: string }) {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  e.preventDefault()
  openPreview(node)
}

/* ------------------------------------------------------------- DOM input */

let pointerFrame = 0
let pendingPointer: { x: number; y: number } | null = null
let pointerStart: { x: number; y: number } | null = null
let pointerMoved = false

function local(e: MouseEvent | PointerEvent | WheelEvent) {
  const rect = canvasEl.value!.getBoundingClientRect()
  return { x: e.clientX - rect.left, y: e.clientY - rect.top }
}

function cancelPointerFrame() {
  if (pointerFrame) cancelAnimationFrame(pointerFrame)
  pointerFrame = 0
  pendingPointer = null
}

function flushPointer() {
  if (!pendingPointer || !worker) return
  const point = pendingPointer
  cancelPointerFrame()
  worker.postMessage({ type: 'move', generation, ...point })
}

function onPointerDown(e: PointerEvent) {
  if (e.button !== 0) return
  flushPointer()
  canvasEl.value?.setPointerCapture(e.pointerId)
  const point = local(e)
  pointerStart = point
  pointerMoved = false
  if (renderer) renderer.pointerDown(point.x, point.y)
  else command({ type: 'down', ...point })
}

function onPointerMove(e: PointerEvent) {
  const point = local(e)
  if (pointerStart && Math.abs(point.x - pointerStart.x) + Math.abs(point.y - pointerStart.y) > 3) pointerMoved = true
  if (renderer) {
    renderer.pointerMove(point.x, point.y)
    return
  }
  // One move per animation frame: a 120 Hz mouse must not turn into a 120 Hz
  // hit-test queue while physics is settling in the worker.
  pendingPointer = point
  if (!pointerFrame) pointerFrame = requestAnimationFrame(flushPointer)
}

function prepareWorkerPopup() {
  if (!worker) return
  closePendingPopup()
  pendingPopup = window.open('about:blank', '_blank')
  if (pendingPopup) pendingPopup.opener = null
}

function finishPointer(e: PointerEvent, cancelled: boolean) {
  if (!cancelled && !pointerMoved && (e.metaKey || e.ctrlKey)) prepareWorkerPopup()
  pointerStart = null
  pointerMoved = false
  flushPointer()
  canvasEl.value?.releasePointerCapture?.(e.pointerId)
  const modifiers = { metaKey: e.metaKey, ctrlKey: e.ctrlKey }
  if (renderer) renderer.pointerUp(modifiers, cancelled)
  else command({ type: 'up', ...modifiers, cancelled })
}

function onPointerUp(e: PointerEvent) { finishPointer(e, false) }
function onPointerCancel(e: PointerEvent) { finishPointer(e, true) }

function onAuxClick(e: MouseEvent) {
  if (e.button !== 1) return
  prepareWorkerPopup()
  const point = local(e)
  if (renderer) renderer.auxClick(point.x, point.y)
  else command({ type: 'aux', ...point })
}

function onWheel(e: WheelEvent) {
  e.preventDefault()
  const point = local(e)
  zoomBy(Math.exp(-e.deltaY * 0.0016), point.x, point.y)
}

function onLeave() {
  cancelPointerFrame()
  if (renderer) renderer.leave()
  else command({ type: 'leave' })
}

function onKeydown(e: KeyboardEvent) {
  const step = 60
  const pan = (x: number, y: number) => renderer ? renderer.panBy(x, y) : command({ type: 'pan', x, y })
  const map: Record<string, () => void> = {
    ArrowLeft: () => pan(step, 0),
    ArrowRight: () => pan(-step, 0),
    ArrowUp: () => pan(0, step),
    ArrowDown: () => pan(0, -step),
    '+': () => zoomBy(1.25),
    '=': () => zoomBy(1.25),
    '-': () => zoomBy(0.8),
    '0': () => fit(),
    Escape: () => { clearFocus(); preview.value = null; emit('select', null) },
  }
  const fn = map[e.key]
  if (!fn) return
  e.preventDefault()
  fn()
}

/* -------------------------------------------------------------- lifecycle */

onMounted(() => {
  mounted = true
  if (hostEl.value) palette.value = readPalette(hostEl.value)
  const workerAvailable =
    typeof Worker !== 'undefined' &&
    typeof HTMLCanvasElement !== 'undefined' &&
    typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function'
  // Chosen once, before the visible canvas's first getContext(). Filtering and
  // replacement keep that backend; a newly mounted graph chooses afresh.
  if (projection.value.nodes.length >= WORKER_NODE_THRESHOLD && workerAvailable) setupWorker()
  else setupMain()

  themeObserver = new MutationObserver(() => {
    if (hostEl.value) palette.value = readPalette(hostEl.value)
    if (palette.value) {
      if (renderer) renderer.updatePalette(palette.value)
      else command({ type: 'palette', palette: palette.value })
    }
  })
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  observeDpr()
})

useResizeObserver(hostEl, () => resize())
watch([() => props.nodes, () => props.edges, () => props.pageLinks, () => props.rootId], () => build())
watch(
  () => [
    props.options.showEntities,
    props.options.showShared,
    props.options.showLinks,
    props.options.showOrphans,
    props.options.showInferred,
    props.options.hidden.join(','),
    props.options.repel,
    props.options.linkDistance,
  ].join('|'),
  () => build(),
)
watch([() => props.insetLeft, () => props.options.labelZoom, () => props.options.colorByCommunity, () => props.query], () => updateVisuals())

onBeforeUnmount(() => {
  mounted = false
  disposeBackend()
  themeObserver?.disconnect()
  dprMedia?.removeEventListener('change', onDprChange)
})

/* ------------------------------------------------------------- node card */

const cardStyle = computed(() => {
  const pt = hoverPoint.value
  if (!pt) return undefined
  const flip = pt.x > width - 200
  return {
    left: `${Math.round(flip ? pt.x - 12 : pt.x + 12)}px`,
    top: `${Math.round(Math.min(Math.max(pt.y, 8), Math.max(height - 84, 8)))}px`,
    transform: flip ? 'translateX(-100%)' : undefined,
  }
})

const cardRelations = computed(() => {
  const id = cardNode.value?.id
  if (!id) return []
  const seen = new Map<string, number>()
  for (const e of projection.value.edges) {
    if (e.from !== id && e.to !== id) continue
    seen.set(e.type, (seen.get(e.type) ?? 0) + 1)
  }
  return [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
})

const documentNodes = computed(() => projection.value.nodes.filter((n) => n.kind === 'document'))
const operationNodes = computed(() => projection.value.nodes.filter((n) => n.kind === 'entity' && isOperationType(n.entityType)))
const documents = computed(() => props.pageLinks && !props.options.showEntities)
const labels = computed(() => new Map(props.nodes.map((n) => [n.id, n.label])))
const inspector = ref<HTMLElement | null>(null)
const selection = ref<string | number | null>(null)
const inspecting = computed(() => selection.value ?? focus.value.edge ?? -1)
const connections = computed(() => {
  const target = inspecting.value
  const edges = projection.value.edges
  if (typeof target === 'string') return edges.filter((e) => e.from === target || e.to === target)
  return edges[target] ? [edges[target]] : []
})
useEventListener('pointerdown', (event) => {
  if (selection.value !== null && !inspector.value?.contains(event.target as Node)) clearFocus()
})
useEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.defaultPrevented && inspecting.value !== -1) clearFocus()
})

const FOCUS_REVEAL =
  'sr-only focus:not-sr-only focus:block focus:max-w-72 focus:truncate focus:rounded-md focus:border focus:bg-card focus:px-2.5 focus:py-1.5 focus:text-sm focus:shadow-md focus:outline-none focus:ring-2 focus:ring-ring'
</script>

<template>
  <div ref="hostEl" class="relative size-full overflow-hidden">
    <canvas
      :key="canvasVersion"
      ref="canvasEl"
      tabindex="0"
      role="application"
      class="size-full cursor-grab touch-none outline-none focus-visible:ring-3 focus-visible:ring-ring"
      :data-renderer="backend"
      :aria-label="t('graph.canvasLabel', { nodes: projection.nodes.length, edges: projection.edges.length })"
      :aria-describedby="`${uid}-help`"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @pointerleave="onLeave"
      @wheel="onWheel"
      @auxclick="onAuxClick"
      @mousedown.middle.prevent
      @keydown="onKeydown"
    />

    <p :id="`${uid}-help`" class="sr-only">{{ t('graph.keyboardHelp') }}</p>

    <div v-if="documents" ref="inspector" class="pointer-events-none absolute inset-x-3 top-3 flex max-h-[calc(100%-8rem)] flex-col items-end gap-2">
      <select
        class="pointer-events-auto h-11 sm:h-9 w-48 max-w-[48%] shrink-0 rounded-lg border bg-card px-2 text-sm focus-visible:ring-2 focus-visible:ring-ring"
        :aria-label="t('graph.connections')"
        :value="typeof selection === 'string' ? selection : ''"
        @change="selection = ($event.target as HTMLSelectElement).value || null"
      >
        <option value="">{{ t('graph.connections') }}</option>
        <option v-for="n in documentNodes" :key="n.id" :value="n.id">{{ n.label }}</option>
      </select>
      <section
        v-if="inspecting !== -1"
        class="z-20 w-96 max-w-full overflow-y-auto overscroll-contain rounded-lg border bg-card text-sm wrap-anywhere shadow-md focus-visible:ring-2 focus-visible:ring-ring sm:max-w-[calc(100%-16rem)]"
        :class="selection !== null ? 'pointer-events-auto' : ''"
        :aria-label="t('graph.connections')"
        :tabindex="selection !== null ? 0 : undefined"
      >
        <div class="flex items-center justify-between gap-2 border-b px-3 py-1.5">
          <h3 class="font-semibold">{{ typeof selection === 'string' ? labels.get(selection) : t('graph.connections') }}</h3>
          <Button v-if="selection !== null" variant="ghost" size="icon-sm" :aria-label="t('common.close')" @click="clearFocus">
            <X class="size-4" />
          </Button>
        </div>
        <p v-if="partial" class="px-3 py-2 text-xs text-panel-warning-ink">{{ t('graph.truncated') }}</p>
        <p v-else-if="!connections.length" class="px-3 py-2 text-muted-foreground">{{ t('graph.noneShown') }}</p>
        <ul class="divide-y">
          <li v-for="e in connections" :key="e.from + e.to" class="space-y-1 px-3 py-2">
            <p v-if="e.connection?.forward">{{ labels.get(e.from) }} <span class="font-medium text-primary">{{ t('graph.linksTo') }}</span> {{ labels.get(e.to) }}</p>
            <p v-if="e.connection?.reverse">{{ labels.get(e.to) }} <span class="font-medium text-primary">{{ t('graph.linksTo') }}</span> {{ labels.get(e.from) }}</p>
            <div v-for="reason in e.connection?.shared" :key="reason.entity">
              <p v-for="tag in reason.fromTags" :key="e.from + tag">{{ labels.get(e.from) }} <span class="text-muted-foreground">{{ labelFor(t, 'graph.relations', tag) }}</span> <strong class="font-medium">{{ labels.get(reason.entity) }}</strong></p>
              <p v-for="tag in reason.toTags" :key="e.to + tag">{{ labels.get(e.to) }} <span class="text-muted-foreground">{{ labelFor(t, 'graph.relations', tag) }}</span> <strong class="font-medium">{{ labels.get(reason.entity) }}</strong></p>
            </div>
          </li>
        </ul>
      </section>
    </div>

    <ul class="absolute top-2 left-2 z-20">
      <li v-for="n in documentNodes" :key="n.id">
        <a :href="pageHref(n.id)" :class="FOCUS_REVEAL" @click="onLinkClick($event, n)">{{ n.label }}</a>
      </li>
      <li v-for="n in operationNodes" :key="n.id">
        <button type="button" :class="FOCUS_REVEAL" @click="emit('open-operation', n.id)">{{ n.label }}</button>
      </li>
    </ul>

    <div v-if="isEmpty" class="pointer-events-none absolute inset-0 grid place-items-center px-6 text-center text-sm text-muted-foreground">
      {{ t('graph.nothingToShow') }}
    </div>

    <Transition name="kn-fade">
      <div
        v-if="cardNode && hoverPoint && inspecting === -1"
        data-graph-card
        class="pointer-events-none absolute z-10 max-w-60 rounded-lg border bg-card/95 px-2.5 py-2 shadow-[0_16px_48px_-12px] shadow-foreground/20 backdrop-blur-sm dark:shadow-black/60"
        :style="cardStyle"
      >
        <p class="truncate text-ui font-semibold leading-tight">{{ cardNode.label }}</p>
        <p class="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-caption text-muted-foreground">
          <span class="rounded-full border px-1.5 py-px">
            {{ cardNode.kind === 'document' ? t('graph.kindPage') : (cardNode.entityType ?? t('graph.kindEntity')) }}
          </span>
          <span v-if="!partial || cardNode.degree">{{ t('graph.linkCount', { n: cardNode.degree ?? 0 }, cardNode.degree ?? 0) }}</span>
        </p>
        <p v-if="!documents && cardRelations.length" class="mt-1 truncate font-mono text-micro text-muted-foreground">
          {{ cardRelations.map(([type, n]) => (n > 1 ? `${type} ×${n}` : type)).join(' · ') }}
        </p>
      </div>
    </Transition>

    <DocumentPreviewSheet :document-id="preview?.id ?? null" :title="preview?.title" :modal="false" @close="closePreview">
      <template #actions>
        <Button variant="outline" size="xs" @click="onCenter">
          <Crosshair class="size-3" />
          {{ t('graph.centerHere') }}
        </Button>
      </template>
    </DocumentPreviewSheet>
  </div>
</template>
