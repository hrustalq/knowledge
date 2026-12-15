<script setup lang="ts">
import { computed, useId } from 'vue'
import { Checkbox } from '@knowledge/ui/checkbox'
import { Label } from '@knowledge/ui/label'

interface ChoiceOption {
  label: string
  value: string
}

const props = defineProps<{
  label?: unknown
  options?: unknown
  value?: unknown
  variant?: string
}>()
const emit = defineEmits<{ 'update:value': [value: unknown] }>()

const groupName = useId()

const label = computed(() => (props.label === null || props.label === undefined ? '' : String(props.label)))

const options = computed<ChoiceOption[]>(() => {
  if (!Array.isArray(props.options)) return []
  return props.options.flatMap((option): ChoiceOption[] => {
    if (option === null || typeof option !== 'object') return []
    const record = option as Record<string, unknown>
    const value = record.value === undefined || record.value === null ? '' : String(record.value)
    if (!value) return []
    return [{ value, label: record.label === undefined || record.label === null ? value : String(record.label) }]
  })
})

const selected = computed<string[]>(() => {
  if (Array.isArray(props.value)) return props.value.map((item) => String(item))
  if (props.value === null || props.value === undefined || props.value === '') return []
  return [String(props.value)]
})

const multiple = computed(() => props.variant === 'multipleSelection')

function toggle(value: string): void {
  if (!multiple.value) {
    emit('update:value', [value])
    return
  }
  emit(
    'update:value',
    selected.value.includes(value)
      ? selected.value.filter((item) => item !== value)
      : [...selected.value, value],
  )
}
</script>

<template>
  <fieldset class="flex flex-col gap-1.5">
    <legend v-if="label" class="text-sm font-medium text-foreground">{{ label }}</legend>
    <div class="flex flex-col gap-1.5">
      <div v-for="(option, index) in options" :key="option.value" class="flex items-center gap-2">
        <template v-if="multiple">
          <Checkbox
            :id="`${groupName}-${index}`"
            :model-value="selected.includes(option.value)"
            @update:model-value="toggle(option.value)"
          />
          <Label :for="`${groupName}-${index}`" class="font-normal">{{ option.label }}</Label>
        </template>
        <template v-else>
          <input
            :id="`${groupName}-${index}`"
            type="radio"
            class="size-4 accent-primary"
            :name="groupName"
            :checked="selected.includes(option.value)"
            @change="toggle(option.value)"
          >
          <Label :for="`${groupName}-${index}`" class="font-normal">{{ option.label }}</Label>
        </template>
      </div>
    </div>
  </fieldset>
</template>
