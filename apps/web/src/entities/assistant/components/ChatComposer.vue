<script setup lang="ts">
// The input dock: one bordered surface holding the context chips, the field,
// and the controls, rather than three loose rows stacked under a divider.
// Everything you attach to a turn lives inside the same box you type into, so
// what is about to be sent is one object on screen instead of three.
//
// Widgets are all @vueuse/core (already a dependency): file dialog + drop
// zone for attachments, SpeechRecognition for dictation, key handlers for
// shell-style history recall.
import { useI18n } from 'vue-i18n'
import { computed, nextTick, onMounted, ref, toRefs, watch } from 'vue'
import {
  onKeyStroke,
  useDropZone,
  useFileDialog,
  useMounted,
  useSpeechRecognition,
  useTextareaAutosize,
} from '@vueuse/core'
import { toast } from 'vue-sonner'
import { useQuery } from '@tanstack/vue-query'
import { documentDetailQuery } from '@/entities/document'
import { useProjectsStore } from '@/stores/projects'
import { useSkillChoices } from '../model/skill-choices'
import { useAuthStore } from '@/stores/auth'
import { apiQueryOptions, useApiMutation } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { ResponsivePopover } from '@knowledge/ui/popover'
import { History, CircleHelp, FileText, MessageCircleQuestion, Mic, MicOff, Paperclip, SendHorizontal, Square, Upload, WandSparkles, X } from 'lucide-vue-next'
import type { AssistantRecallPreference, AiAgentChoice, AssistantChatAttachment, AssistantMessageInfo, ListAiAgentChoicesResponse } from '@knowledge/contracts'
import { ASSISTANT_MESSAGE_MAX_CHARS, isSkillTaskRole, SKILL_TASK_ROLES, type SkillTaskRole } from '@knowledge/contracts'
import { formatNumber } from '@/shared/utils/format'
import { Button } from '@knowledge/ui/button'
import { Textarea } from '@knowledge/ui/textarea'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@knowledge/ui/tooltip'
import { nativeEl } from '@knowledge/ui/cn'
import DocumentPickerWidget from '@/entities/assistant/components/DocumentPickerWidget.vue'
import SkillPicker from './SkillPicker.vue'
import AgentPicker from './AgentPicker.vue'
import ModelPicker from './ModelPicker.vue'
import ContextDonut from './ContextDonut.vue'
import LevelPicker from './LevelPicker.vue'
import ComposerCommandMenu, { type CommandRun } from './ComposerCommandMenu.vue'
import { commandRange, hasMention, mentionText, type ChatReference } from '../model/chat-references'
import { assistantMode } from '../model/use-mode'
import { useAssistantStore } from '../model/assistant.store'
import { useCaptureReply } from '../model/capture-reply'

const { t } = useI18n()

const props = defineProps<{
  sending: boolean
  placeholder: string
  referencesFor: (message: AssistantMessageInfo) => ChatReference[]
  /** Editors can run Agent mode; everyone else is read-only and the toggle says so. */
  canEdit: boolean
  /** The page the chat is grounded on, which decides whether there are levels to pick (#1128). */
  documentId?: string
}>()

export interface ComposerMessage {
  proactiveRecall?: boolean
  content: string
  attachments: AssistantChatAttachment[]
  documentRefs: string[]
  skillIds: string[]
  taskRole?: SkillTaskRole
  /** Omitted when there are no levels to pick: the thread's own then holds. */
  level?: string | null
}

const emit = defineEmits<{
  (e: 'send', payload: ComposerMessage): void
  (e: 'stop'): void
}>()

defineExpose({
  taskRole: computed(() => taskRole.value),
  selectedAgent: computed(() => agentKey.value || defaultAgent.value?.key),
  // preventScroll: the composer is already in view, and letting focus scroll
  // the page would move the transcript at the exact moment a turn ends.
  focus: () => inputEl.value?.focus({ preventScroll: true }),
  /** Reset hands a rewound message back here, ready to send again or rewrite. */
  setDraft: (text: string, references?: ChatReference[]) => {
    draft.value = text
    caret.value = text.length
    if (references) {
      mentions.value = references.filter(ref => hasMention(text, ref))
      const attached = references.filter(ref => !mentions.value.includes(ref))
      appliedDocs.value = attached.filter(ref => ref.kind === 'page').map(ref => ({ documentId: ref.id, title: ref.label }))
      skillIds.value = attached.filter(ref => ref.kind === 'skill').map(ref => ref.id)
    }
    void nextTick(() => inputEl.value?.focus())
  },
})

