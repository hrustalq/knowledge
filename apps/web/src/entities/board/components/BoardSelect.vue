<script setup lang="ts" generic="T extends string | number | null">
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'

const props = defineProps<{
  label: string
  options: { value: T; label: string }[]
  disabled?: boolean
  compact?: boolean
}>()
const model = defineModel<T>({ required: true })
</script>

<template>
  <Select
    :model-value="props.options.findIndex(x => x.value === model)"
    :disabled="disabled"
    @update:model-value="index => { if (typeof index === 'number' && options[index]) model = options[index].value }"
  >
    <SelectTrigger :aria-label="label" class="min-w-0 bg-card" :class="compact ? 'max-w-48' : 'w-full'"><SelectValue /></SelectTrigger>
    <SelectContent class="max-w-[min(30rem,90vw)]">
      <SelectItem v-for="(option, i) in options" :key="i" :value="i" class="break-words">{{ option.label }}</SelectItem>
    </SelectContent>
  </Select>
</template>
