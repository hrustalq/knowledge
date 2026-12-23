import { computed } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import type { AssistantMessageInfo } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import type { ChatReference } from './chat-references'

// One viewer-scoped lookup per transcript, shared with the pickers. A saved
// ID alone never supplies a title or a link to a page the reader cannot see.
export function useChatReferences(messages: () => AssistantMessageInfo[]) {
  const query = { workspaceId: getWorkspaceId() }
  const pages = useQuery(computed(() => ({
    ...apiQueryOptions('/v1/documents/nav', { query }),
    enabled: messages().some(m => m.documentRefs?.length),
    staleTime: Infinity,
  })))
  const skills = useQuery(computed(() => ({
    ...apiQueryOptions('/v1/ai/skills', { query }),
    enabled: messages().some(m => m.skillIds?.length),
  })))
  const titles = computed(() => new Map(pages.data.value?.pages.map(page => [page.documentId, page.title])))
  const names = computed(() => new Map(skills.data.value?.skills.map(skill => [skill.id, skill.name])))

  return function referencesFor(message: AssistantMessageInfo) {
    const refs: ChatReference[] = []
    for (const id of message.documentRefs ?? []) {
      const label = titles.value.get(id)
      if (label) refs.push({ kind: 'page', id, label })
    }
    for (const id of message.skillIds ?? []) {
      const label = names.value.get(id)
      if (label) refs.push({ kind: 'skill', id, label })
    }
    return refs
  }
}
