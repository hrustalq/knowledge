<script setup lang="ts">
// The chat roster — the same rail construction the projects settings page
// uses: filter at the top, a virtualized list in the middle, the create
// action pinned to the foot behind its own divider.
//
// Rows are a fixed two lines, so this uses VueUse's fixed-height virtualizer
// (as the project rail does) rather than the measuring one the transcript
// needs. Search runs server-side over titles *and* message bodies, because
// almost no one renames a chat and a title-only filter would find nothing.
import { useI18n } from 'vue-i18n'
import { computed, ref, watch } from 'vue'
import { refDebounced, useInfiniteScroll, useVirtualList } from '@vueuse/core'
import { Archive, MessagesSquare, MoreHorizontal, Plus, Search, X } from 'lucide-vue-next'
import type { AssistantThreadSummary } from '@knowledge/contracts'
import { relativeTime } from '@/shared/api/api'
import { useAssistantStore } from '@/entities/assistant/model/assistant.store'
import { Button } from '@knowledge/ui/button'
import { Input } from '@knowledge/ui/input'
import { Skeleton } from '@knowledge/ui/skeleton'
import ThreadMenu from './ThreadMenu.vue'
import { threadLabel } from '../model/thread-label'

const { t } = useI18n()

const assistant = useAssistantStore()

/** Row height must match the markup below — the virtualizer positions by it. */
const ROW_HEIGHT = 52

const query = ref(assistant.search)
const debouncedQuery = refDebounced(query, 250)
watch(debouncedQuery, (q) => void assistant.setSearch(q))

const threads = computed<AssistantThreadSummary[]>(() => assistant.threads)
const { list, containerProps, wrapperProps } = useVirtualList(threads, {
  itemHeight: ROW_HEIGHT,
  overscan: 8,
})

useInfiniteScroll(containerProps.ref, async () => { await assistant.loadMoreThreads() }, {
  distance: ROW_HEIGHT * 4,
  canLoadMore: () => assistant.nextCursor !== null && !assistant.threadsLoading,
})

// Blank until the first message: a click that is abandoned leaves no empty chat in the roster (#931).
function startNewThread() {
  assistant.startBlank()
  emit('opened')
}

// Rename and delete are confirmed in dialogs the page owns, because the chat
// header offers the same two actions on the open thread — one implementation,
// one set of wording, whichever control you reached for. `opened` lets the
// small-screen sheet close itself once a chat has been picked.
/**
 * `embedded` is for a host that already owns the divider — the editor's AI
 * panel, the assistant's mobile sheet. It drops the rail's fixed 16rem width
 * and its right border and takes the host's width instead, so a long title
 * truncates inside the host rather than widening the roster. `inSheet` only
 * leaves room for the sheet's own close control (#1066).
 */
defineProps<{ inSheet?: boolean; embedded?: boolean }>()

const emit = defineEmits<{
  rename: [AssistantThreadSummary]
  delete: [AssistantThreadSummary]
  opened: []
}>()

function open(threadId: string) {
  void assistant.openThread(threadId)
  emit('opened')
}
</script>

