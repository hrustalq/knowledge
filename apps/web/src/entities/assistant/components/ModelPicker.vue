<script setup lang="ts">
// Which model runs this thread (docs/features/12). Only the "In chat" models
// of enabled providers are offered. An empty roster hides the picker.
import { computed, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import { Check, ChevronDown, Search } from 'lucide-vue-next'
import {
  ComboboxAnchor,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxItemIndicator,
  ComboboxLabel,
  ComboboxRoot,
  ComboboxTrigger,
  ComboboxViewport,
} from 'reka-ui'
import type { AiModelChoice, ListAiModelChoicesResponse } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { nativeEl } from '@knowledge/ui/cn'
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

// Route keyboard opens and reverse tabbing through the trigger so Reka resets
// the filter and restores focus just as it does on pointer selection.
const trigger = useTemplateRef('trigger')
function toggle() {
  nativeEl(trigger.value)?.click()
}

// Reka handles arrows and Home/End. Page by the rendered rows so provider
// headings, wrapped codes and filtered-out models all count correctly.
const combobox = useTemplateRef('combobox')
const viewport = useTemplateRef('viewport')
function movePage(direction: 1 | -1) {
  const active = combobox.value?.highlightedElement
  const list = nativeEl(viewport.value)
  if (!active || !list) return
  const rows = [...list.querySelectorAll<HTMLElement>('[data-model-id]')]
  const target = active.offsetTop + direction * list.clientHeight
  const next = direction === 1
    ? rows.reverse().find((row) => row.offsetTop <= target)
    : rows.find((row) => row.offsetTop >= target)
  const id = next?.dataset.modelId
  if (id) combobox.value?.highlightItem?.(id)
}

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
  <ComboboxRoot
    v-if="choices.length && assistant.activeThread"
    ref="combobox"
    :key="assistant.activeThread.id"
    :model-value="pinned?.id ?? DEFAULT"
    :disabled="assistant.sending"
    :reset-search-term-on-select="false"
    :reset-search-term-on-blur="false"
    loop
    @update:model-value="pick"
  >
    <ComboboxAnchor as-child>
      <ComboboxTrigger as-child tabindex="0" :aria-label="t('chat.modelForConversation')" :aria-description="label">
        <Button
          ref="trigger"
          variant="ghost"
          size="sm"
          type="button"
          class="max-w-48 gap-1 text-xs"
          :disabled="assistant.sending"
          @keydown.down.up.prevent="toggle"
        >
          <span class="truncate">{{ label }}</span>
          <ChevronDown class="size-3 shrink-0" aria-hidden="true" />
        </Button>
      </ComboboxTrigger>
    </ComboboxAnchor>

    <ComboboxContent
      position="popper"
      align="start"
      :side-offset="6"
      :collision-padding="8"
      :aria-label="t('chat.modelForConversation')"
      class="bg-popover text-popover-foreground z-50 max-h-[min(20rem,var(--reka-popper-available-height))] w-80 max-w-[calc(100vw-1rem)] overflow-hidden rounded-lg border shadow-md"
    >
      <div class="flex shrink-0 items-center gap-2 border-b px-3">
        <Search class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
        <!-- Enter with no match must never submit the surrounding chat form. -->
        <ComboboxInput
          :aria-label="t('chat.searchModels')"
          :placeholder="t('chat.searchModels')"
          class="placeholder:text-muted-foreground h-10 min-w-0 flex-1 bg-transparent text-sm outline-none"
          @keydown.enter.prevent
          @keydown.shift.tab.prevent="toggle"
          @keydown.page-down.prevent="movePage(1)"
          @keydown.page-up.prevent="movePage(-1)"
        />
      </div>
      <ComboboxViewport ref="viewport" class="min-h-0 overscroll-contain p-1">
        <ComboboxEmpty class="text-muted-foreground px-3 py-5 text-center text-sm">
          {{ t('chat.noMatchingModels') }}
        </ComboboxEmpty>
        <ComboboxItem
          :value="DEFAULT"
          :data-model-id="DEFAULT"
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
            :data-model-id="model.id"
            :text-value="`${group.label} ${model.code}`"
            class="data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground flex cursor-pointer items-center gap-2 rounded-md px-2 py-2"
          >
            <span class="min-w-0 flex-1 break-all font-mono text-xs">{{ model.code }}</span>
            <ComboboxItemIndicator><Check class="size-3.5" aria-hidden="true" /></ComboboxItemIndicator>
          </ComboboxItem>
        </ComboboxGroup>
      </ComboboxViewport>
    </ComboboxContent>
  </ComboboxRoot>
</template>
