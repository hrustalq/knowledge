<script setup lang="ts">
// Skills: instruction packs merged into the assistant's system prompt when a
// trigger word matches the user's message, or when picked in the composer.
// A `repo` skill was imported from a repository's guidance file (#70): it
// carries its provenance, and an upstream change waits here for Accept.
import { useI18n } from 'vue-i18n'
import { computed, ref } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import { GitBranch, GitCompareArrows, Plus, Sparkles, Trash2 } from 'lucide-vue-next'
import type { AiSkillSummary, CompareResponse } from '@knowledge/contracts'
import { apiQueryOptions, useApiMutation } from '@/shared/api/queries'
import { useProjectsStore } from '@/stores/projects'
import { getWorkspaceId } from '@/shared/api/api'
import { lineDiff } from '@/core/line-diff'
import { DiffView } from '@/entities/document'
import SkillHistoryDialog from './SkillHistoryDialog.vue'
import SkillAudience from './SkillAudience.vue'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { Checkbox } from '@knowledge/ui/checkbox'
import { Input } from '@knowledge/ui/input'
import { Skeleton } from '@knowledge/ui/skeleton'
import { Textarea } from '@knowledge/ui/textarea'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@knowledge/ui/alert-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@knowledge/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@knowledge/ui/table'
import { AiEmptyState } from '@knowledge/ui/empty-state'

const { t } = useI18n()

defineProps<{ canManage: boolean }>()

const projects = useProjectsStore()
const skillProject = ref<string | null>(null)
const workspaceId = getWorkspaceId()
const historyId = ref<string>()
const query = useQuery({
  ...apiQueryOptions('/v1/ai/skills', { query: { workspaceId } }),
  staleTime: 0,
  gcTime: 0,
})
const skills = computed(() => query.data.value?.skills ?? [])

const historySkill = computed(() => skills.value.find(skill => skill.id === historyId.value))

const invalidates = () => [['/v1/ai/skills']]
const createSkill = useApiMutation('post', '/v1/ai/skills', { invalidates })
const updateSkill = useApiMutation('patch', '/v1/ai/skills/{id}', { invalidates })
const deleteSkill = useApiMutation('delete', '/v1/ai/skills/{id}', { invalidates })
const acceptUpstream = useApiMutation('post', '/v1/ai/skills/{id}/accept-upstream', { invalidates })

// The upstream review: the live instructions against the pending text, as the
// same DiffView a revision comparison is (core/line-diff.ts).
const reviewing = ref<AiSkillSummary | null>(null)
const reviewCompare = computed<CompareResponse | null>(() => {
  const skill = reviewing.value
  if (!skill?.pendingInstructions) return null
  const { hunks, additions, deletions } = lineDiff(skill.instructions, skill.pendingInstructions)
  const side = (label: string, n: number) => ({ revisionId: `${skill.id}@${label}`, revisionNumber: n, branch: null, contentHash: null })
  return {
    documentId: '',
    from: side('live', 1),
    to: side('upstream', 2),
    comparisonMode: 'direct',
    mergeBaseRevisionId: null,
    summary: { additions, deletions },
    hunks,
    structural: null,
    semantic: null,
  }
})

async function accept(skill: AiSkillSummary) {
  try {
    await acceptUpstream.mutateAsync({ path: { id: skill.id } })
    toast.success(t('ai.skills.acceptedUpstream'))
    reviewing.value = null
  } catch (e) {
    toast.error((e as Error).message)
  }
}

function sourceLabel(skill: AiSkillSummary): string {
  return skill.sourceConnectorName
    ? t('ai.skills.repoSource', { connector: skill.sourceConnectorName, path: skill.sourcePath ?? '' })
    : t('ai.skills.repoSourceGone', { path: skill.sourcePath ?? '' })
}

const open = ref(false)
const editing = ref<AiSkillSummary | null>(null)
const form = ref({ name: '', description: '', instructions: '', triggers: '', enabled: true })

