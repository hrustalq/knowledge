<script setup lang="ts">
import { computed } from 'vue'
import { usePreviewPopover } from '@/shared/composables/use-preview-popover'
import { useI18n } from 'vue-i18n'
import type { AssistantThreadContext } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@knowledge/ui/popover'
import { formatNumber, formatTokens, formatPercent } from '@/shared/utils/format'
import { contextResources, contextView } from '../model/context-view'

const props = defineProps<{ context: AssistantThreadContext; source: string; diagnostic?: string }>()
const { t } = useI18n()
const view = computed(() => contextView(props.context))
const resources = computed(() => contextResources(props.context.breakdown))
function share(tokens: number, total: number) {
  const ratio = total ? tokens / total : 0
  if (ratio > 0 && ratio < 0.001) return '<' + formatPercent(0.001)
  return formatPercent(ratio < 1 ? Math.min(0.999, ratio) : 1)
}
const percent = computed(() => view.value ? share(props.context.usedTokens, props.context.limitTokens!) : '')
const used = computed(() => formatTokens(props.context.usedTokens))
const label = computed(() => {
  const call = props.source === 'live-estimate' ? t('chat.context.current') : t('chat.context.latest')
  return props.context.estimated ? call + ' · ' + t('chat.context.estimated') : call
})
const counts = computed(() => {
  const total = t('chat.context.count', { used: formatNumber(props.context.usedTokens) })
  if (!view.value) return [total, t('chat.context.unknown')]
  return [
    total,
    t('chat.context.left', { n: formatNumber(view.value.remaining) }),
    t('chat.context.limit', { n: formatNumber(props.context.limitTokens!) }),
  ]
})
const measured = computed(() => props.context.measuredModel
  ? t('chat.context.measured', { model: props.context.measuredModel }) : '')
const accessibleLabel = computed(() => [
  t('chat.context.title'), label.value, ...counts.value, percent.value, props.context.model, measured.value,
].filter(Boolean).join(', '))

const tone = computed(() => {
  if (view.value?.tone === 'full') return 'text-destructive'
  if (view.value?.tone === 'near') return 'text-amber-700 dark:text-amber-400'
  return 'text-primary'
})

const { open, enter, leave, toggle, keepFocus } = usePreviewPopover()
</script>

<template>
  <Popover :open="open" @update:open="toggle">
    <PopoverTrigger as-child>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        class="size-8 gap-1 px-0 has-[>svg]:px-0 @md:w-auto @md:has-[>svg]:px-1.5 text-ui tabular-nums data-[state=open]:bg-muted"
        :aria-label="accessibleLabel"
        :data-context-diagnostic="diagnostic"
        @pointerenter="enter"
        @pointerleave="leave"
      >
        <svg viewBox="0 0 24 24" class="size-4 -rotate-90" aria-hidden="true">
          <circle
            cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="3"
            :stroke-dasharray="view ? undefined : '4 3'"
            :class="view ? 'text-foreground/15' : 'text-muted-foreground'"
          />
          <circle
            v-if="view"
            cx="12" cy="12" r="9" pathLength="100" fill="none" stroke="currentColor" stroke-width="3"
            stroke-dasharray="100"
            :stroke-linecap="view.percent ? 'round' : 'butt'"
            :stroke-dashoffset="100 - view.percent"
            class="motion-safe:transition-[stroke-dashoffset] motion-safe:duration-200"
            :class="tone"
          />
        </svg>
        <span class="hidden @md:inline" :class="tone">{{ used }}</span>
      </Button>
    </PopoverTrigger>
    <PopoverContent
      side="top"
      align="center"
      :side-offset="8"
      :aria-label="t('chat.context.title')"
      class="w-[22rem] space-y-2.5 rounded-xl p-3 text-ui tabular-nums"
      @pointerenter="enter"
      @pointerleave="leave"
      @open-auto-focus="keepFocus"
      @close-auto-focus="keepFocus"
      @pointerdown="toggle(true)"
    >
      <div>
        <div class="flex items-baseline justify-between gap-2">
          <h3 class="font-display text-sm font-semibold">{{ t('chat.context.title') }}</h3>
          <strong v-if="view" class="text-sm" :class="tone">{{ percent }}</strong>
        </div>
        <p class="break-all text-ui text-muted-foreground">{{ context.model }}</p>
      </div>
      <div>
        <h4 class="mb-1 font-medium">{{ label }}</h4>
        <p v-for="count in counts" :key="count">{{ count }}</p>
        <p v-if="measured" class="mt-1 wrap-anywhere text-muted-foreground">{{ measured }}</p>
        <p class="mt-1 text-muted-foreground">{{ t('chat.context.perCall') }}</p>
      </div>
      <div class="border-t pt-2.5">
        <template v-if="resources.length">
          <h4 class="mb-1.5 font-medium">{{ t('chat.context.bySource') }}</h4>
          <dl class="grid grid-cols-[minmax(0,1.4fr)_1fr_auto_auto] items-center gap-x-2 gap-y-1">
            <div v-for="row in resources" :key="row.key" class="col-span-full grid grid-cols-subgrid items-center">
              <dt class="wrap-anywhere">{{ t(`chat.context.resources.${row.key}`) }}</dt>
              <dd class="col-span-3 grid grid-cols-subgrid items-center">
                <span class="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                  <span class="block h-full min-w-px rounded-full bg-primary/80" :style="{ width: row.width + '%' }" />
                </span>
                <span class="min-w-[4ch] text-right">{{ formatTokens(row.tokens) }}</span>
                <span class="min-w-[6ch] text-right text-muted-foreground">{{ share(row.tokens, context.usedTokens) }}</span>
              </dd>
            </div>
          </dl>
          <p class="mt-2 text-caption text-muted-foreground">{{ t('chat.context.explanation') }}</p>
        </template>
        <p v-else class="text-muted-foreground">{{ t('chat.context.legacy') }}</p>
      </div>
      <p v-if="view?.tone === 'full'" :class="tone">{{ t('chat.context.fullHint') }}</p>
      <p v-else-if="view?.tone === 'near'" :class="tone">{{ t('chat.context.nearHint') }}</p>
    </PopoverContent>
  </Popover>
</template>
