<script setup lang="ts">
// The conversation column: header, transcript, composer. It owns the turn —
// the rail beside it only ever switches which thread is open, and the
// documents pane only reads what the turn produced.
import { useI18n } from 'vue-i18n'
import { computed, nextTick, ref, watch } from 'vue'
import { toast } from 'vue-sonner'
import { MoreHorizontal, PanelLeft, Plus } from 'lucide-vue-next'
import type {
  AssistantFlowAnswer,
  AssistantMessageInfo,
  AssistantThreadSummary,
} from '@knowledge/contracts'
import type { A2uiActionMessage } from '@knowledge/a2ui'
import { useAssistantStore } from '@/entities/assistant/model/assistant.store'
import { getWorkspaceId } from '@/shared/api/api'
import { useProjectsStore } from '@/stores/projects'
import { useAuthStore } from '@/stores/auth'
import { usePermission, usePermissionsStore } from '@/stores/permissions'
import { Button } from '@knowledge/ui/button'
import ThreadMenu from './ThreadMenu.vue'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@knowledge/ui/dialog'
import ChatTranscript from './ChatTranscript.vue'
import ChatComposer, { type ComposerMessage } from './ChatComposer.vue'
import { threadLabel } from '../model/thread-label'
import { useChatReferences } from '../model/use-chat-references'
import { hasMention } from '../model/chat-references'

const { t } = useI18n()

const props = defineProps<{
  documentId?: string
  /**
   * Mounted inside another surface's chrome — the editor's assistant panel
   * (docs/features/34). The host draws the header, so this draws none, and the
   * whole column sizes itself by its container rather than the viewport: a
   * 24rem panel on a wide screen is still a narrow chat.
   */
  embedded?: boolean
}>()
// Rename/delete are confirmed by the page, which owns one set of dialogs
// shared with the rail's row menu.
const emit = defineEmits<{
  rename: [AssistantThreadSummary]
  delete: [AssistantThreadSummary]
  /** Small screens only: open the chat rail, which lives in a sheet there. */
  browse: []
}>()

const assistant = useAssistantStore()
const referencesFor = useChatReferences(() => assistant.messages)
const permissions = usePermissionsStore()
const auth = useAuthStore()
const projects = useProjectsStore()
watch([getWorkspaceId, () => projects.activeId, () => auth.me?.userId, () => permissions.loadedFor, () => permissions.grants,
  () => assistant.shared, () => assistant.view], (_, __, cleanup) => {
  const view = assistant.view
  cleanup(() => {
    view.scriptReceipt = null
    view.receiptEpoch++
  })
}, { immediate: true, flush: 'sync' })
const canContribute = usePermission('workspace:contribute')
const composerEl = ref<InstanceType<typeof ChatComposer> | null>(null)
const transcriptEl = ref<InstanceType<typeof ChatTranscript> | null>(null)

/** No thread yet and one is on its way: the header says nothing rather than "New chat" (#931). */
const opening = computed(() => !assistant.activeThread && (assistant.resuming || assistant.messagesLoading))
const title = computed(() => (assistant.activeThread ? threadLabel(assistant.activeThread, t('chat.untitled')) : t('chat.newChat')))

const placeholder = computed(() =>
  props.embedded || props.documentId ? t('editorAi.placeholder') : t('chat.askPlaceholderWorkspace'),
)

async function handleSend({ content, ...options }: ComposerMessage) {
  const view = assistant.view
  transcriptEl.value?.scrollToEnd()
  await assistant.sendMessage(content, props.documentId, options)
  if (assistant.view === view) void nextTick(() => composerEl.value?.focus())
}

/**
 * A filled-in form goes back as an ordinary turn — the composed text is the
 * message, and a flow step's structured answer rides beside it (#425).
 */
async function handlePromptAnswer(text: string, answer?: AssistantFlowAnswer) {
  transcriptEl.value?.scrollToEnd()
  await assistant.sendMessage(text, props.documentId, { answer })
  // The next question of a flow takes focus itself, so Enter answers it.
  const next = assistant.messages.at(-1)?.prompt
  if (next?.kind === 'form' && next.flow) return
  void nextTick(() => composerEl.value?.focus())
}

/**
 * A click inside an A2UI surface (docs/features/92) goes back as an ordinary
 * turn carrying the action — the same surface id, so the answer updates the
 * view the person is looking at rather than opening a second one.
 */