const assistant = useAssistantStore()
const auth = useAuthStore()
const canRecall = computed(() => !!auth.me?.userId && !assistant.shared)
const recallQuery = useQuery(computed(() => ({
  ...apiQueryOptions('/v1/assistant/recall', { query: { workspaceId: getWorkspaceId() } }),
  enabled: canRecall.value, staleTime: 0, refetchOnWindowFocus: true,
})))
const saveRecall = useApiMutation('put', '/v1/assistant/recall')
const proactiveRecall = computed(() => (recallQuery.data.value as AssistantRecallPreference | undefined)?.enabled === true)
async function toggleRecall() {
  try {
    await saveRecall.mutateAsync({ body: { workspaceId: getWorkspaceId(), enabled: !proactiveRecall.value } })
  } catch {
    toast.error(t('chat.recall.failed'))
  }
  await recallQuery.refetch()
}

// Capture this instance's composer. File reads finishing after navigation
// belong to the chat where they started.
const view = assistant.view
const { attachments, appliedDocs, agentKey, mode, skillProjectId, draft, mentions } = toRefs(view.composer)
onMounted(() => {
  const prefix = `kn_assistant:${getWorkspaceId()}:${auth.me?.userId}:`
  try {
    const saved = view.id && JSON.parse(localStorage.getItem(prefix + view.id) ?? 'null')
    if (typeof saved?.agentKey === 'string') agentKey.value = saved.agentKey
    if (saved?.mode === 'ask' || saved?.mode === 'agent') mode.value = saved.mode
  } catch {
    // In-memory choices still work when storage is unavailable.
  }
  watch([() => view.id, agentKey, mode], ([id, agentKey, mode]) => {
    if (!id) return
    try {
      localStorage.setItem(prefix + id, JSON.stringify({ agentKey, mode }))
    } catch {
      // Private browsing or a full quota.
    }
  }, { immediate: true })
})

const page = useQuery(computed(() => ({ ...documentDetailQuery(props.documentId ?? ''), enabled: !!props.documentId })))
const pageProject = computed(() => props.documentId ? page.data.value?.document.projectId : undefined)
const projects = useProjectsStore()
const skillProjects = computed(() => props.documentId || view.thread?.documentId ? [] : projects.items)
const skillIds = ref<string[]>([])
// 'handoff' is an unfinished choice, never a wire role.
const choice = ref<SkillTaskRole | 'handoff' | ''>('')
const taskRole = computed(() => isSkillTaskRole(choice.value) ? choice.value : '')
const checking = ref(false)
const { rows: skills, pending, failed, refresh, reset } = useSkillChoices(() => {
  if (assistant.readOnly || assistant.view !== view) return
  return {
    threadId: view.id, shared: assistant.shared, documentId: props.documentId,
    skillProjectId: skillProjects.value.length ? skillProjectId.value ?? undefined : undefined,
  }
}, () => { skillIds.value = [] })
// A new conversation gets its id after the first send. Refresh its roster
// without discarding the purpose. A change of project or audience resets both.
watch([skillProjectId, getWorkspaceId, () => auth.me?.userId], () => {
  choice.value = ''
}, { flush: 'sync' })
watch(skillProjects, rows => {
  if (skillProjectId.value && !rows.some(p => p.projectId === skillProjectId.value)) skillProjectId.value = null
}, { immediate: true })
watch([pageProject, () => assistant.activeThread?.sharedMode,
  () => JSON.stringify(assistant.activeThread?.shares ?? [])], () => {
  choice.value = ''
  reset()
}, { flush: 'sync' })
watch(skills, (rows, previous) => {
  if (mentions.value.some(ref => ref.kind === 'skill' && !rows.some(s => !s.roles && s.id === ref.id))) {
    mentions.value = mentions.value.filter(ref => ref.kind === 'page' || rows.some(s => !s.roles && s.id === ref.id))
  }
  const valid = skillIds.value.filter(id => {
    const current = rows.find(s => s.id === id)
    if (taskRole.value && current?.roles && !current.roles.includes(taskRole.value)) return false
    return current && current.stamp === previous.find(s => s.id === id)?.stamp
  })
  if (valid.length === skillIds.value.length) return
  skillIds.value = valid
  choice.value = ''
  toast.error(t('skillChoice.changed'))
}, { flush: 'sync' })
const pickedPackages = computed(() => skills.value.filter(s => s.roles && skillIds.value.includes(s.id)))
const needsPurpose = computed(() => !choice.value && pickedPackages.value.length > 0)
const skillsOpen = ref(false)
function changeChoice(value: typeof choice.value) {
  choice.value = value
  // Ordinary chat keeps legacy skills only.
  if (!value) skillIds.value = skillIds.value.filter(id => !pickedPackages.value.some(s => s.id === id))
}
const recipients = SKILL_TASK_ROLES.slice(1)
const availableRoles = computed<readonly SkillTaskRole[]>(() => {
  if (taskRole.value) return [taskRole.value]
  const roles = choice.value === 'handoff' ? recipients : SKILL_TASK_ROLES
  const common = roles.filter(role => pickedPackages.value.every(s => s.roles?.includes(role)))
  // Switching from documentation can leave no common recipient. Drop only incompatible picks.
  return common.length ? common : roles
})
const eligibleSkills = computed(() => skills.value.filter(s =>
  !s.roles || s.roles.some(role => availableRoles.value.includes(role)),
))
watch(choice, () => {
  if (!choice.value) return
  skillIds.value = skillIds.value.filter(id => eligibleSkills.value.some(s => s.id === id))
}, { flush: 'sync' })

