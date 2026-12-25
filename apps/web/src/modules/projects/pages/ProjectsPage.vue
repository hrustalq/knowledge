<script setup lang="ts">
// Projects shell: the third-level rail (search → roster → create) with the
// selected project's settings rendered beside it. The roster is an infinite
// query over the cursor-paginated endpoint, virtualized so a workspace with
// hundreds of projects still renders a screenful of rows.
// Editing needs the `editor` role — the API enforces it, this only hides what
// would 403.
import { useRouteScope } from '@/shared/route-scope'
import { useI18n } from 'vue-i18n'
import { computed, nextTick, ref, watch } from 'vue'
import { RouterLink, RouterView, useRouter } from 'vue-router'
import { useInfiniteQuery, useQueryClient } from '@tanstack/vue-query'
import { useInfiniteScroll, useVirtualList } from '@vueuse/core'
import { Plus } from 'lucide-vue-next'
import type { ListProjectsResponse, ProjectSummary } from '@knowledge/contracts'
import { api, fetchApi } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { errorMessage } from '@/shared/api/errors'
import { usePermission } from '@/stores/permissions'
import { useProjectsStore } from '@/stores/projects'
import { revealStackedPane } from '@/shared/utils/reveal-pane'
import { Autocomplete, type AutocompleteOption } from '@knowledge/ui/autocomplete'
import { Button } from '@knowledge/ui/button'
import { Skeleton } from '@knowledge/ui/skeleton'

const { t } = useI18n()

const canContribute = usePermission('workspace:contribute')
const store = useProjectsStore()
const routeScope = useRouteScope()
const router = useRouter()
const queryClient = useQueryClient()

const PAGE_SIZE = 50
/** Row height must match the markup below — the virtualizer positions by it. */
const ROW_HEIGHT = 36

function listQuery(cursor?: string, search?: string) {
  return {
    workspaceId: getWorkspaceId(),
    limit: PAGE_SIZE,
    ...(cursor ? { cursor } : {}),
    ...(search ? { search } : {}),
  }
}

const roster = useInfiniteQuery({
  queryKey: ['projects', 'rail'],
  initialPageParam: undefined as string | undefined,
  queryFn: async ({ pageParam, signal }) =>
    await api.get('/v1/projects', { query: listQuery(pageParam), signal }),
  getNextPageParam: (last: ListProjectsResponse) => last.nextCursor ?? undefined,
})

const projects = computed<ProjectSummary[]>(() =>
  (roster.data.value?.pages ?? []).flatMap((p) => p.projects),
)

const { list, containerProps, wrapperProps } = useVirtualList(projects, {
  itemHeight: ROW_HEIGHT,
  overscan: 8,
})

useInfiniteScroll(containerProps.ref, async () => { await roster.fetchNextPage() }, {
  distance: ROW_HEIGHT * 4,
  canLoadMore: () => roster.hasNextPage.value && !roster.isFetchingNextPage.value,
})

/**
 * The store backs the sidebar switcher, breadcrumbs and the active marker.
 * Runs after a create or an edit, which the live feed may not have announced yet.
 */
async function reload() {
  await Promise.all([roster.refetch(), store.fetchList({ fresh: true }).catch(() => undefined)])
}

// Server-side search — the picker jumps straight to a project.
async function searchProjects(query: string): Promise<AutocompleteOption[]> {
  const res = await fetchApi(
    queryClient,
    '/v1/projects',
    { query: listQuery(undefined, query.trim() || undefined) },
    { fresh: true },
  )
  return res.projects.map((p) => ({ value: p.projectId, label: p.name, meta: p.documentCount }))
}

const picked = ref<string[]>([])
watch(picked, (ids) => {
  const id = ids[0]
  if (!id) return
  picked.value = []
  void router.push(`/settings/projects/${id}`)
})

/** #1071: below xl (#1046) the rail stacks above the detail, so a pick would otherwise change nothing on screen. */
const detailEl = ref<HTMLElement | null>(null)
watch(
  () => routeScope.projectId,
  (id) => {
    if (id) void nextTick(() => revealStackedPane(detailEl.value))
  },
)
</script>

