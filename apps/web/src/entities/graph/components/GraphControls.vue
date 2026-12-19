<script setup lang="ts">
/**
 * The graph's instrument panel.
 *
 * Built out of the rail-widget vocabulary rather than out of a generic
 * settings popover: three collapsible sections, each collapsed to one row that
 * carries the fact deciding whether to open it. That is the same reasoning as
 * the page rail — the alternative is tabs, where two of the three answers are
 * always a click away — and it means the panel reads as part of this product
 * instead of as a graph library's chrome bolted onto it.
 *
 * Legend rows are the filter. A separate list of checkboxes duplicating the
 * colors would be two things to keep in sync and one more thing to read.
 */
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowRight, ChevronRight, Search, SlidersHorizontal, X } from 'lucide-vue-next'
import { formatDayMonth } from '@/shared/utils/format'
import { Checkbox } from '@knowledge/ui/checkbox'
import { labelFor } from '@/shared/i18n/labels'
import { ENTITY_TYPE_ORDER, entityCssVar, isOperationType } from '../model/graph-theme'
import { PAGES_GROUP, type GraphOptions } from '../model/graph-model'
import type { GraphTime } from '../model/use-graph-time'

const props = defineProps<{
  options: GraphOptions
  query: string
  counts: Record<string, number>
  orphans: number
  workspace: boolean
  partial: boolean
  /** #81: the surface's time state; absent where the graph has no time strip. */
  time?: GraphTime | null
  /** #81: some page carries a community, so colouring by one means something. */
  hasCommunities?: boolean
}>()

const emit = defineEmits<{
  'update:options': [GraphOptions]
  'update:query': [string]
}>()

defineOptions({ inheritAttrs: false })

const { t } = useI18n()

const open = ref<Record<string, boolean>>({ filters: true, groups: !props.workspace || props.options.showEntities, time: false, forces: false })
const toggle = (k: string) => (open.value[k] = !open.value[k])

/**
 * Below `sm` the panel is a chip that opens the card. The card is hidden until
 * then, so the canvas keeps its width for the graph. Desktop never reads this.
 */
const expanded = ref(false)

onMounted(() => {
  // Phones start with every section closed; the list of sections is too tall for a 360px canvas.
  if (window.matchMedia('(width < 40rem)').matches) {
    open.value.filters = false
    open.value.groups = false
    open.value.time = false
    open.value.forces = false
  }
})

function set<K extends keyof GraphOptions>(key: K, value: GraphOptions[K]) {
  emit('update:options', { ...props.options, [key]: value })
}

/** Only the groups actually present, in a structural order, pages first. */
const groups = computed(() => {
  const keys = showFacts.value ? Object.keys(props.counts) : []
  const entityKeys = ENTITY_TYPE_ORDER.filter((k) => keys.includes(k))
  const rest = keys.filter((k) => k !== PAGES_GROUP && !entityKeys.includes(k)).sort()
  return [
    ...(props.counts[PAGES_GROUP] ? [{ key: PAGES_GROUP, count: props.counts[PAGES_GROUP]!, cssVar: '--primary', page: true }] : []),
    ...[...entityKeys, ...rest].map((k) => ({ key: k, count: props.counts[k]!, cssVar: entityCssVar(k), page: false })),
  ]
})

function toggleGroup(key: string) {
  const hidden = props.options.hidden.includes(key)
    ? props.options.hidden.filter((h) => h !== key)
    : [...props.options.hidden, key]
  set('hidden', hidden)
}

const documents = computed(() => props.workspace && !props.options.showEntities)
const showFacts = computed(() => !documents.value || props.options.showShared)
const activeFilters = computed(() => {
  const n = [!documents.value || props.options.showLinks, props.options.showOrphans, !showFacts.value || props.options.showInferred].filter((x) => !x).length
  return n + hiddenGroups.value
})

const hiddenGroups = computed(() => groups.value.filter((g) => props.options.hidden.includes(g.key)).length)