function openNew() {
  skillProject.value = null
  editing.value = null
  form.value = { name: '', description: '', instructions: '', triggers: '', enabled: true }
  open.value = true
}

function openEdit(skill: AiSkillSummary) {
  editing.value = skill
  form.value = {
    name: skill.name,
    description: skill.description,
    instructions: skill.instructions,
    triggers: skill.triggers.join(', '),
    enabled: skill.enabled,
  }
  open.value = true
}

async function submit() {
  const f = form.value
  const triggers = f.triggers
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
  const body = {
    name: f.name.trim(),
    description: f.description.trim(),
    instructions: f.instructions,
    triggers,
    enabled: f.enabled,
  }
  try {
    if (editing.value) {
      await updateSkill.mutateAsync({ path: { id: editing.value.id }, body })
      toast.success(t('ai.skillUpdated'))
    } else {
      const projectId = skillProject.value ?? undefined
      await createSkill.mutateAsync({ body: { workspaceId, projectId, ...body } })
      toast.success(t('ai.skillCreated'))
    }
    open.value = false
  } catch (e) {
    toast.error((e as Error).message)
  }
}

async function toggle(skill: AiSkillSummary, enabled: boolean) {
  try {
    await updateSkill.mutateAsync({ path: { id: skill.id }, body: { enabled } })
  } catch (e) {
    toast.error((e as Error).message)
  }
}

/** Deleting is immediate and has no undo, so the bin asks first. */
const removing = ref<AiSkillSummary | null>(null)

