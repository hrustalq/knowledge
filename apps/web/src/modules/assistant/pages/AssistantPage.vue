<script setup lang="ts">
// Workspace-level assistant: chats rail → conversation → pages touched.
//
// Three flush panes with their top borders on one line, built like the
// settings and projects rails — but as a `meta.fill` route (see app/App.vue),
// because a conversation owns the viewport rather than flowing down it. The
// transcript is the only thing that scrolls; the composer and both rails stay
// put. That is why this page takes its height from the column (`h-full`)
// instead of bleeding out of the page padding: every `flex-1` below here
// needs a definite number to resolve against.
//
// Rename and delete are confirmed by ThreadDialogs, shared with the editor's
// assistant panel — the same wording from the rail's row menu, the chat header
// or the panel.
import { PanelRight } from 'lucide-vue-next'
import { Button } from '@knowledge/ui/button'
import { useI18n } from 'vue-i18n'
import { computed, onMounted, onServerPrefetch, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useAssistantStore } from '@/entities/assistant'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@knowledge/ui/sheet'
import { PageLayout } from '@knowledge/ui/layout'
import { ChatRail } from '@/entities/assistant'
import { ChatPane } from '@/entities/assistant'
import ChatCitation from '../components/ChatCitation.vue'
import ThreadDocuments from '@/modules/assistant/components/ThreadDocuments.vue'
import { ThreadDialogs } from '@/entities/assistant'
import { useWorkspacesStore } from '@/stores/workspaces'
import { hydration } from '@/shared/utils/hydration'

const { t } = useI18n()

const assistant = useAssistantStore()
const route = useRoute()
const router = useRouter()
const workspaces = useWorkspacesStore()

/** Small screens only: the rail lives in a sheet rather than beside the chat. */
const railOpen = ref(false)
const detailsOpen = ref(false)

const dialogs = ref<InstanceType<typeof ThreadDialogs> | null>(null)

/** Focus stays put on touch, where the first field would raise the keyboard. */
function onSheetAutoFocus(event: Event) {
  if (matchMedia('(pointer: coarse)').matches) event.preventDefault()
}

// Open a linked chat (#71). Keep the URL on the subsequent selection so
// reloading or returning with Back cannot resurrect the original link.
const linked = computed(() => typeof route.params.threadId === 'string' ? route.params.threadId : '')
const citing = computed(() => 'message' in route.query)
const message = computed(() => typeof route.query.message === 'string' ? route.query.message : '')

watch(() => assistant.view.id, () => {
  if (!citing.value) syncSelection()
})

function syncSelection() {
  const thread = assistant.view.id
  if (!('threadId' in route.params) || (!citing.value && linked.value === (thread ?? ''))) return
  void router.replace({
    path: thread ? '/assistant/' + encodeURIComponent(thread) : '/assistant',
    query: { ...route.query, message: undefined }, hash: route.hash,
  })
}

/** The opening move: the cited excerpt, linked chat, else the latest one. */
function open() {
  if (citing.value) return assistant.threadsLoaded ? null : assistant.fetchThreads()
  // A linked chat opens by id, which loads no roster: ask for it too, or the
  // rail waits on skeletons for good.
  if (linked.value) {
    return Promise.all([assistant.openThread(linked.value), assistant.threadsLoaded ? null : assistant.fetchThreads()])
  }
  if (!assistant.activeThread) return assistant.openLatest()
  assistant.reuseView()
  return null
}

// The server makes the opening move (#1331), so the conversation is in the
// HTML rather than behind the JS, the hydration and two requests in a row.
onServerPrefetch(() => open()?.catch(() => undefined))
// What it settled on — a chat, or none to open — came with the hydrated state.
const openedOnServer = hydration.active && assistant.threadsLoaded && !assistant.error
// Set during setup, so the server render and the first paint already show a
// chat loading instead of an empty "New chat" that is about to be replaced (#931).
if (!citing.value && !hydration.active && !assistant.activeThread) assistant.resuming = true
watch([linked, citing], () => {
  if (!('threadId' in route.params) || citing.value) return
  if (linked.value) void openLinked()
  else if (assistant.view.id) assistant.startBlank()
})
onMounted(() => openLinked(openedOnServer))

