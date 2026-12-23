import type { SkillInstallationDetail, SkillTarget, SkillTargetInput } from '@knowledge/contracts'
import { isApiRequestError } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'

export type SkillVersion = NonNullable<SkillInstallationDetail['versions']>[number]
export type InstallationSelection = { installationId: string; versionId?: string; digest?: string }

export function matchesTarget(target: SkillTarget, input: SkillTargetInput, userId?: string) {
  if (target.kind === 'built-in' || target.kind !== input.kind || target.workspaceId !== getWorkspaceId()) return false
  if (target.kind === 'project') return input.kind === 'project' && input.projectId === target.projectId
  return target.kind !== 'personal' || target.ownerId === userId
}

export function accessLost(error: unknown) {
  return isApiRequestError(error) && [401, 403, 404].includes(error.status)
}

export const privateRead = { gcTime: 0, staleTime: 0, retry: false, refetchOnWindowFocus: false }

// Undo the API escape pass only for Vue text nodes. Never parse markup.
export function plain(text: string) {
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&')
}
