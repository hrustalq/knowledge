<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { useI18n } from 'vue-i18n'
import { ChevronDown, ChevronRight } from 'lucide-vue-next'
import { SKILL_TARGET_KINDS, SKILL_TASK_ROLES, type SkillInstallationSummary, type SkillTarget, type SkillTaskRole } from '@knowledge/contracts'
import { PageHeader, PageState } from '@knowledge/ui/layout'
import { Button } from '@knowledge/ui/button'
import { api, isApiRequestError } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { useProjectsStore } from '@/stores/projects'
import { useAuthStore } from '@/stores/auth'
import ScriptPolicy from '../components/ScriptPolicy.vue'
import SkillManager from '../components/SkillManager.vue'
import { usePermission, usePermissionsStore } from '@/stores/permissions'
import SkillPackageDetail from '../components/SkillPackageDetail.vue'

const { t } = useI18n()
const projects = useProjectsStore()
const admin = usePermission('workspace:admin')
const auth = useAuthStore()
const permissions = usePermissionsStore()
const managing = ref<'' | 'import' | 'manage'>('')
const project = ref('')
const scope = ref('')
const purpose = ref<SkillTaskRole | ''>('')
const expanded = ref('')
const refused = ref(false)
const changed = ref(false)
const query = computed(() => ({
  workspaceId: getWorkspaceId(),
  projectId: project.value || undefined,
  taskRole: purpose.value || undefined,
}))
const field = 'mt-1 h-9 w-full rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-ring focus-visible:ring-3'

const list = useQuery(computed(() => ({
  queryKey: ['/v1/skills/installations', query.value],
  enabled: !import.meta.env.SSR,
  gcTime: 0,
  refetchOnWindowFocus: !managing.value,
  retry: false,
  queryFn: async ({ signal }: { signal: AbortSignal }) => {
    const params = query.value
    const entries = new Map<string, SkillInstallationSummary>()
    let offset: string | undefined
    do {
      const page = await api.get('/v1/skills/installations', { query: { ...params, offset }, signal })
      for (const entry of page.installations) entries.set(entry.installationId, entry)
      offset = page.nextOffset?.toString()
    } while (offset)
    return [...entries.values()]
  },
})))
const rows = computed(() => (list.data.value ?? []).filter(row => !scope.value || row.target.kind === scope.value))
const forbidden = computed(() => {
  const error = list.error.value
  return refused.value || (isApiRequestError(error) && [401, 403].includes(error.status))
})

