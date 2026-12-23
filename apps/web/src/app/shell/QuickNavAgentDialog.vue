<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { AGENT_RUN_MAX_DOCUMENTS, isConnectorScopedAgent, isPageScopedAgent } from '@knowledge/contracts'
import { Autocomplete } from '@knowledge/ui/autocomplete'
import { Button } from '@knowledge/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@knowledge/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'
import { Textarea } from '@knowledge/ui/textarea'
import { getWorkspaceId } from '@/shared/api/api'
import { useStartAgentRun } from '@/shared/api/agent-runs'
import { apiQueryOptions } from '@/shared/api/queries'
import { usePermission } from '@/stores/permissions'
import { useWorkspacesStore } from '@/stores/workspaces'
import type { ReasoningEffort } from '@knowledge/contracts'
import { EffortPicker } from '@/entities/assistant'
import type { AgentCommand } from './quick-nav'

const props = defineProps<{ agent: AgentCommand; projects: ReadonlyMap<string, string>; currentPage?: string }>()
defineEmits<{ closed: [event: Event] }>()
const { t } = useI18n()
const router = useRouter()
const workspaces = useWorkspacesStore()
const workspaceId = getWorkspaceId()
const workspace = computed(() => workspaces.items.find((item) => item.workspaceId === workspaceId)?.name ?? workspaceId)
const canRun = usePermission('workspace:contribute')
const key = props.agent.key
const pageScoped = isPageScopedAgent(key)
const repositoryScoped = isConnectorScopedAgent(key)
const open = ref(true)
const wholeWorkspace = ref(!pageScoped && !repositoryScoped)
const documentIds = ref<string[]>([])
const connectorId = ref('')
const note = ref('')
const effort = ref<ReasoningEffort | null>(null)
const pending = ref(false)
const launch = useStartAgentRun()

const targets = useQuery({
  ...apiQueryOptions('/v1/ai/agents/{key}/targets', { path: { key }, query: { workspaceId } }),
  enabled: canRun,
  retry: false,
  staleTime: 0,
  gcTime: 0,
})
const repositories = computed(() => targets.data.value?.repositories ?? [])
const pages = computed(() => (targets.data.value?.pages ?? []).map(({ id, title, projectId }) => ({
  value: id,
  label: [title, props.projects.get(projectId)].filter(Boolean).join(' · '),
})))

// Suggest once. A refresh must never replace a deliberate choice or widen the scope.
watch(targets.data, (data) => {
  if (props.currentPage && data?.pages.some((page) => page.id === props.currentPage)) documentIds.value = [props.currentPage]
  if (data?.repositories.length === 1) connectorId.value = data.repositories[0]!.id
}, { once: true })

const tooMany = computed(() => documentIds.value.length > AGENT_RUN_MAX_DOCUMENTS)
const ready = computed(() => {
  if (!canRun.value || pending.value || !targets.isSuccess.value || targets.isFetching.value) return false
  if (repositoryScoped) return repositories.value.some((repo) => repo.id === connectorId.value)
  if (wholeWorkspace.value) return true
  return !tooMany.value && documentIds.value.length > 0 && documentIds.value.every((id) => pages.value.some((page) => page.value === id))
})

async function confirmRun() {
  if (!ready.value) return
  pending.value = true
  try {
    const run = await launch.mutateAsync({
      path: { key },
      body: {
        workspaceId,
        connectorId: repositoryScoped ? connectorId.value : undefined,
        documentIds: pageScoped && !wholeWorkspace.value ? documentIds.value : undefined,
        effort: effort.value ?? undefined,
        note: note.value.trim() || undefined,
      },
    })
    open.value = false
    void router.push(`/agents/runs/${run.id}`)
  } catch {
    pending.value = false
  }
}
</script>

