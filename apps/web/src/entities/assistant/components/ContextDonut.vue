<script setup lang="ts">
/**
 * How full the model's context window is for this thread (#1790): a small ring
 * beside the model picker, filled by used / window. Hover or focus opens the
 * numbers — used, window, what is left, and the model they are for. The ring
 * turns amber from 80% and destructive once the next turn would be refused.
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AssistantThreadContext } from '@knowledge/contracts'
import { formatNumber } from '@/shared/utils/format'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@knowledge/ui/tooltip'
import { contextView } from '../model/context-view'

const props = defineProps<{ context: AssistantThreadContext }>()

const { t } = useI18n()
const RADIUS = 7
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

const view = computed(() => contextView(props.context))
const limit = computed(() => props.context.limitTokens ?? 0)
// An empty ring is a circle, not a zero-length dash with a round cap (a dot).
const dash = computed(() => {
  const filled = ((view.value?.percent ?? 0) / 100) * CIRCUMFERENCE
  return `${filled} ${CIRCUMFERENCE - filled}`
})
const toneClass = computed(() => {
  if (view.value?.tone === 'full') return 'text-destructive'
  if (view.value?.tone === 'near') return 'text-amber-500'
  return 'text-primary'
})
const label = computed(() =>
  t('chat.context.label', {
    percent: view.value?.percent ?? 0,
    used: formatNumber(props.context.usedTokens),
    limit: formatNumber(limit.value),
  }),
)
</script>

<template>
  <TooltipProvider v-if="view" :delay-duration="200">
    <Tooltip>
      <TooltipTrigger as-child>
        <span
          tabindex="0"
          role="img"
          :aria-label="label"
          class="focus-visible:outline-ring inline-flex size-6 shrink-0 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-1"
        >
          <svg viewBox="0 0 18 18" class="size-4 -rotate-90" aria-hidden="true">
            <circle cx="9" cy="9" :r="RADIUS" fill="none" stroke="currentColor" stroke-width="2.5" class="text-muted" />
            <circle
              v-if="(view?.percent ?? 0) > 0"
              cx="9"
              cy="9"
              :r="RADIUS"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
              :stroke-dasharray="dash"
              :class="toneClass"
            />
          </svg>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" align="start" class="max-w-64 space-y-1">
        <p class="font-mono text-xs break-all">{{ context.model }}</p>
        <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 tabular-nums">
          <dt class="text-muted-foreground">{{ t('chat.context.used') }}</dt>
          <dd class="text-right">
            {{ formatNumber(context.usedTokens) }}
            <span v-if="context.estimated" class="text-muted-foreground">({{ t('chat.context.estimated') }})</span>
          </dd>
          <dt class="text-muted-foreground">{{ t('chat.context.window') }}</dt>
          <dd class="text-right">{{ formatNumber(limit) }}</dd>
          <dt class="text-muted-foreground">{{ t('chat.context.remaining') }}</dt>
          <dd class="text-right">{{ formatNumber(view.remaining) }}</dd>
        </dl>
        <p v-if="view.tone === 'full'" class="text-destructive">{{ t('chat.context.fullHint') }}</p>
        <p v-else-if="view.tone === 'near'" class="text-amber-600 dark:text-amber-400">{{ t('chat.context.nearHint') }}</p>
      </TooltipContent>
    </Tooltip>
  </TooltipProvider>
</template>
