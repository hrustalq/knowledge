<script setup lang="ts">
// Keep the caret in the composer. The menu and toolbar share data and apply
// selections through the same composer actions.
import { useI18n } from 'vue-i18n'
import { computed, nextTick, ref, watch } from 'vue'
import { useStorage } from '@vueuse/core'
import { useQuery } from '@tanstack/vue-query'
import { Bot, Command, Cpu, FileText, List, Sparkles } from 'lucide-vue-next'
import {
  CHAT_COMMANDS,
  isLocale,
  isPageSource,
  type ChatCommandName,
  type AiAgentChoice,
  type ListAiModelChoicesResponse,
} from '@knowledge/contracts'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@knowledge/ui/dialog'
import { apiQueryOptions } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { useAuthStore } from '@/stores/auth'
import { useWorkspacePages } from '../model/use-workspace-pages'
import type { SkillChoice } from '../model/skill-choices'
import { useAssistantStore } from '../model/assistant.store'
import { AgentIcon } from '@/entities/person'
import {
  ARG_COMMANDS, commandCandidates, COMPOSER_COMMANDS, composerState, createArgRanking, createCommandRanking, recentFirst,
} from '../model/slash-commands'

export interface CommandRun {
  command: ChatCommandName
  value?: string | null
  label?: string
}

interface Option {
  key: string
  label: string
  hint?: string | null
  scope?: string
  installation?: boolean
  run: CommandRun
}

const props = defineProps<{
  draft: string
  inline: boolean
  canEdit: boolean
  sending: boolean
  agents: AiAgentChoice[]
  defaultAgentKey?: string
  agentsLoading: boolean
  agentsError: boolean
  skills: SkillChoice[]
  skillsLoading: boolean
  skillsError: boolean
}>()
const emit = defineEmits<{ run: [CommandRun]; complete: [text: string]; focus: [] }>()
const { t, locale } = useI18n()
const assistant = useAssistantStore()
const workspaceId = getWorkspaceId()
const recent = useStorage<string[]>(`kn_composer_recent:${workspaceId}:${useAuthStore().me?.userId}`, [])
const modelsQuery = useQuery(apiQueryOptions('/v1/ai/models/choices', { query: { workspaceId } }))
const modelData = computed(() => modelsQuery.data.value as ListAiModelChoicesResponse | undefined)
const models = computed(() => modelData.value?.models ?? [])
const latestReply = computed(() => assistant.messages.filter((m) => m.role === 'assistant').at(-1) ?? null)
const offered = computed(() =>
  COMPOSER_COMMANDS.filter((command) => {
    switch (command) {
      case 'new':
        return !props.sending
      case 'agent':
        return props.canEdit
      case 'model':
        return assistant.ownsThread && models.value.length > 0 && !!assistant.activeThread && !props.sending
      case 'agent-key':
        return props.agents.length > 0
      case 'skill':
        return props.skills.length > 0
      case 'capture': {
        const reply = latestReply.value
        return assistant.ownsThread && props.canEdit && !!reply && reply.sources.some(isPageSource) && !assistant.capturedReplies[reply.id]
      }
      default:
        return true
    }
  }),
)
const language = computed(() => isLocale(locale.value) ? locale.value : 'en')
const commands = computed(() => commandCandidates(offered.value, language.value))
const shortcuts = computed(() => [
  { keys: '/', action: t('chat.slash.browse') },
  { keys: '!42', action: t('chat.slash.mergeRequest') },
  { keys: '$ · @', action: CHAT_COMMANDS.page.description[language.value] },
  { keys: '#', action: CHAT_COMMANDS['agent-key'].description[language.value] },
])
const commandRanking = computed(() => createCommandRanking(commands.value))
const skillRanking = computed(() => createArgRanking<Option>(props.skills.map((skill) => ({
  key: 'skill:' + skill.id,
  label: skill.name,
  hint: skill.description,
  scope: t(`skillLibrary.scope.${skill.scope}`),
  installation: !!skill.roles,
  run: { command: 'skill', value: skill.id, label: skill.name },
}))))

