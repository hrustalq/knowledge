import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useEventListener, useMounted } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import type { AssistantSkillChoices, SkillInstallationSummary, SkillTaskRole } from '@knowledge/contracts'
import { getWorkspaceId } from '@/shared/api/api'
import { api } from '@/shared/api/queries'
import { useAuthStore } from '@/stores/auth'
import { useEventsStore } from '@/stores/events'
import { usePermissionsStore } from '@/stores/permissions'

export interface SkillChoice {
  id: string
  name: string
  scope: SkillInstallationSummary['target']['kind']
  description: string
  roles?: SkillTaskRole[]
  stamp?: string
}

type Target = { agent: string } | {
  threadId?: string
  documentId?: string
  skillProjectId?: string
  shared: boolean
}

async function choices(target: Target, signal: AbortSignal) {
  const workspaceId = getWorkspaceId()
  const entries = new Map<string, SkillInstallationSummary>()
  const legacy: AssistantSkillChoices['skills'] = []
  let offset: string | undefined
  do {
    const query = { workspaceId, offset }
    let page
    if ('agent' in target) {
      page = await api.get('/v1/skills/agent-pins', { query, signal })
    } else {
      const { shared, ...context } = target
      page = await api.get('/v1/assistant/skill-choices', { query: { ...query, ...context }, signal })
      if (page.shared !== shared) throw new Error('Audience changed')
      legacy.push(...page.skills.filter(row => !shared || row.scope !== 'personal'))
    }
    for (const entry of page.installations) {
      if (!entry.enabled || !entry.activeVersionId) continue
      if ('agent' in target && !['workspace', 'built-in'].includes(entry.target.kind)) continue
      if (entry.target.kind === 'personal' && ('agent' in target || target.shared)) continue
      entries.set(entry.installationId, entry)
    }
    offset = page.nextOffset?.toString()
  } while (offset && !signal.aborted)
  return { legacy, entries: [...entries.values()] }
}

// Component-local only. A stale page cannot populate a new audience, even on A → B → A.
export function useSkillChoices(target: () => Target | undefined, clear: () => void) {
  const auth = useAuthStore()
  const permissions = usePermissionsStore()
  const events = useEventsStore()
  const mounted = useMounted()
  const { t } = useI18n()
  const data = shallowRef<Awaited<ReturnType<typeof choices>>>()
  const rows = computed<SkillChoice[]>(() => {
    if (!data.value) return []
    const { legacy, entries } = data.value
    return [...legacy, ...entries.map(entry => ({
      id: entry.installationId, name: entry.name, scope: entry.target.kind, roles: entry.taskRoles,
      stamp: entry.activeVersionId + '/' + entry.activatedAt,
      description: [t('skillLibrary.active') + ' ' + entry.activeVersionId?.slice(0, 8),
        ...entry.taskRoles.map(role => t(`skillLibrary.role.${role}`))].join(' · '),
    }))]
  })
  const pending = ref(false)
  const failed = ref(false)
  let request: AbortController | undefined
  async function refresh() {
    request?.abort()
    const context = target()
    if (!mounted.value || !context || !auth.me || !permissions.grants) return false
    const { signal } = request = new AbortController()
    pending.value = true
    failed.value = false
    try {
      const result = await choices(context, signal)
      if (signal.aborted) return false
      data.value = result
      return true
    } catch {
      if (!signal.aborted) {
        failed.value = true
        clear()
        data.value = undefined
      }
      return false
    } finally {
      if (!signal.aborted) pending.value = false
    }
  }
  function reset() {
    clear()
    data.value = undefined
    failed.value = pending.value = false
    void refresh()
  }
  watch([mounted, computed(target), getWorkspaceId, () => auth.me?.userId, () => permissions.loadedFor,
    () => permissions.grants], reset, { flush: 'sync' })
  watch(() => events.lastEvent, event => {
    if (event?.type === 'permissions.changed' || event?.type === 'acl.changed') reset()
  }, { flush: 'sync' })
  useEventListener('focus', () => { if (!pending.value) void refresh() })
  onScopeDispose(() => request?.abort())
  return { rows, pending, failed, refresh, reset }
}