function selectSkills(ids: string[]) {
  if (ids.length > 5) return toast.error(t('skillChoice.limit', { limit: 5 }))
  const added = ids.find(id => !skillIds.value.includes(id))
  const skill = eligibleSkills.value.find(s => s.id === added)
  if (added && !skill) return
  skillIds.value = ids
  if (skill?.roles?.length === 1) choice.value = skill.roles[0]!
}

// The methodology level (#1128): remembered by the thread, so it opens on the thread's.
const level = ref<string | null>(null)
const levelPicker = ref<InstanceType<typeof LevelPicker> | null>(null)

// One mode-specific roster for the toolbar, level defaults and # commands.
const agentsQuery = useQuery(computed(() =>
  apiQueryOptions('/v1/ai/agents/choices', { query: { workspaceId: getWorkspaceId(), scope: mode.value } }),
))
const agents = computed(() => (agentsQuery.data.value as ListAiAgentChoicesResponse | undefined)?.agents ?? [])
const defaultAgent = computed(() => {
  if (levelPicker.value?.levelAgent) return levelPicker.value.levelAgent
  const author = mode.value === 'agent' && agents.value.find(a => a.key === 'author')
  return author || agents.value.find(a => a.key === 'researcher')
})
const agentOptions = computed<AiAgentChoice[]>(() => {
  if (!agents.value.length) return []
  const level = levelPicker.value?.levelAgent
  return [
    {
      key: '',
      name: t('chat.agent.default'),
      description: level ? t('chat.agent.levelHint', { name: level.name }) : t('chat.agent.defaultHint'),
    },
    { key: 'auto', name: t('chat.agent.auto'), description: t('chat.agent.autoHint') },
    ...agents.value,
  ]
})
// Drop stale pins after a successful load, never during a mode change's pending request.
watch([agentKey, agentsQuery.data], ([key, data]) => {
  if (data && key && !agentOptions.value.some(option => option.key === key)) agentKey.value = ''
}, { immediate: true, flush: 'post' })
watch(
  () => assistant.activeThread?.id,
  () => {
    level.value = assistant.activeThread?.level ?? null
  },
  { immediate: true },
)
const dropZoneEl = ref<HTMLElement | null>(null)

// Autosize: `rows=1` with a max height only ever produced a one-line box that
// scrolled internally, which hides the start of anything longer than a
// sentence. The field now grows with the draft up to a ceiling.
const { textarea: inputEl } = useTextareaAutosize({ input: draft, styleProp: 'height' })
// useTextareaAutosize measures the element itself, so unwrap it from the
// Textarea component instance rather than binding the instance.
const setInputEl = (c: unknown) => {
  inputEl.value = nativeEl<HTMLTextAreaElement>(c) ?? undefined
}

// Keep the default for new chats, but switching threads restores that chat's
// mode. Permission changes still take effect immediately.
watch(mode, (value) => { assistantMode.value = value })
watch(
  [() => props.canEdit, mode],
  ([can]) => {
    if (!can) mode.value = 'ask'
  },
  { immediate: true },
)