<template>
  <div
    class="flex h-full flex-col bg-background"
    :class="embedded ? 'w-full min-w-0' : 'w-64 shrink-0 border-r'"
  >
    <!-- h-14 so this divider lands on the same line as the chat header's and
         the documents pane's. Three panes, one horizontal rule across them. -->
    <div class="relative flex h-14 shrink-0 items-center border-b px-2" :class="inSheet && 'pr-12'">
      <Search class="pointer-events-none absolute left-4 size-3.5 text-muted-foreground" />
      <Input
        v-model="query"
        :placeholder="t('chat.searchChats')"
        :aria-label="t('chat.searchChats')"
        class="h-8 pr-7 pl-8 text-sm"
      />
      <button
        v-if="query"
        type="button"
        :aria-label="t('chat.clearSearch')"
        class="absolute rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
        :class="inSheet ? 'right-14' : 'right-4'"
        @click="query = ''"
      >
        <X class="size-3.5" />
      </button>
    </div>

    <Button
      variant="ghost"
      size="sm"
      class="mx-2 my-1 shrink-0 justify-start"
      @click="assistant.showArchived(!assistant.archived)"
    >
      <MessagesSquare v-if="assistant.archived" class="size-3.5" />
      <Archive v-else class="size-3.5" />
      {{ assistant.archived ? t('chat.activeChats') : t('chat.archivedChats') }}
    </Button>

    <div v-if="assistant.rosterError" class="p-3 text-xs">
      <p role="alert">{{ assistant.rosterError }}</p>
      <Button variant="ghost" size="sm" @click="assistant.fetchThreads()">{{ t('common.retry') }}</Button>
    </div>
    <div v-else-if="!assistant.threadsLoaded" class="space-y-1.5 p-2">
      <Skeleton v-for="i in 6" :key="i" class="h-11 w-full" />
    </div>

    <p v-else-if="threads.length === 0" class="p-3 text-xs leading-relaxed text-muted-foreground">
      <template v-if="query">{{ t('chat.noChatsMatch', { query }) }}</template>
      <template v-else>{{ assistant.archived ? t('chat.archiveEmpty') : t('chat.noChatsYet') }}</template>
    </p>

    <!-- Virtualized roster: the only part of the rail that scrolls. x is clipped
         because the virtualizer's container only names overflow-y, and a
         container with one scrolling axis computes the other as auto — a row
         one pixel too wide would then pan the list sideways (#1535). -->
    <div v-else v-bind="containerProps" class="quiet-scroll min-h-0 flex-1 overflow-x-hidden">
      <ul v-bind="wrapperProps">
        <li v-for="{ data: thread } in list" :key="thread.id">
          <!-- Square and full-bleed, like the settings and projects rails:
               a rounded card inside a rail reads as a floating object in a
               list of them, and 16rem is too narrow to spend on the inset. -->
          <div
            class="group/row relative flex min-w-0 items-center border-l-2 transition-colors"
            :class="
              thread.id === assistant.activeThread?.id
                ? 'border-primary bg-primary/10'
                : 'border-transparent hover:bg-accent'
            "
            :style="{ height: `${ROW_HEIGHT}px` }"
          >
            <button
              type="button"
              class="flex h-full min-w-0 flex-1 flex-col justify-center gap-0.5 px-2.5 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              :aria-current="thread.id === assistant.activeThread?.id ? 'true' : undefined"
              @click="open(thread.id)"
            >
              <span
                class="truncate text-sm leading-tight"
                :class="thread.id === assistant.activeThread?.id ? 'font-medium text-primary' : 'text-foreground/90'"
              >
                {{ threadLabel(thread, t('chat.untitled')) }}
              </span>
              <span class="truncate text-caption text-muted-foreground">
                <template v-if="thread.sharedMode">{{ t(`chat.share.${thread.sharedMode}`) }} · </template>
                <template v-else-if="thread.shares?.length">{{ t('chat.share.shared') }} · </template>
                {{ relativeTime(thread.updatedAt) }}
              </span>
            </button>

            <!-- Row actions stay hidden until the row is hovered or the menu
                 has focus, so a list of chats reads as a list of chats. -->
            <ThreadMenu :thread="thread" @rename="emit('rename', $event)" @delete="emit('delete', $event)" @opened="emit('opened')">
              <Button
                variant="ghost"
                size="icon-sm"
                class="mr-1 shrink-0 opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"
                :aria-label="t('chat.actionsFor', { name: threadLabel(thread, t('chat.untitled')) })"
              >
                <MoreHorizontal class="size-4" />
              </Button>
            </ThreadMenu>
          </div>
        </li>
      </ul>
    </div>

    <div v-if="assistant.threadsLoading && assistant.threadsLoaded" class="px-3 pb-1 text-caption text-muted-foreground">
      {{ t('chat.loadingMore') }}
    </div>

    <!-- Create sits at the foot of the rail, below its own divider. -->
    <div class="mt-auto shrink-0 border-t p-2">
      <Button variant="outline" size="sm" class="w-full justify-start" @click="startNewThread">
        <Plus class="size-4" />
        {{ t('chat.newChat') }}
      </Button>
    </div>
  </div>
</template>
