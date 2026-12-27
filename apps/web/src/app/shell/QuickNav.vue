<script setup lang="ts">
/**
 * The ⌘P quick navigator (#1602): one field over every page of the workspace,
 * the commands this caller may run (#1620) and the app's own destinations, in
 * the visual language of the reference `command` composition — but built from
 * the app's Vue pieces: `Dialog` from the kit, `lucide-vue-next` icons and the
 * `aria-activedescendant` listbox pattern `SearchPanel.vue` already proves
 * (#651), not cmdk.
 *
 * The results are grouped (Recent · Actions · Pages · Destinations), each group
 * separated by a hairline, and the strip under the field narrows them to one
 * scope without touching the query. An action row runs a command instead of
 * navigating, and commands that open another surface hand focus to it
 * rather than back to the palette's opener.
 *
 * Mounted lazily by the shell on its first open; who opened it is the
 * quick-nav store's business, so the topbar trigger and the ⌘P listener never
 * know about this file. The indexes are computed once per dataset, kept for
 * the session and invalidated by the document cache rules — typing filters in
 * memory and never asks the server.
 */
import { useRouteScope } from '@/shared/route-scope'
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { useQuery } from '@tanstack/vue-query'
import { FileText, FolderKanban, Search } from 'lucide-vue-next'
import { MotionConfig, motion } from 'motion-v'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@knowledge/ui/dialog'
import { apiQueryOptions } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { fuzzySegments } from '@/shared/utils/local-search'
import { recentPageIds } from '@/shared/utils/recent-pages'
import { createFocusReturn } from '@/shared/utils/search-shortcut'
import { useAuthStore } from '@/stores/auth'
import { useFeaturesStore } from '@/stores/features'
import { usePermission } from '@/stores/permissions'
import { useProjectsStore } from '@/stores/projects'
import { useQuickNavStore } from '@/stores/quick-nav'
import { useTemplatesStore } from '@/entities/template'
import { useSearchUiStore } from '@/modules/documents'
import { HOME_NAV, KNOWLEDGE_NAV, NOTES_NAV, PRIMARY_NAV, SETTINGS_NAV, type NavItem } from './nav'
import { settingsLinks } from './settings-links'
import QuickNavAgentDialog from './QuickNavAgentDialog.vue'
import { QUICK_NAV_ACTIONS, availableQuickNavActions } from './quick-nav-actions'
import {
  buildQuickNav,
  createQuickNavIndex,
  type AgentCommand,
  type QuickNavAction,
  type QuickNavDestination,
  type QuickNavRow,
  type QuickNavScope,
} from './quick-nav'

const { t, locale } = useI18n()
const routeScope = useRouteScope()
const route = useRoute()
const router = useRouter()
const nav = useQuickNavStore()
const auth = useAuthStore()
const features = useFeaturesStore()
const projects = useProjectsStore()
const templates = useTemplatesStore()
const searchUi = useSearchUiStore()
const isWorkspaceAdmin = usePermission('workspace:admin')
const localAdmin = usePermission('workspace:local-admin')
/** Authoring commands are gated exactly as the buttons they stand for. */
const canContribute = usePermission('workspace:contribute')

const selectedAgent = ref<AgentCommand | null>(null)
const runnable = useQuery(computed(() => ({
  ...apiQueryOptions('/v1/ai/agents/runnable', { query: { workspaceId: getWorkspaceId() } }),
  enabled: nav.open && canContribute.value,
  staleTime: 0,
  retry: false,
})))
const agents = computed(() => {
  if (!canContribute.value || runnable.isError.value || runnable.isFetching.value) return []
  return (runnable.data.value?.agents ?? []).map(({ key, name }) => ({ key, name, label: t('nav.quickNav.launch.title', { name }) }))
})

const open = computed({
  get: () => nav.open,
  set: (value: boolean) => (value ? nav.openQuickNav() : nav.close()),
})

/*
 * Return focus to whatever opened the palette: the topbar button when its
 * click opened it (Safari does not focus a button on click, so the store
 * records that case), otherwise the element focused before ⌘P.
 */
const focusReturn = createFocusReturn('global-quick-nav-trigger', () => nav.openedFromTrigger)
const query = ref('')
/** The scope the strip asks for; `All` on every open, reset with the query. */
const scope = ref<QuickNavScope>('all')
/**
 * The effect an action is about to hand focus to, if any. Declared up here
 * because the open watcher below clears it, and that watcher runs `immediate`.
 */
