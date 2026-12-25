<script setup lang="ts">
/**
 * The rail's navigation stack. Two panes, one column of travel.
 *
 * Both panes are absolutely positioned inside a clipped box so they can
 * overlap while they cross, and only one is ever mounted at rest — which is
 * also what keeps the offscreen pane's links out of the tab order. The pane
 * on its way out is marked inert for the few hundred milliseconds both exist.
 *
 * The stack is the only thing that moves. The brand, the workspace switcher
 * and the primary nav above it are the frame, and holding still is their job.
 */
import { memberPath, supportsProject, useRouteScope } from '@/shared/route-scope'
import { onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useDocumentsStore } from '@/stores/documents'
import { useProjectsStore } from '@/stores/projects'
import { useSidebarNavStore } from '@/stores/sidebar-nav'
import SidebarPagesPane from './SidebarPagesPane.vue'
import SidebarProjectsPane from './SidebarProjectsPane.vue'

defineEmits<{ create: [] }>()

const documents = useDocumentsStore()
const projects = useProjectsStore()
const nav = useSidebarNavStore()
const routeScope = useRouteScope()
const route = useRoute()
const router = useRouter()

onMounted(() => {
  if (!projects.loaded) {
    void projects.fetchList().catch(() => {
      /* no project access — the roster stays empty and the pane says so */
    })
  }
  // Fetched even while the roster is showing: the tree is one request and it
  // wants to be there the instant the push lands, not a spinner behind it.
  if (!documents.treeLoaded) void documents.fetchTree()
})

async function open(projectId: string) {
  // Re-entering the project you are already scoped to is pure navigation —
  // no refetch, no route change, just the push.
  if (projectId === projects.activeId) {
    nav.openPages()
    return
  }

  // Navigate first so the editor can refuse a switch with unsaved changes.
  // The successful navigation rescopes the tree, including on Back/Forward.
  const path = memberPath(route.fullPath)
  const destination = !supportsProject(path) || path.startsWith('/documents/') || path.startsWith('/create')
    ? '/documents' : path
  const to = routeScope.projectPath(projectId, destination)
  nav.holdDrawerFor = router.resolve(to).path
  try {
    await router.push(to)
  } finally {
    nav.holdDrawerFor = null
  }
}

/** Both panes coexist mid-transition; the departing one must not take focus. */
function markInert(el: Element) {
  ;(el as HTMLElement).inert = true
}
</script>

<template>
  <!-- The direction rides on the container, not on the transition's name:
       a leaving element keeps the hooks it was rendered with, so a name bound
       to the direction hands the departing pane the previous direction's
       classes. See the pane block in style.css. -->
  <div class="relative mt-4 min-h-0 flex-1 overflow-hidden max-lg:min-h-48" :data-pane-dir="nav.direction">
    <!-- A landed pane (resolved by the roster after mount) swaps without travel. -->
    <Transition name="pane" :css="nav.direction !== 'none'" @leave="markInert">
      <SidebarPagesPane v-if="nav.pane === 'pages'" key="pages" @back="nav.back()" />
      <SidebarProjectsPane
        v-else
        key="projects"
        @open="open"
        @create="$emit('create')"
      />
    </Transition>
  </div>
</template>
