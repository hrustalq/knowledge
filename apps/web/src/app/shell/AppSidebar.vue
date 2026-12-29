<script setup lang="ts">
// Left navigation rail: brand, workspace switcher, primary nav, and the
// Projects → Pages navigation stack (Confluence-style space sidebar).
import { memberPath, useRouteScope } from '@/shared/route-scope'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { Columns3, BookMarked, ChevronRight, Inbox, Library } from 'lucide-vue-next'
import { SwitcherCreateDialog } from '@/modules/projects'
import { Collapse } from '@knowledge/ui/collapse'
import { usePermission } from '@/stores/permissions'
import { useAuthStore } from '@/stores/auth'
import { useFeaturesStore } from '@/stores/features'
import { useLayoutStore } from '@/stores/layout'
import ScopeSwitcher from './ScopeSwitcher.vue'
import SidebarPanes from './SidebarPanes.vue'
import SidebarResizeHandle from './SidebarResizeHandle.vue'
import SidebarNavLink from './SidebarNavLink.vue'
import { HOME_NAV, KNOWLEDGE_NAV, NAV_CURRENT, NAV_IDLE, NOTES_NAV, PRIMARY_NAV, SETTINGS_NAV, type NavItem } from './nav'

const { t } = useI18n()
const isWorkspaceAdmin = usePermission('workspace:admin')
const features = useFeaturesStore()
// The notes row is the person's own library or the workspace's recordings,
// whichever is available: `/notes` is the merged page (#1596), so the row is
// drawn when `/me` reports `notesEnabled` or the workspace runs `memos` — never
// from a single switch (docs/features/88 § Auth).
const auth = useAuthStore()
const notesNav = computed(() => auth.me?.notesEnabled === true || features.isOn('memos'))

const route = useRoute()
const router = useRouter()
const scope = useRouteScope()

// The workspace create dialog is owned here; a new project is the
// /projects/new wizard (#716), carrying whatever was typed into the filter.
const creating = ref<'workspace' | null>(null)
const seedName = ref('')

// Loaded on first open and kept after, so closing still animates: its steps,
// pickers and member search are not what a first load needs (#279).
const createMounted = ref(false)
watch(creating, (kind) => {
  if (kind) createMounted.value = true
})

function openCreate(kind: 'workspace' | 'project', query = '') {
  if (kind === 'project') {
    void router.push({ path: '/projects/new', query: query.trim() ? { name: query.trim() } : {} })
    return
  }
  seedName.value = query
  creating.value = kind
}


/** A link to a section the workspace switched off (#604) is not drawn. */
const shown = (list: NavItem[]) =>
  list.filter((l) => (!l.feature || features.isOn(l.feature)) && (!l.workspaceAdmin || isWorkspaceAdmin.value))

// A direct workspace's merge requests are proposals from agents and captures (#958): same route, its own name.
const links = computed(() =>
  shown(PRIMARY_NAV).map((l) => (l.to === '/merge-requests' && features.proposalsOnly ? { ...l, labelKey: 'nav.proposals', icon: Inbox } : l)),
)
const knowledgeLinks = computed(() => shown(KNOWLEDGE_NAV))

// Closed until you open it or land on one of its pages, then kept for the
// session (the layout store is serialized with SSR, so both sides agree).
const layout = useLayoutStore()
const inKnowledge = computed(() => knowledgeLinks.value.some((l) => memberPath(route.path).startsWith(l.to)))
const knowledgeOpen = computed(() => layout.isSubRailOpen('nav.knowledge', false))
watch(inKnowledge, (inside) => {
  if (inside) layout.setSubRailOpen('nav.knowledge', true)
}, { immediate: true })
</script>

<template>
  <!-- Width comes from the shell (`--kn-rail-w`), not from here: the rail, the
       spacer that closes beside it and the drawer that borrows it all have to
       agree on one number, and the store is where that number is clamped. -->
  <!-- #1041: in the drawer on a short viewport (phone landscape, 200% text)
       the frame above the panes takes the whole height, so the drawer
       scrolls as one and the panes keep a usable minimum below it. -->
  <aside class="border-sidebar-border bg-sidebar text-sidebar-foreground relative flex h-full w-full shrink-0 flex-col border-r max-lg:overflow-x-hidden max-lg:overflow-y-auto">
    <div class="pt-4 pb-3">
      <RouterLink to="/" class="flex items-center gap-2 px-4">
        <span class="bg-primary text-primary-foreground grid size-7 shrink-0 place-items-center rounded-md">
          <Library class="size-4" />
        </span>
        <span class="font-display text-base font-bold tracking-tight">{{ t('nav.brand') }}</span>
      </RouterLink>
      <ScopeSwitcher @create="openCreate" />
    </div>

    <nav class="space-y-px px-2" :aria-label="t('nav.primary')">
      <SidebarNavLink :item="HOME_NAV" />
      <RouterLink
        v-if="scope.projectId"
        :to="scope.projectPath(scope.projectId, '/board')"
        class="flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm"
        :class="memberPath(route.path) === '/board' ? NAV_CURRENT : NAV_IDLE"
      >
        <Columns3 class="size-4" /> {{ t('board.title') }}
      </RouterLink>
      <!-- The person's own library, and its recordings tab: drawn when `/me`
           says notes are on or the workspace runs recordings, because every
           notes route answers 404 otherwise. -->
      <SidebarNavLink v-if="notesNav" :item="NOTES_NAV" />

      <template v-if="knowledgeLinks.length">
        <button
          type="button"
          class="flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm transition-colors"
          :class="inKnowledge && !knowledgeOpen ? NAV_CURRENT : NAV_IDLE"
          :aria-expanded="knowledgeOpen"
          @click="layout.setSubRailOpen('nav.knowledge', !knowledgeOpen)"
        >
          <BookMarked class="size-4 shrink-0" />
          <span class="min-w-0 flex-1 truncate">{{ t('nav.knowledgeBase') }}</span>
          <ChevronRight
            class="text-muted-foreground size-3.5 shrink-0 transition-transform motion-reduce:transition-none"
            :class="knowledgeOpen ? 'rotate-90' : ''"
            aria-hidden="true"
          />
        </button>
        <Collapse :open="knowledgeOpen">
          <div class="space-y-px pt-px">
            <SidebarNavLink v-for="l in knowledgeLinks" :key="l.to" :item="l" nested />
          </div>
        </Collapse>
      </template>

      <SidebarNavLink v-for="l in links" :key="l.to" :item="l" />
      <SidebarNavLink :item="SETTINGS_NAV" />
    </nav>

    <SidebarPanes @create="openCreate('project')" />

    <SidebarResizeHandle />

    <SwitcherCreateDialog
      v-if="createMounted"
      :kind="creating"
      :initial-name="seedName"
      @update:kind="creating = $event"
    />
  </aside>
</template>
