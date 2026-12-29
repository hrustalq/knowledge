<script setup lang="ts">
import { Plus } from 'lucide-vue-next'
import { Combobox, type ComboboxOption } from '@knowledge/ui/combobox'
import { Button } from '@knowledge/ui/button'

defineProps<{ label: string; placeholder: string; options: ComboboxOption[]; disabled?: boolean }>()
const emit = defineEmits<{ choose: [id: string] }>()
</script>

<template>
  <Combobox :model-value="null" :label="label" :disabled="disabled" :options="options" @update:model-value="emit('choose', $event)">
    <template #trigger>
      <Button as="span" variant="outline" class="w-full justify-start text-muted-foreground"><Plus />{{ placeholder }}</Button>
    </template>
  </Combobox>
</template>