async function remove(skill: AiSkillSummary) {
  removing.value = null
  try {
    await deleteSkill.mutateAsync({ path: { id: skill.id } })
    toast.success(t('ai.deletedNamed', { name: skill.name }))
  } catch (e) {
    toast.error((e as Error).message)
  }
}
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-3 border-b pb-3">
      <p class="text-muted-foreground text-sm">
        <template v-if="skills.length">
          {{ t('ai.enabledOfTotal', { enabled: skills.filter((s) => s.enabled).length, total: skills.length }) }}
        </template>
        <template v-else>{{ t('ai.instructionsFollowed') }}</template>
      </p>
      <Button v-if="canManage && skills.length > 0" size="sm" @click="openNew">
        <Plus class="size-3.5" /> {{ t('ai.skills.new') }}
      </Button>
    </div>

    <div v-if="query.isPending.value" class="space-y-2">
      <Skeleton v-for="i in 3" :key="i" class="h-10 w-full" />
    </div>

    <p v-else-if="query.isError.value" role="alert">
      {{ t('common.unknownError') }}
      <Button variant="outline" size="sm" @click="query.refetch()">{{ t('common.retry') }}</Button>
    </p>
    <AiEmptyState
      v-else-if="skills.length === 0"
      :icon="Sparkles"
      :title="t('ai.noSkills')"
      :body="t('ai.skills.body')"
      :example="{
        label: t('ai.forExample'),
        lines: [
          t('ai.skills.exampleName'),
          t('ai.skills.exampleTriggers'),
          t('ai.skills.exampleSays1'),
          t('ai.skills.exampleSays2'),
        ],
      }"
    >
      <template #action>
        <Button v-if="canManage" size="sm" @click="openNew"><Plus class="size-3.5" /> {{ t('ai.skills.new') }}</Button>
        <p v-else class="text-muted-foreground text-xs">{{ t('ai.adminCanAdd') }}</p>
      </template>
    </AiEmptyState>

    <Table v-else>
      <TableHeader>
        <TableRow>
          <TableHead>{{ t('ai.name') }}</TableHead>
          <TableHead>{{ t('ai.triggers.title') }}</TableHead>
          <TableHead class="w-24">{{ t('ai.enabled') }}</TableHead>
          <TableHead class="w-20"></TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow v-for="skill in skills" :key="skill.id">
          <!-- Wraps: an imported skill's description and provenance line are long,
               and the table's nowrap default would push Enabled off the page. -->
          <TableCell class="whitespace-normal">
            <button class="text-left wrap-anywhere" :disabled="!canManage || !!skill.ownerId || skill.curation === 'archived'" @click="openEdit(skill)">
              <span class="font-medium" :class="canManage && !skill.ownerId && 'hover:text-primary'">{{ skill.name }}</span>
              <Badge v-if="skill.projectId && skill.source !== 'generated'" variant="outline" class="ml-2">
                {{ projects.items.find((p) => p.projectId === skill.projectId)?.name ?? t('chat.slash.project') }}
              </Badge>
              <span class="text-muted-foreground block text-xs">{{ skill.description }}</span>
            </button>
            <div v-if="skill.source !== 'repo'" class="mt-1 flex flex-wrap items-center gap-2 text-xs">
              <template v-if="skill.source === 'generated'">
                <Badge variant="secondary">{{ t('ai.learning.generated') }}</Badge>
                <SkillAudience :item="skill" />
              </template>
              <span v-if="skill.curation && skill.curation !== 'active'" class="font-medium">
                {{ t(`ai.learning.flag.${skill.curation}`) }}
              </span>
              <Button variant="outline" size="sm" :aria-label="t('ai.learning.historyOf', { name: skill.name })" @click="historyId = skill.id">
                {{ t('ai.learning.history') }}
              </Button>
            </div>
            <div v-else class="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
              <RouterLink
                v-if="skill.sourceConnectorId && skill.sourceConnectorName"
                :to="`/settings/connectors/${skill.sourceConnectorId}`"
                class="text-muted-foreground hover:text-foreground inline-flex items-center gap-1"
              >
                <GitBranch class="size-3" /> {{ sourceLabel(skill) }}
              </RouterLink>
              <span v-else class="text-muted-foreground inline-flex items-center gap-1">
                <GitBranch class="size-3" /> {{ sourceLabel(skill) }}
              </span>
              <Badge v-if="skill.sourceRemovedAt" variant="outline" class="font-normal">{{ t('ai.skills.removedUpstream') }}</Badge>
              <!-- A button that looks like one: a badge read as a status label,
                   and the review it opens is the only way to take the change. -->
              <Button
                v-if="skill.pendingInstructions !== null"
                type="button"
                variant="outline"
                size="xs"
                class="font-normal"
                :title="t('ai.skills.reviewUpstream')"
                @click="reviewing = skill"
              >
                <GitCompareArrows /> {{ t('ai.skills.upstreamChanged') }}
              </Button>
            </div>
          </TableCell>
          <TableCell>
            <div v-if="skill.triggers.length" class="flex flex-wrap gap-1">
              <Badge v-for="trigger in skill.triggers" :key="trigger" variant="secondary" class="font-normal">{{ trigger }}</Badge>
            </div>
            <span v-else class="text-muted-foreground text-xs">{{ t('ai.skills.manualOnly') }}</span>
          </TableCell>
          <TableCell>
            <Checkbox
              :model-value="skill.enabled"
              :disabled="!canManage || !!skill.ownerId || skill.curation === 'archived'"
              :aria-label="t('common.enableNamed', { name: skill.name })"
              @update:model-value="toggle(skill, $event === true)"
            />
          </TableCell>
          <TableCell class="text-right">
            <Button
              v-if="canManage && !skill.ownerId && skill.curation !== 'archived'"
              variant="ghost"
              size="sm"
              :aria-label="t('ai.skills.deleteNamed', { name: skill.name })"
              :title="t('ai.skills.deleteNamed', { name: skill.name })"
              @click="removing = skill"
            >
              <Trash2 class="size-3.5" />
            </Button>
          </TableCell>
        </TableRow>
      </TableBody>
    </Table>

    <SkillHistoryDialog v-if="historySkill" :skill="historySkill" @close="historyId = undefined" />

    <Dialog v-model:open="open">
      <DialogContent class="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{{ editing ? t('ai.skills.edit') : t('ai.skills.new') }}</DialogTitle>
          <DialogDescription>
            {{ t('ai.skills.dialogDesc') }}
          </DialogDescription>
        </DialogHeader>

        <p v-if="editing?.source === 'repo'" class="text-muted-foreground rounded-md border px-3 py-2 text-xs">
          {{ t('ai.skills.repoEditNote', { path: editing.sourcePath ?? '' }) }}
        </p>

        <form id="skill-form" class="space-y-4" @submit.prevent="submit">
          <label v-if="!editing && projects.items.length" class="block space-y-1">
            <span class="text-muted-foreground text-xs font-medium">{{ t('skillChoice.project') }}</span>
            <select v-model="skillProject" class="h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
              <option :value="null">{{ t('skillChoice.workspace') }}</option>
              <option v-for="project in projects.items" :key="project.projectId" :value="project.projectId">{{ project.name }}</option>
            </select>
          </label>
          <label class="block space-y-1">
            <span class="text-muted-foreground text-xs font-medium">{{ t('ai.name') }}</span>
            <Input v-model="form.name" required :placeholder="t('ai.skills.namePlaceholder')" />
          </label>
          <label class="block space-y-1">
            <span class="text-muted-foreground text-xs font-medium">{{ t('ai.description') }}</span>
            <Input v-model="form.description" :placeholder="t('ai.skills.descriptionPlaceholder')" />
          </label>
          <label class="block space-y-1">
            <span class="text-muted-foreground text-xs font-medium">{{ t('ai.triggersCsv') }}</span>
            <Input v-model="form.triggers" :placeholder="t('ai.skills.triggerPlaceholder')" />
            <span class="text-muted-foreground block text-xs">{{ t('ai.skills.triggerHelp') }}</span>
          </label>
          <label class="block space-y-1">
            <span class="text-muted-foreground text-xs font-medium">{{ t('ai.skills.instructions') }}</span>
            <Textarea
              v-model="form.instructions"
              required
              rows="10"
              class="font-mono text-xs"
              :placeholder="t('ai.skills.instructionsPlaceholder')"
            />
          </label>
          <label class="flex items-center gap-2">
            <Checkbox :model-value="form.enabled" @update:model-value="form.enabled = $event === true" />
            <span class="text-sm">{{ t('ai.enabled') }}</span>
          </label>
        </form>

        <DialogFooter>
          <Button type="button" variant="outline" size="sm" @click="open = false">{{ t('common.cancel') }}</Button>
          <Button
            type="submit"
            form="skill-form"
            size="sm"
            :disabled="createSkill.isPending.value || updateSkill.isPending.value"
          >
            {{ editing ? t('common.save') : t('common.create') }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <AlertDialog :open="removing !== null" @update:open="(v: boolean) => { if (!v) removing = null }">
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{{ t('ai.skills.deleteTitle', { name: removing?.name ?? '' }) }}</AlertDialogTitle>
          <AlertDialogDescription>
            {{ removing?.source === 'repo' ? t('ai.skills.deleteRepoBody') : t('ai.skills.deleteBody') }}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{{ t('common.cancel') }}</AlertDialogCancel>
          <AlertDialogAction @click="removing && remove(removing)">{{ t('common.delete') }}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    <Dialog :open="reviewing !== null" @update:open="(v: boolean) => !v && (reviewing = null)">
      <DialogContent class="sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>{{ t('ai.skills.reviewUpstreamTitle', { name: reviewing?.name ?? '' }) }}</DialogTitle>
          <DialogDescription>
            {{ t('ai.skills.reviewUpstreamDesc', { path: reviewing?.sourcePath ?? '' }) }}
          </DialogDescription>
        </DialogHeader>
        <div class="max-h-[60vh] overflow-auto">
          <DiffView v-if="reviewCompare" :compare="reviewCompare" />
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" @click="reviewing = null">{{ t('common.cancel') }}</Button>
          <Button
            v-if="canManage && reviewing"
            size="sm"
            :disabled="acceptUpstream.isPending.value"
            @click="accept(reviewing)"
          >
            {{ t('ai.skills.acceptUpstream') }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>
