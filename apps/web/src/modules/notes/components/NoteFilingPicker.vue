<script setup lang="ts">
/**
 * The one workspace → project control a note has (#1454, docs/features/88 §
 * Changes 3): the create dialog and the file action both use this component, so
 * the two doors cannot disagree about what a filing body means.
 *
 * Workspaces are the **roster** (`useWorkspacesStore().items`, which carries
 * names) — `auth.me.memberships` lists the same ids without them. Projects are
 * that workspace's roster (`GET /v1/projects?workspaceId=`, readable to a
 * viewer), and the query runs only once a workspace is chosen: the list this
 * must not reuse is `stores/projects`, which is the *active* workspace's.
 *
 * Filing is optional and never rewritten on mount. A note may be filed to a
 * workspace the roster no longer lists (the owner left it) or to a project the
 * list withholds (a restricted one): both read as the current filing under a
 * neutral label, and only a deliberate pick emits a change.
 */
import { computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import type { ListProjectsResponse, ProjectSummary } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { useWorkspacesStore } from '@/stores/workspaces'
import { Button } from '@knowledge/ui/button'
import { Label } from '@knowledge/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'
import type { NoteFiling } from '../model/note-create'

const filing = defineModel<NoteFiling>({ required: true })
const props = withDefaults(
  defineProps<{
    disabled?: boolean
    /** Names the two labels, so two pickers on one page cannot claim the same id. */
    idPrefix?: string
  }>(),
  { disabled: false, idPrefix: 'note-filing' },
)

const { t } = useI18n()
const workspaces = useWorkspacesStore()
onMounted(() => workspaces.ensureLoaded())

/** Radix refuses an empty option value; this is the repo's own sentinel for "none". */
const NONE = '__none'

const workspaceId = computed(() => filing.value.workspaceId)
const projectId = computed(() => filing.value.projectId)

/* -------------------------------------------------------------- projects */

const projectsQuery = useQuery(
  computed(() => ({
    // The param is required by the route's own type; the query never runs while
    // no workspace is chosen (`enabled`), so the placeholder is never sent.
    ...apiQueryOptions('/v1/projects', { query: { workspaceId: workspaceId.value ?? '' } }),
    enabled: workspaceId.value !== null,
  })),
)
const projects = computed<readonly ProjectSummary[]>(
  () => (projectsQuery.data.value as ListProjectsResponse | undefined)?.projects ?? [],
)

/* --------------------------------------------------------------- options */

/**
 * The roster, plus the note's own workspace or project when that read does not
 * list it — a workspace the owner left, a project the caller may not name. The
 * extra row is labelled neutrally and is the *current* filing, never a rewrite:
 * the note stays where it is until the person picks something else.
 */
const workspaceOptions = computed(() => {
  const options = workspaces.items.map((workspace) => ({ value: workspace.workspaceId, label: workspace.name }))
  const current = workspaceId.value
  if (current && !options.some((option) => option.value === current)) {
    options.unshift({ value: current, label: t('notes.filing.unlistedWorkspace') })
  }
  return options
})

const projectOptions = computed(() => {
  const options = projects.value.map((project) => ({ value: project.projectId, label: project.name }))
  const current = projectId.value
  if (current && !options.some((option) => option.value === current)) {
    options.unshift({ value: current, label: t('notes.filing.unlistedProject') })
  }
  return options
})

function pickWorkspace(value: string) {
  // The project does not follow a workspace: it lives in one, and carrying it
  // into another would be the incoherent pair the API refuses.
  filing.value = { workspaceId: value === NONE ? null : value, projectId: null }
}

function pickProject(value: string) {
  filing.value = { ...filing.value, projectId: value === NONE ? null : value }
}
</script>

<template>
  <div class="grid gap-4 sm:grid-cols-2">
    <div class="space-y-1.5">
      <Label :for="`${idPrefix}-workspace`">{{ t('notes.filing.workspace') }}</Label>
      <Select :model-value="workspaceId ?? NONE" :disabled="disabled" @update:model-value="pickWorkspace(String($event))">
        <SelectTrigger :id="`${idPrefix}-workspace`" class="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem :value="NONE">{{ t('notes.filing.none') }}</SelectItem>
          <SelectItem v-for="option in workspaceOptions" :key="option.value" :value="option.value">
            {{ option.label }}
          </SelectItem>
        </SelectContent>
      </Select>
    </div>

    <div class="space-y-1.5">
      <Label :for="`${idPrefix}-project`">{{ t('notes.filing.project') }}</Label>
      <Select
        :model-value="projectId ?? NONE"
        :disabled="disabled || workspaceId === null"
        @update:model-value="pickProject(String($event))"
      >
        <SelectTrigger :id="`${idPrefix}-project`" class="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem :value="NONE">{{ t('notes.filing.noProject') }}</SelectItem>
          <SelectItem v-for="option in projectOptions" :key="option.value" :value="option.value">
            {{ option.label }}
          </SelectItem>
        </SelectContent>
      </Select>
      <p v-if="projectsQuery.isError.value" class="text-muted-foreground flex flex-wrap items-center gap-1 text-xs">
        {{ t('notes.filing.projectsFailed', { error: errorMessage(projectsQuery.error.value, t) }) }}
        <Button variant="link" size="sm" class="h-auto p-0 text-xs" @click="projectsQuery.refetch()">
          {{ t('common.retry') }}
        </Button>
      </p>
      <p v-else class="text-muted-foreground text-xs">{{ t('notes.filing.hint') }}</p>
    </div>
  </div>
</template>