let takeover: (() => void) | null = null
const recents = ref<string[]>([])
const inputEl = ref<HTMLInputElement | null>(null)
const listId = useId()
const uid = useId()
/** The one results panel every tab controls; it exists even with no results. */
const panelId = `${uid}-panel`
const tabId = (id: QuickNavScope) => `${uid}-tab-${id}`

/**
 * The strip's tabs, in reading order. No counts: the list is capped, so a count
 * would lie. A tab and the section heading under it name the same group, so
 * they share a key — only `All` is a word of its own.
 */
const SCOPES: readonly { id: QuickNavScope; labelKey: string }[] = [
  { id: 'all', labelKey: 'nav.quickNav.scopeAll' },
  { id: 'pages', labelKey: 'nav.quickNav.pages' },
  { id: 'actions', labelKey: 'nav.quickNav.actions' },
  { id: 'destinations', labelKey: 'nav.quickNav.destinations' },
]

/** The no-results line names the active scope; `All` stays neutral. */
const NO_RESULTS: Record<QuickNavScope, string> = {
  all: 'nav.quickNav.noResults',
  pages: 'nav.quickNav.noResultsPages',
  actions: 'nav.quickNav.noResultsActions',
  destinations: 'nav.quickNav.noResultsDestinations',
}

/*
 * The dialog is anchored to a fixed top edge (#1609). A vertically centred
 * dialog moved its top edge — and the field with it — every time the result
 * list changed height, so only the block below the field resizes now: the
 * field's row, the scope strip and the top border never move, the bottom edge
 * may.
 *
 * That block is the tab panel (listbox plus the no-results line). Its height is
 * measured from the content (the list itself stays capped at `max-h-80` and
 * keeps its own scroll) and handed to `motion-v`, which tweens the wrapper
 * between states with the scaffold wizard's curve. `MotionConfig
 * reduced-motion="user"` drops the tween for a reader who asked for less motion
 * — the height still changes, just at once.
 */
const RESULT_MOTION = { duration: 0.22, ease: [0.32, 0.72, 0, 1] as const }
/** The results block's rendered height, in px; `null` while it renders at its natural height. */
const resultsHeight = ref<number | null>(null)
/*
 * A block that has just mounted adopts its own height without a tween: the
 * dialog's open transition is the only motion a first open (or a reopen) gets.
 * The flag clears two frames later, so changes made while the palette is
 * already open are the ones that animate.
 */
const resultsSettling = ref(true)
const resultsEl = ref<HTMLElement | null>(null)

let resultsObserver: ResizeObserver | null = null
let settleFrame = 0

/** Follow the content's own box — CSS caps the list, so this never exceeds the dialog's budget. */
function onResultsResize(entries: ResizeObserverEntry[]) {
  const entry = entries[0]
  if (!entry) return
  const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
  if (height > 0) resultsHeight.value = height
}

/*
 * The block lives inside the dialog, which unmounts when the palette closes:
 * observe whichever element is current, and drop the measured height so the
 * next open renders at its natural size again rather than the last query's.
 */
watch(resultsEl, (el, previous) => {
  if (previous) resultsObserver?.unobserve(previous)
  if (!el) {
    resultsHeight.value = null
    return
  }
  resultsSettling.value = true
  resultsObserver ??= new ResizeObserver(onResultsResize)
  resultsObserver.observe(el)
  cancelAnimationFrame(settleFrame)
  settleFrame = requestAnimationFrame(() => requestAnimationFrame(() => (resultsSettling.value = false)))
})

onBeforeUnmount(() => {
  cancelAnimationFrame(settleFrame)
  resultsObserver?.disconnect()
  resultsObserver = null
})

watch(
  () => nav.open,
  (isOpen) => {
    if (!isOpen) return
    // A fresh open is a fresh jump: neither the previous query, its highlight,
    // nor a scope left from the last time may narrow this one.
    takeover = null
    selectedAgent.value = null
    focusReturn.remember()
    query.value = ''
    scope.value = 'all'
    // Read at each open: the page under the palette may have recorded a new
    // recent since the last time it was shown.
    recents.value = recentPageIds()
    if (!projects.loaded) void projects.fetchList().catch(() => undefined)
  },
  { immediate: true },
)

/** Rows the em are allowed to reach: feature switches and workspace grants filter once. */
function isShown(item: NavItem): boolean {
  return (!item.feature || features.isOn(item.feature)) && (!item.workspaceAdmin || isWorkspaceAdmin.value)
}