const dismissed = ref(false)
const commandsOnly = ref(false)
const helpOpen = ref(false)
watch(() => props.draft, (draft) => {
  dismissed.value = false
  if (!draft.startsWith('/')) commandsOnly.value = false
})
const state = computed(() => {
  if (dismissed.value) return null
  const parsed = composerState(props.draft, offered.value)
  if (!props.inline || !parsed) return parsed
  if (parsed.step === 'command') return { step: 'arg', command: 'skill', query: parsed.query } as const
  return parsed.command === 'page' || parsed.command === 'skill' ? parsed : null
})
const argCommand = computed(() => state.value?.step === 'arg' ? state.value.command : null)
const tab = computed(() => argCommand.value ?? (commandsOnly.value ? 'commands' : 'all'))
const tabs = computed(() => [
  { id: 'all', label: t('chat.slash.all'), icon: List, prefix: '/' },
  { id: 'skill', label: t('chat.slash.skills'), icon: Sparkles, prefix: '/skill ' },
  { id: 'commands', label: t('chat.slash.label'), icon: Command, prefix: '/' },
  { id: 'page', label: t('chat.slash.pages'), icon: FileText, prefix: '@' },
  { id: 'agent-key', label: t('chat.slash.agents'), icon: Bot, prefix: '#' },
  { id: 'model', label: t('chat.slash.models'), icon: Cpu, prefix: '/model ' },
].filter(({ id }) => {
  if (props.inline) return id === 'skill' || id === 'page'
  return id === 'all' || id === 'commands' || id === tab.value || offered.value.some((c) => c === id)
}))

function switchTab(index: number) {
  const target = tabs.value.at(index % tabs.value.length)
  if (!target) return
  if (target.id === tab.value) {
    emit('focus')
    return
  }
  commandsOnly.value = target.id === 'commands'
  emit('complete', target.prefix)
}

const { pages, loading: pagesLoading, failed: pagesError } = useWorkspacePages(() => argCommand.value === 'page')

// Each search index depends only on the current dataset, never the draft.
const argRanking = computed(() => {
  const command = argCommand.value
  const rows: Option[] = []
  if (command === 'model') {
    rows.push({ key: 'model:default', label: t('chat.workspaceDefault'), hint: modelData.value?.defaultModel, run: { command, value: null } })
    for (const m of models.value) rows.push({ key: 'model:' + m.id, label: m.code, hint: m.providerName, run: { command, value: m.id } })
  }
  if (command === 'agent-key') {
    for (const a of props.agents) rows.push({ key: 'agent:' + (a.key || 'default'), label: a.name, hint: a.description, run: { command, value: a.key } })
  }
  if (command === 'page') {
    for (const d of pages.value) rows.push({
      key: 'page:' + d.documentId, label: d.title, hint: d.hint,
      run: { command, value: d.documentId, label: d.title },
    })
  }
  return createArgRanking(rows)
})

function combined(query: string): Option[] {
  const names = commandRanking.value(query)
  const rows: Option[] = names.map((command) => ({
    key: command, label: '/' + command, hint: CHAT_COMMANDS[command].description[language.value], run: { command },
  }))
  if (commandsOnly.value) return rows
  const skills = skillRanking.value(query)
  // Exact commands (especially /help) always win. A skill name should also
  // beat a loose match in a command's description.
  if (!query) return [...skills.slice(0, 2), ...rows, ...skills.slice(2)]
  const needle = query.toLowerCase()
  if (!names[0]?.startsWith(needle) && skills[0]?.label.toLowerCase().startsWith(needle)) return [...skills, ...rows]
  return [...rows, ...skills]
}

