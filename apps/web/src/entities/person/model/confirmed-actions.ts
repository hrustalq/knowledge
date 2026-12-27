import {
  CAPABILITY_INTERESTS, isCapabilityId, type ConfirmedActionsResponse, type Locale,
} from '@knowledge/contracts'
import type { ProjectStart } from '@/entities/project'
import type { Op, RequestOptions } from '@/shared/api/client'
import { scopedPath } from '@/shared/route-scope'
import type { Attempt } from './questionnaire'
import type { ReviewAccess } from './recommendation-review'

export const actionsPath = '/v1/me/personalization/attempts/{attemptId}/actions'
export type Submission = NonNullable<RequestOptions<Op<typeof actionsPath, 'post'>>['body']>
type Shared = { name: string; start?: ProjectStart; locale: Locale }
type Choices = {
  personal?: { key: string; value: string }[]
  shared?: Shared
  contents?: Shared
  connections?: Submission['connections']
}

// Closed projection: never send the questionnaire, private explanations,
// credentials or the permission snapshot back as executable instructions.
export function submission(attempt: Attempt, access: ReviewAccess, choices: Choices): Submission {
  const body: Submission = { revision: attempt.revision, workspaceId: access.availability.workspaceId }
  const { personal, shared, contents, connections } = choices
  if (personal) {
    const interests = personal.flatMap(({ key, value }) => {
      const interest = CAPABILITY_INTERESTS.find(item => item === value)
      return isCapabilityId(key) && interest ? [{ capabilityId: key, interest }] : []
    })
    const display = Object.fromEntries(personal.filter(row => ['theme', 'density', 'guidance'].includes(row.key))
      .map(row => [row.key, row.value]))
    body.personal = { profileRevision: access.profileRevision, overrideRevision: access.overrideRevision, interests, ...display }
  }
  if (shared) {
    const { name, start } = shared
    if (!start) body.workspace = { name }
    else {
      body.project = { name, start: start.kind }
      if (start.kind === 'blueprint' && contents) {
        body.project.contents = { key: start.key, locale: contents.locale, reviewedBlueprint: { ...start.entry.blueprint } }
      }
    }
  }
  if (connections?.length) body.connections = connections
  return body
}

export type Result = ConfirmedActionsResponse['actions'][number]

export function linkFor({ action, result }: Result) {
  if (!result) return
  const { workspaceSlug, projectSlug } = result
  if (action === 'project' && !projectSlug) return
  if (!workspaceSlug) {
    if (action === 'personal') return '/settings/profile'
    if (action === 'connected-clients') return '/setup/connect'
    return
  }
  const paths = {
    personal: '/settings/profile', workspace: '/', project: '/', 'connected-clients': '/setup/connect',
    'repository-import': '/settings/connectors', 'web-sources': '/import',
  }
  return scopedPath(workspaceSlug, projectSlug ?? null, paths[action])
}
