<script setup lang="ts">
// The editor's assistant (docs/features/34): the assistant page's chat, pinned
// to the page being written and able to write into it.
//
// Same composer, same modes, same threads — ChatPane, mounted `embedded` — so
// nothing the assistant page can do is missing here and nothing here can drift
// from it. What the panel adds is the editor's side: the draft goes with every
// turn (stores/assistant's draft bridge, wired by EditorPage), and whatever
// the assistant writes into the page is summarized in the dock above the
// composer, where the author accepts or discards it without hunting.
//
// It opens on the right edge, beside the page it is changing. The navigation
// rail on the left stays as the author left it: the conversation is a second
// thing to look at, not a replacement for getting somewhere else.
import { useI18n } from 'vue-i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { History, PanelRightClose, Sparkles, SquarePen } from 'lucide-vue-next'
import { useAssistantStore } from '@/entities/assistant'
import { Button } from '@knowledge/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@knowledge/ui/tooltip'
import { ChatPane } from '@/entities/assistant'
import { ChatRail } from '@/entities/assistant'
import { ThreadDialogs } from '@/entities/assistant'
import { threadLabel } from '@/entities/assistant'

const { t } = useI18n()

const props = defineProps<{
  documentId: string | null
  /** Suggestions written into the page and not yet decided on. */
  pending: { count: number; streaming: boolean }
  /** The draft has no body yet — the starters change from "improve" to "draft". */
  blank: boolean
  /** The platform's modifier, for the shortcut hints. */
  mod: string
}>()

const emit = defineEmits<{
  close: []
  accept: []
  discard: []
  reveal: []
}>()

const assistant = useAssistantStore()
const dialogs = ref<InstanceType<typeof ThreadDialogs> | null>(null)
const pane = ref<InstanceType<typeof ChatPane> | null>(null)

/** The chat, or the list of chats — one column, so browsing replaces rather than squeezes. */
const view = ref<'chat' | 'threads'>('chat')

const subtitle = computed(() => (assistant.activeThread ? threadLabel(assistant.activeThread, t('chat.untitled')) : t('editorAi.newChat')))

/** The header's second line: the open chat's name, or what the roster view is showing instead. */
const subtitleText = computed(() => (view.value === 'threads' ? t('editorAi.allChats') : subtitle.value))

// A chat title can outrun the 24rem panel — Russian especially — and a clipped
// name is unreadable rather than merely shortened. The tooltip exists only
// while the line actually overflows, and the line is a tab stop only then, so a
// title that fits adds neither (#1537).
const subtitleEl = ref<HTMLElement | null>(null)
const subtitleTruncated = ref(false)

/** The rendered line is the only truth: an ellipsis means scrollWidth outgrew clientWidth. */
function measureSubtitle() {
  const el = subtitleEl.value
  subtitleTruncated.value = el !== null && el.scrollWidth > el.clientWidth
}

// The tooltip is controlled for one reason: when a resize makes the title fit
// again the trigger goes disabled, losing the pointer handlers that would
// otherwise close a tooltip left open over text that is now whole.
const subtitleTipOpen = ref(false)
watch(subtitleTruncated, (cut) => {
  if (!cut) subtitleTipOpen.value = false
})

let subtitleSize: ResizeObserver | null = null
onMounted(async () => {
  await nextTick()
  measureSubtitle()
  // The panel takes its host's width (24rem inline, 92vw in the drawer), so the
  // line re-measures whenever its own box does. A new title can overflow
  // without resizing anything, which the text watcher below covers.
  if (subtitleEl.value && typeof ResizeObserver !== 'undefined') {
    subtitleSize = new ResizeObserver(measureSubtitle)
    subtitleSize.observe(subtitleEl.value)
  }
})
onBeforeUnmount(() => subtitleSize?.disconnect())
watch(subtitleText, async () => {
  await nextTick()
  measureSubtitle()
})

/** Settles once the panel knows which chat it is showing — what `fill` waits for. */
let opened: Promise<void> = Promise.resolve()
onMounted(() => {
  opened = assistant.openForDocument(props.documentId)
})
// A page saved for the first time gets its id mid-session; the chat it was
// having is the chat about it, so nothing reopens.
watch(
  () => props.documentId,
  (id, was) => {
    if (was !== null) void assistant.openForDocument(id)
  },
)

function newChat() {
  assistant.startBlank()
  view.value = 'chat'
  pane.value?.focus()
}

const starters = computed(() =>
  props.blank
    ? [t('editorAi.starter.outline'), t('editorAi.starter.draftFromTitle'), t('editorAi.starter.template')]
    : [t('editorAi.starter.tighten'), t('editorAi.starter.gaps'), t('editorAi.starter.summary')],
)