// --- Attachments: file picker + drag-drop onto the composer, both funnel
// into the same handler. Content is read client-side and sent as ephemeral
// per-turn context (never persisted into thread history) — see
// AssistantService.prepareTurn's <attachment> block on the API side.
const MAX_ATTACHMENTS = 3
const MAX_ATTACHMENT_CHARS = 20_000

/**
 * The server rejects a message over this, and until now the only way to find
 * that out was to press send and be refused — the paste was already typed, and
 * nothing on screen had said anything about a limit.
 */
const tooLong = computed(() => draft.value.length > ASSISTANT_MESSAGE_MAX_CHARS)
/** Stay out of the way until the limit is actually in sight. */
const showCount = computed(() => draft.value.length > ASSISTANT_MESSAGE_MAX_CHARS * 0.8)

async function addFiles(files: File[] | FileList | null) {
  if (!files) return
  for (const file of Array.from(files)) {
    if (attachments.value.length >= MAX_ATTACHMENTS) break
    try {
      const content = (await file.text()).slice(0, MAX_ATTACHMENT_CHARS)
      attachments.value.push({ filename: file.name.slice(0, 200), content })
    } catch {
      // Unreadable (e.g. binary) — skip silently rather than failing the whole drop.
    }
  }
}

function removeAttachment(index: number) {
  attachments.value.splice(index, 1)
}

function removeAppliedDoc(index: number) {
  appliedDocs.value.splice(index, 1)
}

const { open: openFileDialog, onChange: onFileDialogChange } = useFileDialog({
  multiple: true,
  accept: '.md,.txt,.json,.csv,.log,.yml,.yaml,text/*',
})
onFileDialogChange((files) => void addFiles(files))
const { isOverDropZone } = useDropZone(dropZoneEl, { onDrop: (files) => void addFiles(files), multiple: true })

// --- Voice: native SpeechRecognition via VueUse, inserted at the caret
// rather than appended, so dictation slots into a partially-typed message.
// Hidden entirely when unsupported (Firefox etc.) instead of failing on click.
const {
  isSupported: speechSupported,
  isListening,
  result: voiceResult,
  toggle: toggleVoice,
} = useSpeechRecognition({ continuous: false, interimResults: false })
// The server has no SpeechRecognition, so it never renders the button; the
// client's setup already knows the browser has one. Holding it until mount
// keeps the first client render equal to the server's.
const mounted = useMounted()
const voiceSupported = computed(() => mounted.value && speechSupported.value)

watch(voiceResult, (text) => {
  if (!text) return
  insertAtCaret(text)
})

function insertAtCaret(text: string) {
  const el = inputEl.value
  if (!el) {
    draft.value = draft.value ? `${draft.value} ${text}` : text
    return
  }
  const start = el.selectionStart ?? draft.value.length
  const end = el.selectionEnd ?? draft.value.length
  draft.value = draft.value.slice(0, start) + text + draft.value.slice(end)
  void nextTick(() => {
    el.focus()
    el.selectionStart = el.selectionEnd = start + text.length
  })
}

// Only recall from an empty draft so ArrowUp still moves through multiline text.
const recallIndex = ref<number | null>(null)

// Recall the inline references with the text. Keep current toolbar picks intact.
function recall(index: number) {
  const message = assistant.sentHistory[index]
  if (!message) return
  recallIndex.value = index
  draft.value = message.content
  caret.value = draft.value.length
  mentions.value = props.referencesFor(message).filter(ref => hasMention(message.content, ref))
}

onKeyStroke(
  'ArrowUp',
  (e) => {
    if (menuEl.value?.open || assistant.sentHistory.length === 0 || draft.value) return
    e.preventDefault()
    recall(recallIndex.value === null ? assistant.sentHistory.length - 1 : Math.max(recallIndex.value - 1, 0))
  },
  { target: inputEl },
)
onKeyStroke(
  'ArrowDown',
  (e) => {
    if (menuEl.value?.open || recallIndex.value === null) return
    e.preventDefault()
    const next = recallIndex.value + 1
    if (next >= assistant.sentHistory.length) {
      recallIndex.value = null
      draft.value = ''
    } else {
      recall(next)
    }
  },
  { target: inputEl },
)