const destinations = computed<QuickNavDestination[]>(() => {
  const rail: NavItem[] = [
    HOME_NAV,
    // The person's own library and its recordings tab: `/me`'s switch or the
    // workspace's `memos` section, the same pair the rail draws (#1596).
    ...(auth.me?.notesEnabled === true || features.isOn('memos') ? [NOTES_NAV] : []),
    ...PRIMARY_NAV.filter(isShown),
    ...KNOWLEDGE_NAV.filter(isShown),
    SETTINGS_NAV,
  ]
  const rows: QuickNavDestination[] = rail.map((item) => ({
    key: `nav:${item.to}`,
    to: item.to,
    label: t(item.labelKey),
    icon: item.icon,
  }))
  for (const link of settingsLinks(t, { workspaceAdmin: isWorkspaceAdmin.value, localAdmin: localAdmin.value, features })) {
    rows.push({ key: `settings:${link.to}`, to: link.to, label: link.label, icon: link.icon, hint: link.hint })
  }
  for (const project of projects.items) {
    rows.push({ key: `project:${project.projectId}`, to: `/projects/${project.projectId}`, label: project.name, icon: FolderKanban })
  }
  return rows
})

/**
 * The commands this caller may run, localized: a label and one line of
 * synonyms in both scripts. Rebuilt with the locale like the destinations —
 * never with the query.
 */
const actions = computed<QuickNavAction[]>(() =>
  availableQuickNavActions({ canContribute: canContribute.value }).map((action) => ({
    key: action.id,
    label: t(action.labelKey),
    icon: action.icon,
    keywords: t(action.keywordsKey),
    ...(action.to ? { to: action.to } : {}),
  })),
)

/*
 * The title index: keyed by the schema's url + `workspaceId`, so it is one
 * query per workspace for the session (`staleTime: Infinity`); the live-cache
 * rules and the documents store invalidate it when a page is created, renamed,
 * moved, archived or merged. `enabled` keeps the request from firing before
 * the palette is actually open.
 */
const navOptions = computed(() => apiQueryOptions('/v1/documents/nav', { query: { workspaceId: getWorkspaceId() } }))
const navQuery = useQuery(
  computed(() => ({
    ...navOptions.value,
    enabled: nav.open,
    staleTime: Infinity,
  })),
)
const pages = computed(() => navQuery.data.value?.pages ?? [])
const projectNames = computed(() => new Map(projects.items.map((project) => [project.projectId, project.name])))

/*
 * The matcher indexes are rebuilt when the page title list, the command list,
 * the destination list or the locale changes — never when the query or the
 * scope does. Typing only searches.
 */
const index = computed(() => createQuickNavIndex(pages.value, actions.value, destinations.value))

const sections = computed(() =>
  buildQuickNav({
    query: query.value,
    agents: agents.value,
    locale: locale.value,
    index: index.value,
    scope: scope.value,
    recentIds: recents.value,
    projects: projectNames.value,
  }),
)

/** Flattened in render order; `index` is the listbox's global position. */
const indexed = computed(() => {
  let index = 0
  return sections.value.map((section) => ({
    key: section.key,
    headingKey: section.headingKey,
    rows: section.rows.map((row) => ({ row, index: index++ })),
  }))
})
const rows = computed(() => indexed.value.flatMap((section) => section.rows.map((entry) => entry.row)))

/*
 * Selection stays in the field: ↑/↓ move `aria-activedescendant`, Home/End
 * jump, Enter clicks nothing — it activates the row the highlight names. A new
 * query, a new scope or a fresh index clears the highlight rather than leaving
 * it on a row that no longer exists; hover sets the same index, so Enter opens
 * what the pointer is over. IME composition never moves it.
 */
const active = ref(-1)
watch([query, rows], () => (active.value = rows.value.length ? 0 : -1))
watch(active, (index) => {
  if (index < 0) return
  void nextTick(() => document.getElementById(`${listId}-${index}`)?.scrollIntoView({ block: 'nearest' }))
})

function onKeydown(e: KeyboardEvent) {
  // `keyCode === 229` is Safari's other spelling of "a composition is open";
  // without it the Enter that commits a composed word would navigate away.
  if (e.isComposing || e.keyCode === 229) return
  const count = rows.value.length
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    active.value = count ? Math.min(count - 1, active.value + 1) : -1
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    active.value = Math.max(-1, active.value - 1)
  } else if (e.key === 'Home' && count) {
    e.preventDefault()
    active.value = 0
  } else if (e.key === 'End' && count) {
    e.preventDefault()
    active.value = count - 1
  } else if (e.key === 'Enter' && active.value >= 0 && active.value < count) {
    e.preventDefault()
    activate(rows.value[active.value]!)
  }
}