// Permission invalidation also refetches the list. Unmount private detail and
// abort previews immediately, including while a fresh roster is pending.
watch([project, purpose, scope], () => { expanded.value = '' })
watch(expanded, id => { if (id) changed.value = false })
watch([project, purpose], () => { refused.value = false })
watch(() => projects.items, items => {
  if (project.value && !items.some(p => p.projectId === project.value)) project.value = ''
})
watch([getWorkspaceId, () => auth.me?.userId, () => permissions.loadedFor, () => permissions.grants, list.isFetching, forbidden], () => {
  managing.value = ''
  expanded.value = ''
})
function retry() {
  refused.value = false
  void list.refetch()
}
function scopeLabel(target: SkillTarget) {
  const label = t(`skillLibrary.scope.${target.kind}`)
  if (target.kind !== 'project') return label
  const name = projects.items.find(p => p.projectId === target.projectId)?.name
  return label + ' · ' + (name || target.projectId)
}
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('skillLibrary.title')" :subtitle="t(managing === 'manage' ? 'skillManage.open' : managing ? 'skillInstall.open' : 'skillLibrary.subtitle')">
      <template v-if="!forbidden" #actions>
        <div v-if="list.isSuccess.value && !list.isFetching.value" class="flex flex-wrap gap-2">
          <Button v-if="managing" variant="outline" @click="managing = ''; retry()">{{ t('skillInstall.back') }}</Button>
          <template v-else>
            <Button variant="outline" @click="managing = 'manage'; expanded = ''">{{ t('skillManage.open') }}</Button>
            <Button @click="managing = 'import'; expanded = ''">{{ t('skillInstall.open') }}</Button>
          </template>
        </div>
        <RouterLink v-if="admin" to="/settings/ai/skills" class="rounded-sm text-ui text-primary hover:underline outline-none focus-visible:border-ring focus-visible:ring-ring focus-visible:ring-3">
          {{ t('skillLibrary.manage') }}
        </RouterLink>
      </template>
    </PageHeader>

    <SkillManager v-if="managing" :mode="managing" @unavailable="refused = true" />
    <div v-else class="grid gap-3 text-ui sm:grid-cols-3">
      <label class="min-w-0">{{ t('skillLibrary.project') }}
        <select v-model="project" :class="field">
          <option value="">{{ t('skillLibrary.allProjects') }}</option>
          <option v-for="p in projects.items" :key="p.projectId" :value="p.projectId">{{ p.name }}</option>
        </select>
      </label>
      <label class="min-w-0">{{ t('skillLibrary.scopeLabel') }}
        <select v-model="scope" :class="field">
          <option value="">{{ t('common.all') }}</option>
          <option v-for="kind in SKILL_TARGET_KINDS" :key="kind" :value="kind">{{ t(`skillLibrary.scope.${kind}`) }}</option>
        </select>
      </label>
      <label class="min-w-0">{{ t('skillLibrary.purpose') }}
        <select v-model="purpose" :class="field">
          <option value="">{{ t('common.all') }}</option>
          <option v-for="role in SKILL_TASK_ROLES" :key="role" :value="role">{{ t(`skillLibrary.role.${role}`) }}</option>
        </select>
      </label>
    </div>

    <ScriptPolicy v-if="admin && !managing && !forbidden && list.isSuccess.value && !list.isFetching.value"
      :key="query.workspaceId" @changed="retry" @unavailable="refused = true" />
    <p v-if="changed" role="alert">{{ t('scriptAccess.changed') }}</p>

    <div v-if="list.isPending.value || list.isFetching.value" role="status">
      <span class="sr-only">{{ t('common.loading') }}</span>
      <PageState state="loading" />
    </div>
    <PageState v-else-if="forbidden || list.isError.value" :state="forbidden ? 'forbidden' : 'error'"
      :title="forbidden ? t('skillLibrary.lost') : t('skillLibrary.failed')" :description="forbidden ? t('skillLibrary.refresh') : undefined" role="alert">
      <template #actions><Button variant="outline" @click="retry">{{ t('common.retry') }}</Button></template>
    </PageState>
    <PageState v-else-if="!managing && !rows.length" state="empty" :title="t('skillLibrary.empty')" role="status"
      :description="project || scope || purpose ? t('skillLibrary.changeFilters') : t('skillLibrary.noActive')" />
    <ul v-else-if="!managing" class="divide-y border-y">
      <li v-for="row in rows" :key="row.installationId">
        <button type="button" class="flex w-full items-center gap-3 rounded-sm border border-transparent px-2 py-3 text-left hover:bg-muted/60 outline-none focus-visible:border-ring focus-visible:ring-ring focus-visible:ring-3"
          :aria-expanded="expanded === row.installationId" @click="expanded = expanded === row.installationId ? '' : row.installationId">
          <component :is="expanded === row.installationId ? ChevronDown : ChevronRight" aria-hidden="true" class="size-4 shrink-0 text-muted-foreground" />
          <span class="grid min-w-0 flex-1 gap-x-4 gap-y-1 text-ui [overflow-wrap:anywhere] sm:grid-cols-[2fr_3fr_auto] sm:items-center">
            <span>
              <strong class="block text-sm font-semibold">{{ row.name }}</strong>
              <span class="text-muted-foreground">{{ scopeLabel(row.target) }}</span>
            </span>
            <span>{{ row.taskRoles.map(role => t(`skillLibrary.role.${role}`)).join(' · ') }}</span>
            <span class="text-xs text-muted-foreground sm:text-right">
              {{ t('skillLibrary.active') }}
              <code class="sm:block">{{ row.activeDigest?.slice(0, 12) }}</code>
            </span>
          </span>
        </button>
        <SkillPackageDetail v-if="expanded === row.installationId" :entry="row" :query="query" @changed="changed = true; retry()" @unavailable="refused = true" />
      </li>
    </ul>
  </div>
</template>
