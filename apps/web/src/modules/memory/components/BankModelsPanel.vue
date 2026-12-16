<script setup lang="ts">
/**
 * A bank's mental models: named, bank-local saved reflect answers. Agent
 * written, so the content shows as plain text. Read-only but for delete, which
 * the API allows editors only.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import { BookOpen, Trash2 } from 'lucide-vue-next'
import type { MemoryMentalModel, MemoryMentalModelListResponse } from '@knowledge/contracts'
import { api } from '@/shared/api/client'
import { apiQueryOptions } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { formatDateTime, formatRelative } from '@/shared/utils/format'
import { usePermission } from '@/stores/permissions'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { confirm } from '@knowledge/ui/confirm'
import { PageState } from '@knowledge/ui/layout'

const props = defineProps<{ bankId: string }>()

const PAGE = 50
const MAX = 200

const { t } = useI18n()
const canContribute = usePermission('workspace:contribute')
const queryClient = useQueryClient()
const limit = ref(PAGE)

const options = computed(() =>
  apiQueryOptions('/v1/memory/banks/{id}/mental-models', {
    path: { id: props.bankId },
    query: { detail: 'content', limit: limit.value },
  }),
)
const listQuery = useQuery(computed(() => ({ ...options.value, placeholderData: keepPreviousData })))
const data = computed(() => listQuery.data.value as MemoryMentalModelListResponse | undefined)

const busy = ref<string | null>(null)
async function remove(model: MemoryMentalModel) {
  const ok = await confirm({
    title: t('memory.models.confirmTitle', { name: model.name }),
    description: t('memory.models.confirmBody'),
    action: t('memory.models.confirm'),
    destructive: true,
  })
  if (!ok) return
  busy.value = model.id
  try {
    await api.delete('/v1/memory/banks/{id}/mental-models/{mentalModelId}', { path: { id: props.bankId, mentalModelId: model.id } })
    toast.success(t('memory.models.deleted'))
    await queryClient.invalidateQueries({ queryKey: ['/v1/memory/banks/{id}/mental-models'] })
  } catch (e) {
    toast.error(errorMessage(e, t))
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <div class="space-y-3">
    <PageState v-if="listQuery.isPending.value" state="loading" :rows="3" row-class="h-11" />
    <PageState v-else-if="listQuery.isError.value && !data" state="error" :error="listQuery.error.value" />
    <PageState v-else-if="!data?.items.length" state="empty" :icon="BookOpen" :title="t('memory.models.emptyTitle')" :description="t('memory.models.empty')" />

    <ul v-else class="divide-y rounded-md border" :aria-busy="listQuery.isFetching.value">
      <li v-for="model in data.items" :key="model.id" class="flex gap-3 px-3 py-2.5">
        <div class="min-w-0 flex-1 space-y-1">
          <p class="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
            <span class="break-all">{{ model.name }}</span>
            <Badge v-if="model.isStale" variant="outline" class="font-normal">{{ t('memory.models.stale') }}</Badge>
          </p>
          <p class="text-xs break-words text-muted-foreground">
            <span v-if="model.sourceQuery">{{ model.sourceQuery }} · </span>
            <time v-if="model.lastRefreshedAt" :datetime="model.lastRefreshedAt" :title="formatDateTime(model.lastRefreshedAt)">{{ t('memory.models.refreshed', { when: formatRelative(model.lastRefreshedAt) }) }}</time>
            <span v-else>{{ t('memory.models.never') }}</span>
            <template v-if="model.tags.length"> · <span class="font-mono">{{ model.tags.join(' ') }}</span></template>
          </p>
          <p v-if="model.lastRefreshFailedAt" class="text-xs break-words text-muted-foreground">
            <time :datetime="model.lastRefreshFailedAt" :title="formatDateTime(model.lastRefreshFailedAt)">{{ t('memory.models.failed', { when: formatRelative(model.lastRefreshFailedAt) }) }}</time>
          </p>
          <p v-if="model.content" class="kn-measure text-sm break-words whitespace-pre-wrap">{{ model.content }}</p>
          <p v-else class="kn-measure text-sm text-muted-foreground">{{ t('memory.models.noContent') }}</p>
        </div>
        <div v-if="canContribute" class="-my-1 flex shrink-0 items-start">
          <Button
            size="icon"
            variant="ghost"
            class="size-8 text-muted-foreground hover:text-destructive"
            :disabled="busy === model.id"
            :aria-label="t('memory.models.delete', { name: model.name })"
            :title="t('memory.models.delete', { name: model.name })"
            @click="remove(model)"
          >
            <Trash2 class="size-4" />
          </Button>
        </div>
      </li>
    </ul>

    <div v-if="data && data.items.length < data.total" class="flex items-center gap-3">
      <Button v-if="limit < MAX" variant="outline" size="sm" :disabled="listQuery.isFetching.value" @click="limit = Math.min(limit + PAGE, MAX)">{{ t('memory.bank.more') }}</Button>
      <span class="text-xs text-muted-foreground tabular-nums">{{ t('memory.bank.shown', { shown: data.items.length, total: data.total }) }}</span>
    </div>
  </div>
</template>
