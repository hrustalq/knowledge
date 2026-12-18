<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import type { AiSkillSummary, SkillCurationAction, SkillUsage } from '@knowledge/contracts'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@knowledge/ui/dialog'
import { apiQueryOptions, isApiRequestError, useApiMutation } from '@/shared/api/queries'
import { formatDateTime } from '@/shared/utils/format'
import SkillAudience from './SkillAudience.vue'

const props = defineProps<{ skill: AiSkillSummary }>()
defineEmits<{ close: [] }>()
const { t } = useI18n()
const path = { id: props.skill.id }
const { data, isPending, isError, isFetching, refetch } = useQuery({
  ...apiQueryOptions('/v1/ai/skills/{id}/history', { path }),
  gcTime: 0,
  staleTime: 0,
})
const invalidates = () => [['/v1/ai/skills'], ['/v1/ai/skills/{id}/history'], ['/v1/ai/skill-proposals']]
const rollback = useApiMutation('post', '/v1/ai/skills/{id}/rollback', { invalidates })
const curate = useApiMutation('post', '/v1/ai/skills/{id}/curation', { invalidates })
const busy = computed(() => isFetching.value || rollback.isPending.value || curate.isPending.value)
const actions = computed<SkillCurationAction[]>(() => {
  const row = data.value
  if (!row?.canCurate) return []
  if (row.curation === 'archived') return ['restore']
  if (row.curation === 'pinned') return ['unpin']
  const choices: SkillCurationAction[] = ['pin', 'archive']
  if (row.curation !== 'active') choices.unshift('keep')
  if (row.autoArchive !== null) choices.push(row.autoArchive ? 'opt-out' : 'opt-in')
  return choices
})

function evidence(usage: SkillUsage) {
  if (!usage.uses) return t('ai.learning.unused')
  return t('ai.learning.usage', { ...usage }) + (usage.lastUsed ? ' · ' + t('ai.learning.lastUsed', { date: formatDateTime(usage.lastUsed) }) : '')
}
const conflict = ref(false)
const currentText = computed(() =>
  data.value?.revisions.find(v => v.revision === data.value?.currentRevision)?.instructions ?? props.skill.instructions,
)

async function apply(action: SkillCurationAction | 'rollback', baseRevision: string, revisionId?: string) {
  try {
    if (action === 'rollback') {
      await rollback.mutateAsync({ path, body: { revisionId: revisionId!, baseRevision } })
      toast.success(t('ai.learning.restored'))
    } else {
      await curate.mutateAsync({ path, body: { action, baseRevision } })
    }
    conflict.value = false
  } catch (e) {
    if (isApiRequestError(e) && e.status === 409) {
      conflict.value = true
      await refetch()
    } else toast.error((e as Error).message)
  }
}
</script>

<template>
  <Dialog open @update:open="v => { if (!v) $emit('close') }">
    <DialogContent class="max-h-[90dvh] overflow-y-auto wrap-anywhere sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle class="pr-6">{{ t('ai.learning.historyOf', { name: skill.name }) }}</DialogTitle>
        <DialogDescription>
          <SkillAudience :item="skill" />
          <span v-if="data?.canRollback" class="block">{{ t('ai.learning.restoreHint') }}</span>
        </DialogDescription>
      </DialogHeader>
      <p v-if="isPending" role="status">{{ t('common.loading') }}</p>
      <p v-else-if="isError" role="alert">
        {{ t('common.unknownError') }}
        <Button variant="outline" size="sm" @click="refetch()">{{ t('common.retry') }}</Button>
      </p>
      <template v-else-if="data">
        <p v-if="conflict" role="alert">{{ t('ai.learning.conflict') }}</p>
        <div class="space-y-2 text-sm" aria-live="polite">
          <p v-if="data.curation && data.curation !== 'active'" class="font-medium">
            {{ t(`ai.learning.reason.${data.curation}`, { name: data.overlapWith || t('ai.learning.peer') }) }}
          </p>
          <p v-if="data.usage" class="text-muted-foreground tabular-nums">{{ evidence(data.usage) }}</p>
          <div v-if="actions.length" class="flex flex-wrap gap-2">
            <Button
              v-for="action in actions" :key="action" size="sm" variant="outline"
              class="h-auto min-h-11 max-w-full whitespace-normal sm:min-h-8"
              :disabled="busy" @click="apply(action, data.currentRevision)"
            >
              {{ t(`ai.learning.actions.${action}`) }}
            </Button>
          </div>
        </div>
        <p v-if="!data.revisions.length" class="text-muted-foreground text-sm">{{ t('ai.learning.noVersions') }}</p>
        <ol v-else class="divide-y text-sm">
          <li v-for="version in data.revisions" :key="version.id" class="py-2">
            <details>
              <summary class="cursor-pointer py-2">
                {{ t(`ai.learning.status.${version.action}`) }} · {{ formatDateTime(version.revision) }}
                <span v-if="version.agentKey"> · {{ version.agentKey }}</span>
                <Badge v-if="version.revision === data.currentRevision" variant="secondary">{{ t('ai.learning.current') }}</Badge>
              </summary>
              <p v-if="version.usage && version.revision !== data.currentRevision" class="text-muted-foreground tabular-nums">
                {{ evidence(version.usage) }}
              </p>
              <p class="bg-muted my-2 rounded-md p-3 whitespace-pre-wrap">{{ version.instructions }}</p>
              <Button
                v-if="data.canRollback && version.revision !== data.currentRevision && version.instructions !== currentText"
                size="sm" :disabled="busy"
                @click="apply('rollback', data.currentRevision, version.id)"
              >
                {{ t('ai.learning.restore') }}
              </Button>
            </details>
          </li>
        </ol>
      </template>
    </DialogContent>
  </Dialog>
</template>
