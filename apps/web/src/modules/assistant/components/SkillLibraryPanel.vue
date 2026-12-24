<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { useI18n } from 'vue-i18n'
import { ArrowLeft, ChevronRight, Package, Plus, Settings2 } from 'lucide-vue-next'
import { SKILL_TARGET_KINDS, SKILL_TASK_ROLES, type SkillInstallationSummary, type SkillTarget, type SkillTaskRole } from '@knowledge/contracts'
import { Dialog, DialogTrigger } from '@knowledge/ui/dialog'
import { PageState } from '@knowledge/ui/layout'
import { SelectItem } from '@knowledge/ui/select'
import SkillSelect from './SkillSelect.vue'
import { Button } from '@knowledge/ui/button'
import { api, isApiRequestError } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { useProjectsStore } from '@/stores/projects'
import { useAuthStore } from '@/stores/auth'
import ScriptPolicy from './ScriptPolicy.vue'
import SkillManager from './SkillManager.vue'
import { usePermission, usePermissionsStore } from '@/stores/permissions'
import SkillPackageDetail from './SkillPackageDetail.vue'

const { t } = useI18n()
const projects = useProjectsStore()
const admin = usePermission('workspace:admin')
const auth = useAuthStore()
const permissions = usePermissionsStore()
const managing = ref<'' | 'import' | 'manage'>('')
const project = ref('')
const scope = ref('')
const purpose = ref<SkillTaskRole | ''>('')
const opened = ref('')
const refused = ref(false)
const changed = ref(false)
const query = computed(() => ({
  workspaceId: getWorkspaceId(),
  projectId: project.value || undefined,
  taskRole: purpose.value || undefined,
}))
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
watch([project, purpose, scope], () => { opened.value = '' })
watch(opened, id => { if (id) changed.value = false })
watch([project, purpose], () => { refused.value = false })
watch(() => projects.items, items => {
  if (project.value && !items.some(p => p.projectId === project.value)) project.value = ''
})
watch([getWorkspaceId, () => auth.me?.userId, () => permissions.loadedFor, () => permissions.grants, list.isFetching, forbidden], () => {
  managing.value = ''
  opened.value = ''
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
  <div class="@container space-y-4 text-sm">
    <div v-if="managing" class="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
      <h2 class="font-semibold">{{ t(managing === 'import' ? 'skillInstall.open' : 'skillManage.open') }}</h2>
      <Button size="sm" variant="outline" @click="managing = ''; retry()">
        <ArrowLeft aria-hidden="true" />{{ t('skillInstall.back') }}
      </Button>
    </div>
    <SkillManager v-if="managing" :mode="managing" @unavailable="refused = true" />
    <template v-else>
      <div class="flex flex-wrap items-center justify-between gap-3">
        <p class="min-w-0 flex-[1_1_14rem] text-muted-foreground">{{ t('skillLibrary.subtitle') }}</p>
        <div v-if="!forbidden && list.isSuccess.value && !list.isFetching.value" class="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" :aria-label="t('skillManage.open')" @click="managing = 'manage'">
            <Settings2 aria-hidden="true" />
            <span class="hidden @sm:inline">{{ t('skillManage.open') }}</span>
            <span class="@sm:hidden">{{ t('skillLibrary.manageShort') }}</span>
          </Button>
          <Button size="sm" :aria-label="t('skillInstall.open')" @click="managing = 'import'">
            <Plus aria-hidden="true" />
            <span class="hidden @sm:inline">{{ t('skillInstall.open') }}</span>
            <span class="@sm:hidden">{{ t('skillLibrary.importShort') }}</span>
          </Button>
        </div>
      </div>
      <div class="grid gap-3 @xs:grid-cols-2 @lg:grid-cols-3">
        <SkillSelect v-model="project" :label="t('skillLibrary.project')" :reset-label="t('skillLibrary.allProjects')" class="@xs:col-span-2 @lg:col-span-1">
          <SelectItem v-for="p in projects.items" :key="p.projectId" :value="p.projectId">{{ p.name }}</SelectItem>
        </SkillSelect>
        <SkillSelect v-model="scope" :label="t('skillLibrary.scopeLabel')" :reset-label="t('common.all')">
          <SelectItem v-for="kind in SKILL_TARGET_KINDS" :key="kind" :value="kind">{{ t(`skillLibrary.scope.${kind}`) }}</SelectItem>
        </SkillSelect>
        <SkillSelect v-model="purpose" :label="t('skillLibrary.purpose')" :reset-label="t('common.all')">
          <SelectItem v-for="role in SKILL_TASK_ROLES" :key="role" :value="role">{{ t(`skillLibrary.role.${role}`) }}</SelectItem>
        </SkillSelect>
      </div>
    </template>

    <p v-if="changed" role="alert">{{ t('scriptAccess.changed') }}</p>

    <div v-if="list.isPending.value || list.isFetching.value" role="status">
      <span class="sr-only">{{ t('common.loading') }}</span>
      <PageState state="loading" />
    </div>
    <PageState v-else-if="forbidden || list.isError.value" :state="forbidden ? 'forbidden' : 'error'"
      :title="forbidden ? t('skillLibrary.lost') : t('skillLibrary.failed')" :description="forbidden ? t('skillLibrary.refresh') : undefined" role="alert">
      <template #actions><Button variant="outline" @click="retry">{{ t('common.retry') }}</Button></template>
    </PageState>
    <PageState v-else-if="!managing && !rows.length" state="empty" :icon="Package" :title="t('skillLibrary.empty')" role="status"
      :description="project || scope || purpose ? t('skillLibrary.changeFilters') : t('skillLibrary.noActive')" />
    <ul v-else-if="!managing" class="divide-y border-y">
      <li v-for="row in rows" :key="row.installationId">
        <Dialog :open="opened === row.installationId" @update:open="opened = $event ? row.installationId : ''">
          <DialogTrigger as-child>
            <Button type="button" variant="ghost" class="h-auto w-full justify-start gap-3 px-2 py-3 text-left font-normal whitespace-normal">
              <Package class="size-4 self-start text-muted-foreground @xl:self-center" aria-hidden="true" />
              <span class="grid min-w-0 flex-1 gap-x-4 gap-y-1 wrap-anywhere @xl:grid-cols-[2fr_3fr_auto] @xl:items-center">
                <span>
                  <strong class="block font-medium">{{ row.name }}</strong>
                  <span class="text-xs text-muted-foreground">{{ scopeLabel(row.target) }}</span>
                </span>
                <span class="text-ui">{{ row.taskRoles.map(role => t(`skillLibrary.role.${role}`)).join(' · ') }}</span>
                <span class="text-xs text-muted-foreground @xl:text-right">
                  {{ t('skillLibrary.active') }}
                  <code class="@xl:block">{{ row.activeDigest?.slice(0, 12) }}</code>
                </span>
              </span>
              <ChevronRight class="size-4 text-muted-foreground" aria-hidden="true" />
            </Button>
          </DialogTrigger>
          <SkillPackageDetail v-if="opened === row.installationId" :entry="row" :query="query" :scope="scopeLabel(row.target)"
            @changed="changed = true; retry()" @unavailable="refused = true" />
        </Dialog>
      </li>
    </ul>
    <ScriptPolicy v-if="admin && !managing && !forbidden && list.isSuccess.value && !list.isFetching.value"
      :key="query.workspaceId" @changed="retry" @unavailable="refused = true" />
  </div>
</template>