/**
 * Start a fresh chat with `prompt` as its first turn (issue #69): the gallery's
 * "Describe the page for AI". A new chat, so the fill is not appended to
 * whatever was open; the turn carries the draft — and with it the template —
 * like any other, through the draft bridge.
 */
async function fill(prompt: string) {
  await opened.catch(() => undefined)
  view.value = 'chat'
  assistant.startBlank()
  await nextTick()
  await pane.value?.send(prompt)
}

defineExpose({ focus: () => pane.value?.focus(), fill })
</script>

<template>
  <aside class="kn-ai-panel" :aria-label="t('editorAi.title')">
    <TooltipProvider :delay-duration="400">
      <header class="kn-ai-panel-head">
        <span class="kn-ai-glyph" aria-hidden="true"><Sparkles class="size-3.5" /></span>
        <div class="min-w-0 flex-1">
          <h2 class="text-sm leading-tight font-semibold">{{ t('editorAi.title') }}</h2>
          <!-- Below the line, not above it: an upward tooltip would sit in the
               head's own row and could reach under the History / New chat /
               Close buttons. Started at the line's left edge, it stays clear. -->
          <Tooltip v-model:open="subtitleTipOpen" :disabled="!subtitleTruncated">
            <TooltipTrigger as-child>
              <p
                ref="subtitleEl"
                class="truncate text-caption leading-tight text-muted-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                :tabindex="subtitleTruncated ? 0 : undefined"
              >
                {{ subtitleText }}
              </p>
            </TooltipTrigger>
            <TooltipContent side="bottom" align="start" class="max-w-xs break-words">{{ subtitleText }}</TooltipContent>
          </Tooltip>
        </div>

        <Tooltip>
          <TooltipTrigger as-child>
            <Button
              variant="ghost"
              size="icon-sm"
              :aria-label="t('editorAi.history')"
              :aria-pressed="view === 'threads'"
              :class="view === 'threads' ? 'bg-accent text-accent-foreground' : ''"
              @click="view = view === 'threads' ? 'chat' : 'threads'"
            >
              <History class="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{{ t('editorAi.history') }}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger as-child>
            <Button
              variant="ghost"
              size="icon-sm"
              :aria-label="t('editorAi.newChat')"
              :disabled="assistant.sending"
              @click="newChat"
            >
              <SquarePen class="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{{ t('editorAi.newChat') }}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger as-child>
            <Button variant="ghost" size="icon-sm" :aria-label="t('editorAi.close')" @click="emit('close')">
              <PanelRightClose class="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            {{ t('editorAi.close') }} <kbd class="kn-ai-kbd">{{ mod }}J</kbd>
          </TooltipContent>
        </Tooltip>
      </header>
    </TooltipProvider>

    <ChatRail
      v-if="view === 'threads'"
      embedded
      class="kn-ai-threads"
      @rename="dialogs?.rename($event)"
      @delete="dialogs?.remove($event)"
      @opened="view = 'chat'"
    />

    <ChatPane v-else ref="pane" embedded :document-id="documentId ?? undefined">
      <template #empty="{ prefill }">
        <div class="kn-ai-empty">
          <h3 class="font-display text-base font-semibold tracking-tight">
            {{ blank ? t('editorAi.emptyTitleBlank') : t('editorAi.emptyTitle') }}
          </h3>
          <p class="mt-1.5 text-ui leading-relaxed text-muted-foreground">{{ t('editorAi.emptyBody') }}</p>
          <ul class="mt-4 space-y-1" :aria-label="t('editorAi.startersLabel')">
            <li v-for="starter in starters" :key="starter">
              <button type="button" class="kn-ai-starter" @click="prefill(starter)">{{ starter }}</button>
            </li>
          </ul>
        </div>
      </template>

      <template #dock>
        <Transition name="kn-ai-dock">
          <div v-if="pending.count > 0" class="kn-ai-dock" :data-streaming="pending.streaming || undefined">
            <span class="kn-ai-dock-dot" aria-hidden="true" />
            <button type="button" class="kn-ai-dock-label" @click="emit('reveal')">
              <span aria-live="polite">
                {{
                  pending.streaming
                    ? t('editorAi.writing')
                    : t('editorAi.pending', { n: pending.count }, pending.count)
                }}
              </span>
            </button>
            <template v-if="!pending.streaming">
              <Button variant="ghost" size="xs" @click="emit('discard')">{{ t('editorAi.discardAll') }}</Button>
              <Button size="xs" class="kn-ai-accept-all" @click="emit('accept')">
                {{ t('editorAi.acceptAll') }}
                <kbd class="kn-ai-kbd">{{ mod }}↵</kbd>
              </Button>
            </template>
          </div>
        </Transition>
      </template>
    </ChatPane>

    <ThreadDialogs ref="dialogs" />
  </aside>
</template>