<template>
  <Dialog :open="open" @update:open="(value) => { if (!pending) open = value }">
    <DialogContent :hide-close="pending" class="wrap-anywhere motion-reduce:animate-none" @close-auto-focus="$emit('closed', $event)">
      <DialogHeader>
        <DialogTitle class="pr-6">{{ agent.label }}</DialogTitle>
        <DialogDescription>{{ t('nav.quickNav.launch.workspace', { name: workspace }) }}</DialogDescription>
      </DialogHeader>

      <p v-if="!canRun" role="alert" class="text-sm text-destructive">{{ t('nav.quickNav.launch.denied') }}</p>
      <p v-else-if="targets.isPending.value" role="status" class="text-sm text-muted-foreground">{{ t('common.loading') }}</p>
      <div v-else-if="targets.isError.value" class="space-y-2">
        <p role="alert" class="text-sm text-destructive">{{ targets.error.value?.message }}</p>
        <Button size="sm" variant="outline" @click="targets.refetch()">{{ t('common.retry') }}</Button>
      </div>
      <template v-else>
        <fieldset v-if="pageScoped" class="min-w-0 space-y-3 text-sm" :disabled="pending">
          <legend class="mb-2 font-medium">{{ t('nav.quickNav.launch.scope') }}</legend>
          <div class="flex flex-wrap gap-x-5 gap-y-2">
            <label class="flex min-h-8 items-center gap-2">
              <input v-model="wholeWorkspace" type="radio" name="scope" :value="false" class="accent-primary" />
              {{ t('nav.quickNav.launch.selected') }}
            </label>
            <label class="flex min-h-8 items-center gap-2">
              <input v-model="wholeWorkspace" type="radio" name="scope" :value="true" class="accent-primary" />
              {{ t('nav.quickNav.launch.all') }}
            </label>
          </div>
          <template v-if="!wholeWorkspace">
            <Autocomplete
              v-model="documentIds"
              :label="t('nav.quickNav.pages')"
              :placeholder="t('nav.searchPagesPlaceholder')"
              :options="pages"
              :empty-hint="t('nav.quickNav.launch.noPages')"
              :disabled="pending"
            />
            <p v-if="tooMany" role="alert" class="text-destructive">{{ t('nav.quickNav.launch.limit', { count: AGENT_RUN_MAX_DOCUMENTS }) }}</p>
            <p v-else-if="currentPage && !pages.some((page) => page.value === currentPage)" class="text-muted-foreground">
              {{ t('nav.quickNav.launch.unavailable') }}
            </p>
          </template>
        </fieldset>
        <div v-else-if="repositoryScoped" class="space-y-2 text-sm">
          <p class="font-medium">{{ t('nav.quickNav.launch.repository') }}</p>
          <p v-if="!repositories.length" role="status">{{ t('ai.agents.noRepositories') }}</p>
          <Select v-else v-model="connectorId" :disabled="pending">
            <SelectTrigger class="w-full" :aria-label="t('nav.quickNav.launch.repository')">
              <SelectValue :placeholder="t('connectors.pickConnector')" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem v-for="repo in repositories" :key="repo.id" :value="repo.id">{{ repo.name }}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <p v-else class="text-sm font-medium">{{ t('nav.quickNav.launch.all') }}</p>
        <EffortPicker
          v-model="effort"
          scope="run"
          :levels="targets.data.value?.effortLevels ?? []"
          :inherited="targets.data.value?.effort"
          :disabled="pending"
        />
        <label class="grid gap-2 text-sm">
          {{ t('nav.quickNav.launch.note') }}
          <Textarea v-model="note" :disabled="pending" :maxlength="2000" rows="3" />
        </label>
        <p v-if="launch.error.value" role="alert" class="text-sm text-destructive">{{ launch.error.value.message }}</p>
      </template>

      <DialogFooter>
        <Button type="button" variant="outline" :disabled="pending" @click="open = false">{{ t('common.cancel') }}</Button>
        <Button type="button" :disabled="!ready" @click="confirmRun">{{ pending ? t('nav.quickNav.launch.starting') : t('nav.run') }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