// The menu only owns the text between the active prefix and the caret.
const menuEl = ref<InstanceType<typeof ComposerCommandMenu> | null>(null)
const captureReply = useCaptureReply()
const caret = ref(draft.value.length)
function readCaret(event: Event) {
  caret.value = (event.target as HTMLTextAreaElement).selectionStart
}
const range = computed(() => commandRange(draft.value, caret.value, mentions.value))
watch(draft, text => {
  if (mentions.value.length) mentions.value = mentions.value.filter(ref => hasMention(text, ref))
}, { flush: 'sync' })

function completeCommand(text: string) {
  const { start, end } = range.value
  draft.value = draft.value.slice(0, start) + text + draft.value.slice(end)
  caret.value = start + text.length
  void nextTick(() => {
    const el = inputEl.value
    if (!el) return
    el.focus()
    el.setSelectionRange(caret.value, caret.value)
  })
}

function insertMention(ref: ChatReference) {
  const suffix = draft.value.slice(range.value.end)
  const space = /^[\s.,!?;:)]/.test(suffix) ? '' : ' '
  completeCommand(mentionText(ref) + space)
  if (!mentions.value.some(m => m.kind === ref.kind && m.id === ref.id)) mentions.value.push(ref)
}

async function runCommand({ command, value, label }: CommandRun) {
  if (command === 'skill' && value && eligibleSkills.value.some(s => s.id === value && s.roles)) {
    completeCommand('')
    if (!skillIds.value.includes(value)) selectSkills([...skillIds.value, value])
    return
  }
  if (command === 'skill' || command === 'page') {
    if (value && label) insertMention({ kind: command, id: value, label })
    return
  }
  draft.value = ''
  if (command === 'help') {
    menuEl.value?.toggleHelp()
    return
  }
  void nextTick(() => inputEl.value?.focus())
  switch (command) {
    case 'new':
      assistant.startBlank()
      break
    case 'ask':
    case 'agent':
      mode.value = command
      break
    case 'model': {
      const threadId = assistant.activeThread?.id
      if (!threadId) break
      try {
        await assistant.setThreadModel(threadId, value ?? null)
      } catch (e) {
        toast.error((e as Error).message)
      }
      break
    }
    case 'agent-key':
      agentKey.value = value ?? ''
      break
    case 'capture':
      if (value) await captureReply(value)
      break
  }
}

function onModeKeydown(event: KeyboardEvent) {
  if (!props.canEdit || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
  event.preventDefault()
  const group = event.currentTarget as HTMLElement
  const next = group.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="false"]')
  next?.focus()
  next?.click()
}

function onKeydown(e: KeyboardEvent) {
  if (e.isComposing || menuEl.value?.handleKey(e)) return
  if (e.key === 'Escape') {
    recallIndex.value = null
    draft.value = ''
    return
  }
  // Enter sends; Shift+Enter and the platform modifier both open a new line,
  // because muscle memory for "submit this box" differs between the two and
  // losing a half-written question to the wrong one is unforgivable.
  if (e.key !== 'Enter') return
  if (e.shiftKey || e.metaKey || e.ctrlKey) return
  e.preventDefault()
  send()
}

const documentRefs = computed(() => [...new Set([
  ...mentions.value.filter(ref => ref.kind === 'page').map(ref => ref.id),
  ...appliedDocs.value.map(doc => doc.documentId),
])])
const selectedSkills = computed(() => [...new Set([
  ...mentions.value.filter(ref => ref.kind === 'skill').map(ref => ref.id),
  ...skillIds.value,
])])
const tooManyRefs = computed(() => documentRefs.value.length > 5 || selectedSkills.value.length > 5)
const canSend = computed(
  () =>
    assistant.canSend && !checking.value && !needsPurpose.value && choice.value !== 'handoff' &&
    !tooLong.value &&
    !tooManyRefs.value &&
    !menuEl.value?.open &&
    (draft.value.trim().length > 0 || attachments.value.length > 0),
)
const contextCount = computed(() => attachments.value.length + appliedDocs.value.length)

