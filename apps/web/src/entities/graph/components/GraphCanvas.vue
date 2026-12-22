<script setup lang="ts">
/**
 * The graph as a full surface: canvas, instrument panel, framing controls and
 * the one line of counts that says how much you are looking at.
 *
 * One component serves the pages landing and the maximized view, because they
 * are the same surface at two sizes — anything that behaved differently in the
 * lightbox would be a second thing to keep correct.
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useMediaQuery } from '@vueuse/core'
import { toast } from 'vue-sonner'
import { Minus, Plus, Scan } from 'lucide-vue-next'
import { errorText } from '@knowledge/utils/error-text'
import { api } from '@/shared/api/queries'
import { hydration } from '@/shared/utils/hydration'
import { Skeleton } from '@knowledge/ui/skeleton'
import { getWorkspaceId } from '@/shared/api/api'
import { operationHref } from '@/entities/api-operation'
import KnowledgeGraph from './KnowledgeGraph.vue'
import GraphControls from './GraphControls.vue'
import GraphTimeSlider from './GraphTimeSlider.vue'
import type { GraphTime } from '../model/use-graph-time'
import { DEFAULT_OPTIONS, type GraphEdgeInput, type GraphNodeInput, type GraphOptions, type PageLinks } from '../model/graph-model'

const props = withDefaults(
  defineProps<{
    nodes: GraphNodeInput[]
    edges: GraphEdgeInput[]
    rootId?: string | null
    /** Truncation is reported, never silent: a partial graph that says nothing
        looks exactly like a small one. */
    truncated?: boolean
    pageLinks?: PageLinks
    storageKey?: string
    /** #81: when given, the canvas carries the time strip and the panel's Time section. */
    time?: GraphTime | null
    /**
     * The graph is still being read (#643): the panel and the time strip are
     * drawn — on the server too — and only the canvas waits, so the first
     * paint is the instrument, not a grey box.
     */
    loading?: boolean
  }>(),
  { rootId: null, truncated: false, storageKey: '', time: null, loading: false },
)

const { t } = useI18n()
const router = useRouter()

/**
 * An operation node opens its card in the spec that defines it (#78). Both
 * graph surfaces get this from here, so neither has to know that an entity can
 * have a page of its own.
 */
async function openOperation(key: string) {
  try {
    const { operations } = await api.get('/v1/api-operations', {
      query: { workspaceId: getWorkspaceId(), entityKey: key, limit: 1 },
    })
    if (operations[0]) await router.push(operationHref(operations[0]))
    else toast(t('apiLink.gone'), { description: key })
  } catch (e) {
    toast.error(errorText(e))
  }
}

const defaults = { ...DEFAULT_OPTIONS, showEntities: !props.pageLinks }
function restore(): GraphOptions {
  if (!props.storageKey || typeof localStorage === 'undefined') return { ...defaults }
  try {
    const raw = localStorage.getItem(props.storageKey)
    const saved = raw ? JSON.parse(raw) as Partial<GraphOptions> : {}
    // Before #1867, hiding entities always showed the shared layer.
    return { ...defaults, showShared: saved.showEntities === false, ...saved }
  } catch {
    return { ...defaults }
  }
}

// Storage is the browser's: the server and the hydrating render use the defaults, and the stored set lands on mount.
const deferRestore = import.meta.env.SSR || hydration.active
const options = ref<GraphOptions>(deferRestore ? { ...defaults } : restore())
onMounted(() => {
  if (deferRestore) options.value = restore()
})
const query = ref('')
const stats = ref({ truncated: false, nodes: 0, edges: 0, orphans: 0, counts: {} as Record<string, number> })
const graph = ref<InstanceType<typeof KnowledgeGraph> | null>(null)

watch(
  options,
  (v) => {
    if (!props.storageKey || typeof localStorage === 'undefined') return
    try { localStorage.setItem(props.storageKey, JSON.stringify(v)) } catch { /* private mode */ }
  },
  { deep: true },
)

const partial = computed(() => props.truncated || stats.value.truncated)
const hasCommunities = computed(() => props.nodes.some((n) => !!n.community))

/** Below `sm` the controls are a chip, not a panel, so the graph gets the whole canvas. */
const narrow = useMediaQuery('(width < 40rem)')

const summary = computed(() =>
  [
    t('graph.countNodes', { n: stats.value.nodes }, stats.value.nodes),
    t('graph.countLinks', { n: stats.value.edges }, stats.value.edges),
  ].join(' · '),
)
</script>

<template>
  <div class="relative size-full overflow-hidden bg-background">
    <Skeleton v-if="loading" class="absolute inset-0 rounded-none" />
    <KnowledgeGraph
      v-else
      ref="graph"
      :nodes="nodes"
      :edges="edges"
      :page-links="pageLinks"
      :partial="partial"
      :root-id="rootId"
      :options="options"
      :query="query"
      :inset-left="narrow ? 0 : 264"
      @open-operation="openOperation"
      @stats="stats = $event"
    />

    <!-- The wrapper does not take the pointer, so the reader can start a drag
         in the gap beside the panel and pan from anywhere that looks empty. -->
    <div class="pointer-events-none absolute inset-0 p-3">
      <div class="flex h-full items-start justify-between gap-3">
        <!-- Arrives with the graph: its sections depend on what the graph holds. -->
        <GraphControls
          v-if="!loading"
          v-model:options="options"
          v-model:query="query"
          :counts="stats.counts"
          :orphans="stats.orphans"
          :workspace="!!pageLinks"
          :partial="partial"
          :time="time"
          :has-communities="hasCommunities"
          class="max-h-[calc(100%-8rem)] overflow-y-auto"
        />
        <div class="pointer-events-auto ml-auto"><slot name="actions" /></div>
      </div>

      <div class="pointer-events-none absolute inset-x-3 bottom-3 flex flex-col gap-1.5">
        <p :class="{ invisible: loading }" class="self-start rounded-md bg-background/70 px-1.5 py-0.5 text-xs text-muted-foreground backdrop-blur-sm">
          {{ summary }}
          <span v-if="partial" class="text-panel-warning-ink"> · {{ t('graph.truncated') }}</span>
        </p>
        <div class="flex items-end gap-3" :class="time ? '' : 'justify-end'">
        <GraphTimeSlider v-if="time" :time="time" />
        <div class="pointer-events-auto flex shrink-0 overflow-hidden rounded-lg border bg-card/90 shadow-xs backdrop-blur-md">
          <button class="kn-graph-btn" :title="t('graph.zoomOut')" :aria-label="t('graph.zoomOut')" @click="graph?.zoomBy(0.75)">
            <Minus class="size-4" />
          </button>
          <button class="kn-graph-btn border-x" :title="t('graph.fitToView')" :aria-label="t('graph.fitToView')" @click="graph?.fit()">
            <Scan class="size-4" />
          </button>
          <button class="kn-graph-btn" :title="t('graph.zoomIn')" :aria-label="t('graph.zoomIn')" @click="graph?.zoomBy(1.333)">
            <Plus class="size-4" />
          </button>
        </div>
        </div>
      </div>
    </div>
  </div>
</template>
