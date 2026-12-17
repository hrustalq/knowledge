<script setup lang="ts">
// A2UI supplies only a number. The workspace, changes, permissions and actions
// come from the same API as the full review, including when replaying a chat.
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { GitMerge, ThumbsUp } from 'lucide-vue-next'
import { mergeRequestNumber, type ListWorkspaceMergeRequestsResponse, type MergeRequestDiffResponse } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Skeleton } from '@knowledge/ui/skeleton'
import { DiffView } from '@/entities/document'
import { getWorkspaceId } from '@/shared/api/api'
import { apiQueryOptions, useApiMutation } from '@/shared/api/queries'
import { useFeaturesStore } from '@/stores/features'
import { useAuthStore } from '@/stores/auth'
import { usePermission } from '@/stores/permissions'
import MergeRequestCard from './MergeRequestCard.vue'

defineOptions({ inheritAttrs: false })
const props = defineProps<{ number: number }>()
const { t } = useI18n()
const auth = useAuthStore()
const features = useFeaturesStore()
const valid = computed(() => Number.isInteger(props.number) && !!mergeRequestNumber(String(props.number)))
const lookup = useQuery(computed(() => ({
  ...apiQueryOptions('/v1/merge-requests', { query: { workspaceId: getWorkspaceId(), search: `!${props.number}` } }),
  enabled: valid.value,
  staleTime: 0,
})))
const id = computed(() => (lookup.data.value as ListWorkspaceMergeRequestsResponse | undefined)
  ?.mergeRequests.find((row) => row.number === props.number)?.mergeRequestId)
const canReview = usePermission('merge-request:contribute', id)
const diff = useQuery(computed(() => ({
  ...apiQueryOptions('/v1/merge-requests/{id}/diff', { path: { id: id.value ?? '' } }),
  enabled: !!id.value,
  staleTime: 0,
})))
const changes = computed(() => diff.data.value as MergeRequestDiffResponse | undefined)
const mr = computed(() => changes.value?.mergeRequest)
const approved = computed(() => !!auth.me && mr.value?.approvedBy.includes(auth.me.userId))
const required = computed(() => features.editing?.requiredApprovals.effective ?? 0)
const counted = computed(() => mr.value?.approvedBy.filter(user => user !== mr.value?.authorId).length ?? 0)
const invalidates = () => [
  ['/v1/merge-requests'], ['/v1/documents/{id}/merge-requests'], ['/v1/merge-requests/{id}'],
  ['/v1/merge-requests/{id}/diff'], ['/v1/merge-requests/{id}/conflicts'],
]
const approve = useApiMutation('post', '/v1/merge-requests/{id}/approve', { invalidates })
const merge = useApiMutation('post', '/v1/merge-requests/{id}/merge', { invalidates })
const error = ref('')
const busy = computed(() => approve.isPending.value || merge.isPending.value || diff.isFetching.value)
const onError = (reason: Error) => { error.value = reason.message }

async function submit(action: 'approve' | 'merge') {
  if (busy.value || !id.value || !canReview.value || !changes.value) return
  const path = { id: id.value }
  error.value = ''
  // An old chat can stay open while someone pushes another commit.
  const before = changes.value
  const fresh = await diff.refetch()
  if (fresh.error || id.value !== path.id || !fresh.data || !canReview.value) return
  const current = fresh.data as MergeRequestDiffResponse
  const changed = current.pages.length !== before.pages.length || current.pages.some(({ documentId, compare }, i) => {
    const old = before.pages[i]
    return old?.documentId !== documentId || old.compare.to.revisionId !== compare.to.revisionId ||
      old.compare.from?.revisionId !== compare.from?.revisionId
  })
  if (current.mergeRequest.status !== 'open' || current.hiddenPages || current.mergeRequest.isDraft !== before.mergeRequest.isDraft ||
      current.mergeRequest.targetHeadRevisionId !== before.mergeRequest.targetHeadRevisionId || changed) {
    error.value = t('mr.reviewChanged')
    return
  }
  if (action === 'approve') approve.mutate({ path }, { onError })
  else merge.mutate({ path, body: { strategy: 'merge-commit' } }, { onError })
}
</script>

<template>
  <Skeleton v-if="valid && (lookup.isPending.value || (id && diff.isPending.value))" class="h-36 w-full" />
  <p v-else-if="!valid || lookup.isError.value || diff.isError.value || !mr || !changes" class="text-sm text-muted-foreground" role="status">
    {{ t('mr.reviewUnavailable') }}
  </p>
  <MergeRequestCard v-else v-slot="{ clean }" :merge-request="mr" class="max-w-[42rem]">
    <div class="space-y-2 border-t pt-3 text-sm">
      <details v-for="page in changes.pages" :key="page.documentId">
        <summary class="cursor-pointer rounded-sm py-1 [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring">
          {{ page.title || t('mr.untitledPage') }}
          <span class="ml-1 font-mono text-xs text-panel-tip-ink">+{{ page.compare.summary.additions }}</span>
          <span class="ml-1 font-mono text-xs text-panel-caution-ink">−{{ page.compare.summary.deletions }}</span>
        </summary>
        <DiffView :compare="page.compare" class="max-h-72 overflow-auto" />
      </details>
      <p v-if="changes.hiddenPages" class="text-xs text-panel-warning-ink">
        {{ t('mr.pagesHidden', { n: changes.hiddenPages }, changes.hiddenPages) }}
      </p>
      <div v-else-if="canReview && mr.status === 'open'" class="flex flex-wrap items-center gap-2">
        <p v-if="required && counted < required" class="w-full text-xs text-muted-foreground">
          {{ t('mr.needsApprovals', { required, have: counted }) }}
        </p>
        <Button size="sm" variant="outline" :disabled="busy || approved" @click="submit('approve')">
          <ThumbsUp class="size-3.5" />{{ approved ? t('mr.approvedTick') : t('mr.approve') }}
        </Button>
        <Button size="sm" :disabled="busy || !clean" @click="submit('merge')">
          <GitMerge class="size-3.5" />{{ t('mr.merge') }}
        </Button>
      </div>
      <p v-if="error" role="alert" class="text-xs text-destructive">{{ error }}</p>
    </div>
  </MergeRequestCard>
</template>
