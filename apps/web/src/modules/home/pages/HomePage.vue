<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import { GripVertical, Plus, Settings2 } from 'lucide-vue-next'
import { HOME_WIDGETS, type HomeWidget as Widget, type HomeSize } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { PageLayout, PageState } from '@knowledge/ui/layout'
import { usePermission } from '@/stores/permissions'
import { PersonalRequests } from '@/entities/person'
import { ActivityFeed } from '@/entities/document'
import HomeWidget from '../components/HomeWidget.vue'
import HomeMetrics from '../components/HomeMetrics.vue'
import HomeActions from '../components/HomeActions.vue'
import HomeNeedsYou from '../components/HomeNeedsYou.vue'
import HomeRecent from '../components/HomeRecent.vue'
import HomeStarred from '../components/HomeStarred.vue'
import HomeAgents from '../components/HomeAgents.vue'
import { homeQuery } from '../model/home-query'
import { layoutDraft, swapWidgets, toggleWidget, type LayoutDraft } from '../model/layout-draft'
import { useHomePreferences } from '../model/preferences'
import { useHomeActions } from '../model/actions'
import { useWidgetSwap } from '../model/use-widget-swap'

const { t } = useI18n()
const { ready, layout, stars, save, toggleStar } = useHomePreferences()
const actions = useHomeActions()
const member = usePermission('workspace:view')
const query = useQuery(homeQuery())
const data = query.data
const draft = ref<LayoutDraft | null>(null)
const resetting = ref(false)
const announcement = ref('')
const grid = ref<HTMLElement>()
const customize = ref<InstanceType<typeof Button>>()
const resetButton = ref<InstanceType<typeof Button>>()
const swap = useWidgetSwap(exchange)
const { selected, target, dragging, position } = swap

const titles: Record<Widget, string> = {
  metrics: 'home.widget.metrics',
  actions: 'home.widget.actions',
  'needs-you': 'home.widget.needsYou',
  recent: 'home.widget.recent',
  starred: 'home.widget.starred',
  activity: 'home.widget.activity',
  agents: 'home.widget.agents',
}
const links: Partial<Record<Widget, { to: string; label: string }>> = {
  recent: { to: '/documents', label: 'home.recent.all' },
  activity: { to: '/settings/activity', label: 'home.activity.all' },
  agents: { to: '/settings/ai/runs', label: 'home.agents.all' },
}

function available(widget: Widget) {
  if (widget === 'agents') return member.value
  if (widget === 'actions') return actions.value.length > 0
  return true
}
const defaults = computed(() => layoutDraft(data.value?.widgets ?? []))
const current = computed(() => draft.value ?? layout.value ?? defaults.value)
const visible = computed(() => current.value.order.filter(available))
const hidden = computed(() => HOME_WIDGETS.filter((w) => available(w) && !visible.value.includes(w)))

// Keep SSR's read for the default. Only ask for data outside it, never for local stars or links.
const missing = computed(() => {
  const base = data.value
  if (!base) return []
  return visible.value.filter((w) => w !== 'starred' && w !== 'actions' && !base.widgets.includes(w)).sort()
})
const extra = useQuery(computed(() => ({ ...homeQuery(missing.value), enabled: missing.value.length > 0 })))
const content = computed(() => {
  const base = data.value
  const more = extra.data.value
  return {
    metrics: base?.metrics ?? more?.metrics,
    needsYou: base?.needsYou ?? more?.needsYou,
    recent: base?.recent ?? more?.recent,
    activity: base?.activity ?? more?.activity,
    agents: base?.agents ?? more?.agents,
  }
})

async function begin() {
  draft.value = layoutDraft(current.value.order, current.value.sizes)
  resetting.value = false
  await nextTick()
  resetButton.value?.$el.focus()
}

function reset() {
  swap.cancel()
  draft.value = layoutDraft(defaults.value.order)
  resetting.value = true
  announcement.value = t('home.customize.resetDone')
}

async function close() {
  swap.cancel()
  draft.value = null
  announcement.value = ''
  await nextTick()
  customize.value?.$el.focus()
}

function commit() {
  try {
    save(resetting.value ? null : draft.value)
    void close()
    toast.success(t('home.customize.saved'))
  } catch {
    toast.error(t('home.customize.failed'))
  }
}

function star(id: string) {
  try {
    toggleStar(id)
    announcement.value = t(stars.value.includes(id) ? 'home.starred.added' : 'home.starred.removed')
  } catch {
    toast.error(t('home.customize.failed'))
  }
}

function focusGrip(w?: Widget) {
  const grip = grid.value?.querySelector<HTMLButtonElement>(`[data-home-widget="${w}"] [data-grip]`)
  if (grip) grip.focus()
  else resetButton.value?.$el.focus()
}

async function exchange(source: Widget, destination: Widget) {
  if (!draft.value) return
  swapWidgets(draft.value.order, source, destination)
  resetting.value = false
  announcement.value = t('home.customize.swapped', { first: t(titles[source]), second: t(titles[destination]) })
  await nextTick()
  focusGrip(source)
}

function resize(widget: Widget, size: HomeSize) {
  if (!draft.value) return
  swap.cancel()
  draft.value.sizes[widget] = size
  resetting.value = false
}

async function toggle(w: Widget) {
  if (!draft.value) return
  swap.cancel()
  const index = visible.value.indexOf(w)
  toggleWidget(draft.value.order, w)
  resetting.value = false
  announcement.value = t(index < 0 ? 'home.customize.nowShown' : 'home.customize.nowHidden', { name: t(titles[w]) })
  await nextTick()
  focusGrip(visible.value[index] ?? visible.value.at(-1))
}
</script>