async function send() {
  const content = draft.value.trim()
  // canSend, not just the old `!content || sending`: Enter reaches this directly
  // (see onKeydown above), so a disabled button alone would not stop an
  // over-length message from being sent and refused by the server.
  if (!content || !canSend.value) return
  if (selectedSkills.value.length || taskRole.value) {
    const selected = selectedSkills.value
    const role = taskRole.value
    checking.value = true
    const current = await refresh()
    checking.value = false
    if (!current && failed.value) toast.error(t('chat.slash.skillsFailed'))
    if (!current || selected !== selectedSkills.value || role !== taskRole.value || draft.value.trim() !== content || !canSend.value) return
  }
  const turnLevel = levelPicker.value?.turnLevel()
  emit('send', {
    content,
    proactiveRecall: canRecall.value && proactiveRecall.value && !saveRecall.isPending.value && !recallQuery.isError.value,
    attachments: attachments.value,
    documentRefs: documentRefs.value,
    skillIds: selectedSkills.value,
    taskRole: taskRole.value || undefined,
    ...(turnLevel !== undefined ? { level: turnLevel } : {}),
  })
  draft.value = ''
  attachments.value = []
  appliedDocs.value = []
  skillIds.value = []
  recallIndex.value = null
  void nextTick(() => inputEl.value?.focus())
}
</script>