<template>
  <!-- Bleed out of the settings column's padding so this rail sits flush too -->
  <div class="-mx-4 -my-6 flex min-h-0 flex-1 flex-col lg:-mx-8 xl:flex-row">
    <!-- #1071: cap the stacked rail (below xl, #1046) so the detail stays in view -->
    <div
      class="flex max-h-[40dvh] shrink-0 flex-col border-b bg-background xl:sticky xl:top-0 xl:max-h-none xl:h-[calc(100vh-5.75rem)] xl:w-64 xl:self-start xl:border-b-0 xl:border-r"
    >
      <div class="border-b p-2">
        <Autocomplete
          v-model="picked"
          :label="t('nav.projects')"
          :placeholder="t('project.searchProjects')"
          :multiple="false"
          :load="searchProjects"
          :empty-hint="t('hints.noProjects')"
        />
      </div>

      <div v-if="roster.isPending.value" class="space-y-1.5 p-2">
        <Skeleton v-for="i in 5" :key="i" class="h-8 w-full" />
      </div>
      <!-- A failed roster is not an empty one: "no projects yet" would invite
           creating one that already exists. PageState's block is sized for a
           page, not a 16rem rail, so this is its sentence and retry at rail
           scale. -->
      <div v-else-if="roster.isError.value && projects.length === 0" role="alert" class="space-y-2 p-3 text-xs">
        <p class="font-medium text-destructive">{{ t('page.errorTitle') }}</p>
        <p class="text-muted-foreground">{{ errorMessage(roster.error.value, t) }}</p>
        <Button size="sm" variant="outline" @click="roster.refetch()">{{ t('common.retry') }}</Button>
      </div>
      <p v-else-if="projects.length === 0" class="p-3 text-xs text-muted-foreground">
        {{ t('project.noneYet') }}
      </p>
      <!-- Virtualized roster: the only part of the rail that scrolls. -->
      <div v-else v-bind="containerProps" class="min-h-0 flex-1">
        <ul v-bind="wrapperProps">
          <li v-for="{ data: p } in list" :key="p.projectId">
            <RouterLink
              :to="`/settings/projects/${p.projectId}`"
              class="flex items-center gap-2 px-3 text-sm transition-colors"
              :style="{ height: `${ROW_HEIGHT}px` }"
              :class="routeScope.projectId === p.projectId
                ? 'bg-primary/10 font-medium text-primary'
                : 'text-foreground/80 hover:bg-accent hover:text-foreground'"
            >
              <span
                class="size-1.5 shrink-0 rounded-full"
                :class="p.projectId === store.activeId ? 'bg-primary' : 'bg-muted-foreground/30'"
                :title="p.projectId === store.activeId ? t('projects.active') : undefined"
                :role="p.projectId === store.activeId ? 'img' : undefined"
                :aria-label="p.projectId === store.activeId ? t('projects.active') : undefined"
                :aria-hidden="p.projectId === store.activeId ? undefined : 'true'"
              />
              <span class="min-w-0 flex-1 truncate">{{ p.name }}</span>
              <span class="shrink-0 text-xs text-muted-foreground">{{ p.documentCount }}</span>
            </RouterLink>
          </li>
        </ul>
      </div>

      <!-- Create sits at the foot of the rail, below its own divider. -->
      <div v-if="canContribute" class="mt-auto shrink-0 border-t p-2">
        <Button variant="outline" size="sm" class="w-full justify-start gap-2" as-child>
          <RouterLink to="/projects/new">
            <Plus class="size-4" />
            {{ t('project.new') }}
          </RouterLink>
        </Button>
      </div>
    </div>

    <!-- Pane 3: picking another project replaces only the detail column; the
         roster it was picked from stays put. -->
    <div ref="detailEl" data-kn-pane="3" class="flex min-h-0 min-w-0 flex-1 flex-col px-4 py-6 lg:px-8">
      <RouterView @changed="reload" />
    </div>
  </div>
</template>
