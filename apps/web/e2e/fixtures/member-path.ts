import type { APIRequestContext } from '@playwright/test'
import type { ListProjectsResponse, ListWorkspacesResponse } from '@knowledge/contracts'
import { API, WORKSPACE } from './editor-ai-panel'

/** Use the same scoped URL on the first render, reload and in a new tab. */
export async function memberPrefix(request: APIRequestContext, workspaceId: string, projectId?: string) {
  const [roster, projects] = await Promise.all([
    request.get(API + '/v1/workspaces', { failOnStatusCode: true }),
    request.get(API + '/v1/projects?workspaceId=' + workspaceId, { failOnStatusCode: true }),
  ])
  const { workspaces } = await roster.json() as ListWorkspacesResponse
  const { projects: items } = await projects.json() as ListProjectsResponse
  const workspace = workspaces.find(w => w.workspaceId === workspaceId)?.slug ?? (workspaceId === WORKSPACE ? '~demo' : null)
  const project = projectId ? items.find(p => p.projectId === projectId) : null
  if (!workspace || (projectId && !project)) throw new Error('Missing fixture workspace or project')
  return '/' + encodeURIComponent(workspace) + (project ? '/' + encodeURIComponent(project.slug) : '')
}
