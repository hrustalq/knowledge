import type { HomeWidget } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'

/** SSR reads the default. A browser layout only needs another read for widgets outside it. */
export function homeQuery(missing?: HomeWidget[]) {
  const path = { id: getWorkspaceId() }
  if (!missing?.length) return apiQueryOptions('/v1/workspaces/{id}/home', { path })
  return apiQueryOptions('/v1/workspaces/{id}/home', { path, query: { widgets: missing.join(',') } })
}