/*
 * The strip's own keys: ←/→ wrap, Home/End jump, and the scope applies at once
 * (the roving tabindex moves with it). ↑/↓ hand the field back — a person who
 * tabbed here to switch scope almost always wants to keep typing next, and the
 * listbox's own arrows stay in the field. A composition never changes scope.
 */
function onScopeKeydown(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault()
    focusInput()
    return
  }
  const at = SCOPES.findIndex((entry) => entry.id === scope.value)
  const lastIndex = SCOPES.length - 1
  const to =
    e.key === 'ArrowRight' ? (at + 1) % SCOPES.length
    : e.key === 'ArrowLeft' ? (at - 1 + SCOPES.length) % SCOPES.length
    : e.key === 'Home' ? 0
    : e.key === 'End' ? lastIndex
    : -1
  if (to < 0) return
  e.preventDefault()
  const next = SCOPES[to]!
  scope.value = next.id
  void nextTick(() => document.getElementById(tabId(next.id))?.focus())
}

function hover(index: number) {
  if (active.value !== index) active.value = index
}

/*
 * What each command does. The four that navigate take their route from the
 * catalogue's own `to` — the same string `All` dedupes a destination on — so a
 * row and its effect cannot drift; the gallery and the ⌘K sheet are stores the
 * shell already mounts, so only those two are written out here.
 */
const runners: Record<string, () => void> = {
  'new-page-template': () => templates.openGallery(),
  'search-content': () => searchUi.openSearch(),
}
for (const action of QUICK_NAV_ACTIONS) {
  const to = action.to
  if (to) runners[action.id] = () => void router.push(to)
}

/*
 * Commands that open another surface must not let the palette's focus
 * return run: `createFocusReturn` runs on the dialog's close, *after* the
 * gallery or the ⌘K sheet has mounted, so it would pull focus back out of the
 * surface the person just asked for. Suppress the return once, run the effect
 * from the close itself — the palette is gone by then, so two dialogs are never
 * on screen together — and clear both on the next open (the watcher above).
 */
const TAKEOVER = new Set(['new-page-template', 'search-content'])

function onCloseAutoFocus(e: Event) {
  if (takeover) {
    const run = takeover
    takeover = null
    e.preventDefault()
    run()
    return
  }
  focusReturn.onCloseAutoFocus(e)
}

function runAction(id: string) {
  const runner = runners[id]
  if (!runner) return
  takeover = TAKEOVER.has(id) ? runner : null
  // Close first, always: a command that navigates keeps the palette's existing
  // close-then-push order, and a takeover is run by the dialog's own close
  // handler, once the palette is gone.
  nav.close()
  if (!takeover) runner()
}

function activate(row: QuickNavRow) {
  if (row.agent && canContribute.value) {
    const agent = row.agent
    takeover = () => {
      selectedAgent.value = agent
    }
    nav.close()
    return
  }
  if (row.kind === 'action') {
    runAction(row.key.slice('action:'.length))
    return
  }
  if (!row.to) return
  nav.close()
  void router.push(row.projectId ? routeScope.projectPath(row.projectId, row.to) : row.to)
}

function focusInput() {
  void nextTick(() => inputEl.value?.focus())
}

// A click on a row navigates; close so the page underneath is visible, the way
// the search sheet does.
watch(
  () => route.fullPath,
  () => {
    takeover = null
    selectedAgent.value = null
    nav.close()
  },
)
</script>

