<script setup lang="ts">
/**
 * A bank's directives: the standing rules a reflect applies, highest priority
 * first. Read-only but for delete, which the API allows editors only — the
 * memory API and the MCP toolset are the writers. A directive is trusted
 * configuration, shown as plain text all the same.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import { ScrollText, Trash2 } from 'lucide-vue-next'
import type { MemoryDirective, MemoryDirectiveListResponse } from '@knowledge/contracts'
import { api } from '@/shared/api/client'
import { apiQueryOptions } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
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

const options = computed(() => apiQueryOptions('/v1/memory/banks/{id}/directives', { path: { id: props.bankId }, query: { limit: limit.value } }))
const listQuery = useQuery(computed(() => ({ ...options.value, placeholderData: keepPreviousData })))
const data = computed(() => listQuery.data.value as MemoryDirectiveListResponse | undefined)

const busy = ref<string | null>(null)
async function remove(directive: MemoryDirective) {
  const ok = await confirm({
    title: t('memory.directives.confirmTitle', { name: directive.name }),
    description: t('memory.directives.confirmBody'),
    action: t('memory.directives.confirm'),
    destructive: true,
  })
  if (!ok) return
  busy.value = directive.id
  try {
    await api.delete('/v1/memory/banks/{id}/directives/{directiveId}', { path: { id: props.bankId, directiveId: directive.id } })
    toast.success(t('memory.directives.deleted'))
    await queryClient.invalidateQueries({ queryKey: ['/v1/memory/banks/{id}/directives'] })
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
    <PageState v-else-if="!data?.items.length" state="empty" :icon="ScrollText" :title="t('memory.directives.emptyTitle')" :description="t('memory.directives.empty')" />

    <ul v-else class="divide-y rounded-md border" :aria-busy="listQuery.isFetching.value">
      <li v-for="directive in data.items" :key="directive.id" class="flex gap-3 px-3 py-2.5">
        <div class="min-w-0 flex-1 space-y-1">
          <p class="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
            <span class="break-all">{{ directive.name }}</span>
            <Badge v-if="!directive.isActive" variant="outline" class="font-normal">{{ t('memory.directives.inactive') }}</Badge>
          </p>
          <p class="text-xs text-muted-foreground">
            {{ t('memory.directives.priority', { n: directive.priority }) }}
            <template v-if="directive.tags.length"> · <span class="font-mono break-all">{{ directive.tags.join(' ') }}</span></template>
          </p>
          <p class="kn-measure text-sm break-words whitespace-pre-wrap">{{ directive.content }}</p>
        </div>
        <div v-if="canContribute" class="-my-1 flex shrink-0 items-start">
          <Button
            size="icon"
            variant="ghost"
            class="size-8 text-muted-foreground hover:text-destructive"
            :disabled="busy === directive.id"
            :aria-label="t('memory.directives.delete', { name: directive.name })"
            :title="t('memory.directives.delete', { name: directive.name })"
            @click="remove(directive)"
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