<template>
  <!-- shrink-0: the dock is the one thing that must never be compressed or
       pushed out of view by a long transcript — the transcript scrolls, this
       stays. -->
  <div class="shrink-0 border-t bg-background px-4 pt-3 pb-4 @3xl:px-8">
    <div class="mx-auto w-full max-w-4xl">
      <div
        ref="dropZoneEl"
        class="relative rounded-xl border bg-card shadow-sm transition-[border-color,box-shadow] duration-150 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring"
        :class="isOverDropZone ? 'border-primary ring-3 ring-primary/25' : ''"
      >
        <!-- Drop target feedback covers the dock so the whole box is the target. -->
        <div
          v-if="isOverDropZone"
          class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 rounded-xl bg-primary/10 text-sm font-medium text-primary backdrop-blur-[1px]"
        >
          <Upload class="size-4" />
          {{ t('chat.dropTextFiles') }}
        </div>

        <!-- Context chips: what this turn carries besides the words. -->
        <div v-if="contextCount > 0" class="flex flex-wrap gap-1.5 px-3 pt-3">
          <span
            v-for="(d, i) in appliedDocs"
            :key="`doc-${d.documentId}`"
            class="inline-flex max-w-full items-center gap-1.5 rounded-full border border-primary/25 bg-primary/10 py-0.5 pr-1 pl-2 text-caption text-primary"
          >
            <FileText class="size-3 shrink-0" />
            <span class="truncate">{{ d.title }}</span>
            <button
              type="button"
              :aria-label="t('common.removeNamed', { name: d.title })"
              class="rounded-full p-0.5 transition-colors hover:bg-primary/15"
              @click="removeAppliedDoc(i)"
            >
              <X class="size-3" />
            </button>
          </span>
          <span
            v-for="(a, i) in attachments"
            :key="`${a.filename}-${i}`"
            class="inline-flex max-w-full items-center gap-1.5 rounded-full border bg-muted py-0.5 pr-1 pl-2 text-caption text-muted-foreground"
          >
            <Paperclip class="size-3 shrink-0" />
            <span class="truncate">{{ a.filename }}</span>
            <button
              type="button"
              :aria-label="t('common.removeNamed', { name: a.filename })"
              class="rounded-full p-0.5 transition-colors hover:bg-foreground/10 hover:text-foreground"
              @click="removeAttachment(i)"
            >
              <X class="size-3" />
            </button>
          </span>
        </div>

        <form @submit.prevent="send">
          <label class="sr-only" for="chat-input">{{ t('chat.messageAssistant') }}</label>
          <ComposerCommandMenu
            ref="menuEl"
            :draft="range.query"
            :inline="range.start > 0 || range.end < draft.length"
            :agents="agentOptions"
            :default-agent-key="defaultAgent?.key"
            :agents-loading="agentsQuery.isPending.value"
            :agents-error="agentsQuery.isError.value"
            :skills="eligibleSkills"
            :skills-loading="pending"
            :skills-error="failed"
            @focus="inputEl?.focus()"
            :can-edit="canEdit"
            :sending="sending"
            @run="runCommand"
            @complete="completeCommand"
          />
          <Textarea
            id="chat-input"
            :ref="setInputEl"
            v-model="draft"
            :placeholder="placeholder"
            :aria-controls="menuEl?.open ? 'chat-slash-menu' : undefined"
            :aria-activedescendant="menuEl?.activeId"
            aria-autocomplete="list"
            :aria-invalid="tooLong || undefined"
            :aria-describedby="showCount ? 'chat-input-count' : undefined"
            rows="1"
            class="max-h-56 min-h-0 w-full resize-none rounded-none border-0 bg-transparent px-3.5 py-3 text-sm leading-relaxed shadow-none focus-visible:border-0 focus-visible:ring-0 dark:bg-transparent"
            @input="readCaret"
            @click="readCaret"
            @keyup="readCaret"
            @keydown="onKeydown"
          />

          <div
            v-if="showCount"
            id="chat-input-count"
            class="px-3.5 pb-1 text-right text-caption tabular-nums"
            :class="tooLong ? 'text-destructive' : 'text-muted-foreground'"
          >
            <span v-if="tooLong" role="alert">{{ t('chat.messageTooLong') }}</span>
            {{ formatNumber(draft.length) }} / {{ formatNumber(ASSISTANT_MESSAGE_MAX_CHARS) }}
          </div>

          <p v-if="tooManyRefs" role="alert" class="px-3.5 pb-2 text-caption text-destructive">{{ t('chat.referenceLimit') }}</p>
          <p v-if="view.reasoningUnavailable" role="status" class="px-3.5 pb-2 text-caption text-muted-foreground">
            {{ t('chat.reasonUnavailable') }}
          </p>
          <p v-if="!skillsOpen && (needsPurpose || choice === 'handoff')" role="status" class="px-3.5 pb-1 text-xs">
            <button type="button" class="rounded-sm py-1 text-primary underline underline-offset-2 focus-visible:ring-3 focus-visible:ring-ring"
              @click="skillsOpen = true">
              {{ t(needsPurpose ? 'skillChoice.choose' : 'skillChoice.chooseRecipient') }}
            </button>
          </p>
          <!-- Keep the mode, microphone and send controls together as the pane narrows. -->
          <div class="flex flex-col gap-1 px-2 pb-2 @xl:flex-row @xl:items-center">
            <TooltipProvider :delay-duration="400">
              <div class="flex flex-wrap items-center gap-1 @xl:shrink-0">
                <Tooltip>
                  <TooltipTrigger as-child>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      type="button"
                      :disabled="attachments.length >= MAX_ATTACHMENTS"
                      :aria-label="t('chat.attachTextFile')"
                      @click="openFileDialog()"
                    >
                      <Paperclip class="size-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {{
                      attachments.length >= MAX_ATTACHMENTS
                        ? t('chat.attachLimit', { n: MAX_ATTACHMENTS })
                        : t('chat.attachTextFileToMessage')
                    }}
                  </TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger as-child>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-haspopup="dialog"
                      :aria-label="t('chat.slash.help')"
                      @click="menuEl?.toggleHelp()"
                    >
                      <CircleHelp class="size-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{{ t('chat.slash.help') }}</TooltipContent>
                </Tooltip>
                <ResponsivePopover v-if="canRecall" :title="t('chat.recall.title')" panel-class="w-72 p-3"
                  @update:open="open => open && recallQuery.refetch()">
                  <template #trigger>
                    <Button type="button" size="icon-sm" :variant="proactiveRecall ? 'secondary' : 'ghost'"
                      :aria-label="t(proactiveRecall ? 'chat.recall.on' : 'chat.recall.off')"
                      :title="t('chat.recall.title')">
                      <History class="size-4" :class="{ 'text-primary': proactiveRecall }" />
                    </Button>
                  </template>
                  <Button v-if="recallQuery.isError.value" variant="outline" type="button" @click="recallQuery.refetch()">
                    {{ t('chat.recall.retry') }}
                  </Button>
                  <label v-else class="flex min-h-11 cursor-pointer items-start gap-2 text-sm">
                    <input type="checkbox" class="mt-0.5 size-4 shrink-0 accent-primary"
                      :checked="proactiveRecall" :disabled="recallQuery.isFetching.value || saveRecall.isPending.value"
                      @click.prevent="toggleRecall" />
                    <span>
                      <span class="block font-medium">{{ t('chat.recall.enable') }}</span>
                      <span class="mt-1 block text-caption text-muted-foreground">{{ t('chat.recall.hint') }}</span>
                    </span>
                  </label>
                </ResponsivePopover>
                <DocumentPickerWidget v-model="appliedDocs" />
                <SkillPicker
                  v-model:open="skillsOpen"
                  v-model:project-id="skillProjectId"
                  :projects="skillProjects"
                  :model-value="skillIds"
                  :skills="eligibleSkills"
                  :choice="choice"
                  :needs-purpose="needsPurpose"
                  :available-roles="availableRoles"
                  :pending="pending"
                  :failed="failed"
                  @update:model-value="selectSkills"
                  @update:choice="changeChoice"
                  @retry="refresh"
                />

                <LevelPicker v-if="assistant.ownsThread" ref="levelPicker" v-model="level" :agents="agents" :project-id="pageProject" />
                <AgentPicker v-model="agentKey" :options="agentOptions" :default-agent="defaultAgent" :from-level="!!levelPicker?.levelAgent" />
              </div>
            </TooltipProvider>

            <div class="flex min-w-0 items-center gap-1 @xl:flex-1">
              <ModelPicker v-if="assistant.ownsThread" />
              <ContextDonut
                v-if="assistant.contextMeter"
                v-bind="assistant.contextMeter"
                :diagnostic="mounted ? assistant.contextDiagnostic : undefined"
              />

              <TooltipProvider :delay-duration="400">
                <div
                  class="ml-auto inline-flex shrink-0 rounded-md border bg-muted/60 p-0.5 text-caption"
                  @keydown="onModeKeydown"
                  role="radiogroup"
                  :aria-label="t('chat.assistantMode')"
                >
                  <Tooltip>
                    <TooltipTrigger as-child>
                      <button
                        type="button"
                        role="radio"
                        :aria-checked="mode === 'ask'"
                        :tabindex="mode === 'ask' ? 0 : -1"
                        :aria-label="t('chat.modeAsk')"
                        class="grid h-7 min-w-8 place-items-center rounded-sm px-2 @xl:px-2.5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                        :class="mode === 'ask' ? 'bg-background font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                        @click="mode = 'ask'"
                      >
                        <MessageCircleQuestion class="size-4 @sm:hidden" aria-hidden="true" />
                        <span class="hidden @sm:inline">{{ t('chat.modeAsk') }}</span>
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>{{ t('chat.askModeHint') }}</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger as-child>
                      <button
                        type="button"
                        role="radio"
                        :aria-checked="mode === 'agent'"
                        :tabindex="mode === 'agent' ? 0 : -1"
                        :disabled="!canEdit"
                        :aria-label="t('chat.modeAgent')"
                        class="grid h-7 min-w-8 place-items-center rounded-sm px-2 @xl:px-2.5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:opacity-50"
                        :class="mode === 'agent' ? 'bg-primary font-medium text-primary-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                        @click="mode = 'agent'"
                      >
                        <WandSparkles class="size-4 @sm:hidden" aria-hidden="true" />
                        <span class="hidden @sm:inline">{{ t('chat.modeAgent') }}</span>
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {{
                        canEdit
                          ? t('chat.canAlsoWrite')
                          : t('chat.needsEditorRole')
                      }}
                    </TooltipContent>
                  </Tooltip>
                </div>

                <Tooltip v-if="voiceSupported">
                  <TooltipTrigger as-child>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      type="button"
                      :class="{ 'bg-primary/10 text-primary': isListening }"
                      :aria-pressed="isListening"
                      :aria-label="isListening ? t('chat.stopDictation') : t('chat.dictateMessage')"
                      @click="toggleVoice()"
                    >
                      <Mic v-if="!isListening" class="size-4" />
                      <MicOff v-else class="size-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{{ isListening ? t('chat.stopDictation') : t('chat.dictate') }}</TooltipContent>
                </Tooltip>
              </TooltipProvider>
              <!-- Send becomes Stop mid-turn: same position, so interrupting is
                   where your hand already is instead of a second control. -->
              <Button
                v-if="sending"
                type="button"
                size="icon-sm"
                variant="outline"
                :aria-label="t('chat.stopGenerating')"
                @click="emit('stop')"
              >
                <Square class="size-3 fill-current" />
              </Button>
              <Button
                v-else
                type="submit"
                size="icon-sm"
                :disabled="!canSend"
                :aria-label="t('chat.sendMessage')"
              >
                <SendHorizontal class="size-4" />
              </Button>
            </div>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
