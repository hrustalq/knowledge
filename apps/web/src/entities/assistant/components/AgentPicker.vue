<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed } from 'vue'
import { Check } from 'lucide-vue-next'
import type { AiAgentChoice } from '@knowledge/contracts'
import { AgentIcon } from '@/entities/person'
import { ComboboxItem, ComboboxItemIndicator } from 'reka-ui'
import ChatChoicePicker from './ChatChoicePicker.vue'

const { t } = useI18n()
const selected = defineModel<string>({ default: '' })
const props = defineProps<{ options: AiAgentChoice[]; defaultAgent?: AiAgentChoice; fromLevel: boolean }>()

const label = computed(() => {
  if (!selected.value && props.defaultAgent) return props.defaultAgent.name
  return props.options.find(a => a.key === selected.value)?.name ?? t('chat.agent.default')
})
const ariaName = computed(() => {
  if (selected.value || !props.defaultAgent) return label.value
  return t(props.fromLevel ? 'chat.agent.fromLevel' : 'chat.agent.fromMode', { name: label.value })
})

// Reka reserves the empty string for clearing the input. Agent keys cannot contain @.
const DEFAULT = '@default'

function pick(key: string) {
  selected.value = key === DEFAULT || selected.value === key ? '' : key
}
</script>

<template>
  <ChatChoicePicker
    v-if="options.length"
    :model-value="selected || DEFAULT"
    :label="t('chat.agent.label', { name: ariaName })"
    :description="t('chat.agent.hint')"
    :search-label="t('chat.agent.search')"
    :empty="t('chat.agent.empty')"
    @update:model-value="pick"
  >
    <template #trigger>
      <AgentIcon :agent-key="selected || defaultAgent?.key" class="size-4" />
      <span class="hidden max-w-28 truncate @3xl:block">{{ label }}</span>
    </template>
    <ComboboxItem
      v-for="option in options"
      :key="option.key"
      :value="option.key || DEFAULT"
      :data-choice="option.key || DEFAULT"
      :text-value="`${option.name} ${option.key} ${option.description ?? ''}`"
      class="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
    >
      <AgentIcon :agent-key="option.key || defaultAgent?.key" class="size-5" />
      <span class="min-w-0 flex-1">
        <span class="block truncate font-medium">{{ option.name }}</span>
        <span v-if="option.description" class="line-clamp-2 text-xs wrap-anywhere text-muted-foreground">{{ option.description }}</span>
      </span>
      <ComboboxItemIndicator><Check class="size-4 text-primary" aria-hidden="true" /></ComboboxItemIndicator>
    </ComboboxItem>
  </ChatChoicePicker>
</template>