<template>
  <Dialog v-model:open="open">
    <!-- Borderless dialog with the field on top: the kit's padding/gap and its
         close button are dropped, the width is the reference's `sm:max-w-lg`. -->
    <DialogContent
      hide-close
      class="top-4 max-h-[calc(100dvh-2rem)] translate-y-0 gap-0 overflow-hidden p-0 sm:top-[10vh] sm:max-h-[calc(90dvh-1rem)] sm:max-w-lg"
      @open-auto-focus.prevent="focusInput"
      @close-auto-focus="onCloseAutoFocus"
    >
      <DialogTitle class="sr-only">{{ t('nav.quickNav.title') }}</DialogTitle>
      <DialogDescription class="sr-only">{{ t('nav.quickNav.description') }}</DialogDescription>

      <div class="flex items-center gap-2 border-b px-3">
        <Search class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          ref="inputEl"
          v-model="query"
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded="true"
          :aria-controls="listId"
          :aria-activedescendant="active >= 0 ? `${listId}-${active}` : undefined"
          :aria-label="t('nav.quickNav.placeholder')"
          :placeholder="t('nav.quickNav.placeholder')"
          autocomplete="off"
          spellcheck="false"
          class="h-11 w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          @keydown="onKeydown"
        />
      </div>

      <!--
        The scope strip (#1620): four tabs over one results panel. It sits
        between the field and the results block, inside the header, so the
        field's anchored box (#1609) never moves when the scope changes and the
        dialog's top edge stays put.
      -->
      <div class="border-b">
        <div
          role="tablist"
          :aria-label="t('nav.quickNav.scopeLabel')"
          class="kn-scroll-strip -mb-px flex gap-1 overflow-x-auto px-2"
          @keydown="onScopeKeydown"
        >
          <button
            v-for="entry in SCOPES"
            :id="tabId(entry.id)"
            :key="entry.id"
            type="button"
            role="tab"
            :aria-selected="entry.id === scope"
            :aria-controls="panelId"
            :tabindex="entry.id === scope ? 0 : -1"
            class="shrink-0 border-b-2 px-2.5 pt-1 pb-1.5 text-sm whitespace-nowrap outline-none transition-colors duration-150 focus-visible:rounded-t-sm focus-visible:ring-3 focus-visible:ring-ring"
            :class="entry.id === scope ? 'border-primary font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'"
            @click="scope = entry.id"
          >
            {{ t(entry.labelKey) }}
          </button>
        </div>
      </div>

      <!--
        The results block is the palette's only variable-height part. `motion-v`
        tweens it between the old and new content height; the field and the
        strip above sit in an anchored header, so their viewport position never
        changes.
      -->
      <MotionConfig reduced-motion="user">
        <motion.div
          :initial="false"
          :animate="{ height: resultsHeight === null ? 'auto' : `${resultsHeight}px` }"
          :transition="resultsSettling ? { duration: 0 } : RESULT_MOTION"
          class="overflow-hidden"
        >
          <div ref="resultsEl">
            <!-- One panel for the whole strip: the listbox and the no-results
                 line both live here, so a tab always controls something and the
                 panel exists even when nothing matches. -->
            <div :id="panelId" role="tabpanel" :aria-labelledby="tabId(scope)" tabindex="-1" class="outline-none">
              <div :id="listId" role="listbox" :aria-label="t('nav.quickNav.title')" class="max-h-80 overflow-y-auto p-1 pb-2">
                <!-- A listbox may contain options and groups only: each heading labels
                     its group and is hidden from AT, so no phantom item is announced.
                     The hairline above a group is presentational for the same reason. -->
                <template v-for="(section, i) in indexed" :key="section.key">
                  <div v-if="i > 0" role="presentation" aria-hidden="true" class="mx-2 my-1 h-px bg-border" />
                  <div role="group" :aria-label="t(section.headingKey)">
                    <p aria-hidden="true" class="px-2 pb-1 pt-2 text-xs font-medium text-muted-foreground">{{ t(section.headingKey) }}</p>
                    <button
                      v-for="entry in section.rows"
                      :id="`${listId}-${entry.index}`"
                      :key="entry.row.key"
                      type="button"
                      role="option"
                      :aria-selected="entry.index === active"
                      class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none transition-colors"
                      :class="entry.index === active ? 'bg-accent text-accent-foreground' : ''"
                      @mousemove="hover(entry.index)"
                      @click="activate(entry.row)"
                    >
                      <FileText v-if="entry.row.kind === 'page'" class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <component :is="entry.row.icon" v-else class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span class="min-w-0 flex-1">
                        <span class="block truncate">
                          <template v-for="(segment, s) in fuzzySegments(entry.row.title, entry.row.ranges)" :key="s">
                            <mark v-if="segment.hit" class="rounded-sm bg-primary/20 text-foreground">{{ segment.text }}</mark>
                            <template v-else>{{ segment.text }}</template>
                          </template>
                        </span>
                        <span v-if="entry.row.meta" class="block truncate text-xs text-muted-foreground">{{ entry.row.meta }}</span>
                      </span>
                    </button>
                  </div>
                </template>
              </div>

              <p v-if="rows.length === 0" class="py-6 text-center text-sm text-muted-foreground">
                {{ t(NO_RESULTS[scope]) }}
              </p>
            </div>
          </div>
        </motion.div>
      </MotionConfig>
    </DialogContent>
  </Dialog>
  <QuickNavAgentDialog
    v-if="selectedAgent"
    :agent="selectedAgent"
    :projects="projectNames"
    :current-page="routeScope.documentId ?? undefined"
    @closed="selectedAgent = null; focusReturn.onCloseAutoFocus($event)"
  />
</template>