const options = computed(() => {
  const s = state.value
  if (!s) return []
  let rows: Option[]
  if (s.step === 'command') rows = combined(s.query)
  else if (s.command === 'skill') rows = skillRanking.value(s.query)
  else rows = argRanking.value(s.query)
  if (!s.query.trim()) recentFirst(rows, recent.value)
  return argCommand.value === 'page' ? rows.slice(0, 8) : rows
})
// Unknown slash text is still a normal message.
const open = computed(() => {
  if (!state.value) return false
  if (props.inline && state.value.query && !options.value.length) {
    return argCommand.value === 'page' ? pagesLoading.value : props.skillsLoading
  }
  return state.value.step === 'arg' || commandsOnly.value || !!options.value.length
})
const status = computed(() => {
  if (tab.value === 'agent-key' && !props.agents.length) {
    if (props.agentsLoading) return t('chat.slash.loading')
    if (props.agentsError) return t('chat.slash.agentsFailed')
    return t('chat.slash.noAgents')
  }
  if (tab.value === 'page') {
    if (pagesError.value) return t('chat.slash.failed')
    if (pagesLoading.value) return t('chat.slash.loading')
  }
  if (tab.value === 'all' || tab.value === 'skill') {
    if (props.skillsLoading) return t('chat.slash.loading')
    if (props.skillsError) return t('chat.slash.skillsFailed')
  }
  return options.value.length ? '' : t('chat.slash.noMatch')
})
const active = ref(0)
const activeId = computed(() => open.value && options.value.length ? `chat-slash-${active.value}` : undefined)
watch(options, () => { active.value = 0 })
watch([activeId, tab], ([id]) => {
  if (id) document.getElementById(id)?.scrollIntoView({ block: 'nearest' })
}, { flush: 'post' })

function choose(i: number) {
  const option = options.value[i]
  if (!option) return
  const { key, run } = option
  if (run.command !== 'skill' || run.value === undefined) {
    recent.value = [key, ...recent.value.filter(k => k !== key && !k.startsWith('skill:'))].slice(0, 50)
  }
  if (ARG_COMMANDS.has(run.command) && run.value === undefined) {
    commandsOnly.value = false
    emit('complete', `/${run.command} `)
    return
  }
  if (run.command === 'capture') emit('run', { command: 'capture', value: latestReply.value?.id })
  else emit('run', run)
}

function toggleHelp() {
  dismissed.value = true
  helpOpen.value = !helpOpen.value
}

function movePage(direction: 1 | -1) {
  const list = document.getElementById('chat-slash-menu')
  const row = list?.firstElementChild
  if (!list || !row) return
  const count = Math.max(1, Math.floor(list.clientHeight / row.clientHeight))
  active.value = Math.max(0, Math.min(options.value.length - 1, active.value + direction * count))
}

function handleKey(e: KeyboardEvent): boolean {
  if (!open.value || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false
  const n = options.value.length
  const index = tabs.value.findIndex((item) => item.id === tab.value)
  switch (e.key) {
    case 'ArrowLeft':
    case 'ArrowRight':
      // A filter is editable text. Shift+Tab still reaches the tab strip.
      if (state.value?.query && e.target instanceof HTMLTextAreaElement) return false
      switchTab(index + (e.key === 'ArrowLeft' ? -1 : 1))
      break
    case 'ArrowDown':
    case 'ArrowUp':
      if (n) active.value = (active.value + (e.key === 'ArrowDown' ? 1 : -1) + n) % n
      break
    case 'Home':
      active.value = 0
      break
    case 'End':
      active.value = Math.max(0, n - 1)
      break
    case 'PageUp':
    case 'PageDown':
      movePage(e.key === 'PageDown' ? 1 : -1)
      break
    case 'Tab':
    case 'Enter':
      if (e.key === 'Tab' && !n) return false
      choose(active.value)
      break
    case 'Escape':
      dismissed.value = true
      break
    default:
      return false
  }
  e.preventDefault()
  e.stopPropagation()
  return true
}

function onTabKey(e: KeyboardEvent) {
  if (e.key === 'Tab') return
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault()
    emit('focus')
    return
  }
  if (e.key === 'Home' || e.key === 'End') {
    e.preventDefault()
    switchTab(e.key === 'Home' ? 0 : -1)
  } else if (!handleKey(e)) return
  if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
    void nextTick(() => document.getElementById('chat-tab-' + tab.value)?.focus())
  } else {
    emit('focus')
  }
}

defineExpose({ open, activeId, handleKey, toggleHelp })
</script>

