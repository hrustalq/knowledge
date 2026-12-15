<script setup lang="ts">
import { computed, useId } from 'vue'
import { Input } from '@knowledge/ui/input'
import { Label } from '@knowledge/ui/label'
import { Textarea } from '@knowledge/ui/textarea'

const props = defineProps<{
  label?: unknown
  value?: unknown
  placeholder?: unknown
  variant?: string
}>()
const emit = defineEmits<{ 'update:value': [value: unknown] }>()

const id = useId()
const text = computed(() => (props.value === null || props.value === undefined ? '' : String(props.value)))
const label = computed(() => (props.label === null || props.label === undefined ? '' : String(props.label)))
const placeholder = computed(() =>
  props.placeholder === null || props.placeholder === undefined ? undefined : String(props.placeholder),
)
const long = computed(() => props.variant === 'longText')
const inputType = computed(() => {
  if (props.variant === 'number') return 'number'
  if (props.variant === 'obscured') return 'password'
  return 'text'
})

function onValue(value: string | number): void {
  emit('update:value', String(value))
}
</script>

<template>
  <div class="flex flex-col gap-1.5">
    <Label v-if="label" :for="id">{{ label }}</Label>
    <Textarea
      v-if="long"
      :id="id"
      :model-value="text"
      :placeholder="placeholder"
      @update:model-value="onValue"
    />
    <Input
      v-else
      :id="id"
      :type="inputType"
      :model-value="text"
      :placeholder="placeholder"
      @update:model-value="onValue"
    />
  </div>
</template>
