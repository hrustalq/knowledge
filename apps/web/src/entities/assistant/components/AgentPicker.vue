<script setup lang="ts">
// Which agent takes the next turn (docs/features/20). Hidden entirely unless
// the workspace authored an agent of its own: with only the built-ins there is
// exactly one conversational candidate per mode, so a picker offering a single
// option would be furniture.
import { useI18n } from 'vue-i18n'
import { computed } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { Bot, Check } from 'lucide-vue-next'
import type { ListAiAgentChoicesResponse } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { ComboboxItem, ComboboxItemIndicator } from 'reka-ui'
import ChatChoicePicker from './ChatChoicePicker.vue'
import { MODE_AGENT_KEYS } from '../model/use-mode'

const { t } = useI18n()

/** '' = follow the mode (today's behaviour); 'auto' = let the router choose. */
const selected = defineModel<string>({ default: '' })

/** The chat level's agent by name (#1266): what "Default" runs while a level is picked. */
const props = defineProps<{ levelAgent?: string | null }>()

const query = useQuery(apiQueryOptions('/v1/ai/agents/choices', { query: { workspaceId: getWorkspaceId() } }))
const choices = computed(() => (query.data.value as ListAiAgentChoicesResponse | undefined)?.agents ?? [])

// A workspace that has added no agent of its own gets no picker at all.
const custom = computed(() => choices.value.filter((a) => !MODE_AGENT_KEYS.has(a.key)))

const levelAgentName = computed(() => props.levelAgent ?? null)

const label = computed(() => {
  if (!selected.value) return levelAgentName.value ?? t('chat.agent.default')
  if (selected.value === 'auto') return t('chat.agent.auto')
  return choices.value.find((a) => a.key === selected.value)?.name ?? selected.value
})

/** The chip shows a level's agent by name, as wide as "Default"; its accessible name says where it came from. */
const ariaName = computed(() =>
  !selected.value && levelAgentName.value ? t('chat.agent.fromLevel', { name: levelAgentName.value }) : label.value,
)

// Reka reserves the empty string for clearing the input. Agent keys cannot contain @.
const DEFAULT = '@default'
const options = computed(() => [
  {
    key: DEFAULT,
    name: t('chat.agent.default'),
    description: levelAgentName.value ? t('chat.agent.levelHint', { name: levelAgentName.value }) : t('chat.agent.defaultHint'),
  },
  { key: 'auto', name: t('chat.agent.auto'), description: t('chat.agent.autoHint') },
  ...custom.value,
])

function pick(key: string) {
  selected.value = key === DEFAULT || selected.value === key ? '' : key
}
</script>

<template>
  <ChatChoicePicker
    v-if="custom.length"
    :model-value="selected || DEFAULT"
    :label="t('chat.agent.label', { name: ariaName })"
    :description="t('chat.agent.hint')"
    :search-label="t('chat.agent.search')"
    :empty="t('chat.agent.empty')"
    @update:model-value="pick"
  >
    <template #trigger>
      <Bot class="size-4" :class="{ 'text-primary': selected }" aria-hidden="true" />
      <span class="hidden max-w-28 truncate @3xl:block">{{ label }}</span>
    </template>
    <ComboboxItem
      v-for="option in options"
      :key="option.key"
      :value="option.key"
      :data-choice="option.key"
      :text-value="`${option.name} ${option.key} ${option.description ?? ''}`"
      class="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
    >
      <span class="min-w-0 flex-1">
        <span class="block truncate font-medium">{{ option.name }}</span>
        <span v-if="option.description" class="line-clamp-2 text-xs wrap-anywhere text-muted-foreground">{{ option.description }}</span>
      </span>
      <ComboboxItemIndicator><Check class="size-4 text-primary" aria-hidden="true" /></ComboboxItemIndicator>
    </ComboboxItem>
  </ChatChoicePicker>
</template>
