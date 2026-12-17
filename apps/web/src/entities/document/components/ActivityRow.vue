<script setup lang="ts">
import { computed } from 'vue'
import { RouterLink } from 'vue-router'
import { Bot, FileCheck2, FilePenLine, FilePlus2, GitBranch, GitPullRequest, History, MessageSquare, Paperclip, Workflow } from 'lucide-vue-next'
import type { ActivityEntry } from '@knowledge/contracts'
import { UserChip, isRealAccount } from '@/entities/person'
import { formatDateTime, formatRelative } from '@/shared/utils/format'

const props = defineProps<{
  entry: ActivityEntry
  actor: string
  action: string
  subject: string
  fixed: boolean
}>()

const glyph = computed(() => {
  const code = props.entry.action
  if (code.includes('.comment.')) return MessageSquare
  if (code.startsWith('merge-request.')) return GitPullRequest
  if (code === 'document.created') return FilePlus2
  if (code === 'document.verified') return FileCheck2
  if (code.startsWith('document.') || code.startsWith('revision.')) return FilePenLine
  if (code.startsWith('branch.') || code.startsWith('git.')) return GitBranch
  if (code.startsWith('ai.')) return Bot
  if (code.startsWith('workflow.')) return Workflow
  if (code.startsWith('attachment.')) return Paperclip
  return History
})
</script>

<template>
  <!-- The rail can be narrow even on desktop. Only virtual rows need a fixed height. -->
  <div
    role="listitem"
    class="grid grid-cols-[1rem_minmax(0,1fr)_auto] content-center items-center gap-x-2.5 gap-y-1 border-b px-2 text-sm last:border-0 hover:bg-muted/50 @2xl:grid-cols-[1rem_minmax(0,1fr)_minmax(0,1fr)_auto]"
    :class="fixed ? '' : 'py-2'"
  >
    <component :is="glyph" class="size-4 text-muted-foreground" aria-hidden="true" />
    <div
      class="flex min-w-0 items-center gap-1.5 text-xs @2xl:text-sm"
      :class="{ '@2xl:col-span-2': !subject }"
    >
      <UserChip v-if="isRealAccount(entry.actor)" :user-id="entry.actor" size="sm" class="max-w-[45%] shrink-0 font-medium" />
      <span v-else class="max-w-[45%] shrink-0 truncate font-medium" :title="actor">{{ actor }}</span>
      <span class="min-w-0 text-muted-foreground" :class="fixed ? 'truncate' : 'break-words'" :title="action">{{ action }}</span>
    </div>
    <RouterLink
      v-if="entry.documentId"
      :to="`/documents/${entry.documentId}`"
      :title="subject"
      class="col-span-2 col-start-2 row-start-2 truncate rounded-sm font-medium outline-none hover:text-primary hover:underline focus-visible:ring-3 focus-visible:ring-ring @2xl:col-span-1 @2xl:col-start-3 @2xl:row-start-1"
    >
      {{ subject }}
    </RouterLink>
    <span v-else-if="subject" class="col-span-2 col-start-2 row-start-2 truncate font-medium @2xl:col-span-1 @2xl:col-start-3 @2xl:row-start-1" :class="{ 'font-mono text-xs': entry.metadata.branch }" :title="subject">{{ subject }}</span>
    <!-- A relative minute can roll over between SSR and hydration. -->
    <time
      data-allow-mismatch="text"
      :datetime="entry.createdAt"
      :title="formatDateTime(entry.createdAt)"
      class="col-start-3 row-start-1 justify-self-end text-xs whitespace-nowrap text-muted-foreground tabular-nums @2xl:col-start-4 @2xl:min-w-24 @2xl:text-right"
    >{{ formatRelative(entry.createdAt) }}</time>
  </div>
</template>
