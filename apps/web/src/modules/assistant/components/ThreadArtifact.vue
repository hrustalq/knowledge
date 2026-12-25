<script setup lang="ts">
import { LockKeyhole, CircleAlert } from 'lucide-vue-next'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Skeleton } from '@knowledge/ui/skeleton'
import { Button } from '@knowledge/ui/button'
import { mrIcon, useMergeRequestSummary } from '@/entities/merge-request'

const props = defineProps<{ number: number }>()
const { t } = useI18n()
const { lookup, summary } = useMergeRequestSummary(() => props.number)
const state = computed(() => summary.value && mrIcon(summary.value))
</script>

<template>
  <li>
    <Skeleton v-if="lookup.isPending.value" class="mx-2 my-2 h-10" />
    <RouterLink
      v-else-if="summary && state && !lookup.isError.value"
      :to="`/merge-requests/${number}`"
      class="flex min-h-12 items-start gap-2 rounded-md p-2 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
    >
      <component :is="state.icon" class="mt-0.5 size-4 shrink-0" :class="state.class" aria-hidden="true" />
      <span class="min-w-0">
        <span class="line-clamp-2 text-ui font-medium [overflow-wrap:anywhere]" :title="summary.title">{{ summary.title }}</span>
        <span class="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
          <span class="font-mono">!{{ number }}</span>
          {{ t(state.label) }}
        </span>
      </span>
    </RouterLink>
    <div v-else class="flex items-start gap-2 p-2 text-xs text-muted-foreground">
      <component :is="lookup.isError.value ? CircleAlert : LockKeyhole" class="size-4 shrink-0" aria-hidden="true" />
      <div>
        <p v-if="!lookup.isError.value">{{ t('mr.reviewUnavailable') }}</p>
        <span class="font-mono">!{{ number }}</span>
        <Button v-if="lookup.isError.value" size="xs" variant="outline" class="ml-2" @click="lookup.refetch()">
          {{ t('common.retry') }}
        </Button>
      </div>
    </div>
  </li>
</template>