/** The Time row's one fact: which point the graph shows. */
const timeFact = computed(() => {
  const p = props.time?.point.value
  if (!p) return t('graph.time.now')
  return p.tag ? `${p.tag} · ${formatDayMonth(new Date(p.at))}` : formatDayMonth(new Date(p.at))
})
const inPast = computed(() => !!props.time?.point.value)
</script>

<template>
  <!-- #1052: desktop is `contents`, so the card is the flex child it always was and takes the passed-in classes. -->
  <div class="flex flex-col items-start gap-1.5 sm:contents max-sm:pointer-events-auto max-sm:max-h-full max-sm:overflow-y-auto">
    <button
      class="pointer-events-auto inline-flex h-9 items-center gap-2 rounded-lg border bg-card/90 px-3 text-sm shadow-xs backdrop-blur-md transition-colors hover:bg-muted/50 sm:hidden"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <SlidersHorizontal class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span class="font-medium">{{ t('graph.filters') }}</span>
      <span v-if="activeFilters" class="text-xs text-muted-foreground">{{ t('graph.nActive', { n: activeFilters }) }}</span>
    </button>

  <div
    v-bind="$attrs"
    class="pointer-events-auto w-62 overflow-hidden rounded-xl border bg-card/90 shadow-[0_16px_48px_-12px] shadow-foreground/15 backdrop-blur-md dark:shadow-black/50"
    :class="expanded ? '' : 'max-sm:hidden'"
  >
    <div v-if="workspace" class="flex border-b p-1" role="group" :aria-label="t('graph.layout')">
      <button
        v-for="mode in [false, true]" :key="String(mode)"
        class="min-h-9 max-sm:min-h-11 flex-1 rounded-md text-sm font-medium hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-accent aria-pressed:text-accent-foreground"
        :aria-pressed="options.showEntities === mode"
        @click="set('showEntities', mode)"
      >{{ t(mode ? 'graph.showEntities' : 'graph.documents') }}</button>
    </div>

    <!-- Filters ------------------------------------------------------------->
    <button
      class="flex w-full items-center gap-2 px-3 py-2.5 text-left transition-colors hover:bg-muted/50"
      :aria-expanded="open.filters"
      @click="toggle('filters')"
    >
      <ChevronRight class="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150" :class="open.filters ? 'rotate-90' : ''" />
      <span class="text-sm font-medium">{{ t('graph.filters') }}</span>
      <span v-if="activeFilters" class="ml-auto text-xs text-muted-foreground">{{ t('graph.nActive', { n: activeFilters }) }}</span>
    </button>

    <div v-if="open.filters" class="space-y-2.5 border-t px-3 py-3">
      <div class="relative">
        <Search class="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          :value="query"
          type="search"
          :placeholder="t('graph.searchNodes')"
          :aria-label="t('graph.searchNodes')"
          class="h-8 w-full rounded-md border bg-background pl-8 pr-7 text-xs shadow-xs transition-shadow outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring"
          @input="emit('update:query', ($event.target as HTMLInputElement).value)"
        />
        <button
          v-if="query"
          class="absolute right-1.5 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          :aria-label="t('common.clear')"
          @click="emit('update:query', '')"
        >
          <X class="size-3" />
        </button>
      </div>

      <label v-if="!workspace" class="flex cursor-pointer items-center gap-2 text-xs">
        <Checkbox :model-value="options.showEntities" @update:model-value="set('showEntities', !!$event)" />
        <span class="flex-1">{{ t('graph.showEntities') }}</span>
      </label>
      <template v-if="documents">
        <p v-if="time?.param.value" class="text-xs text-muted-foreground">{{ t('graph.currentOnly') }}</p>
        <label v-else class="flex min-h-7 max-sm:min-h-11 cursor-pointer items-center gap-2 text-xs">
          <Checkbox :model-value="options.showLinks" @update:model-value="set('showLinks', !!$event)" />
          <span class="flex-1">{{ t('graph.directLinks') }}</span>
          <ArrowRight class="size-4 text-primary" aria-hidden="true" />
        </label>
        <label class="flex min-h-7 max-sm:min-h-11 cursor-pointer items-center gap-2 text-xs">
          <Checkbox :model-value="options.showShared" @update:model-value="set('showShared', !!$event)" />
          <span class="flex-1">{{ t('graph.sharedEntities') }}</span>
          <span class="w-4 border-t border-dashed border-foreground" aria-hidden="true" />
        </label>
      </template>
      <label class="flex cursor-pointer items-center gap-2 text-xs">
        <Checkbox :model-value="options.showOrphans" @update:model-value="set('showOrphans', !!$event)" />
        <span class="flex-1">{{ t(partial ? 'graph.noVisibleLinks' : 'graph.showOrphans') }}</span>
        <span v-if="orphans && !partial" class="tabular-nums text-muted-foreground">{{ orphans }}</span>
      </label>
      <label v-if="showFacts" class="flex cursor-pointer items-center gap-2 text-xs">
        <Checkbox :model-value="options.showInferred" @update:model-value="set('showInferred', !!$event)" />
        <span class="flex-1">{{ t('graph.showInferred') }}</span>
        <!-- The dash is the legend: it is exactly how an inferred edge draws. -->
        <svg v-if="!documents" width="18" height="4" class="shrink-0 text-muted-foreground" aria-hidden="true">
          <line x1="0" y1="2" x2="18" y2="2" stroke="currentColor" stroke-width="1.2" stroke-dasharray="2.5 3" />
        </svg>
      </label>
      <label v-if="hasCommunities" class="flex cursor-pointer items-center gap-2 text-xs">
        <Checkbox :model-value="options.colorByCommunity" @update:model-value="set('colorByCommunity', !!$event)" />
        <span class="flex-1">{{ t('graph.colorByCommunity') }}</span>
      </label>
      <p v-if="!workspace && !options.showEntities" class="pt-0.5 text-caption leading-snug text-muted-foreground">
        {{ t('graph.derivedLinksNote') }}
      </p>
    </div>

    <!-- Groups -------------------------------------------------------------->
    <button
      class="flex w-full items-center gap-2 border-t px-3 py-2.5 text-left transition-colors hover:bg-muted/50"
      :aria-expanded="open.groups"
      @click="toggle('groups')"
    >
      <ChevronRight class="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150" :class="open.groups ? 'rotate-90' : ''" />
      <span class="text-sm font-medium">{{ t('graph.groups') }}</span>
      <span class="ml-auto text-xs text-muted-foreground">
        {{ hiddenGroups ? t('graph.nHidden', { n: hiddenGroups }) : groups.length }}
      </span>
    </button>

    <div v-if="open.groups" class="border-t px-1.5 py-1.5">
      <button
        v-for="g in groups"
        :key="g.key"
        class="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs transition-colors hover:bg-muted/60"
        :class="options.hidden.includes(g.key) ? 'opacity-40' : ''"
        :aria-pressed="!options.hidden.includes(g.key)"
        @click="toggleGroup(g.key)"
      >
        <!-- Filled disc for pages, ring for entities, square for spec
             operations: the silhouettes the canvas draws, so the legend is a
             sample and not a translation. -->
        <span
          class="size-2.5 shrink-0"
          :class="isOperationType(g.key) ? 'rounded-[2px]' : 'rounded-full'"
          :style="g.page
            ? { background: `var(${g.cssVar})` }
            : { boxShadow: `inset 0 0 0 1.5px var(${g.cssVar})` }"
        />
        <span class="flex-1 truncate">{{ g.page ? t('graph.kindPages') : labelFor(t, 'entityType', g.key) }}</span>
        <span class="shrink-0 tabular-nums text-muted-foreground">{{ g.count }}</span>
      </button>
    </div>

    <!-- Time (#81) ---------------------------------------------------------->
    <template v-if="time">
      <button
        class="flex w-full items-center gap-2 border-t px-3 py-2.5 text-left transition-colors hover:bg-muted/50"
        :aria-expanded="open.time"
        @click="toggle('time')"
      >
        <ChevronRight class="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150" :class="open.time ? 'rotate-90' : ''" />
        <span class="text-sm font-medium">{{ t('graph.time.title') }}</span>
        <span class="ml-auto truncate text-xs" :class="inPast ? 'text-primary' : 'text-muted-foreground'">{{ timeFact }}</span>
      </button>

      <div v-if="open.time" class="space-y-2.5 border-t px-3 py-3">
        <label class="flex items-center gap-2 text-xs" :class="inPast ? 'cursor-pointer' : 'cursor-not-allowed opacity-50'">
          <Checkbox :model-value="time.compare.value" :disabled="!inPast" @update:model-value="time.compare.value = !!$event" />
          <span class="flex-1">{{ t('graph.time.changesSince') }}</span>
        </label>
        <!-- The legend is a sample of how each line draws, like the inferred dash above. -->
        <div class="space-y-1 pl-6 text-caption text-muted-foreground">
          <p class="flex items-center gap-2">
            <svg width="18" height="4" class="shrink-0" aria-hidden="true">
              <line x1="1" y1="2" x2="17" y2="2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-dasharray="0.6 3.2" />
            </svg>
            {{ t('graph.time.legendEnded') }}
          </p>
          <p class="flex items-center gap-2">
            <svg width="18" height="4" class="shrink-0" aria-hidden="true">
              <line x1="0" y1="2" x2="18" y2="2" stroke="var(--kn-panel-tip)" stroke-width="1.6" />
            </svg>
            {{ t('graph.time.legendAdded') }}
          </p>
          <p v-if="!inPast" class="leading-snug">{{ t('graph.time.pickPoint') }}</p>
        </div>
      </div>
    </template>

    <!-- Forces -------------------------------------------------------------->
    <button
      class="flex w-full items-center gap-2 border-t px-3 py-2.5 text-left transition-colors hover:bg-muted/50"
      :aria-expanded="open.forces"
      @click="toggle('forces')"
    >
      <ChevronRight class="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150" :class="open.forces ? 'rotate-90' : ''" />
      <span class="text-sm font-medium">{{ t('graph.layout') }}</span>
    </button>

    <div v-if="open.forces" class="space-y-3 border-t px-3 py-3">
      <label v-if="!documents" class="block">
        <span class="mb-1 flex items-center justify-between text-xs">
          <span>{{ t('graph.repel') }}</span>
          <span class="tabular-nums text-muted-foreground">{{ options.repel.toFixed(1) }}</span>
        </span>
        <input
          type="range" min="0.3" max="3" step="0.1" class="kn-range"
          :value="options.repel"
          @input="set('repel', Number(($event.target as HTMLInputElement).value))"
        />
      </label>
      <label v-if="!documents" class="block">
        <span class="mb-1 flex items-center justify-between text-xs">
          <span>{{ t('graph.linkDistance') }}</span>
          <span class="tabular-nums text-muted-foreground">{{ options.linkDistance.toFixed(1) }}</span>
        </span>
        <input
          type="range" min="0.4" max="3" step="0.1" class="kn-range"
          :value="options.linkDistance"
          @input="set('linkDistance', Number(($event.target as HTMLInputElement).value))"
        />
      </label>
      <label class="block">
        <span class="mb-1 flex items-center justify-between text-xs">
          <span>{{ t('graph.labelDensity') }}</span>
        </span>
        <!-- Inverted: dragging right shows more names, which is the direction
             the reader is thinking in. The value it drives is a zoom floor. -->
        <input
          type="range" min="0" max="1.6" step="0.05" class="kn-range"
          :value="1.6 - options.labelZoom"
          @input="set('labelZoom', 1.6 - Number(($event.target as HTMLInputElement).value))"
        />
      </label>
    </div>
  </div>
  </div>
</template>
