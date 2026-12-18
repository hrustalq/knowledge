import { computed, toValue, type MaybeRefOrGetter } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import type { ListWorkspaceMembersResponse, WorkspaceMemberEntry } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { actorLabel } from './actor'

/**
 * Workspace-member lookup shared by the MR and recording surfaces (names +
 * avatars for user ids). Takes the resource's own workspace id where the
 * resource may be filed outside the shell's selection — a note is owner-scoped
 * and may name any workspace it can read. With no argument it reads the
 * current workspace exactly as before, and a null id disables the lookup
 * rather than asking for a workspace that does not exist.
 */
export function useMembers(workspaceId?: MaybeRefOrGetter<string | null | undefined>) {
  const id = computed(() => (workspaceId === undefined ? getWorkspaceId() : (toValue(workspaceId) ?? null)))
  const query = useQuery(computed(() => ({
    ...apiQueryOptions('/v1/workspaces/{id}/members', { path: { id: id.value ?? getWorkspaceId() } }),
    enabled: id.value !== null,
  })))
  const members = computed(
    () => (query.data.value as ListWorkspaceMembersResponse | undefined)?.members ?? [],
  )
  const byId = computed(() => new Map(members.value.map((m) => [m.userId, m])))

  function memberOf(id: string | null | undefined): WorkspaceMemberEntry | undefined {
    return id ? byId.value.get(id) : undefined
  }
  function nameOf(id: string | null | undefined): string {
    return memberOf(id)?.displayName ?? actorLabel(id)
  }
  return { members, byId, memberOf, nameOf, query }
}