<template>
  <div
    v-if="open"
    class="@container absolute inset-x-0 bottom-full z-20 mb-2 overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-md"
    @mousedown.prevent
  >
    <div tabindex="-1" role="tablist" :aria-label="t('chat.slash.label')" class="flex items-center gap-0.5 overflow-x-auto border-b px-1.5" @keydown="onTabKey">
      <button
        v-for="(item, index) in tabs"
        :id="'chat-tab-' + item.id"
        :key="item.id"
        type="button"
        role="tab"
        aria-controls="chat-command-panel"
        :aria-selected="tab === item.id"
        :aria-label="item.label"
        :title="item.label"
        :tabindex="tab === item.id ? 0 : -1"
        class="flex min-h-10 min-w-9 shrink-0 items-center justify-center gap-1.5 border-b-2 px-2 text-xs font-medium focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11"
        :class="tab === item.id ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'"
        @click="switchTab(index)"
      >
        <component :is="item.icon" aria-hidden="true" class="size-4 @xl:size-3.5" />
        <span :class="tab !== item.id && 'hidden @xl:inline'">{{ item.label }}</span>
      </button>
    </div>
    <div id="chat-command-panel" role="tabpanel" :aria-labelledby="'chat-tab-' + tab">
      <ul
        id="chat-slash-menu"
        role="listbox"
        tabindex="-1"
        :aria-labelledby="'chat-tab-' + tab"
        class="max-h-[min(16rem,38dvh)] overflow-y-auto overscroll-contain p-1"
      >
        <li
          v-for="(o, i) in options"
          :id="`chat-slash-${i}`"
          :key="o.key"
          role="option"
          :aria-selected="i === active"
          class="flex min-h-9 cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm pointer-coarse:min-h-11"
          :class="i === active && 'bg-accent text-accent-foreground'"
          @mousemove="active = i"
          @click="choose(i)"
        >
          <AgentIcon v-if="o.run.command === 'agent-key' && o.run.value !== undefined" :agent-key="o.run.value || defaultAgentKey" class="size-4" />
          <Sparkles v-else-if="o.scope" aria-hidden="true" class="size-3.5 shrink-0 text-muted-foreground" />
          <span
            class="min-w-0 shrink-0 truncate"
            :class="{
              'w-24 font-mono text-xs': o.key === o.run.command,
              'max-w-[50%]': o.hint || o.scope,
              'max-w-full': !o.hint && !o.scope,
            }"
          >
            {{ o.label }}
          </span>
          <span
            v-if="o.hint"
            class="min-w-0 text-caption text-muted-foreground"
            :class="o.run.command === 'page' || o.installation ? 'wrap-anywhere' : 'truncate'"
          >{{ o.hint }}</span>
          <span v-if="o.scope" class="ml-auto shrink-0 text-caption text-muted-foreground">{{ o.scope }}</span>
        </li>
      </ul>
      <p v-if="status" role="status" class="px-3 pb-2 text-xs text-muted-foreground">{{ status }}</p>
    </div>
    <p class="hidden border-t px-3 py-1.5 text-caption text-muted-foreground @md:block">{{ t('chat.slash.keys') }}</p>
  </div>

  <Dialog v-model:open="helpOpen">
    <DialogContent class="gap-4 p-5 motion-reduce:animate-none" @close-auto-focus.prevent="emit('focus')">
      <DialogHeader class="pr-6">
        <DialogTitle>{{ t('chat.slash.help') }}</DialogTitle>
        <DialogDescription>{{ t('chat.slash.intro') }}</DialogDescription>
      </DialogHeader>
      <dl class="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 text-sm">
        <template v-for="shortcut in shortcuts" :key="shortcut.keys">
          <dt class="font-mono text-xs">{{ shortcut.keys }}</dt>
          <dd>{{ shortcut.action }}</dd>
        </template>
      </dl>
      <dl class="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 border-t pt-4 text-sm">
        <template v-for="item in commands" :key="item.name">
          <dt class="font-mono text-xs">/{{ item.name }}</dt>
          <dd>{{ item.description }}</dd>
        </template>
      </dl>
      <p class="border-t pt-3 text-xs leading-relaxed text-muted-foreground">{{ t('chat.slash.navigation') }}</p>
    </DialogContent>
  </Dialog>
</template>
