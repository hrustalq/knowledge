import { computed } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { pageTrail } from '@/shared/utils/page-trail'
import { useProjectsStore } from '@/stores/projects'
import { getWorkspaceId } from '@/shared/api/api'
import { apiQueryOptions } from '@/shared/api/queries'

// Share the quick navigator's ACL-filtered title index and live invalidations.
// The sidebar's paged list can be filtered, incomplete or in another project.
export function useWorkspacePages(enabled: () => boolean) {
  const projects = useProjectsStore()
  const options = apiQueryOptions('/v1/documents/nav', { query: { workspaceId: getWorkspaceId() } })
  const query = useQuery(computed(() => ({ ...options, enabled: enabled(), staleTime: Infinity })))
  const pages = computed(() => {
    const rows = query.data.value?.pages ?? []
    const names = new Map(projects.items.map(p => [p.projectId, p.name]))
    const byId = new Map(rows.map(p => [p.documentId, p]))
    const counts = new Map<string, number>()
    for (const row of rows) {
      const title = row.title.toLowerCase()
      counts.set(title, (counts.get(title) ?? 0) + 1)
    }
    const labels = new Set<string>()
    return rows.map(p => {
      const project = names.get(p.projectId ?? '')
      const title = p.title.toLowerCase()
      if (counts.get(title) === 1) return { ...p, hint: project }
      const hint = [project, pageTrail(p, byId)].filter(Boolean).join(' · ')
      // Two roots or hidden parents can still leave identical locations.
      const key = JSON.stringify([title, hint])
      if (labels.has(key)) return { ...p, hint: [hint, p.documentId].filter(Boolean).join(' · ') }
      labels.add(key)
      return { ...p, hint: hint || p.documentId }
    })
  })
  return {
    pages,
    loading: query.isPending,
    failed: query.isError,
  }
}
