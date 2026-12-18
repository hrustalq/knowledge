import { computed } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { useProjectsStore } from '@/stores/projects'
import { getWorkspaceId } from '@/shared/api/api'
import { apiQueryOptions } from '@/shared/api/queries'

// Share the quick navigator's ACL-filtered title index and live invalidations.
// The sidebar's paged list can be filtered, incomplete or in another project.
export function useWorkspacePages(enabled: () => boolean) {
  const projects = useProjectsStore()
  const options = apiQueryOptions('/v1/documents/nav', { query: { workspaceId: getWorkspaceId() } })
  const query = useQuery(computed(() => ({ ...options, enabled: enabled(), staleTime: Infinity })))
  return {
    projectNames: computed(() => new Map(projects.items.map(p => [p.projectId, p.name]))),
    pages: computed(() => query.data.value?.pages ?? []),
    loading: query.isPending,
    failed: query.isError,
  }
}
