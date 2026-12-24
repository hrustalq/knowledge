<script setup lang="ts" generic="T extends string | number">
import { useId } from 'vue'
import { Label } from '@knowledge/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'

const props = defineProps<{ label: string; placeholder?: string; resetLabel?: string; disabled?: boolean }>()
const value = defineModel<T>({ required: true })
const id = useId()
// Reka reserves the empty string for placeholders. The library uses it for
// the unfiltered view and for clearing an optional selection.
const reset = '__reset__'
function update(next: T | typeof reset) {
  value.value = (props.resetLabel && next === reset ? '' : next) as T
}
</script>

<template>
  <div class="grid min-w-0 content-start gap-1.5">
    <Label :for="id" class="text-ui">{{ label }}</Label>
    <Select :model-value="resetLabel && value === '' ? reset : value" :disabled="disabled" @update:model-value="update">
      <SelectTrigger :id="id" :aria-label="label" class="w-full min-w-0 text-left">
        <SelectValue :placeholder="placeholder" class="min-w-0 truncate" />
      </SelectTrigger>
      <SelectContent class="max-w-[min(32rem,calc(100vw-1rem))] wrap-anywhere">
        <SelectItem v-if="resetLabel" :value="reset">{{ resetLabel }}</SelectItem>
        <slot />
      </SelectContent>
    </Select>
    <slot name="hint" />
  </div>
</template>
