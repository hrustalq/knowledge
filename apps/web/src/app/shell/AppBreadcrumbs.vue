<script setup lang="ts">
// Breadcrumb strip — its own header layer, stuck right below the topbar.
// Document routes get the tree ancestry; other routes get their section label.
//
// The trail itself is computed in breadcrumbs.ts and handed down, because the
// shell also needs it: whether this strip renders at all is part of how tall
// the chrome above <main> is, and the sub-rails below size themselves against
// that. What stays here is the rendering and the fetching that fills the trail
// in — the composable is deliberately free of side effects so the shell can
// read it without triggering a second load.
import { memberPath, useRouteScope } from '@/shared/route-scope'
import { onMounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink, useRoute } from 'vue-router'
import { ChevronRight, Lock } from 'lucide-vue-next'
import { useDocumentsStore } from '@/stores/documents'
import { useProjectsStore } from '@/stores/projects'
import { useWorkflowsStore } from '@/entities/workflow'
import type { Crumb } from './breadcrumbs'

defineProps<{ crumbs: Crumb[] }>()

const { t } = useI18n()

const routeScope = useRouteScope()
const route = useRoute()
const store = useDocumentsStore()
const projects = useProjectsStore()
const workflows = useWorkflowsStore()

// The sidebar may be collapsed (and unmounted), so make sure the tree loads.
onMounted(() => {
  if (!store.treeLoaded) void store.fetchTree()
  if (!projects.loaded) void projects.fetchList().catch(() => undefined)
  // The last crumb on a builder URL is the workflow's name. The store already
  // de-duplicates this against the document rail's Run button, which wants the
  // same roster.
  if (memberPath(route.path).startsWith('/settings/workflows/')) void workflows.ensureLoaded()
})

/**
 * The tree arrives a level at a time, so a nested page is usually not in it and
 * `pathTo` would answer with nothing. Asking for the trail fills it in, and the
 * crumbs — computed off the tree — follow. The store de-duplicates this against
 * the sidebar, which wants the same trail for the same reason.
 */
watch(
  () => (routeScope.documentId),
  (id) => {
    if (id) void store.revealPath(id)
  },
  { immediate: true },
)
</script>

<template>
  <!-- The row it sits in (`.kn-trail`, the shell's) draws the strip; the trail
       takes what the page's actions leave. -->
  <nav
    :aria-label="t('nav.breadcrumb')"
    class="flex h-full min-w-0 flex-1 items-center text-xs text-muted-foreground"
  >
    <!-- The trail scrolls inside the bar, not the bar itself: its fade masks
         what it covers, and on the bar that would be the solid ground the page
         scrolls under. `leading-6` makes every crumb a 24px target (#645,
         WCAG 2.5.8) inside the 36px row. Ancestors keep their capped width and
         the current page — the heading right below — gives way first, so a
         short label like "Pages" never loses letters. -->
    <div class="kn-scroll-strip flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto">
      <template v-for="(c, i) in crumbs" :key="i">
        <ChevronRight v-if="i > 0" class="size-3 shrink-0" aria-hidden="true" />
        <span
          v-if="c.restricted"
          class="flex max-w-56 shrink-0 items-center gap-1 leading-6 italic"
          :title="t('access.lockedLabel')"
        >
          <Lock class="size-3 shrink-0" aria-hidden="true" />
          <span class="truncate">{{ c.label }}</span>
        </span>
        <RouterLink
          v-else-if="c.to && i < crumbs.length - 1"
          :to="c.to"
          class="max-w-32 shrink-0 truncate leading-6 transition-colors hover:text-foreground lg:max-w-56"
        >
          {{ c.label }}
        </RouterLink>
        <!-- The current crumb keeps a readable floor; ancestors give way first (#1075). -->
        <span v-else class="min-w-16 max-w-56 truncate leading-6 font-medium text-foreground" aria-current="page">{{ c.label }}</span>
      </template>
    </div>
  </nav>
</template>
