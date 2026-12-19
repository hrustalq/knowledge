<script setup lang="ts">
import { useTemplateRef } from 'vue'
import { Search } from 'lucide-vue-next'
import {
  ComboboxAnchor,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxRoot,
  ComboboxTrigger,
  ComboboxViewport,
} from 'reka-ui'
import { Button } from '@knowledge/ui/button'
import { nativeEl } from '@knowledge/ui/cn'

defineProps<{
  modelValue: string
  label: string
  description: string
  searchLabel: string
  empty: string
  disabled?: boolean
}>()
defineEmits<{ 'update:modelValue': [value: string] }>()

// Route keyboard opens and reverse tabbing through the trigger so Reka resets
// the filter and restores focus just as it does on pointer selection.
const trigger = useTemplateRef('trigger')
function toggle() {
  nativeEl(trigger.value)?.click()
}

// Reka handles arrows and Home/End. Page by the rendered rows so provider
// headings, wrapped codes and filtered-out choices all count correctly.
const combobox = useTemplateRef('combobox')
const viewport = useTemplateRef('viewport')
function movePage(direction: 1 | -1) {
  const active = combobox.value?.highlightedElement
  const list = nativeEl(viewport.value)
  if (!active || !list) return
  const rows = [...list.querySelectorAll<HTMLElement>('[data-choice]')]
  const target = active.offsetTop + direction * list.clientHeight
  const next = direction === 1
    ? rows.reverse().find((row) => row.offsetTop <= target)
    : rows.find((row) => row.offsetTop >= target)
  const id = next?.dataset.choice
  if (id) combobox.value?.highlightItem?.(id)
}
</script>

<template>
  <ComboboxRoot
    ref="combobox"
    class="min-w-0 max-w-20 @sm:max-w-28 @xl:max-w-48"
    :model-value="modelValue"
    :disabled="disabled"
    :reset-search-term-on-select="false"
    :reset-search-term-on-blur="false"
    loop
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <ComboboxAnchor as-child>
      <ComboboxTrigger as-child tabindex="0" :title="label" :aria-label="label" :aria-description="description">
        <Button
          ref="trigger"
          variant="ghost"
          size="sm"
          type="button"
          class="max-w-full gap-1 px-2 text-xs"
          :disabled="disabled"
          @keydown.down.up.prevent="toggle"
        >
          <slot name="trigger" />
        </Button>
      </ComboboxTrigger>
    </ComboboxAnchor>

    <ComboboxContent
      position="popper"
      align="start"
      :side-offset="6"
      :collision-padding="8"
      :aria-label="label"
      class="bg-popover text-popover-foreground z-50 flex flex-col max-h-[min(20rem,45dvh,var(--reka-popper-available-height))] w-80 max-w-[calc(100vw-1rem)] overflow-hidden rounded-lg border shadow-md"
    >
      <div class="flex shrink-0 items-center gap-2 border-b px-3">
        <Search class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
        <!-- Enter with no match must never submit the surrounding chat form. -->
        <ComboboxInput
          :aria-label="searchLabel"
          :placeholder="searchLabel"
          class="placeholder:text-muted-foreground h-10 min-w-0 flex-1 bg-transparent text-sm outline-none"
          @keydown.enter.prevent
          @keydown.shift.tab.prevent="toggle"
          @keydown.page-down.prevent="movePage(1)"
          @keydown.page-up.prevent="movePage(-1)"
        />
      </div>
      <ComboboxViewport ref="viewport" class="min-h-0 overflow-y-auto overscroll-contain p-1">
        <ComboboxEmpty class="text-muted-foreground px-3 py-5 text-center text-sm">
          {{ empty }}
        </ComboboxEmpty>
        <slot />
      </ComboboxViewport>
    </ComboboxContent>
  </ComboboxRoot>
</template>
