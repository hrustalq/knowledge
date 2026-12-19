<script setup lang="ts">
// Which model runs this thread (docs/features/12). Only the "In chat" models
// of enabled providers are offered. An empty roster hides the picker.
import { computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import { Button } from '@knowledge/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@knowledge/ui/tooltip'
import { Brain, Check, ChevronDown } from 'lucide-vue-next'
import { ComboboxGroup, ComboboxItem, ComboboxItemIndicator, ComboboxLabel } from 'reka-ui'
import ChatChoicePicker from './ChatChoicePicker.vue'
import type { AiModelChoice, ListAiModelChoicesResponse } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { useAssistantStore } from '@/entities/assistant/model/assistant.store'

const { t } = useI18n()
const assistant = useAssistantStore()

const query = useQuery(apiQueryOptions('/v1/ai/models/choices', { query: { workspaceId: getWorkspaceId() } }))
const data = computed(() => query.data.value as ListAiModelChoicesResponse | undefined)
const choices = computed(() => data.value?.models ?? [])
const defaultHint = computed(() => data.value?.defaultModel ?? t('ai.configuredInSettings'))

const groups = computed(() => {
  const byProvider = new Map<string | null, AiModelChoice[]>()
  for (const choice of choices.value) {
    const models = byProvider.get(choice.providerName)
    if (models) models.push(choice)
    else byProvider.set(choice.providerName, [choice])
  }
  return [...byProvider.entries()]
    .sort(([a], [b]) => (a ?? '').localeCompare(b ?? ''))
    .map(([provider, models]) => ({ provider, label: provider ?? t('ai.default'), models }))
})

// An unavailable pin runs on the workspace default. Show that in both the
// trigger and the list, but still let the user explicitly clear the old pin.
const pinned = computed(() => choices.value.find((c) => c.id === assistant.activeThread?.modelId))
const label = computed(() => pinned.value?.code ?? data.value?.defaultModel ?? t('chat.modelDefault'))
const DEFAULT = 'default'
const canReason = computed(() => !assistant.shared && (pinned.value ? pinned.value.reasoning : data.value?.defaultReasoning))
watch([canReason, () => assistant.activeThread?.modelId], () => { assistant.view.reasoning = false })

async function pick(value: string) {
  const thread = assistant.activeThread
  const modelId = value === DEFAULT ? null : value
  if (!thread || assistant.sending || thread.modelId === modelId) return
  try {
    await assistant.setThreadModel(thread.id, modelId)
  } catch (e) {
    toast.error((e as Error).message)
  }
}
</script>

<template>
  <ChatChoicePicker
    v-if="choices.length && assistant.activeThread"
    :key="assistant.activeThread.id"
    :model-value="pinned?.id ?? DEFAULT"
    :disabled="assistant.sending"
    :label="t('chat.modelForConversation')"
    :description="label"
    :search-label="t('chat.searchModels')"
    :empty="t('chat.noMatchingModels')"
    @update:model-value="pick"
  >
    <template #trigger>
      <span class="truncate">{{ label }}</span>
      <ChevronDown class="size-3 shrink-0" aria-hidden="true" />
    </template>
    <ComboboxItem
      :value="DEFAULT"
      :data-choice="DEFAULT"
      :text-value="`${t('chat.workspaceDefault')} ${defaultHint}`"
      class="data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm"
    >
      <span class="min-w-0 flex-1">
        {{ t('chat.workspaceDefault') }}
        <span class="text-muted-foreground block break-all font-mono text-xs">{{ defaultHint }}</span>
      </span>
      <ComboboxItemIndicator><Check class="size-3.5" aria-hidden="true" /></ComboboxItemIndicator>
    </ComboboxItem>
    <ComboboxGroup v-for="group in groups" :key="group.provider ?? ''">
      <ComboboxLabel class="text-muted-foreground wrap-anywhere px-2 pt-2 pb-1 text-xs font-medium">
        {{ group.label }}
      </ComboboxLabel>
      <ComboboxItem
        v-for="model in group.models"
        :key="model.id"
        :value="model.id"
        :data-choice="model.id"
        :text-value="`${group.label} ${model.code}`"
        class="data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground flex cursor-pointer items-center gap-2 rounded-md px-2 py-2"
      >
        <span class="min-w-0 flex-1 break-all font-mono text-xs">{{ model.code }}</span>
        <ComboboxItemIndicator><Check class="size-3.5" aria-hidden="true" /></ComboboxItemIndicator>
      </ComboboxItem>
    </ComboboxGroup>
  </ChatChoicePicker>
  <TooltipProvider v-if="canReason">
    <Tooltip>
      <TooltipTrigger as-child>
        <Button
          type="button"
          size="icon-sm"
          :variant="assistant.view.reasoning ? 'default' : 'ghost'"
          :aria-label="t('chat.reasonMore')"
          :aria-description="t('chat.reasonCost')"
          :aria-pressed="assistant.view.reasoning"
          :disabled="assistant.sending"
          @click="assistant.view.reasoning = !assistant.view.reasoning"
        >
          <Brain class="size-4" aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{{ t('chat.reasonMore') }}</TooltipContent>
    </Tooltip>
  </TooltipProvider>
</template>
