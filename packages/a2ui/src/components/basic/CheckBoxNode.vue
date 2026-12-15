<script setup lang="ts">
import { computed, useId } from 'vue'
import { Checkbox } from '@knowledge/ui/checkbox'
import { Label } from '@knowledge/ui/label'

const props = defineProps<{ label?: unknown; value?: unknown }>()
const emit = defineEmits<{ 'update:value': [value: unknown] }>()

const id = useId()
const label = computed(() => (props.label === null || props.label === undefined ? '' : String(props.label)))
const checked = computed(() => props.value === true || props.value === 'true')
</script>

<template>
  <div class="flex items-center gap-2">
    <Checkbox :id="id" :model-value="checked" @update:model-value="emit('update:value', Boolean($event))" />
    <Label v-if="label" :for="id" class="font-normal">{{ label }}</Label>
  </div>
</template>