async function handleSurfaceAction(text: string, action: A2uiActionMessage) {
  transcriptEl.value?.scrollToEnd()
  await assistant.sendMessage(text, props.documentId, { a2uiAction: action })
}

/**
 * Accepting a mode-switch prompt flips the chat to Agent and immediately
 * re-sends what the assistant said it would do. The user agreed to a specific
 * action, so making them retype it — or even press send again — would be
 * asking twice for one decision.
 *
 * A handoff (#1478) carries the target agent and the offering message's id:
 * the server re-checks that offer against the thread before storing the turn,
 * and rebuilds the gathered context from it. Declining is doing nothing — no
 * request is made until this runs.
 */
async function handleModeSwitch(intent: string, agent?: string, messageId?: string) {
  assistant.view.composer.mode = 'agent'
  if (agent) assistant.view.composer.agentKey = agent
  transcriptEl.value?.scrollToEnd()
  await assistant.sendMessage(intent, props.documentId, {
    agentKey: agent ?? '',
    handoffFrom: messageId,
  })
  void nextTick(() => composerEl.value?.focus())
}

/**
 * Rewinding is confirmed here rather than in the page, so the ChatPane mounted
 * in the editor's rail gets the same dialog without a second copy of it. It is
 * confirmed at all because the turns it drops do not come back.
 */
const resetting = ref<AssistantMessageInfo | null>(null)
const rewinding = ref(false)

/** How many turns the pending reset would take with it — the same cut the store makes. */
const resetCount = computed(() => {
  const target = resetting.value
  if (!target) return 0
  const at = assistant.messages.findIndex((m) => m.id === target.id)
  if (at < 0) return 1
  // A reply is re-asked, so the cut starts at the question above it, not at the reply.
  const from =
    target.role === 'user'
      ? at
      : assistant.messages
          .slice(0, at)
          .map((m) => m.role)
          .lastIndexOf('user')
  return from < 0 ? 1 : assistant.messages.length - from
})

async function confirmReset() {
  const target = resetting.value
  if (!target || rewinding.value) return
  rewinding.value = true
  try {
    const { restored } = await assistant.resetFrom(target, {
      documentId: props.documentId,
      mode: assistant.view.composer.mode,
    })
    resetting.value = null
    // A user message comes back to the composer: you rewound to just before
    // saying it, which is exactly where it was about to be typed.
    if (restored !== null) {
      void nextTick(() => composerEl.value?.setDraft(restored, referencesFor(target)))
    } else {
      void nextTick(() => composerEl.value?.focus())
    }
  } catch (e) {
    toast.error((e as Error).message)
  } finally {
    rewinding.value = false
  }
}

async function handleEdit(payload: { message: AssistantMessageInfo; content: string }) {
  transcriptEl.value?.scrollToEnd()
  try {
    const refs = referencesFor(payload.message).filter(ref =>
      !hasMention(payload.message.content, ref) || hasMention(payload.content, ref),
    )
    await assistant.editMessage(payload.message.id, payload.content, {
      documentId: props.documentId,
      mode: assistant.view.composer.mode,
      documentRefs: refs.filter(ref => ref.kind === 'page').map(ref => ref.id),
      skillIds: refs.filter(ref => ref.kind === 'skill').map(ref => ref.id),
    })
  } catch (e) {
    toast.error((e as Error).message)
  }
  void nextTick(() => composerEl.value?.focus())
}

/** For a host's empty state: put a suggestion in the composer, ready to send or reword. */
function prefill(text: string) {
  composerEl.value?.setDraft(text)
  void nextTick(() => composerEl.value?.focus())
}

/**
 * For a host that starts the conversation itself — the editor filling a page
 * from a template (issue #69): sent as typed, in the composer's current mode.
 */
async function send(text: string) {
  transcriptEl.value?.scrollToEnd()
  await assistant.sendMessage(text, props.documentId)
}

defineExpose({ prefill, send, focus: () => composerEl.value?.focus() })

function startNewThread() {
  assistant.startBlank()
  void nextTick(() => composerEl.value?.focus())
}
</script>

