<script setup lang="ts">
/**
 * The wizard's reach question (#1782): all workspaces, one workspace, or one
 * workspace plus a default project. It drives the API key's workspace pin (the
 * key step reads it) and the CLI's `--knowledge/--workspace/--project` flags.
 * A project scope is offered only once the workspace has one.
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQueryClient } from '@tanstack/vue-query'
import type { ProjectSummary } from '@knowledge/contracts'
import { Label } from '@knowledge/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'
import { fetchApi } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { useWorkspacesStore } from '@/stores/workspaces'
import { KNOWLEDGE_SCOPES, type KnowledgeScope } from '@/entities/access'
import ChoiceCards from './ChoiceCards.vue'

const props = defineProps<{ legend: string }>()
const knowledge = defineModel<KnowledgeScope>('knowledge', { required: true })
const workspace = defineModel<string | null>('workspace', { required: true })
const project = defineModel<string | null>('project', { required: true })

const { t } = useI18n()
const queryClient = useQueryClient()
const workspaces = useWorkspacesStore()
workspaces.ensureLoaded()

const projects = ref<ProjectSummary[]>([])
const projectsLoaded = ref(false)

/** The workspace scope starts on the one the page is reading, else the first the person belongs to. */
function defaultWorkspace(): string | null {
  const current = getWorkspaceId()
  if (current && workspaces.items.some((w) => w.workspaceId === current)) return current
  return workspaces.items[0]?.workspaceId ?? null
}

watch(
  [knowledge, () => workspaces.items.length],
  ([scope]) => {
    if (scope === 'all') return
    if (!workspace.value || !workspaces.items.some((w) => w.workspaceId === workspace.value)) {
      workspace.value = defaultWorkspace()
    }
  },
  { immediate: true },
)

watch(workspace, async (id, _, onCleanup) => {
  let stale = false
  onCleanup(() => { stale = true })
  project.value = null
  projects.value = []
  projectsLoaded.value = false
  if (!id) return
  const result = await fetchApi(queryClient, '/v1/projects', { query: { workspaceId: id } }).catch(() => null)
  if (stale) return
  projects.value = result?.projects ?? []
  projectsLoaded.value = true
  if (knowledge.value === 'project') project.value = projects.value[0]?.projectId ?? null
})

watch(knowledge, (scope) => {
  if (scope !== 'project') project.value = null
  else if (!project.value) project.value = projects.value[0]?.projectId ?? null
})

const noWorkspaces = computed(() => workspaces.loaded && workspaces.items.length === 0)
const noProjects = computed(() => projectsLoaded.value && projects.value.length === 0)

function blockedFor(v: KnowledgeScope): string | undefined {
  if (v === 'all') return undefined
  if (noWorkspaces.value) return t('connect.wizard.knowledge.noWorkspaces')
  if (v === 'project' && noProjects.value) return t('connect.wizard.knowledge.noProjects')
  return undefined
}

const options = computed(() =>
  KNOWLEDGE_SCOPES.map((v) => {
    const blocked = blockedFor(v)
    return {
      value: v,
      label: t(`connect.wizard.knowledge.options.${v}.label`),
      hint: blocked ?? t(`connect.wizard.knowledge.options.${v}.hint`),
      disabled: !!blocked,
    }
  }),
)

const note = computed(() => {
  if (knowledge.value === 'all') return null
  const workspaceName = workspaces.items.find((w) => w.workspaceId === workspace.value)?.name ?? ''
  const projectName = projects.value.find((p) => p.projectId === project.value)?.name ?? ''
  if (knowledge.value === 'project' && projectName) return t('connect.wizard.knowledge.noteProject', { workspace: workspaceName, project: projectName })
  return t('connect.wizard.knowledge.noteWorkspace', { workspace: workspaceName })
})
</script>

<template>
  <div class="grid min-w-0 gap-5">
    <ChoiceCards v-model="knowledge" name="kn-wiz-knowledge" quiet-legend :legend="props.legend" :options="options" />

    <div v-if="knowledge !== 'all' && !noWorkspaces" class="grid grid-cols-[repeat(auto-fit,minmax(14rem,1fr))] gap-3">
      <div class="flex min-w-0 flex-col gap-1.5">
        <Label for="kn-wiz-knowledge-ws" class="text-xs">{{ t('connect.wizard.knowledge.workspaceLabel') }}</Label>
        <Select :model-value="workspace ?? undefined" @update:model-value="workspace = $event ?? null">
          <SelectTrigger id="kn-wiz-knowledge-ws" class="w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem v-for="w in workspaces.items" :key="w.workspaceId" :value="w.workspaceId">{{ w.name }}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div v-if="knowledge === 'project' && !noProjects" class="flex min-w-0 flex-col gap-1.5">
        <Label for="kn-wiz-knowledge-proj" class="text-xs">{{ t('connect.wizard.knowledge.projectLabel') }}</Label>
        <Select :model-value="project ?? undefined" @update:model-value="project = $event ?? null">
          <SelectTrigger id="kn-wiz-knowledge-proj" class="w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem v-for="p in projects" :key="p.projectId" :value="p.projectId">{{ p.name }}</SelectItem>
          </SelectContent>
        </Select>
      </div>
    </div>

    <p v-if="note" class="kn-measure text-xs text-muted-foreground">{{ note }}</p>
  </div>
</template>