<template>
  <PageLayout variant="list" :title="t('home.title')" @keydown.esc="swap.cancel">
    <template v-if="ready && data" #actions>
      <template v-if="draft">
        <Button ref="resetButton" variant="ghost" size="sm" @click="reset">{{ t('home.customize.reset') }}</Button>
        <Button variant="outline" size="sm" @click="close">{{ t('common.cancel') }}</Button>
        <Button size="sm" @click="commit">{{ t('common.save') }}</Button>
      </template>
      <Button v-else ref="customize" variant="outline" size="sm" @click="begin">
        <Settings2 aria-hidden="true" /> {{ t('home.customize.start') }}
      </Button>
    </template>
    <PersonalRequests class="mb-4 max-w-2xl" />
    <PageState v-if="query.isError.value && !data" state="error" :error="query.error.value" />
    <PageState v-else-if="!data" state="loading" :rows="3" row-class="h-24" />
    <template v-else>
      <p class="sr-only" role="status">{{ announcement }}</p>
      <div v-if="draft" class="space-y-2">
        <p class="text-sm text-muted-foreground" role="status">
          {{ selected ? t('home.customize.picked', { name: t(titles[selected]) }) : t('home.customize.hint') }}
        </p>
        <div v-if="hidden.length" class="flex flex-wrap gap-2">
          <Button v-for="w in hidden" :key="w" variant="outline" size="sm" :aria-label="t('home.customize.showNamed', { name: t(titles[w]) })" @click="toggle(w)">
            <Plus aria-hidden="true" />{{ t(titles[w]) }}
          </Button>
        </div>
      </div>
      <p v-if="!visible.length" class="text-sm text-muted-foreground">{{ t('home.customize.empty') }}</p>
      <div
        v-if="dragging && selected"
        class="pointer-events-none fixed top-0 left-0 z-50 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground"
        :style="{ transform: `translate(${position.x + 14}px, ${position.y + 12}px)` }"
        aria-hidden="true"
      >
        {{ t(titles[selected]) }}
      </div>
      <div ref="grid" class="@container" :class="dragging ? 'cursor-grabbing select-none' : ''">
        <TransitionGroup tag="div" name="arrange" class="home-grid grid gap-4" :class="{ editing: draft }">
          <HomeWidget
            v-for="w in visible"
            :key="w"
            :widget="w"
            :title="t(titles[w])"
            :link="links[w]"
            :size="current.sizes[w]"
            :editing="!!draft"
            :selected="selected === w"
            :target="target === w"
            @resize="resize(w, $event)"
            @hide="toggle(w)"
          >
            <template #grip>
              <button
                type="button"
                data-grip
                class="-ml-2 grid size-8 shrink-0 touch-none cursor-grab place-items-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-primary focus-visible:ring-3 focus-visible:ring-ring active:cursor-grabbing"
                :aria-label="t('home.customize.swap', { name: t(titles[w]) })"
                :aria-pressed="selected === w"
                @pointerdown="swap.start($event, w)"
                @pointermove="swap.move"
                @pointerup="swap.end"
                @pointercancel="swap.cancel"
                @lostpointercapture="swap.lost"
                @click="swap.click($event, w)"
              >
                <GripVertical class="size-5" aria-hidden="true" />
              </button>
            </template>
            <HomeActions v-if="w === 'actions'" :actions="actions" />
            <HomeStarred v-else-if="w === 'starred'" :ready="ready" :stars="stars" @star="star" />
            <HomeMetrics v-else-if="w === 'metrics' && content.metrics" :metrics="content.metrics" />
            <HomeNeedsYou v-else-if="w === 'needs-you' && content.needsYou" :data="content.needsYou" />
            <HomeRecent v-else-if="w === 'recent' && content.recent" :pages="content.recent" :ready="ready" :stars="stars" @star="star" />
            <ActivityFeed v-else-if="w === 'activity' && content.activity" class="px-2 py-0.5" :class="{ 'p-4': !content.activity.length }" :limit="8" :initial="content.activity" hide-footer />
            <HomeAgents v-else-if="w === 'agents' && content.agents" :data="content.agents" />
            <PageState v-else-if="extra.isError.value" state="error" :error="extra.error.value" />
            <PageState v-else state="loading" :rows="2" />
          </HomeWidget>
        </TransitionGroup>
      </div>
    </template>
  </PageLayout>
</template>

<style scoped>
.home-grid {
  --track: 15.5rem;
  grid-template-columns: minmax(0, 1fr);
}
.home-widget { max-height: var(--track); }
.home-widget[data-size="tall"] { max-height: calc(2 * var(--track) + 1rem); }
.home-widget[data-size="wide"] { max-height: 26rem; }
/* Reserve the size toolbar above the preview. Narrow wide widgets still stack their lists. */
.home-grid.editing { --track: 18rem; }
.home-grid.editing .home-widget { min-height: var(--track); }
.home-grid.editing [data-size="wide"] { max-height: 28.5rem; }
.home-grid.editing [data-size="tall"] { height: calc(2 * var(--track) + 1rem); }

/* Measure the work area: resizing the navigation rail can change the grid without a window resize. */
@container (min-width: 40rem) {
  .home-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-auto-rows: var(--track);
  }
  .home-widget[data-size="wide"] { grid-column: span 2; max-height: var(--track); }
  .home-widget[data-size="tall"] { grid-row: span 2; }
}
@container (min-width: 61rem) {
  .home-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@media (prefers-reduced-motion: no-preference) {
  .arrange-move { transition: transform 200ms ease-out; }
}
</style>
