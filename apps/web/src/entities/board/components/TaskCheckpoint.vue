<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'
import { Label } from '@knowledge/ui/label'
import { Textarea } from '@knowledge/ui/textarea'
import { confirm } from '@knowledge/ui/confirm'
import type { CheckpointNote, TaskCheckpointResponse } from '@knowledge/contracts'
import { api } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'

const props = defineProps<{ projectId: string; taskId: number; editable: boolean }>()
const { t, locale } = useI18n()
const route = '/v1/projects/{id}/board/{taskId}/checkpoint'
const path = { id: props.projectId, taskId: props.taskId }
const audiences = ['private', 'project'] as const
const fields = { nextAction: 360, progress: 800, tests: 400, ruledOut: 400 } as const
const audience = ref<TaskCheckpointResponse['audience']>('private')
const saved = ref<TaskCheckpointResponse>()
const draft = ref<CheckpointNote>()
const busy = ref(false)
const problem = ref('')

// Fetch on explicit inspection only. Private text stays out of the board query and its cache.
async function load(target = audience.value) {
  audience.value = target
  saved.value = undefined
  problem.value = ''
  busy.value = true
  try {
    saved.value = await api.get(route, { path, query: { audience: target } })
  } catch (err) {
    problem.value = errorMessage(err, t)
  } finally {
    busy.value = false
  }
}

async function update(erase = false) {
  const current = saved.value
  if (!current?.task || busy.value) return
  if (erase && !await confirm({
    title: t('board.checkpoint.eraseTitle'), description: t('board.checkpoint.eraseBody'),
    action: t('common.delete'), destructive: true,
  })) return
  busy.value = true
  problem.value = ''
  const note = draft.value
  let change: Partial<CheckpointNote> & { delete?: boolean; proposalId?: string; documentIds?: string[] } = { delete: true }
  if (!erase) change = {
    ...note, tests: note?.tests?.trim() || undefined, ruledOut: note?.ruledOut?.trim() || undefined,
    proposalId: current.proposal?.id, documentIds: current.pages.map(p => p.id),
  }
  try {
    saved.value = await api.put(route, {
      path,
      body: {
        audience: current.audience, taskVersion: current.task.version, expectedVersion: current.version,
        ...change,
      },
    })
    draft.value = undefined
  } catch (err) {
    problem.value = errorMessage(err, t)
  } finally {
    busy.value = false
  }
}

function toggle(event: Event) {
  if (busy.value || draft.value) return
  if ((event.target as HTMLDetailsElement).open) void load()
  else saved.value = undefined
}
</script>

<template>
  <details class="border-t pt-4" @toggle="toggle">
    <summary class="cursor-pointer font-semibold focus-visible:outline-ring">{{ t('board.checkpoint.title') }}</summary>
    <div class="mt-3 space-y-3" :aria-busy="busy">
      <div class="flex flex-wrap gap-1">
        <Button v-for="target in audiences" :key="target" type="button" size="sm" :variant="target === audience ? 'secondary' : 'ghost'"
          :aria-pressed="target === audience" :disabled="busy || !!draft" @click="load(target)">
          {{ t(`board.checkpoint.${target}`) }}
        </Button>
      </div>
      <p class="text-xs text-muted-foreground">{{ t(audience === 'private' ? 'board.checkpoint.personalHint' : 'board.checkpoint.projectHint') }}</p>
      <p v-if="problem" role="alert" class="text-destructive">{{ problem }}
        <Button v-if="!draft" type="button" variant="link" @click="load()">{{ t('common.retry') }}</Button>
      </p>
      <p v-if="busy" role="status" class="text-muted-foreground">{{ t('common.loading') }}</p>
      <template v-if="saved">
        <p v-if="saved.eraseOnly">{{ t('board.checkpoint.restricted') }}</p>
        <p v-else-if="!saved.note">{{ t('board.checkpoint.empty') }}</p>
        <template v-else>
          <p v-if="saved.savedAt" class="text-xs text-muted-foreground">
            {{ t('board.checkpoint.version', { version: saved.version }) }} · {{ new Date(saved.savedAt).toLocaleString(locale) }}
          </p>
          <p v-if="saved.changes?.task === 'changed' || saved.changes?.documents.length || saved.changes?.proposal" class="text-panel-warning-ink">
            {{ t('board.checkpoint.changed') }}
          </p>
          <template v-for="(limit, field) in fields" :key="field">
            <Label v-if="draft" class="grid gap-1.5">{{ t(`board.checkpoint.${field}`) }}
              <Textarea v-model="draft[field]" :maxlength="limit" :disabled="busy" :required="field === 'progress' || field === 'nextAction'" />
            </Label>
            <div v-else-if="saved.note[field]" class="space-y-1">
              <h4 class="font-medium">{{ t(`board.checkpoint.${field}`) }}</h4>
              <p class="whitespace-pre-wrap">{{ saved.note[field] }}</p>
            </div>
          </template>
          <div v-if="saved.note.headSha || saved.note.files?.length" class="font-mono text-xs text-muted-foreground">
            <p v-if="saved.note.headSha">{{ saved.note.headSha }}</p>
            <p v-for="(file, i) in saved.note.files" :key="i">{{ file }}</p>
          </div>
          <p v-if="saved.pages.length" class="text-xs text-muted-foreground">{{ saved.pages.map(p => p.title).join(' · ') }}</p>
        </template>
        <div v-if="editable && (saved.note || saved.eraseOnly)" class="flex flex-wrap gap-2">
          <template v-if="draft">
            <Button type="button" size="sm" :disabled="busy || !draft.progress.trim() || !draft.nextAction.trim()" @click="update()">
              {{ t('board.checkpoint.save') }}
            </Button>
            <Button type="button" size="sm" variant="ghost" :disabled="busy" @click="draft = undefined; problem = ''">{{ t('common.cancel') }}</Button>
          </template>
          <template v-else>
            <Button v-if="saved.note" type="button" size="sm" variant="outline" :disabled="busy" @click="draft = { ...saved.note }">
              {{ t('board.checkpoint.correct') }}
            </Button>
            <Button type="button" size="sm" variant="ghost" class="text-destructive" :disabled="busy" @click="update(true)">
              {{ t('board.checkpoint.erase') }}
            </Button>
          </template>
        </div>
      </template>
    </div>
  </details>
</template>
