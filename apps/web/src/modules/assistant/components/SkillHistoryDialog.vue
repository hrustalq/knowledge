<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import type { AiSkillSummary } from '@knowledge/contracts'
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
const rollback = useApiMutation('post', '/v1/ai/skills/{id}/rollback', {
  invalidates: () => [['/v1/ai/skills'], ['/v1/ai/skills/{id}/history'], ['/v1/ai/skill-proposals']],
})
const conflict = ref(false)
const currentText = computed(() =>
  data.value?.revisions.find(v => v.revision === data.value?.currentRevision)?.instructions ?? props.skill.instructions,
)

async function restore(revisionId: string, baseRevision: string) {
  try {
    await rollback.mutateAsync({ path, body: { revisionId, baseRevision } })
    conflict.value = false
    toast.success(t('ai.learning.restored'))
  } catch (e) {
    if (isApiRequestError(e) && e.status === 409) conflict.value = true
    else toast.error((e as Error).message)
  }
}
</script>

<template>
  <Dialog open @update:open="v => { if (!v) $emit('close') }">
    <DialogContent class="wrap-anywhere sm:max-w-2xl">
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
        <p v-if="!data.revisions.length" class="text-muted-foreground text-sm">{{ t('ai.learning.noVersions') }}</p>
        <ol v-else class="divide-y text-sm">
          <li v-for="version in data.revisions" :key="version.id" class="py-2">
            <details>
              <summary class="cursor-pointer py-2">
                {{ t(`ai.learning.status.${version.action}`) }} · {{ formatDateTime(version.revision) }}
                <span v-if="version.agentKey"> · {{ version.agentKey }}</span>
                <Badge v-if="version.revision === data.currentRevision" variant="secondary">{{ t('ai.learning.current') }}</Badge>
              </summary>
              <p class="bg-muted my-2 rounded-md p-3 whitespace-pre-wrap">{{ version.instructions }}</p>
              <Button
                v-if="data.canRollback && version.revision !== data.currentRevision && version.instructions !== currentText"
                size="sm" :disabled="rollback.isPending.value || isFetching"
                @click="restore(version.id, data.currentRevision)"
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
