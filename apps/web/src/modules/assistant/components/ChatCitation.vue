<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { PanelLeft } from 'lucide-vue-next'
import { UUID_RE, type AssistantSessionWindow } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { useAssistantStore } from '@/entities/assistant'
import { formatDateTime } from '@/shared/utils/format'

const props = defineProps<{ thread: string; message: string }>()
defineEmits<{ browse: []; latest: []; blank: [] }>()
const { t } = useI18n()
const assistant = useAssistantStore()
const excerpt = ref<AssistantSessionWindow | null>()
const transcript = ref<HTMLElement>()
const read = new AbortController()
onUnmounted(() => read.abort())

// Keep excerpts out of the editable conversation, including its live refreshes.
onMounted(async () => {
  const { thread, message } = props
  if (!UUID_RE.test(thread) || !UUID_RE.test(message)) {
    excerpt.value = null
    return
  }
  const result = await assistant.readCitation(thread, message, read.signal).catch(() => null)
  if (read.signal.aborted) return
  excerpt.value = result?.threadId === thread && result.messages.some(m => m.messageId === message) ? result : null
  await nextTick()
  const target = transcript.value?.querySelector<HTMLElement>('[aria-current]')
  target?.focus({ preventScroll: true })
  target?.scrollIntoView({ block: 'start' })
})
</script>

<template>
  <section class="flex min-w-0 flex-1 flex-col">
    <header class="flex h-14 shrink-0 items-center gap-2 border-b px-4 lg:px-8">
      <Button variant="ghost" size="icon" class="lg:hidden" :aria-label="t('chat.browseChats')" @click="$emit('browse')">
        <PanelLeft class="size-4" />
      </Button>
      <div class="min-w-0 flex-1">
        <h1 class="truncate text-sm font-semibold">{{ excerpt?.title || t('chat.citation') }}</h1>
        <p v-if="excerpt?.archived" class="text-caption text-muted-foreground">{{ t('chat.archivedChats') }}</p>
      </div>
      <Button v-if="excerpt" variant="outline" @click="$emit('latest')">{{ t('chat.jumpToLatest') }}</Button>
      <Button v-else variant="outline" @click="assistant.startBlank(); $emit('blank')">{{ t('chat.newChat') }}</Button>
    </header>
    <p v-if="!excerpt" role="status" class="m-auto p-6 text-sm text-muted-foreground">
      {{ excerpt === null ? t('chat.citationUnavailable') : t('common.loading') }}
    </p>
    <div v-else ref="transcript" class="quiet-scroll min-h-0 overflow-y-auto p-4">
      <article
        v-for="turn in excerpt.messages" :key="turn.messageId"
        :aria-current="turn.messageId === message ? 'true' : undefined"
        :tabindex="turn.messageId === message ? -1 : undefined"
        class="mx-auto mb-4 max-w-2xl scroll-mt-4 rounded-lg p-4 text-sm aria-current:bg-muted aria-current:ring-2 aria-current:ring-ring"
      >
        <div class="mb-2 flex flex-wrap items-baseline gap-x-2">
          <strong>{{ turn.role === 'assistant' ? t('nav.assistant') : t('chat.you') }}</strong>
          <time class="text-caption text-muted-foreground" :datetime="turn.date">{{ formatDateTime(turn.date) }}</time>
          <span v-if="turn.messageId === message" class="text-caption font-medium">{{ t('chat.citation') }}</span>
        </div>
        <p class="whitespace-pre-wrap wrap-anywhere">{{ turn.content }}</p>
      </article>
    </div>
  </section>
</template>
