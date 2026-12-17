<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, ref } from 'vue'
import { useElementVisibility } from '@vueuse/core'
import { useQuery } from '@tanstack/vue-query'
import { Bot, CircleCheck, MessageSquare, ThumbsUp, TriangleAlert } from 'lucide-vue-next'
import type { MergeRequestConflictsResponse, MergeRequestInfo } from '@knowledge/contracts'
import { relativeTime } from '@/shared/api/api'
import { apiQueryOptions } from '@/shared/api/queries'
import { Badge } from '@knowledge/ui/badge'
import { UserChip, useMembers } from '@/entities/person'
import { mrIcon } from '../model/mr-ui'

const { t } = useI18n()
const props = defineProps<{ mergeRequest: MergeRequestInfo }>()
const { nameOf } = useMembers()
const mr = computed(() => props.mergeRequest)

// A moved target can merge cleanly. Ask the same three-way check as the detail
// page, only for open cards that actually enter the viewport.
const card = ref<HTMLElement>()
const visible = useElementVisibility(card)
const conflicts = useQuery(computed(() => ({
  ...apiQueryOptions('/v1/merge-requests/{id}/conflicts', { path: { id: mr.value.mergeRequestId } }),
  enabled: visible.value && mr.value.status === 'open' && !mr.value.isDraft,
  staleTime: 0,
})))
const clean = computed(() => {
  const data = conflicts.data.value as MergeRequestConflictsResponse | undefined
  if (mr.value.status !== 'open' || mr.value.isDraft || !data || conflicts.isError.value) return null
  return data.pages.length + data.hiddenPages === 0
})
const state = computed(() => {
  if (clean.value === null) return mrIcon(mr.value)
  if (!clean.value) {
    return { icon: TriangleAlert, class: 'bg-panel-caution/10 text-panel-caution-ink', label: 'mr.state.conflicts' }
  }
  return { icon: CircleCheck, class: 'bg-panel-tip/10 text-panel-tip-ink', label: 'mr.state.mergeable' }
})
</script>

<template>
  <article ref="card" class="min-w-0 space-y-3 rounded-lg border bg-card p-4 transition-colors hover:border-primary/40">
    <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
      <RouterLink
        :to="`/merge-requests/${mr.number}`"
        class="min-w-0 flex-[1_1_12rem] rounded-sm text-sm font-semibold [overflow-wrap:anywhere] hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span class="mr-1 font-mono text-xs font-medium text-muted-foreground">!{{ mr.number }}</span>
        {{ mr.title }}
      </RouterLink>
      <span class="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-muted px-2 py-1 text-xs font-medium" :class="state.class">
        <component :is="state.icon" class="size-3.5 shrink-0" aria-hidden="true" />
        {{ t(state.label) }}
      </span>
    </div>
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span class="min-w-0 truncate font-mono" :title="`${mr.sourceBranch} → ${mr.targetBranch}`">{{ mr.sourceBranch }} → {{ mr.targetBranch }}</span>
      <span v-if="mr.pageCount > 1">{{ t('count.pages', { n: mr.pageCount }, mr.pageCount) }}</span>
      <Badge v-if="mr.provenance !== 'manual'" variant="outline" class="gap-1 text-xs font-normal">
        <Bot class="size-3" aria-hidden="true" />{{ t(`mr.provenance.${mr.provenance}`) }}
      </Badge>
    </div>
    <div class="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted-foreground">
      <UserChip :user-id="mr.authorId" size="sm" class="max-w-full font-medium text-foreground" />
      <time :datetime="mr.createdAt" :title="t('mr.openedByAt', { when: relativeTime(mr.createdAt), who: nameOf(mr.authorId) })">{{ relativeTime(mr.createdAt) }}</time>
      <div class="ml-auto flex flex-wrap items-center gap-3 tabular-nums">
        <!-- stats -->
        <span
          v-if="mr.approvedBy.length > 0"
          class="flex items-center gap-1 text-panel-tip-ink"
          :title="t('mr.approvals', { n: mr.approvedBy.length }, mr.approvedBy.length)"
        >
          <ThumbsUp class="size-3.5" />{{ mr.approvedBy.length }}
        </span>
        <span
          v-if="mr.threadStats.total > 0"
          class="flex items-center gap-1"
          :class="mr.threadStats.unresolved > 0 ? 'text-panel-warning-ink' : ''"
          :title="t('mr.threadsUnresolvedOf', { n: mr.threadStats.unresolved, total: mr.threadStats.total })"
        >
          <MessageSquare class="size-3.5" />{{ mr.threadStats.unresolved }}/{{ mr.threadStats.total }}
        </span>

        <!-- people -->
        <span v-if="mr.reviewers.length" class="flex items-center -space-x-1.5" :title="mr.reviewers.map((r) => nameOf(r)).join(', ')">
          <UserChip
            v-for="id in mr.reviewers.slice(0, 3)"
            :key="id"
            :user-id="id"
            size="sm"
            avatar-only
            class="ring-2 ring-card"
          />
          <span v-if="mr.reviewers.length > 3" class="pl-2.5 text-micro">+{{ mr.reviewers.length - 3 }}</span>
        </span>
        <UserChip v-if="mr.assigneeId" :user-id="mr.assigneeId" avatar-only />
      </div>
    </div>
    <slot :clean="clean === true && !conflicts.isFetching.value" />
  </article>
</template>