<template>
  <section class="@container flex min-h-0 min-w-0 flex-1 flex-col">
    <header v-if="!embedded" class="flex h-14 shrink-0 items-center gap-2 border-b px-4 @3xl:px-8">
      <!-- The rail is a sheet below lg, so the way back to the chat list has
           to live in the header there. -->
      <Button
        variant="ghost"
        size="icon-sm"
        class="-ml-1 shrink-0 lg:hidden"
        :aria-label="t('chat.browseChats')"
        @click="emit('browse')"
      >
        <PanelLeft class="size-4" />
      </Button>

      <div class="min-w-0 flex-1">
        <h1 class="truncate text-sm font-semibold" :class="{ invisible: opening }">{{ title }}</h1>
        <p class="truncate text-caption text-muted-foreground">
          {{ assistant.activeThread?.archivedAt ? t('chat.archivedChats') : t('chat.headerHint') }}
        </p>
      </div>

      <Button variant="ghost" size="sm" class="shrink-0" @click="startNewThread">
        <Plus class="size-3.5" />
        <span class="sr-only sm:not-sr-only">{{ t('chat.newChat') }}</span>
      </Button>

      <slot name="details" />

      <ThreadMenu
        v-if="assistant.activeThread"
        :thread="assistant.activeThread"
        @rename="emit('rename', $event)"
        @delete="emit('delete', $event)"
      >
        <Button variant="ghost" size="icon-sm" class="shrink-0" :aria-label="t('chat.chatActions')">
          <MoreHorizontal class="size-4" />
        </Button>
      </ThreadMenu>
    </header>

    <ChatTranscript
      :key="assistant.view.id"
      ref="transcriptEl"
      :messages="assistant.messages"
      :references-for="referencesFor"
      :live="assistant.live"
      :selected-agent="composerEl?.selectedAgent"
      :loading="assistant.messagesLoading || assistant.resuming"
      :error="assistant.error"
      :thread-id="assistant.view.id ?? null"
      @answer="handlePromptAnswer"
      @switch-mode="handleModeSwitch"
      @reset="resetting = $event"
      @edit="handleEdit"
      @surface-action="handleSurfaceAction"
      @prompt="prefill"
    >
      <template v-if="$slots.empty" #empty>
        <slot name="empty" :prefill="prefill" />
      </template>
    </ChatTranscript>

    <!-- Whatever the host needs said between the conversation and the input —
         the editor's panel puts its pending-suggestions bar here. -->
    <slot name="dock" />

    <p v-if="assistant.readOnly" class="shrink-0 border-t px-4 py-4 text-center text-sm text-muted-foreground">
      {{ t('chat.share.readHint') }}
    </p>
    <p v-else-if="assistant.shared" class="shrink-0 border-t px-4 py-2 text-center text-caption text-muted-foreground">
      {{ assistant.activeThread?.sharedMode ? t('chat.share.cowork') : t('chat.share.shared') }} · {{ t('chat.share.visible') }}
    </p>
    <ChatComposer
      v-if="!assistant.readOnly && (!assistant.view.id || assistant.activeThread)"
      :key="assistant.composerKey"
      ref="composerEl"
      :sending="assistant.sending"
      :placeholder="placeholder"
      :references-for="referencesFor"
      :can-edit="canContribute"
      :document-id="documentId ?? assistant.activeThread?.documentId ?? undefined"
      @send="handleSend"
      @stop="assistant.stopStreaming()"
    />
  </section>

  <Dialog :open="resetting !== null" @update:open="(open: boolean) => { if (!open) resetting = null }">
    <DialogContent class="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>
          {{ resetting?.role === 'user' ? t('chat.resetTitle') : t('chat.askAgainTitle') }}
        </DialogTitle>
        <DialogDescription>
          <template v-if="resetting?.role === 'user'">
            {{ t('chat.resetBodyUser', { count: t('count.messages', { n: resetCount }, resetCount) }) }}
          </template>
          <template v-else>
            {{ t('chat.resetBodyAssistant', { count: t('count.messages', { n: resetCount }, resetCount), mode: t(assistant.view.composer.mode === 'ask' ? 'chat.modeAsk' : 'chat.modeAgent') }) }}
          </template>
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="ghost" @click="resetting = null">{{ t('common.cancel') }}</Button>
        <Button variant="destructive" :disabled="rewinding" @click="confirmReset">
          {{ rewinding ? t('chat.rewinding') : resetting?.role === 'user' ? t('chat.reset') : t('chat.askAgain') }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
