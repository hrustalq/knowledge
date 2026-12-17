<script setup lang="ts">
import { computed, ref } from 'vue'
import { useTimeoutFn } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import { ChartNoAxesColumn } from 'lucide-vue-next'
import type { AssistantThreadContext } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@knowledge/ui/popover'
import { formatCompactNumber, formatNumber, formatPercent } from '@/shared/utils/format'
import { contextResources, contextView } from '../model/context-view'

const props = defineProps<{ context: AssistantThreadContext; live?: boolean }>()
const { t } = useI18n()
const view = computed(() => contextView(props.context))
const resources = computed(() => contextResources(props.context.breakdown))
function share(tokens: number, total: number) {
  const ratio = total ? tokens / total : 0
  if (ratio > 0 && ratio < 0.001) return '<' + formatPercent(0.001)
  return formatPercent(ratio < 1 ? Math.min(0.999, ratio) : 1)
}
const percent = computed(() => view.value ? share(props.context.usedTokens, props.context.limitTokens!) : '')
function countLabel(value: string) {
  return props.context.estimated ? t('chat.context.approximate', { value }) : value
}
const used = computed(() => formatNumber(props.context.usedTokens))
const summary = computed(() => {
  if (!view.value) return t('chat.context.count', { used: used.value })
  return t('chat.context.usage', { used: used.value, limit: formatNumber(props.context.limitTokens!) })
})
const tone = computed(() => {
  if (view.value?.tone === 'full') return 'text-destructive'
  if (view.value?.tone === 'near') return 'text-amber-700 dark:text-amber-400'
  return 'text-primary'
})

// A hover preview leaves focus in the composer. A press can open
// the panel so touch and keyboard users can read or scroll it at their pace.
const open = ref(false)
const preview = ref(false)
const show = useTimeoutFn(() => { preview.value = true }, 240, { immediate: false })
const hide = useTimeoutFn(() => { preview.value = false }, 180, { immediate: false })

function enter(event: PointerEvent) {
  hide.stop()
  if (event.pointerType === 'mouse' && !open.value && !preview.value) show.start()
}

function leave() {
  show.stop()
  if (preview.value) hide.start()
}

function toggle(next: boolean) {
  show.stop()
  hide.stop()
  preview.value = false
  open.value = next
}
</script>

<template>
  <Popover :open="open || preview" @update:open="toggle">
    <PopoverTrigger as-child>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        class="h-9 shrink-0 gap-1.5 px-2 text-ui tabular-nums data-[state=open]:bg-muted"
        :aria-label="[t('chat.context.title'), summary, percent, context.estimated && t('chat.context.estimated')].filter(Boolean).join(', ')"
        @pointerenter="enter"
        @pointerleave="leave"
      >
        <svg v-if="view" viewBox="0 0 24 24" class="size-6! -rotate-90" aria-hidden="true">
          <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="3" class="text-foreground/15" />
          <circle
            cx="12" cy="12" r="9" pathLength="100" fill="none" stroke="currentColor" stroke-width="3"
            stroke-dasharray="100"
            :stroke-linecap="view.percent ? 'round' : 'butt'"
            :stroke-dashoffset="100 - view.percent"
            class="motion-safe:transition-[stroke-dashoffset] motion-safe:duration-200"
            :class="tone"
          />
        </svg>
        <ChartNoAxesColumn v-else class="size-5! text-muted-foreground" aria-hidden="true" />
        <span class="hidden @md:inline">{{ t('chat.context.short') }}</span>
        <span :class="tone">{{ countLabel(formatCompactNumber(context.usedTokens)) }}</span>
      </Button>
    </PopoverTrigger>
    <PopoverContent
      side="top"
      align="center"
      :side-offset="8"
      :aria-label="t('chat.context.title')"
      class="w-[27rem] space-y-4 rounded-xl p-4 text-ui tabular-nums sm:p-5 sm:text-sm"
      @pointerenter="enter"
      @pointerleave="leave"
      @open-auto-focus="preview && $event.preventDefault()"
    >
      <div>
        <div class="flex items-baseline justify-between gap-2">
          <h3 class="font-display text-lg font-semibold">{{ t('chat.context.title') }}</h3>
          <strong v-if="view" class="text-lg" :class="tone">{{ percent }}</strong>
        </div>
        <p class="break-all text-ui text-muted-foreground">{{ context.model }}</p>
      </div>
      <div>
        <p class="font-medium">{{ countLabel(summary) }}</p>
        <p class="text-muted-foreground">
          <template v-if="live">{{ t('chat.context.live') }} · </template>
          <template v-else-if="context.estimated">{{ t('chat.context.estimated') }} · </template>
          {{ view ? t('chat.context.left', { n: formatNumber(view.remaining) }) : t('chat.context.unknown') }}
        </p>
        <p v-if="context.measuredModel" class="mt-1 break-words text-muted-foreground">
          {{ t('chat.context.measured', { model: context.measuredModel }) }}
        </p>
      </div>
      <div class="border-t pt-4">
        <template v-if="resources.length">
          <h4 class="mb-3 font-medium">{{ t(live ? 'chat.context.current' : 'chat.context.latest') }}</h4>
          <dl class="grid grid-cols-[minmax(0,1.4fr)_1fr_auto_auto] items-center gap-2 sm:gap-3">
            <div v-for="row in resources" :key="row.key" class="col-span-full grid grid-cols-subgrid items-center">
              <dt class="wrap-anywhere">{{ t(`chat.context.resources.${row.key}`) }}</dt>
              <dd class="col-span-3 grid grid-cols-subgrid items-center">
                <span class="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                  <span class="block h-full min-w-px rounded-full bg-primary/80" :style="{ width: row.width + '%' }" />
                </span>
                <span class="min-w-[7ch] text-right">{{ formatNumber(row.tokens) }}</span>
                <span class="min-w-[6ch] text-right text-muted-foreground">{{ share(row.tokens, context.usedTokens) }}</span>
              </dd>
            </div>
          </dl>
          <p class="mt-4 text-ui leading-relaxed text-muted-foreground">{{ t('chat.context.explanation') }}</p>
        </template>
        <p v-else class="text-muted-foreground">{{ t('chat.context.legacy') }}</p>
      </div>
      <p v-if="view?.tone === 'full'" :class="tone">{{ t('chat.context.fullHint') }}</p>
      <p v-else-if="view?.tone === 'near'" :class="tone">{{ t('chat.context.nearHint') }}</p>
    </PopoverContent>
  </Popover>
</template>