async function openLinked(hydrated = false) {
  if (!hydrated) await open()
  if (citing.value) return
  // The authorized thread determines which workspace supplies live events,
  // models and page pickers when a shared link opens in another workspace.
  const thread = assistant.activeThread
  if (thread && !linked.value) syncSelection()
  if (thread?.workspaceId && thread.id === linked.value) workspaces.switchWorkspace(thread.workspaceId, route.fullPath)
}
</script>

<template>
  <!--
    `canvas`: a conversation owns the viewport rather than flowing down it, so
    the transcript is the only thing that scrolls while the composer and both
    rails stay put. Declaring it here is what pairs the page with `meta.fill` on
    its route — PageLayout warns in dev if the two ever disagree, which is the
    failure that leaves every `flex-1` below resolving against nothing.

    The chat rail stays a plain flex child rather than becoming a PageSubRail:
    below the shell's hinge it moves into a sheet instead of collapsing in
    place, which is a different affordance, not a narrower one.
  -->
  <PageLayout variant="canvas">
    <div class="flex min-h-0 flex-1 overflow-hidden">
      <!-- Below lg the rail would eat a phone screen, so it moves into a sheet
           opened from the chat header instead of stacking above the transcript. -->
      <ChatRail class="hidden lg:flex" @opened="syncSelection" @rename="dialogs?.rename($event)" @delete="dialogs?.remove($event)" />

      <ChatCitation
        v-if="citing" :key="route.fullPath" :thread="linked" :message="message"
        @browse="railOpen = true" @latest="router.replace({ query: { ...route.query, message: undefined } })" @blank="syncSelection"
      />
      <ChatPane v-else @rename="dialogs?.rename($event)" @delete="dialogs?.remove($event)" @browse="railOpen = true">
        <template #details>
          <Button
            variant="ghost" size="icon-sm" class="shrink-0 xl:hidden"
            :aria-label="t('chat.detailsTitle')" aria-haspopup="dialog" @click="detailsOpen = true"
          >
            <PanelRight class="size-4" />
          </Button>
        </template>
      </ChatPane>

      <ThreadDocuments v-if="!citing" class="hidden xl:flex" />
    </div>
  </PageLayout>

  <Sheet v-model:open="railOpen">
    <!-- On touch, opening the list must not raise the keyboard over it: the
         search field is the first focusable thing in the sheet (#1066). The
         rail's header steps clear of the sheet's close, which sat on the
         field's right end. -->
    <SheetContent side="left" class="w-72 p-0" @open-auto-focus="onSheetAutoFocus">
      <SheetHeader class="sr-only">
        <SheetTitle>{{ t('chat.chats') }}</SheetTitle>
      </SheetHeader>
      <!-- The sheet is the host: `embedded` gives the rail its width and drops
           its own divider, so the only edge here is the sheet's. -->
      <ChatRail
        in-sheet
        embedded
        class="flex"
        @rename="dialogs?.rename($event)"
        @delete="dialogs?.remove($event)"
        @opened="railOpen = false; syncSelection()"
      />
    </SheetContent>
  </Sheet>

  <Sheet v-model:open="detailsOpen">
    <SheetContent side="right" :aria-describedby="undefined" class="w-80 max-w-full p-0" @open-auto-focus="onSheetAutoFocus">
      <SheetHeader class="sr-only">
        <SheetTitle>{{ t('chat.detailsTitle') }}</SheetTitle>
      </SheetHeader>
      <ThreadDocuments in-sheet class="flex" />
    </SheetContent>
  </Sheet>

  <ThreadDialogs ref="dialogs" />
</template>
