import { computed } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { mergeRequestNumber, type ListWorkspaceMergeRequestsResponse } from '@knowledge/contracts'
import { getWorkspaceId } from '@/shared/api/api'
import { apiQueryOptions } from '@/shared/api/queries'

/** Resolve an assistant reference with the current viewer's access. */
export function useMergeRequestSummary(number: () => number) {
  const valid = computed(() => Number.isInteger(number()) && !!mergeRequestNumber(String(number())))
  const lookup = useQuery(computed(() => ({
    ...apiQueryOptions('/v1/merge-requests', { query: { workspaceId: getWorkspaceId(), search: `!${number()}` } }),
    enabled: valid.value,
    staleTime: 0,
  })))
  const summary = computed(() => (lookup.data.value as ListWorkspaceMergeRequestsResponse | undefined)
    ?.mergeRequests.find((row) => row.number === number()))
  return { valid, lookup, summary }
}
