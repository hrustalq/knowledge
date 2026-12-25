<script setup lang="ts">
import { ref } from 'vue'
import ThreadShareDialog from './ThreadShareDialog.vue'
import { useI18n } from 'vue-i18n'
import { Archive, ArchiveRestore, GitFork, Pencil, Search, SearchX, Share2, Trash2 } from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import type { AssistantThreadSummary } from '@knowledge/contracts'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@knowledge/ui/dropdown-menu'
import { useAssistantStore } from '../model/assistant.store'

const { t } = useI18n()
const sharing = ref(false)
const assistant = useAssistantStore()
const props = defineProps<{ thread: AssistantThreadSummary }>()
const emit = defineEmits<{ rename: [AssistantThreadSummary]; delete: [AssistantThreadSummary]; opened: [] }>()

async function fork() {
  try {
    await assistant.forkThread(props.thread.id)
    emit('opened')
  } catch (e) {
    toast.error((e as Error).message)
  }
}
</script>

<template>
  <DropdownMenu v-if="!thread.sharedMode">
    <DropdownMenuTrigger as-child><slot /></DropdownMenuTrigger>
    <DropdownMenuContent align="end" class="w-64 max-w-[calc(100vw-1rem)]">
      <DropdownMenuItem @select="sharing = true">
        <Share2 class="size-3.5" />
        {{ t('chat.share.title') }}
      </DropdownMenuItem>
      <DropdownMenuItem @select="emit('rename', thread)">
        <Pencil class="size-3.5" />
        {{ t('chat.rename') }}
      </DropdownMenuItem>
      <DropdownMenuItem :disabled="!!assistant.running[thread.id]" @select="fork">
        <GitFork class="size-3.5" />
        {{ t('chat.fork') }}
      </DropdownMenuItem>
      <DropdownMenuItem @select="assistant.updateThreadSettings(thread.id, { archived: !thread.archivedAt }).catch(e => toast.error(e.message))">
        <ArchiveRestore v-if="thread.archivedAt" class="size-3.5" />
        <Archive v-else class="size-3.5" />
        {{ thread.archivedAt ? t('chat.restore') : t('chat.archive') }}
      </DropdownMenuItem>
      <DropdownMenuItem
        @select="assistant.updateThreadSettings(thread.id, { excludedFromAgentSearch: !thread.excludedFromAgentSearch }).catch(e => toast.error(e.message))"
      >
        <Search v-if="thread.excludedFromAgentSearch" class="size-3.5" />
        <SearchX v-else class="size-3.5" />
        <span>
          {{ thread.excludedFromAgentSearch ? t('chat.includeInAgentSearch') : t('chat.excludeFromAgentSearch') }}
          <span class="block text-caption text-muted-foreground">{{ t('chat.agentSearchHint') }}</span>
        </span>
      </DropdownMenuItem>
      <DropdownMenuItem variant="destructive" :disabled="!!assistant.running[thread.id]" @select="emit('delete', thread)">
        <Trash2 class="size-3.5" />
        {{ t('chat.delete') }}
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
  <ThreadShareDialog v-if="sharing" :thread="thread" @close="sharing = false" />
</template>
